"""Pure-DuckDB query helpers for the Telemetry v2 marimo dashboard.

Kept free of marimo/pandas/altair imports so CI can run fixture smoke tests
against ``views.sql`` with only ``duckdb`` installed.
"""

from __future__ import annotations

from collections.abc import Collection, Sequence
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import sys
from typing import Any

import duckdb

FIVE_MIN_MS = 5 * 60 * 1000
HOUR_MS = 3_600 * 1000
DAY_MS = 24 * HOUR_MS
WEEK_MS = 7 * DAY_MS

BUCKET_MS: dict[str, int] = {
    "5min": FIVE_MIN_MS,
    "hour": HOUR_MS,
    "day": DAY_MS,
    "week": WEEK_MS,
}

TIME_PRESETS: dict[str, tuple[str, int]] = {
    "24h": ("Last 24h", 24 * HOUR_MS),
    "7d": ("Last 7d", 7 * DAY_MS),
    "30d": ("Last 30d", 30 * DAY_MS),
    "6mo": ("Last 6mo", 183 * DAY_MS),
    "custom": ("Custom range", 0),
}

VALID_BUCKETS: tuple[str, ...] = ("5min", "hour", "day", "week")
DEFAULT_LOW_COUNT_THRESHOLD = 20
MAX_TARGET_BUCKETS = 2000

# Matches STALE_HEALTH_THRESHOLD_MS (2h) in src/scripts/telemetry/manifest.ts.
# ServerHealth emits every ~15 min and uploads hourly, so latest row can be ~75 min old.
FRESH_HEALTH_THRESHOLD_MS = 90 * 60 * 1000
STALE_HEALTH_THRESHOLD_MS = 2 * HOUR_MS
UPLOAD_DELAY_OK_SEC = 75 * 60
UPLOAD_DELAY_WARN_SEC = 2 * 3600


def format_age_ms(age_ms: int | None) -> str:
    """Formats a millisecond age into a compact human string."""
    if age_ms is None:
        return "never"
    clamped = max(0, int(age_ms))
    if clamped < 60_000:
        return f"{clamped // 1000} sec ago"
    if clamped < HOUR_MS:
        return f"{clamped // 60_000} min ago"
    if clamped < 2 * DAY_MS:
        return f"{clamped / HOUR_MS:.1f}h ago"
    return f"{clamped / DAY_MS:.1f}d ago"


def format_delay_sec(delay_sec: int | None) -> str:
    """Formats an upload delay in seconds into minutes or hours."""
    if delay_sec is None:
        return "n/a"
    clamped = max(0, int(delay_sec))
    if clamped < 60:
        return f"{clamped}s"
    if clamped < 3600:
        return f"{clamped // 60} min"
    return f"{clamped / 3600.0:.1f}h"


def classify_last_received(age_ms: int | None) -> tuple[str, str]:
    """Classifies ``ServerHealth`` freshness (<90 min green, 90 min-2h yellow, >2h red)."""
    if age_ms is None:
        return "red", "never"
    text = format_age_ms(age_ms)
    if age_ms < FRESH_HEALTH_THRESHOLD_MS:
        return "green", text
    if age_ms <= STALE_HEALTH_THRESHOLD_MS:
        return "yellow", text
    return "red", text


def classify_upload_delay(
    delay_sec: int | None, is_stale: bool = False
) -> tuple[str, str]:
    """Classifies upload delay (<=75m green, <=2h yellow, >2h red; neutral if stale/missing)."""
    if is_stale:
        return "neutral", "unknown (no recent data)"
    if delay_sec is None:
        return "neutral", "n/a"
    text = format_delay_sec(delay_sec)
    if delay_sec <= UPLOAD_DELAY_OK_SEC:
        return "green", text
    if delay_sec <= UPLOAD_DELAY_WARN_SEC:
        return "yellow", text
    return "red", text


def classify_data_lost(lost_rows: int) -> str:
    """Classifies data loss count (0 green, >0 red)."""
    return "green" if lost_rows <= 0 else "red"


def validate_bucket(bucket: str) -> str:
    """Validates a DuckDB bucket name against an allowlist."""
    if bucket not in VALID_BUCKETS:
        raise ValueError(f"Unsupported bucket '{bucket}': expected {VALID_BUCKETS}")
    return bucket


