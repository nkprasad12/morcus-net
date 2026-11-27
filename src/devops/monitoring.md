# Ideas

For memory usage, it could be better to do it from outside the process.

For example, we can consider:

```
docker container ls --filter name=morcus-prod
```

which returns

```
CONTAINER ID   IMAGE                                   COMMAND                  CREATED      STATUS      PORTS      NAMES
0093023372c2   ghcr.io/nkprasad12/morcus:main-latest   "docker-entrypoint.s…"   9 days ago   Up 9 days   5757/tcp   morcus-prod-1
```

then we take the container ID

```
docker inspect --format '{{.State.Pid}}' 0093023372c2
```

to get the output

```
984599
```

Then we use `pstree` or a different util until get get to the `node` subprocess.

Then we can read the result using `top` or a different util.

---

# Telemetry Retention & Backups (`morcus-pruner`)

When `MONGODB_URI` is set in `.env`, the `pruner` service (`morcus-pruner`) runs a pass at startup and then every 24h (± 15m) to keep the MongoDB Atlas `M0` cluster (512 MB cap) within budget:

1. **Age-based pruning**: archives and then deletes completed UTC ISO weeks (`YYYY-Www`) older than `TELEMETRY_RETENTION_DAYS` (default `100`) from `ApiCalls`, `ServerHealth` and `ClientEvents` (legacy, pre-#592 client events).
2. **Quota safety valve**: if `db.stats()` (`dataSize + indexSize`, for the database in `MONGODB_URI` only) exceeds `TELEMETRY_MAX_MB` (default `400`), archives and deletes the oldest `ApiCalls` weeks until under the cap. It never deletes the current week or the two most recent completed weeks; if that isn't enough, it logs a warning to check other collections or databases on the cluster.

If `MONGODB_URI` is unset or empty, `morcus-pruner` logs a message and exits `0`, so no container stays resident.

## Backups (`PRUNE_BACKUP_URI`)

Each week is archived **before** it is deleted from MongoDB, to `<namespace>/<collection>/<isoYear>/<collection>-<isoYear>-W<ww>.jsonl.gz`, and the archive is verified (document count, and last `_id`) before the delete. `<namespace>` is `<cluster host>-<database>` (e.g. `cluster0.abc.mongodb.net-test`), or `PRUNE_ARCHIVE_PREFIX` if set. Existing archives are never overwritten. Archives are small: a week of human-only `ApiCalls` is typically a few MB gzipped.

- **Default (blank): local disk.** Archives go to `/morcus/logs/archives` in the container, which is `$LOGS_DIR/archives` on the host. The pruner runs as UID 1000, so that directory must be owned by UID 1000; `vm_setup.sh` creates it, or do it once by hand:

  ```bash
  sudo install -d -o 1000 -g 1000 "$LOGS_DIR/archives"
  ```

  If the directory is missing or not writable, the pruner exits with that command in its error message and deletes nothing (`docker compose ps` shows it restarting).

  > [!WARNING]
  > Once a week is deleted from MongoDB, the file under `$LOGS_DIR/archives` is its **only copy**. Nothing rotates, prunes, or copies these archives anywhere else. If that matters, use S3/R2 below, or sync the directory off the VM yourself.

- **S3 / Cloudflare R2**:

  ```dotenv
  # Default bucket (`morcus-telemetry`, created if missing):
  PRUNE_BACKUP_URI="https://<access_key_id>:<secret_access_key>@<account_id>.r2.cloudflarestorage.com"

  # Explicit bucket name and region (region defaults to `auto`, which is right for R2).
  # A bucket you name explicitly must already exist; only the default one is auto-created.
  PRUNE_BACKUP_URI="https://<access_key_id>:<secret_access_key>@s3.us-east-1.amazonaws.com/my-bucket?region=us-east-1"
  ```

  Percent-encode special characters in the keys (`/` → `%2F`, `+` → `%2B`).

- **Another local directory**: an absolute path inside the container (`file:///...` also works). Relative paths, `/`, and paths that aren't on a mounted volume are rejected at startup.

- **No backup at all**: `PRUNE_BACKUP_URI=none`. This is the only value that deletes without archiving; anything else that isn't a recognised destination is rejected, so a typo can never silently disable backups.

Each line of an archive is one document as plain JSON; `_id` is the 24-character hex string. To load an archive back with `mongoimport`, convert `_id` to an `ObjectId` first (e.g. `jq -c '._id |= {"$oid": .}'`), or use `new ObjectId(doc._id)` in a script.

## Upgrading an existing VM

The first `docker compose up -d` after pulling the pruner starts it immediately, and its first pass archives and deletes everything older than `TELEMETRY_RETENTION_DAYS`. On a VM that predates the pruner:

```bash
# 1. Create the archive directory (UID 1000) that the default local backup needs.
sudo install -d -o 1000 -g 1000 "$LOGS_DIR/archives"

# 2. Pull the image and preview the first pass. This connects to MongoDB read-only, lists
#    each week it would archive and delete (document count and gzipped size), and reports
#    whether the backup destination is ready. It changes nothing.
docker compose pull pruner
docker compose run --rm pruner --dry-run

# 3. Start it for real.
docker compose up -d
```

## Operations & Troubleshooting

- **Health**: `docker compose ps` shows `pruner` as `unhealthy` if no fully successful pass has completed in the last 36 hours (e.g. expired backup credentials, or a week refused because its existing archive doesn't match). Check the logs for the cause.
- **View pruner logs**:

  ```bash
  docker compose logs -f pruner
  ```

- **Preview the next pass without changing anything** (exits non-zero if the backup destination isn't ready or a week can't be read):

  ```bash
  docker compose run --rm pruner --dry-run
  ```

- **Run a one-shot prune pass manually** (exits non-zero if any errors occurred). Running it next to the daemon is safe: archives can't be overwritten (`If-None-Match` on S3, `link()` locally), each instance deletes only up to its own last exported `_id`, and temp files younger than an hour are left alone.

  ```bash
  docker compose run --rm pruner --once
  ```

---

# R2 setup (one-time)

1. Create an R2 bucket **before** first use, placed close to whoever reads the telemetry locally (`sync` / DuckDB / dashboard). `S3TelemetrySink` does **not** create buckets.
2. Open the bucket's settings in the Cloudflare dashboard and copy its **S3 API** URL: `https://<account_id>.r2.cloudflarestorage.com/<bucket>`. Use this same base URL for all three tokens below.
3. Under **R2 → Manage API tokens**, create three API tokens, each scoped strictly to that bucket:

   - **(a) Server token (Object Read & Write)** → set as `TELEMETRY_STORAGE_URI` in the VM's `.env` (`prod` / `dev` upload segments and `HEAD` objects on `412` deduplication).
   - **(b) Dev read token (Object Read only)** → set as `TELEMETRY_READ_URI` in local `.env.telemetry` (used by `sync`, `query`, `sources`, and `dashboard`).
   - **(c) Backfill token (Object Read & Write)** → set as `TELEMETRY_WRITE_URI` in local `.env.telemetry`, or pass `--storage-uri "<uri>"` on the command line for one-time backfill (reusing token (a) for backfill is acceptable).

   For each token, copy the **Access Key ID** and **Secret Access Key** shown on creation — **not** the "Token value" (which is for Cloudflare's own API). The secret is shown only once. Insert `<Access Key ID>:<Secret Access Key>@` right after `https://` in the S3 API URL (`?region=auto` is optional; `region` defaults to `auto`):

```dotenv
https://<access_key_id>:<secret_access_key>@<account_id>.r2.cloudflarestorage.com/<bucket>[?region=auto]
```

R2 Access Key IDs and Secret Access Keys are normally hex, so usually nothing needs encoding. If a credential ever contains reserved URI characters (for example an S3-compatible provider with base64 keys), percent-encode them before inserting into the URI:

| Character | Encoded |
| --------- | ------- |
| `/`       | `%2F`   |
| `+`       | `%2B`   |
| `=`       | `%3D`   |
| `@`       | `%40`   |
| `:`       | `%3A`   |

> [!IMPORTANT]
> Never put dev credentials (`TELEMETRY_READ_URI` or `TELEMETRY_WRITE_URI`) in the repo-root `.env` file, which `./morcus.sh web` and `npm run tsnp` load. Keep them in `.env.telemetry` (gitignored and dockerignored).

---

# Telemetry v2 (Object Storage Spool) — Release N Rollout

When `TELEMETRY_STORAGE_URI` is set in `.env`, the web server (`prod` / `dev`) writes `ApiCalls` and `ServerHealth` JSONL segments to `/morcus/logs/telemetry-spool/<DB_SOURCE>/` (`$LOGS_DIR/telemetry-spool/<DB_SOURCE>/` on the host) and uploads gzipped segments hourly to S3/R2 (in parallel with `MONGODB_URI` while migrating).

## Enabling on an existing VM (Release N)

Because deployments manage their own `docker-compose.yaml`, `vm_setup.sh`, and `.env`, apply these manual steps once on the VM:

1. Create the spool directory owned by UID 1000. Note that `$LOGS_DIR` is defined in the VM's `.env`, not the shell—if it is unset in your shell, `install -d "$LOGS_DIR/telemetry-spool"` silently creates `/telemetry-spool` at `/` and the server fails with `EACCES: permission denied, mkdir '/morcus/logs/telemetry-spool'`:

   ```bash
   LOGS_DIR=$(readlink -f "$(grep -E '^LOGS_DIR=' .env | cut -d= -f2- | tr -d '"')")
   sudo install -d -o 1000 -g 1000 "$LOGS_DIR/telemetry-spool"
   ```

   Alternatively, copy the updated `src/devops/vm_setup.sh` to the VM and re-run it (the VM's existing `vm_setup.sh` is managed by hand and stale, like `docker-compose.yaml`).

2. Copy the updated `src/devops/docker-compose.yaml` to the VM (adds the `${LOGS_DIR}:/morcus/logs:rw` mount, `TELEMETRY_STORAGE_URI`, `TELEMETRY_SPOOL_MAX_MB`, and `stop_grace_period: 30s` to `prod` and `dev`).
3. Set `TELEMETRY_STORAGE_URI` in `.env` using token (a) from [R2 setup](#r2-setup-one-time).
4. Recreate the containers:

   ```bash
   docker compose up -d
   ```

> [!NOTE]
> S3TelemetrySink only initializes once at server startup. If it failed to initialize (for example because of permissions or a missing mount) and you fix the host directory, run `docker compose restart dev prod` so the server initializes the sink.

## Running without R2

- **`TELEMETRY_STORAGE_URI` unset (or blank)**: `S3TelemetrySink` is off. If `MONGODB_URI` is set, telemetry writes to Mongo only; if neither `MONGODB_URI` nor `TELEMETRY_STORAGE_URI` is set, telemetry is disabled and the server runs normally. (If `CONSOLE_TELEMETRY=yes`, telemetry logs to the console and both sinks are off.)
- **Set-but-broken bucket/token (`401`, `403`, or `404`)**: the HTTP server continues serving normally. Failures are logged with URI credentials redacted, and the uploader does **not** quarantine the segments—it retries at the maximum backoff delay (30 minutes ± 20% jitter). Closed hourly segments accumulate in `$LOGS_DIR/telemetry-spool/<DB_SOURCE>/` up to `TELEMETRY_SPOOL_MAX_MB` (default `1024` MiB per source). Once over cap, the oldest non-open `ApiCalls` segments (and any quarantined `ApiCalls` / unknown files) are evicted first while keeping at least `16 MiB` reserved for `ServerHealth` (older closed `ServerHealth` segments are evicted only after all evictable `ApiCalls` are gone).
- **How to notice whether uploads are healthy or broken**:
  - `docker compose logs dev | grep "TelemetryUploader"` (or `prod`) shows `[TelemetryUploader:<source>] Uploaded <key> (<rows> rows, <bytes> B)` lines hourly when uploads succeed, and retry errors when R2 is failing.
  - `./morcus.sh telemetry sources` prints a stale warning once the newest synced `ServerHealth` row in R2 is more than 2 hours old (or reports that a source has no `ServerHealth` rows yet).
  - The dashboard's **Telemetry health** tab turns `Last data received` yellow at `90 min–2h` and red above `2h` (or `never`), plots `Upload delay` against the `1h (expected)` / `2h (alert)` lines, and shows `Data lost in window` (`dropped_rows` / `corrupt_lines`) and `Upload retries in window`.

## Migrating history (one-time backfill)

As noted in [Backups](#backups-prune_backup_uri), once `morcus-pruner` deletes a week from MongoDB, the `.jsonl.gz` archives are its **only copy**:

- If `PRUNE_BACKUP_URI` was left blank, copy `$LOGS_DIR/archives` off the VM first (for example with `rsync` or `scp`).
- If `PRUNE_BACKUP_URI` points to an S3/R2 bucket, sync/download those archive files to a local directory first.

Preview the backfill with `--dry-run`, then run it for real (using `TELEMETRY_WRITE_URI` in `.env.telemetry` or `--storage-uri "<uri>"`):

```bash
./morcus.sh telemetry backfill --archives <dir> --mongo "<MONGODB_URI>" --dry-run
./morcus.sh telemetry backfill --archives <dir> --mongo "<MONGODB_URI>"
```

How overlap and re-runs work:

- **Deduplication & cutoff**: input documents from `--archives` and `--mongo` are deduplicated by `_id` per collection (`ApiCalls`, `ServerHealth`, `ClientEvents`), with missing/blank `source` written as `"unspecified"`. For each `(source, collection)`, backfill inspects the earliest sink-written `dt=` partition in R2 and skips any row with `timestamp >= minSinkTimestamp`, so live Release N dual-writes are never duplicated.
- **Safe re-runs vs `--force`**: outputs use deterministic content-addressed names (`backfill-<sha256_12>.jsonl.gz`), so re-running the exact same input skips identical objects. If a different `backfill-*` object already exists in a partition, backfill refuses unless `--force` is passed—and `--force` writes a second `backfill-*` object alongside it, which **duplicates rows** in that partition.
- **Sync afterward**: run `./morcus.sh telemetry sync` so the local mirror and Parquet cache pick up the backfilled history.

## Draining before deleting or replacing a VM

To flush all pending spool segments across every source before tearing down a VM:

```bash
docker compose stop prod dev
docker compose run --rm prod node build/telemetry_drain.js
```

`telemetry_drain.js` exits non-zero if any segment or quarantined file remains un-uploaded. Pass `--force` only after confirming `prod` and `dev` are stopped if you need to force-close an `open--*` segment with a fresh lease.

## Switching off Mongo (Release N+1)

1. Run a ~1–2 week dual-write window (`MONGODB_URI` + `TELEMETRY_STORAGE_URI` both set).
2. Compare daily `ApiCalls` and `ServerHealth` counts in MongoDB Atlas against R2 using `./morcus.sh telemetry query`.
3. Confirm the local spool is draining cleanly (or run `telemetry_drain.js` across active VMs and take a final pruner archive if needed).
4. Retire Mongo telemetry in code/config: remove `MongoLogger`, the `pruner` service (`src/devops/pruner/`, `docker-compose.yaml` service, `morcus-pruner` helper image & `build-helper-images` CI entry in `.github/workflows/ci-workflow.yaml`), and `MONGODB_URI` / `PRUNE_*` (`TELEMETRY_RETENTION_DAYS`, `TELEMETRY_MAX_MB`, `PRUNE_BACKUP_URI`, `PRUNE_ARCHIVE_PREFIX`) from `.env.template` and VM `.env` files.

## Local Telemetry CLI & Dashboard Checks

Local R2 mirroring, DuckDB SQL querying, and the marimo dashboard live under `./morcus.sh telemetry` (configured via `.env.telemetry`; see `src/devops/.env.telemetry.template`):

- `./morcus.sh telemetry sync [--source <id>]`: mirror `raw/` from R2 and rebuild changed Parquet partitions.
- `./morcus.sh telemetry sources`: list sources with row counts and stale `ServerHealth` warnings.
- `./morcus.sh telemetry query ["<SQL>"]`: run a one-shot DuckDB query against views (or omit SQL for an interactive shell).
- `./morcus.sh telemetry backfill --archives <dir> --mongo "<uri>" [--storage-uri <uri>] [--dry-run] [--force]`: backfill historical archives and MongoDB rows into R2.
- `./morcus.sh telemetry dashboard` / `edit`: launch or edit the marimo dashboard.
- `./morcus.sh telemetry check`: provision/verify `.cache/telemetry/venv` and run Pyright (`src/devops/telemetry/pyrightconfig.json`), `marimo check`, `telemetry_views_smoke.py`, and `telemetry_dashboard_smoke.py`.
