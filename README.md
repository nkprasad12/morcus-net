# morcus.net

Source code for [morcus.net](https://www.morcus.net), a collection of digital tools for Latin.

[![Coverage](https://codecov.io/gh/nkprasad12/morcus-net/branch/main/graph/badge.svg?token=G65VJM8B56)](https://codecov.io/gh/nkprasad12/morcus-net)
[![License: GPL v3](https://img.shields.io/badge/License-GPL_v3-blue.svg)](https://www.gnu.org/licenses/gpl-3.0)

---

## First Time Setup

morcus.net development is currently done only on Linux machines.
Before you get started, install `git`.

### Typescript and Rust Code (Client, Server, Workers)

To start, download and run the setup script. This will clone this (the `morcus-net`) repository, and several
repositories with raw data that is processed and served by the web server (checked out at the commits pinned in [`upstream_sources.lock.json`](upstream_sources.lock.json); see [below](#raw-data-repositories)). It will also prompt you to install Rust and Node, if you do not already have these on your machine.

```
curl https://raw.githubusercontent.com/nkprasad12/morcus-net/dev/set_up_or_update.sh | bash
```

In the future, you can run `./morcus.sh web` from `morcus-net` to build the client and start the server.
Common arguments for this script (run `./morcus.sh --help` for full options):

| Flag               | Explanation                                                                                                                                                                                    |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--build_ls`       | This processes Lewis and Short for use by the server. This needs to be run the first time and whenever you modify the Lewis and Short raw XML file. This is slow.                              |
| `--build_sh`       | This processes Smith and Hall for use by the server. This needs to be run the first time and whenever you modify the Smith and Hall raw text file or any of the processing code. This is slow. |
| `--transpile_only` | Skips `typescript` type checking. This is _faster_.                                                                                                                                            |

### Raw data repositories

The dictionaries and library are built from separate data repositories (`lexica`, `smithandhall`, `canonical-latinlit`, ...), cloned next to `morcus-net`. [`upstream_sources.lock.json`](upstream_sources.lock.json) pins each one to a commit. Production builds use exactly those commits. Local builds use whatever is checked out, and warn when that differs from the pins.

- **After pulling `morcus-net`**, run `./morcus.sh upstream sync` to move your data clones to any updated pins. It never touches clones with local work: your own branches, uncommitted changes, or unpushed commits.
- **To check your clones**, run `./morcus.sh upstream status`.
- **To fix data**, branch from the pin in the data repository, commit, push, then run `./morcus.sh upstream pin <source>@<branch>` and commit the updated lock file.

See [`src/scripts/upstream/README.md`](src/scripts/upstream/README.md) for the full workflow, including fixes waiting on upstream review.

### Python Code (ML)

From the `morcus-net` root directory, set up a `Python` virtual environment and install `Python` dependencies.

1. `python3.12 -m venv venv`
2. `source venv/bin/activate && python3.12 -m pip install -r requirements.txt`
3. Run `npm run setup-alatius` to set up the macronizer for local use.
4. To run NLP models, you may also need to install `stanza` and `cltk` from `pip`.

---

## Contribution Guidelines

1. File an issue (or accept an existing one) for tracking purposes
2. Make sure to write unit tests verifying your change, if applicable
3. Run `npm run pre-commit` to run all formatting checks, tests, and builds.
4. Send a Pull Request to merge to `dev`

---

## License Details

Work in this repository is provided under the terms of the `LICENSE` file in the root directory. Work in the `texts` and `libs` directories are provided under their original licenses.

---

## VS Code

### Setting up formatting

After initial setup, run `npm install` to ensure you have the latest prettier config. Then, install the
[Prettier VS Code plugin](https://marketplace.visualstudio.com/items?itemName=esbenp.prettier-vscode) by
by pressing Ctrl+P and entering `ext install esbenp.prettier-vscode`.
The project settings are already configured to use `prettier` as the default formatting for Typescript and Javascript, and `black`
as the default formatter for Python. This will also turn on format on save.

### Integrating Jest

After initial setup, install the [Jest Runner VS Code plugin](https://marketplace.visualstudio.com/items?itemName=firsttris.vscode-jest-runner) by pressing Ctrl+P and entering `ext install firsttris.vscode-jest-runner`.
This will allow you to run and debug unit tests from within the VS Code UI when browsing a test file.

### ESLint Plugin

Install the [ESLint plugin](https://marketplace.visualstudio.com/items?itemName=dbaeumer.vscode-eslint). This will add
warnings within VSCode for any ESLint errors in the code.

---

## Deployment

### Docker Images

Docker images are generated for each push. These can be downloaded from the registry at ghcr.io/nkprasad12/morcus. There are four tags of note:

1. `main-latest` is the most up-to-date image of the `main` branch.
2. `main-previous` is a backup of the previous `main-latest`.
3. `dev-latest` is the most up-to-date image of the `dev` branch.
4. `dev-previous` is a backup of the previous `dev-latest`.

Please contact Morcus if you are interested in images built for `arm64`.

Note that the `latest` tag is not used.

### Self-hosted Setup

This guide assumes you are using a Linux machine with the following prerequisites:

1. The Docker CLI and Git (≥ 2.27) have been installed.
2. Your SSL certificate and private key files are on the machine.

Run the following command in your deployment directory (e.g. `~/morcus`) and follow the resulting directions to:

1. Clone a sparse checkout of `src/devops` into `./repo/` (tracking `main`) and symlink `docker-compose.yaml`, `vm_setup.sh`, and `vm_update.sh` into the deployment directory.
2. Copy `.env.template` to `.env` for local configuration.
3. Start containers for a prod Morcus instance, a dev Morcus instance, a reverse proxy, and a job that updates all containers.
4. (Optionally) add a cron job to restart all containers on reboot.

```bash
git clone --filter=blob:none --no-checkout --branch main https://github.com/nkprasad12/morcus-net.git repo && \
git -C repo sparse-checkout set --cone src/devops && \
git -C repo checkout && \
ln -sf repo/src/devops/docker-compose.yaml docker-compose.yaml && \
ln -sf repo/src/devops/vm_setup.sh vm_setup.sh && \
ln -sf repo/src/devops/vm_update.sh vm_update.sh && \
([ -e .env ] || cp repo/src/devops/.env.template .env) && \
echo -e "\n\nSetup files ready. Open '.env' and follow the instructions, then run './vm_setup.sh'."
```

To pull future compose/script updates without overwriting local edits, run `./vm_update.sh`. For local Compose customizations, use a `docker-compose.override.yaml` file rather than editing the symlinked `docker-compose.yaml`.

By default, the `main-latest` tag will be used for the production instance. For ARM-based systems, you should specify `PROD_TAG=main-latest-arm` in the `.env` file to use the ARM image.

Please contact Morcus if you are interested in images built for `arm64`. These builds are currently not made, but can be
added easily.

To switch an existing machine from `containrrr/watchtower` to `morcus-watchtower` (once `morcus-watchtower:latest` exists, i.e. after the first `main` release that includes it): update its `docker-compose.yaml`, then run `docker compose pull watchtower && docker compose up -d watchtower`.

#### Local testing

If you don't have an SSL certificate and key, you can generate one for local testing with the following:

```
openssl req -x509 -newkey rsa:4096 -keyout key.pem -out cert.pem -sha256 -days 3650 -nodes -subj "/CN=your.domain"
```

By default, the reverse proxy will only proxy traffic coming from the hosts specified by `PROD_HOST_NAMES` and `DEV_HOST_NAMES` (as specified in the `.env` file - see instructions there for more details) and will error on all other requests. For local testing, you can map these hosts to the loopback address in your hosts file (generally `/etc/hosts` on a Unix-like OS). For example:

in your `.env` file:

```
PROD_HOST_NAMES=foo.morcus.net
```

in your hosts file:

```
127.0.0.1 foo.morcus.net
```

#### Helper Images

The helper images that run alongside the server (listed in `src/scripts/helper_images/images.ts`) are built (`linux/amd64`) and smoke-tested automatically in CI (`build-helper-images` in `.github/workflows/ci-workflow.yaml`).

- **Tags**: each image is tagged `:tree-<hash>`, a hash of exactly the files in its Docker build context plus the shared `docker build` step (`src/scripts/helper_images/build.ts`). Editing anything else (smoke tests, docs, tests next to the image, other images) doesn't change the tag, so CI skips the build and nothing is redeployed.
- **Explicit changes**: each image's context files and tag are checked in to `src/scripts/helper_images/expected_tags.ts`. If an image's context changes, CI and the unit tests fail and print the new values; updating that file is the explicit decision to change (and redeploy) the image.
- **Testing**: a `:tested-<hash>` tag records that the image passed its current smoke test. If only a smoke test changes, CI re-tests the existing image instead of rebuilding it.
- **Promotion**: when `main` is updated, `.github/workflows/promote-image.yaml` points `:latest` at each image's tree tag (backing up the old `:latest` to `:previous`), but only once its `:tested-` tag exists. Watchtower then redeploys images whose `:latest` changed. Pushes to `dev` run `promote --dry-run`, which reports which images the next `main` release would redeploy.
- **Upgrading Watchtower**: `morcus-watchtower` is upstream's published image, pinned by digest in `src/devops/watchtower/Dockerfile`; the steps to upgrade it are in that file.

#### New VM Checklist

A list of things that may be good to do when setting up a new VM.

1. (On a machine with SSH keys generated) `ssh-copy-id` to copy the credentials
2. Disable password login via SSH:
   a. Set `UsePAM no` and `PasswordAuthentication no` in `/etc/ssh/sshd_config`.
3. Set up a firewall to block unused ports. For `ufw`
   a. `sudo apt update && sudo apt install ufw`
   b. `sudo ufw enable` (turns it on)
   c. `sudo ufw default deny incoming`
   d. `sudo ufw default allow outgoing`
   e. `sudo ufw allow 22/tcp && sudo ufw allow 443/tcp`
   f. `sudo ufw status verbose` to double check

### Play Store

There is a Play Store app at https://play.google.com/store/apps/details?id=net.morcus.pwa. This is packaged using PWA builder - see instructions at https://docs.pwabuilder.com/#/builder/android?id=update-existing-pwa to update.

- Current version: `1.0.1`
- Current version code: `10`
- Signing key information is in a file called `signing-key-info.txt`

## Code Guide

### Overview

Morcus Latin Tools is a web application (it is also available in the Play Store, but this is just a packaged PWA). There are four high level components to the code:

1. A _client_ (UI V2, `src/web/ui/`), developed in `Typescript`. The server renders every page as plain HTML, and small framework-free custom elements enhance it in the browser. See [`src/web/ui/README.md`](src/web/ui/README.md).
2. A _backend_, which is also developed in `Typescript`. This is a `Node.js` based `HTTP` server that uses `Express`.
3. _preprocessing_ code, which is also developed in `Typescript`. This is responsible for transforming raw files (often XML or plain text files, from the [raw data repositories](#raw-data-repositories)) into structured data that can be served by the backend.
4. _NLP_ code, which is developed in `Python`. This is currently used for the macronizer.

TODO: add subsections for all of these, and explain the build step.

## Misc

### Running the Morceus analyzer

To run the analyzer on the given word (e.g. `habes`), use:

```
npm run ts-node src/morceus/cli.ts analyzeWord habes
```

(if you have `bun` installed, you can replace `npm run ts-node` with `bun run`, which is much faster)

### Analyzing the library for unknown words

To run the analyzer and determine unknown words for the current library, run

```
DEBUG_OUT=./ ./morcus.sh build --build_latin_library
```

This will create files in the specified directory called `<name of work>.debug.txt` which contains lists of words that were
not known to the analyzer.

You can update the list `ALL_WORKS` in `src/common/process_library.ts` to add or remove a work. Currently only DBG and Phaedrus run by
default as they are checked in to the repo as test data, but Amores, Germania, and Satires are also known to work.

### Expanding all Morceus tables

```
npm run ts-node src/morceus/cli.ts buildTables
```

## Python Sadness

### Updating packages

This may be required when updating Python versions.

1. `sed -i 's/==/>=/g' requirements.txt` (don't pin to exact versions so the upgrade can work)
2. `venv/bin/pip install -r requirements.txt --upgrade`
3. `venv/bin/pip freeze > requirements.txt`

## Manual Maintenance Tasks

The following should be done at regular intervals:

- Update the `fast-forward` token on `GitHub`: required for pushing to `main`. Due _before_ `2027/12/01`.
  - Go to account settings, and rotate the token.
  - Copy the rotated value into `morcus-net` settings (under `Secrets` currently).
- Update the token used on the server for writing to `GitHub` issues. Due _before_ `2027/12/01`.
  - Go to account settings, and rotate the token.
  - Update the value of `GITHUB_TOKEN` in the `.env` file on the VM.
  - Restart the server (`docker compose down ; docker compose up -d`).
- Update the VM OS (currently: `Debian 12`). Due _before_ it goes EOL in `2028/06`.
  - Standard instructions. Since we have a backup machine now, we can route traffic to the backup
    machine while this is in progress.
- Update the `Python` version (currently: `3.12`). Due _before_ it goes EOL in `2028/10`.
  - Search for `3.12` and replace with the latest version everywhere. Currently this just means in the CI workflow, documentations, and in one script.
  - Update the `requirements.txt` (see [above](#updating-packages)).
- Update the Docker image OS version (current: `debian-trixie`). Due _before_ it goes EOL in `2030/06`
  - Check the `Dockerfile`
  - Update the version.
- Update the `node` version (currently: `26`). Due _before_ it goes EOL in `2029/04`.
  - Move to the newest Active LTS major. Dependabot bumps the base images, but check that the new major is Active LTS before merging.
  - Update `.nvmrc` (CI and `set_up_or_update.sh` read it) and the digest-pinned `node` base in `Dockerfile`.
  - `src/scripts/helper_images/images.test.ts` checks that these agree and prints what to change.
- Update the `nginx` version (currently: `1.30.x`, nginx Stable). Due _before_ it goes EOL in `2027/04`ish, when `1.32` (the next Stable) is out.
  - Update the `nginx` version in `src/devops/reverse_proxy/Dockerfile`, and the `morcus-proxy` tag in `src/scripts/helper_images/expected_tags.ts`. CI builds and promotes `morcus-proxy` automatically.
  - Dependabot opens a semiannual PR for this, grouped with the other Docker base images. It doesn't know that odd minor versions are nginx Mainline, so `.github/dependabot.yml` ignores them (add the next one when a new Stable branches), and `images.test.ts` fails on an odd minor.

### Following a reboot

1. Check the firewall is up: `sudo ufw status verbose`
2. Check the services are up (`docker ps`)