def allowed_buckets(window_ms: int) -> tuple[str, ...]:
    """Returns allowed bucket sizes for ``window_ms``, bounded to <= ~2000 buckets."""
    effective_ms = max(window_ms, FIVE_MIN_MS)
    if effective_ms <= 2 * DAY_MS:
        candidates: tuple[str, ...] = ("5min", "hour")
    elif effective_ms <= 7 * DAY_MS:
        candidates = ("hour", "day")
    elif effective_ms <= 30 * DAY_MS:
        candidates = ("hour", "day", "week")
    else:
        candidates = ("day", "week")

    filtered = tuple(
        b
        for b in candidates
        if BUCKET_MS[b] <= effective_ms
        and (effective_ms // BUCKET_MS[b]) <= MAX_TARGET_BUCKETS
    )
    if filtered:
        return filtered
    # Fallback for ultra-long (>5.5y) or sub-5min custom ranges.
    return ("week",) if effective_ms > 30 * DAY_MS else ("5min",)


def auto_bucket(window_ms: int) -> str:
    """Returns the default bucket size for ``window_ms``."""
    allowed = allowed_buckets(window_ms)
    if window_ms <= 7 * DAY_MS:
        return "hour" if "hour" in allowed else allowed[-1]
    if window_ms <= 30 * DAY_MS:
        return "day" if "day" in allowed else allowed[-1]
    return "week" if "week" in allowed else allowed[-1]


def floor_to_bucket_utc(ts_ms: int, bucket: str) -> int:
    """Floors an epoch-ms timestamp to the start of its UTC ``bucket`` (weeks: Monday)."""
    b = validate_bucket(bucket)
    dt = datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc)
    if b == "5min":
        floored = dt.replace(minute=(dt.minute // 5) * 5, second=0, microsecond=0)
    elif b == "hour":
        floored = dt.replace(minute=0, second=0, microsecond=0)
    elif b == "day":
        floored = dt.replace(hour=0, minute=0, second=0, microsecond=0)
    else:
        floored = (dt - timedelta(days=dt.weekday())).replace(
            hour=0, minute=0, second=0, microsecond=0
        )
    return int(floored.timestamp() * 1000)


def resolve_window_bounds(
    preset: str,
    now_ms: int,
    custom_start_ms: int | None = None,
    custom_end_ms: int | None = None,
) -> tuple[int, int]:
    """Resolves raw ``(start_ms, end_ms)`` before bucket flooring."""
    if preset not in TIME_PRESETS:
        raise ValueError(f"Unknown time preset '{preset}'")
    if preset == "custom":
        end_ms = custom_end_ms if custom_end_ms is not None else now_ms
        raw_start_ms = (
            custom_start_ms if custom_start_ms is not None else end_ms - 7 * DAY_MS
        )
        if raw_start_ms > end_ms:
            raise ValueError("Custom start timestamp must not exceed end timestamp")
        return raw_start_ms, end_ms
    _, duration_ms = TIME_PRESETS[preset]
    return now_ms - duration_ms, now_ms


def resolve_window(
    preset: str,
    now_ms: int,
    custom_start_ms: int | None = None,
    custom_end_ms: int | None = None,
    requested_bucket: str = "auto",
) -> tuple[int, int, str]:
    """Resolves a window preset (or custom range) to floored ``(start_ms, end_ms, bucket)``."""
    raw_start_ms, end_ms = resolve_window_bounds(
        preset, now_ms, custom_start_ms=custom_start_ms, custom_end_ms=custom_end_ms
    )
    window_ms = max(0, end_ms - raw_start_ms)
    allowed = allowed_buckets(window_ms)
    if requested_bucket == "auto" or requested_bucket not in allowed:
        bucket = auto_bucket(window_ms)
    else:
        bucket = validate_bucket(requested_bucket)
    start_ms = floor_to_bucket_utc(raw_start_ms, bucket)
    return start_ms, end_ms, bucket


def _bucket_expr(bucket: str) -> str:
    b = validate_bucket(bucket)
    if b == "5min":
        return "time_bucket(INTERVAL '5 minutes', ts AT TIME ZONE 'UTC')"
    return f"date_trunc('{b}', ts AT TIME ZONE 'UTC')"


def _bucket_interval_sql(bucket: str) -> str:
    b = validate_bucket(bucket)
    return {
        "5min": "INTERVAL '5 minutes'",
        "hour": "INTERVAL '1 hour'",
        "day": "INTERVAL '1 day'",
        "week": "INTERVAL '7 days'",
    }[b]


def _current_bucket_naive_utc(end_ms: int, bucket: str) -> datetime:
    cur_ms = floor_to_bucket_utc(end_ms, bucket)
    return datetime.fromtimestamp(cur_ms / 1000.0, tz=timezone.utc).replace(tzinfo=None)


def _fetch_dicts(cur: duckdb.DuckDBPyConnection) -> list[dict[str, Any]]:
    cols = [desc[0] for desc in (cur.description or [])]
    return [dict(zip(cols, row)) for row in cur.fetchall()]


def _utc_date_bounds(start_ms: int, end_ms: int) -> tuple[str, str]:
    start_dt = datetime.fromtimestamp(start_ms / 1000.0, tz=timezone.utc).strftime(
        "%Y-%m-%d"
    )
    end_dt = datetime.fromtimestamp(end_ms / 1000.0, tz=timezone.utc).strftime(
        "%Y-%m-%d"
    )
    return start_dt, end_dt


def sort_sources(sources: Sequence[str]) -> list[str]:
    """Orders non-`dev-` sources ahead of `dev-` sources, alphabetically within each group."""
    return sorted(sources, key=lambda s: (s.startswith("dev-"), s))


def load_source_prefs(path: Path) -> set[str]:
    """Loads archived source names from a local JSON prefs file.

    Returns an empty set if the file is missing or malformed (logging a warning
    on read/parse errors other than missing file).
    """
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return set()
    except OSError as exc:
        print(
            f"[telemetry] Could not read source prefs at {path}: {exc}",
            file=sys.stderr,
        )
        return set()
    try:
        data = json.loads(raw)
    except ValueError as exc:
        print(
            f"[telemetry] Ignoring malformed source prefs at {path}: {exc}",
            file=sys.stderr,
        )
        return set()
    if not isinstance(data, dict) or not isinstance(data.get("archived"), list):
        print(
            f"[telemetry] Ignoring malformed source prefs at {path}: expected {{'archived': list}}.",
            file=sys.stderr,
        )
        return set()
    return {s for s in data["archived"] if isinstance(s, str) and s}


def save_source_prefs(path: Path, archived: Collection[str]) -> None:
    """Atomically writes archived source names to a local JSON prefs file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {"archived": sorted({s for s in archived if s})}
    tmp_path = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    try:
        tmp_path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp_path, path)
    except OSError:
        try:
            tmp_path.unlink()
        except OSError:
            pass
        raise


def merge_archived_prefs(
    saved: Collection[str],
    prev_widget: Collection[str],
    next_widget: Collection[str],
) -> tuple[set[str], bool]:
    """Applies only the widget's add/remove delta onto on-disk ``saved`` prefs.

    Prevents a plain selection toggle (where ``next_widget == prev_widget``)
    from overwriting concurrent archive edits made in another tab or CLI.
    Returns ``(merged_set, changed)``.
    """
    saved_set = set(saved)
    prev_set = set(prev_widget)
    next_set = set(next_widget)
    added = next_set - prev_set
    removed = prev_set - next_set
    if not added and not removed:
        return saved_set, False
    merged = (saved_set | added) - removed
    return merged, merged != saved_set


def snap_brush_range(
    raw_lo_ms: int,
    raw_hi_ms: int,
    bucket: str,
    window_start_ms: int,
    window_end_ms: int,
) -> tuple[int, int] | None:
    """Snaps a brushed ``[raw_lo_ms, raw_hi_ms]`` range to full UTC bucket bounds, clamped to the active window.

    Returns ``None`` if the snapped range does not overlap ``[window_start_ms, window_end_ms]``.
    """
    b = validate_bucket(bucket)
    lo_in, hi_in = (raw_lo_ms, raw_hi_ms) if raw_lo_ms <= raw_hi_ms else (raw_hi_ms, raw_lo_ms)
    snapped_lo = floor_to_bucket_utc(lo_in, b)
    snapped_hi = floor_to_bucket_utc(hi_in, b) + BUCKET_MS[b] - 1
    if snapped_hi < window_start_ms or snapped_lo > window_end_ms:
        return None
    clamped_lo = max(window_start_ms, snapped_lo)
    clamped_hi = min(window_end_ms, snapped_hi)
    return clamped_lo, clamped_hi


def build_source_dropdown_options(
    sources: Sequence[str],
    archived: Collection[str],
    include_archived: bool = False,
) -> tuple[dict[str, str], str]:
    """Builds `(label -> source)` dropdown options and the default label.

    Active sources come first in `sort_sources` order. Archived sources are
    appended with a `(archived)` suffix when `include_archived` is True or
    when all known sources are archived.
    """
    ordered = sort_sources(sources)
    if not ordered:
        return {"prod": "prod"}, "prod"
    archived_set = set(archived)
    active = [s for s in ordered if s not in archived_set]
    archived_list = [s for s in ordered if s in archived_set]

    options: dict[str, str] = {s: s for s in active}
    if include_archived or not active:
        for s in archived_list:
            options[f"{s} (archived)"] = s

    if "prod" in options:
        default_label = "prod"
    else:
        default_label = next(iter(options))
    return options, default_label


def partition_status_rows(
    rows: Sequence[dict[str, Any]],
    archived: Collection[str],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Splits pipeline status rows into `(active_rows, archived_rows)` in `sort_sources` order."""
    archived_set = set(archived)
    ordered = sorted(
        rows,
        key=lambda r: (str(r["source"]).startswith("dev-"), str(r["source"])),
    )
    active = [r for r in ordered if str(r["source"]) not in archived_set]
    archived_rows = [r for r in ordered if str(r["source"]) in archived_set]
    return active, archived_rows


def list_filter_options(con: duckdb.DuckDBPyConnection) -> dict[str, Any]:
    """Returns distinct sources, default source, route names, and timestamp bounds."""
    source_rows = con.execute(
        """
        SELECT DISTINCT source FROM (
            SELECT source FROM api_calls
            UNION
            SELECT source FROM server_health
        )
        WHERE source IS NOT NULL
        ORDER BY source
        """
    ).fetchall()
    sources = sort_sources([str(r[0]) for r in source_rows])
    default_source = (
        "prod" if "prod" in sources else (sources[0] if sources else "prod")
    )

    route_rows = con.execute(
        """
        SELECT DISTINCT name
        FROM api_calls
        WHERE name IS NOT NULL
        ORDER BY name
        """
    ).fetchall()
    routes = [str(r[0]) for r in route_rows]

    bounds = con.execute(
        """
        SELECT MIN(ts_ms), MAX(ts_ms)
        FROM (
            SELECT timestamp AS ts_ms FROM api_calls
            UNION ALL
            SELECT timestamp AS ts_ms FROM server_health
        )
        """
    ).fetchone()
    min_ts = int(bounds[0]) if bounds and bounds[0] is not None else None
    max_ts = int(bounds[1]) if bounds and bounds[1] is not None else None

    return {
        "sources": sources,
        "default_source": default_source,
        "routes": routes,
        "min_ts": min_ts,
        "max_ts": max_ts,
    }


def query_release_markers(
    con: duckdb.DuckDBPyConnection, source: str, start_ms: int, end_ms: int
) -> list[dict[str, Any]]:
    """Queries build-change release markers for ``source`` in ``[start_ms, end_ms]``."""
    start_dt, end_dt = _utc_date_bounds(start_ms, end_ms)
    cur = con.execute(
        """
        SELECT
            timestamp,
            ts AT TIME ZONE 'UTC' AS ts,
            build,
            prev_build,
            SUBSTRING(build, 1, 8) AS short_build
        FROM release_markers
        WHERE source = ?
          AND dt BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
          AND timestamp BETWEEN ? AND ?
        ORDER BY timestamp
        """,
        [source, start_dt, end_dt, start_ms, end_ms],
    )
    return _fetch_dicts(cur)


def query_restart_markers(
    con: duckdb.DuckDBPyConnection, source: str, start_ms: int, end_ms: int
) -> list[dict[str, Any]]:
    """Queries bootId-change restart markers for ``source`` in ``[start_ms, end_ms]``."""
    start_dt, end_dt = _utc_date_bounds(start_ms, end_ms)
    cur = con.execute(
        """
        SELECT
            timestamp,
            ts AT TIME ZONE 'UTC' AS ts,
            boot_id,
            prev_boot_id,
            build
        FROM restart_markers
        WHERE source = ?
          AND dt BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
          AND timestamp BETWEEN ? AND ?
        ORDER BY timestamp
        """,
        [source, start_dt, end_dt, start_ms, end_ms],
    )
    return _fetch_dicts(cur)


def query_resources(
    con: duckdb.DuckDBPyConnection,
    source: str,
    start_ms: int,
    end_ms: int,
    bucket: str,
) -> list[dict[str, Any]]:
    """Queries bucketed Node.js memory gauges (in MiB) from ``server_health``."""
    b_expr = _bucket_expr(bucket)
    b_interval = _bucket_interval_sql(bucket)
    cur_bucket = _current_bucket_naive_utc(end_ms, bucket)
    start_dt, end_dt = _utc_date_bounds(start_ms, end_ms)
    cur = con.execute(
        f"""
        WITH agg AS (
            SELECT
                {b_expr} AS bucket_ts,
                ROUND(AVG(rss), 2) AS rss_mib,
                ROUND(AVG(heap_used), 2) AS heap_used_mib,
                ROUND(AVG(heap_total), 2) AS heap_total_mib,
                ROUND(AVG(external), 2) AS external_mib,
                ROUND(AVG(array_buffers), 2) AS array_buffers_mib,
                COUNT(*) AS sample_count
            FROM server_health
            WHERE source = ?
              AND dt BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
              AND timestamp BETWEEN ? AND ?
            GROUP BY bucket_ts
        )
        SELECT
            bucket_ts,
            bucket_ts + {b_interval} AS bucket_end_ts,
            (bucket_ts >= ?) AS in_progress,
            rss_mib,
            heap_used_mib,
            heap_total_mib,
            external_mib,
            array_buffers_mib,
            sample_count
        FROM agg
        ORDER BY bucket_ts
        """,
        [source, start_dt, end_dt, start_ms, end_ms, cur_bucket],
    )
    return _fetch_dicts(cur)


def _route_filter_clause(routes: Sequence[str] | None) -> tuple[str, list[Any]]:
    if not routes:
        return "", []
    placeholders = ", ".join("?" for _ in routes)
    return f" AND name IN ({placeholders})", list(routes)


def query_latency(
    con: duckdb.DuckDBPyConnection,
    source: str,
    start_ms: int,
    end_ms: int,
    bucket: str,
    routes: Sequence[str] | None = None,
    min_count: int = DEFAULT_LOW_COUNT_THRESHOLD,
    include_aborted: bool = False,
) -> list[dict[str, Any]]:
    """Queries p50/p90/p99 ``latencyMs`` per route per bucket with low-count flag."""
    b_expr = _bucket_expr(bucket)
    b_interval = _bucket_interval_sql(bucket)
    cur_bucket = _current_bucket_naive_utc(end_ms, bucket)
    start_dt, end_dt = _utc_date_bounds(start_ms, end_ms)
    route_sql, route_params = _route_filter_clause(routes)
    aborted_sql = "" if include_aborted else "AND NOT aborted"
    cur = con.execute(
        f"""
        WITH agg AS (
            SELECT
                {b_expr} AS bucket_ts,
                name,
                COUNT(*) AS request_count,
                ROUND(QUANTILE_CONT(latency_ms, 0.50), 2) AS p50_ms,
                ROUND(QUANTILE_CONT(latency_ms, 0.90), 2) AS p90_ms,
                ROUND(QUANTILE_CONT(latency_ms, 0.99), 2) AS p99_ms,
                (COUNT(*) < ?) AS low_count
            FROM api_calls
            WHERE source = ?
              AND dt BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
              AND timestamp BETWEEN ? AND ?
              AND latency_ms IS NOT NULL
              {aborted_sql}
              {route_sql}
            GROUP BY bucket_ts, name
        )
        SELECT
            bucket_ts,
            bucket_ts + {b_interval} AS bucket_end_ts,
            (bucket_ts >= ?) AS in_progress,
            name,
            request_count,
            p50_ms,
            p90_ms,
            p99_ms,
            low_count
        FROM agg
        ORDER BY bucket_ts, name
        """,
        [
            min_count,
            source,
            start_dt,
            end_dt,
            start_ms,
            end_ms,
            *route_params,
            cur_bucket,
        ],
    )
    return _fetch_dicts(cur)


def query_traffic_by_route(
    con: duckdb.DuckDBPyConnection,
    source: str,
    start_ms: int,
    end_ms: int,
    bucket: str,
    routes: Sequence[str] | None = None,
) -> list[dict[str, Any]]:
    """Queries human request counts per route per bucket from ``api_calls``."""
    b_expr = _bucket_expr(bucket)
    b_interval = _bucket_interval_sql(bucket)
    cur_bucket = _current_bucket_naive_utc(end_ms, bucket)
    start_dt, end_dt = _utc_date_bounds(start_ms, end_ms)
    route_sql, route_params = _route_filter_clause(routes)
    cur = con.execute(
        f"""
        WITH agg AS (
            SELECT
                {b_expr} AS bucket_ts,
                name,
                COUNT(*) AS request_count
            FROM api_calls
            WHERE source = ?
              AND dt BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
              AND timestamp BETWEEN ? AND ?
              AND name IS NOT NULL
              {route_sql}
            GROUP BY bucket_ts, name
        )
        SELECT
            bucket_ts,
            bucket_ts + {b_interval} AS bucket_end_ts,
            (bucket_ts >= ?) AS in_progress,
            name,
            request_count
        FROM agg
        ORDER BY bucket_ts, name
        """,
        [source, start_dt, end_dt, start_ms, end_ms, *route_params, cur_bucket],
    )
    return _fetch_dicts(cur)


def query_traffic_people_vs_bots(
    con: duckdb.DuckDBPyConnection,
    source: str,
    start_ms: int,
    end_ms: int,
    bucket: str,
    min_count: int = DEFAULT_LOW_COUNT_THRESHOLD,
) -> list[dict[str, Any]]:
    """Queries non-overlapping human / light-bot / heavy-bot counts and shares."""
    b_expr = _bucket_expr(bucket)
    b_interval = _bucket_interval_sql(bucket)
    cur_bucket = _current_bucket_naive_utc(end_ms, bucket)
    start_dt, end_dt = _utc_date_bounds(start_ms, end_ms)
    cur = con.execute(
        f"""
        WITH agg AS (
            SELECT
                {b_expr} AS bucket_ts,
                CAST(SUM(COALESCE(human_requests, 0)) AS BIGINT) AS human_requests,
                CAST(SUM(COALESCE(bot_requests, 0)) AS BIGINT) AS bot_requests,
                CAST(SUM(COALESCE(bot_heavy_requests, 0)) AS BIGINT) AS bot_heavy_requests
            FROM server_health
            WHERE source = ?
              AND dt BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
              AND timestamp BETWEEN ? AND ?
            GROUP BY bucket_ts
        ),
        split AS (
            SELECT
                bucket_ts,
                human_requests,
                bot_requests,
                bot_heavy_requests,
                human_requests AS human,
                -- botHeavyRequests is a subset of botRequests; clamp defensively.
                GREATEST(0, bot_requests - bot_heavy_requests) AS bot_light,
                bot_heavy_requests AS bot_heavy
            FROM agg
        ),
        totals AS (
            SELECT
                bucket_ts,
                human_requests,
                bot_requests,
                bot_heavy_requests,
                human,
                bot_light,
                bot_heavy,
                (human + bot_light + bot_heavy) AS total_requests
            FROM split
        )
        SELECT
            bucket_ts,
            bucket_ts + {b_interval} AS bucket_end_ts,
            (bucket_ts >= ?) AS in_progress,
            human_requests,
            bot_requests,
            bot_heavy_requests,
            human,
            bot_light,
            bot_heavy,
            total_requests,
            CASE
                WHEN total_requests > 0 THEN CAST(human AS DOUBLE) / total_requests
                ELSE 0.0
            END AS human_share,
            CASE
                WHEN total_requests > 0 THEN CAST(bot_light AS DOUBLE) / total_requests
                ELSE 0.0
            END AS bot_light_share,
            CASE
                WHEN total_requests > 0 THEN CAST(bot_heavy AS DOUBLE) / total_requests
                ELSE 0.0
            END AS bot_heavy_share,
            (total_requests < ?) AS low_count
        FROM totals
        ORDER BY bucket_ts
        """,
        [source, start_dt, end_dt, start_ms, end_ms, cur_bucket, min_count],
    )
    return _fetch_dicts(cur)


def query_pipeline(
    con: duckdb.DuckDBPyConnection,
    source: str,
    start_ms: int,
    end_ms: int,
    bucket: str,
) -> dict[str, Any]:
    """Queries spool backlog, dropped/error counters, and latest freshness."""
    b_expr = _bucket_expr(bucket)
    b_interval = _bucket_interval_sql(bucket)
    cur_bucket = _current_bucket_naive_utc(end_ms, bucket)
    start_dt, end_dt = _utc_date_bounds(start_ms, end_ms)
    series_cur = con.execute(
        f"""
        WITH agg AS (
            SELECT
                {b_expr} AS bucket_ts,
                ROUND(MAX(COALESCE(spool_bytes, 0)) / 1048576.0, 3) AS max_spool_mib,
                CAST(MAX(COALESCE(spool_segments, 0)) AS BIGINT) AS max_spool_segments,
                CAST(MAX(COALESCE(oldest_pending_age_sec, 0)) AS BIGINT) AS max_oldest_pending_sec,
                CAST(SUM(COALESCE(upload_failures, 0)) AS BIGINT) AS upload_failures,
                CAST(SUM(COALESCE(dropped_rows, 0)) AS BIGINT) AS dropped_rows,
                CAST(SUM(COALESCE(corrupt_lines, 0)) AS BIGINT) AS corrupt_lines
            FROM server_health
            WHERE source = ?
              AND dt BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
              AND timestamp BETWEEN ? AND ?
            GROUP BY bucket_ts
        )
        SELECT
            bucket_ts,
            bucket_ts + {b_interval} AS bucket_end_ts,
            (bucket_ts >= ?) AS in_progress,
            max_spool_mib,
            max_spool_segments,
            max_oldest_pending_sec,
            ROUND(max_oldest_pending_sec / 60.0, 1) AS max_oldest_pending_min,
            upload_failures,
            dropped_rows,
            corrupt_lines
        FROM agg
        ORDER BY bucket_ts
        """,
        [source, start_dt, end_dt, start_ms, end_ms, cur_bucket],
    )
    series = _fetch_dicts(series_cur)

    freshness_row = con.execute(
        """
        SELECT
            (SELECT MAX(timestamp) FROM server_health WHERE source = ?) AS newest_health_ms,
            (SELECT MAX(timestamp) FROM api_calls WHERE source = ?) AS newest_api_ms,
            (SELECT COUNT(*) FROM server_health WHERE source = ?) AS health_rows,
            (SELECT COUNT(*) FROM api_calls WHERE source = ?) AS api_rows
        """,
        [source, source, source, source],
    ).fetchone()

    freshness = {
        "newest_health_ms": (
            int(freshness_row[0])
            if freshness_row and freshness_row[0] is not None
            else None
        ),
        "newest_api_ms": (
            int(freshness_row[1])
            if freshness_row and freshness_row[1] is not None
            else None
        ),
        "health_rows": int(freshness_row[2]) if freshness_row else 0,
        "api_rows": int(freshness_row[3]) if freshness_row else 0,
    }
    return {"series": series, "freshness": freshness}


def query_pipeline_status_rows(
    con: duckdb.DuckDBPyConnection,
    start_ms: int,
    end_ms: int,
    now_ms: int,
) -> list[dict[str, Any]]:
    """Queries per-source telemetry health status across all known sources."""
    start_dt, end_dt = _utc_date_bounds(start_ms, end_ms)
    rows = con.execute(
        """
        WITH all_sources AS (
            SELECT DISTINCT source FROM api_calls WHERE source IS NOT NULL
            UNION
            SELECT DISTINCT source FROM server_health WHERE source IS NOT NULL
        ),
        latest_health AS (
            SELECT
                source,
                timestamp AS newest_health_ms,
                oldest_pending_age_sec AS latest_delay_sec
            FROM (
                SELECT
                    source,
                    timestamp,
                    oldest_pending_age_sec,
                    ROW_NUMBER() OVER (PARTITION BY source ORDER BY timestamp DESC) AS rn
                FROM server_health
                WHERE source IS NOT NULL
            )
            WHERE rn = 1
        ),
        window_stats AS (
            SELECT
                source,
                CAST(SUM(COALESCE(dropped_rows, 0) + COALESCE(corrupt_lines, 0)) AS BIGINT) AS lost_rows,
                CAST(SUM(COALESCE(upload_failures, 0)) AS BIGINT) AS upload_retries
            FROM server_health
            WHERE source IS NOT NULL
              AND dt BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)
              AND timestamp BETWEEN ? AND ?
            GROUP BY source
        )
        SELECT
            s.source,
            lh.newest_health_ms,
            lh.latest_delay_sec,
            COALESCE(ws.lost_rows, 0) AS lost_rows,
            COALESCE(ws.upload_retries, 0) AS upload_retries
        FROM all_sources s
        LEFT JOIN latest_health lh ON lh.source = s.source
        LEFT JOIN window_stats ws ON ws.source = s.source
        ORDER BY s.source
        """,
        [start_dt, end_dt, start_ms, end_ms],
    ).fetchall()

    out: list[dict[str, Any]] = []
    for source, newest_health_ms, latest_delay_sec, lost_rows, upload_retries in rows:
        age_ms = (
            max(0, int(now_ms) - int(newest_health_ms))
            if newest_health_ms is not None
            else None
        )
        delay_sec = int(latest_delay_sec) if latest_delay_sec is not None else None
        lost = int(lost_rows or 0)
        retries = int(upload_retries or 0)
        recv_status, recv_text = classify_last_received(age_ms)
        delay_status, delay_text = classify_upload_delay(
            delay_sec, is_stale=(recv_status == "red")
        )
        lost_status = classify_data_lost(lost)
        out.append(
            {
                "source": str(source),
                "newest_health_ms": (
                    int(newest_health_ms) if newest_health_ms is not None else None
                ),
                "age_ms": age_ms,
                "last_received_status": recv_status,
                "last_received_text": recv_text,
                "latest_delay_sec": delay_sec,
                "upload_delay_status": delay_status,
                "upload_delay_text": delay_text,
                "lost_rows": lost,
                "data_lost_status": lost_status,
                "upload_retries": retries,
            }
        )
    return out


VALID_STATUS_FILTERS: tuple[str, ...] = (
    "all",
    "5xx",
    "4xx",
    "errors",
    "aborted",
    "2xx",
)
VALID_SAMPLE_SORTS: tuple[str, ...] = (
    "latency_desc",
    "recent",
    "output_desc",
)


def _build_inspector_where(
    sources: Sequence[str],
    start_ms: int,
    end_ms: int,
    *,
    routes: Sequence[str] | None = None,
    status_filter: str = "all",
    min_latency_ms: float | None = None,
    search_text: str | None = None,
) -> tuple[str, list[Any]]:
    """Builds a parameterized WHERE clause for Inspector queries over ``api_calls``."""
    if not sources:
        return "1 = 0", []
    if status_filter not in VALID_STATUS_FILTERS:
        raise ValueError(
            f"Unsupported status_filter '{status_filter}': expected {VALID_STATUS_FILTERS}"
        )

    start_dt, end_dt = _utc_date_bounds(start_ms, end_ms)
    src_placeholders = ", ".join(["?"] * len(sources))
    clauses = [
        f"source IN ({src_placeholders})",
        "dt BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)",
        "timestamp BETWEEN ? AND ?",
    ]
    params: list[Any] = [*sources, start_dt, end_dt, start_ms, end_ms]

    if routes:
        r_placeholders = ", ".join(["?"] * len(routes))
        clauses.append(f"name IN ({r_placeholders})")
        params.extend(routes)

    if status_filter == "5xx":
        clauses.append("status >= 500 AND status < 600")
    elif status_filter == "4xx":
        clauses.append("status >= 400 AND status < 500")
    elif status_filter == "errors":
        clauses.append("status >= 400")
    elif status_filter == "aborted":
        clauses.append("aborted = true")
    elif status_filter == "2xx":
        clauses.append("status >= 200 AND status < 300")

    if min_latency_ms is not None and min_latency_ms > 0:
        clauses.append("latency_ms >= ?")
        params.append(float(min_latency_ms))

    cleaned_search = (search_text or "").strip()
    if cleaned_search:
        escaped = (
            cleaned_search.replace("\\", "\\\\")
            .replace("%", "\\%")
            .replace("_", "\\_")
        )
        like_pat = f"%{escaped}%"
        clauses.append(
            "(COALESCE(CAST(params AS VARCHAR), '') ILIKE ? ESCAPE '\\' "
            "OR COALESCE(user_agent, '') ILIKE ? ESCAPE '\\')"
        )
        params.extend([like_pat, like_pat])

    return " AND ".join(clauses), params


def query_inspector_summary(
    con: duckdb.DuckDBPyConnection,
    sources: Sequence[str],
    start_ms: int,
    end_ms: int,
    *,
    routes: Sequence[str] | None = None,
    status_filter: str = "all",
    min_latency_ms: float | None = None,
    search_text: str | None = None,
) -> dict[str, Any]:
    """Returns summary latency, error, abort, and phase timing stats for the filtered slice."""
    where_sql, params = _build_inspector_where(
        sources,
        start_ms,
        end_ms,
        routes=routes,
        status_filter=status_filter,
        min_latency_ms=min_latency_ms,
        search_text=search_text,
    )
    row = con.execute(
        f"""
        SELECT
            COUNT(*)::BIGINT AS total_requests,
            ROUND(QUANTILE_CONT(latency_ms, 0.50) FILTER (WHERE latency_ms IS NOT NULL), 1) AS p50_ms,
            ROUND(QUANTILE_CONT(latency_ms, 0.95) FILTER (WHERE latency_ms IS NOT NULL), 1) AS p95_ms,
            ROUND(QUANTILE_CONT(latency_ms, 0.99) FILTER (WHERE latency_ms IS NOT NULL), 1) AS p99_ms,
            COUNT(*) FILTER (WHERE status >= 400 AND status < 500)::BIGINT AS err_4xx,
            COUNT(*) FILTER (WHERE status >= 500 AND status < 600)::BIGINT AS err_5xx,
            COUNT(*) FILTER (WHERE aborted)::BIGINT AS aborted_count,
            ROUND(AVG(lookup_complete_ms), 1) AS avg_lookup_ms,
            ROUND(AVG(ssr_ms), 1) AS avg_ssr_ms,
            ROUND(AVG(flush_ms), 1) AS avg_flush_ms
        FROM api_calls
        WHERE {where_sql}
        """,
        params,
    ).fetchone()
    if not row:
        return {
            "total_requests": 0,
            "p50_ms": None,
            "p95_ms": None,
            "p99_ms": None,
            "err_4xx": 0,
            "err_5xx": 0,
            "aborted_count": 0,
            "avg_lookup_ms": None,
            "avg_ssr_ms": None,
            "avg_flush_ms": None,
        }
    return {
        "total_requests": int(row[0] or 0),
        "p50_ms": float(row[1]) if row[1] is not None else None,
        "p95_ms": float(row[2]) if row[2] is not None else None,
        "p99_ms": float(row[3]) if row[3] is not None else None,
        "err_4xx": int(row[4] or 0),
        "err_5xx": int(row[5] or 0),
        "aborted_count": int(row[6] or 0),
        "avg_lookup_ms": float(row[7]) if row[7] is not None else None,
        "avg_ssr_ms": float(row[8]) if row[8] is not None else None,
        "avg_flush_ms": float(row[9]) if row[9] is not None else None,
    }


def query_inspector_breakdowns(
    con: duckdb.DuckDBPyConnection,
    sources: Sequence[str],
    start_ms: int,
    end_ms: int,
    *,
    routes: Sequence[str] | None = None,
    status_filter: str = "all",
    min_latency_ms: float | None = None,
    search_text: str | None = None,
    limit: int = 15,
) -> dict[str, list[dict[str, Any]]]:
    """Returns top-N grouped breakdowns by user agent, route+params, and signals/build."""
    where_sql, params = _build_inspector_where(
        sources,
        start_ms,
        end_ms,
        routes=routes,
        status_filter=status_filter,
        min_latency_ms=min_latency_ms,
        search_text=search_text,
    )

    by_ua = _fetch_dicts(
        con.execute(
            f"""
            WITH filtered AS (
                SELECT * FROM api_calls WHERE {where_sql}
            ),
            total AS (SELECT COUNT(*)::DOUBLE AS n FROM filtered)
            SELECT
                COALESCE(NULLIF(user_agent, ''), '(empty)') AS user_agent,
                COUNT(*)::BIGINT AS requests,
                ROUND(100.0 * COUNT(*) / NULLIF((SELECT n FROM total), 0), 1) AS share_pct,
                ROUND(QUANTILE_CONT(latency_ms, 0.95) FILTER (WHERE latency_ms IS NOT NULL), 1) AS p95_ms,
                COUNT(*) FILTER (WHERE status >= 500 AND status < 600)::BIGINT AS err_5xx,
                ROUND(
                    100.0 * COUNT(*) FILTER (WHERE fetch_mode IS NULL AND fetch_site IS NULL)
                    / NULLIF(COUNT(*), 0),
                    0
                ) AS no_sec_fetch_pct
            FROM filtered
            GROUP BY 1
            ORDER BY requests DESC
            LIMIT ?
            """,
            [*params, limit],
        )
    )

    by_params = _fetch_dicts(
        con.execute(
            f"""
            WITH filtered AS (
                SELECT * FROM api_calls WHERE {where_sql}
            ),
            total AS (SELECT COUNT(*)::DOUBLE AS n FROM filtered)
            SELECT
                COALESCE(name, '(unknown)') AS route,
                COALESCE(NULLIF(CAST(params AS VARCHAR), ''), '(none)') AS params,
                COUNT(*)::BIGINT AS requests,
                ROUND(100.0 * COUNT(*) / NULLIF((SELECT n FROM total), 0), 1) AS share_pct,
                ROUND(QUANTILE_CONT(latency_ms, 0.95) FILTER (WHERE latency_ms IS NOT NULL), 1) AS p95_ms,
                ROUND(AVG(output_length) / 1024.0, 1) AS avg_output_kb,
                COUNT(*) FILTER (WHERE status >= 500 AND status < 600)::BIGINT AS err_5xx
            FROM filtered
            GROUP BY 1, 2
            ORDER BY requests DESC
            LIMIT ?
            """,
            [*params, limit],
        )
    )

    by_signals = _fetch_dicts(
        con.execute(
            f"""
            WITH filtered AS (
                SELECT * FROM api_calls WHERE {where_sql}
            ),
            total AS (SELECT COUNT(*)::DOUBLE AS n FROM filtered)
            SELECT
                status,
                aborted,
                COALESCE(ui, '(none)') AS ui,
                COALESCE(fetch_mode, '(none)') AS fetch_mode,
                COALESCE(fetch_site, '(none)') AS fetch_site,
                COALESCE(SUBSTRING(build, 1, 8), '(none)') AS short_build,
                COUNT(*)::BIGINT AS requests,
                ROUND(100.0 * COUNT(*) / NULLIF((SELECT n FROM total), 0), 1) AS share_pct,
                ROUND(QUANTILE_CONT(latency_ms, 0.95) FILTER (WHERE latency_ms IS NOT NULL), 1) AS p95_ms
            FROM filtered
            GROUP BY 1, 2, 3, 4, 5, 6
            ORDER BY requests DESC
            LIMIT ?
            """,
            [*params, limit],
        )
    )

    return {
        "by_user_agent": by_ua,
        "by_params": by_params,
        "by_signals": by_signals,
    }


def query_inspector_samples(
    con: duckdb.DuckDBPyConnection,
    sources: Sequence[str],
    start_ms: int,
    end_ms: int,
    *,
    routes: Sequence[str] | None = None,
    status_filter: str = "all",
    min_latency_ms: float | None = None,
    search_text: str | None = None,
    sort_by: str = "latency_desc",
    limit: int = 100,
) -> list[dict[str, Any]]:
    """Returns individual ``api_calls`` sample rows with phase timings and request details."""
    if sort_by not in VALID_SAMPLE_SORTS:
        raise ValueError(
            f"Unsupported sort_by '{sort_by}': expected {VALID_SAMPLE_SORTS}"
        )
    where_sql, params = _build_inspector_where(
        sources,
        start_ms,
        end_ms,
        routes=routes,
        status_filter=status_filter,
        min_latency_ms=min_latency_ms,
        search_text=search_text,
    )
    order_sql = {
        "latency_desc": "latency_ms DESC NULLS LAST, timestamp DESC",
        "recent": "timestamp DESC",
        "output_desc": "output_length DESC NULLS LAST, timestamp DESC",
    }[sort_by]

    rows = _fetch_dicts(
        con.execute(
            f"""
            SELECT
                ts AT TIME ZONE 'UTC' AS ts_utc,
                source,
                COALESCE(SUBSTRING(build, 1, 8), '') AS build,
                name AS route,
                status,
                aborted,
                ROUND(latency_ms, 1) AS latency_ms,
                ROUND(lookup_complete_ms, 1) AS lookup_ms,
                ROUND(ssr_ms, 1) AS ssr_ms,
                ROUND(flush_ms, 1) AS flush_ms,
                input_length,
                output_length,
                COALESCE(fetch_mode, '') AS fetch_mode,
                COALESCE(fetch_site, '') AS fetch_site,
                COALESCE(ui, '') AS ui,
                COALESCE(CAST(params AS VARCHAR), '') AS params,
                COALESCE(user_agent, '') AS user_agent
            FROM api_calls
            WHERE {where_sql}
            ORDER BY {order_sql}
            LIMIT ?
            """,
            [*params, limit],
        )
    )
    for r in rows:
        ts_val = r.pop("ts_utc", None)
        r["time_utc"] = (
            ts_val.strftime("%b %d %H:%M:%S")
            if isinstance(ts_val, datetime)
            else ""
        )
    return rows
