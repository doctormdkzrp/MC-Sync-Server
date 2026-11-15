# MC Sync Server

English | [简体中文](README.md)

[![License](https://img.shields.io/badge/license-GPL--3.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D%2020-informational.svg)](https://nodejs.org/)

Syncs modpack files between a Minecraft server and clients.

One authoritative copy lives on the server. Clients align before the game starts and upload their own data on exit.
A web console covers mod uploads, config edits, pushes to the instance, and restarts.

> [!IMPORTANT]
> The code in this repository was written by AI.
> Requirements, design review, and real-machine verification were done by humans. Review the code before deploying it.

## How synchronisation works

Every directory picks one of three tiers.

| Tier | Edited by | Stored at | Client behaviour |
| --- | --- | --- | --- |
| `authoritative` | Console or operator | Repository root, e.g. `mods/` | Downloads only |
| `union` | Clients | `profiles/<profile>/<dir>/` | Downloads and merges into its own copy |
| `line-union` | Clients | `profiles/<profile>/<file>.key.txt` | Single file merged per key line |

`line-union` covers files where each player changes different entries that still must merge, such as key bindings and HUD layouts.
Merging works per key, resolved through `linePrefix` and `keyStyle`.

Clients upload only the `union` tier.
An upload to an `authoritative` directory is rejected with reason `not-union-tier`.
This is a design boundary, not a failure.

`perAccount` stores one copy per account. When disabled, every account shares the copy at the repository root.

## Repository layout

| Path | Responsibility | Stack |
| --- | --- | --- |
| [`packages/server`](packages/server) | Serves manifests and files, receives uploads; console API and static pages | Node.js + TypeScript + Fastify |
| [`packages/web`](packages/web) | Console frontend, built assets served by the server | Vue 3 + Vite + Element Plus |
| [`packages/agent`](packages/agent) | Client `-javaagent`: align before launch, upload on exit | Java 17 |
| [`packages/agent-bootstrap`](packages/agent-bootstrap) | Launcher agent: fetches a newer agent, falls back to the local copy offline | Java 17 |
| [`deploy`](deploy) | Image, compose file, systemd unit, config sample | — |

The sync API and the console run in one process, so the service address is the console address.

## Console

The default port is `38080`. Open `http://<host>:38080/` in a browser.

| Page | Purpose |
| --- | --- |
| Overview | Version, mod and config counts, repository size, recycle bin size, instance state, modpack info |
| Mods | Upload mods, edit name and description, set type (both / server only / client only), delete to recycle bin, view per-file history |
| Config | Edit config files inline with automatic version history; set per-file or per-directory strategy (shared / per player / merge by key) |
| Sync rules | Edit directory rules in a table with validation before saving; apply a modpack template; restore rules from the config file |
| Other dirs | Browse, upload, delete directories outside mods and config, with subdirectory support |
| Agent | Upload a new agent build; list each client's version, profile, last seen time, and whether it lags behind |
| Recycle bin | Restore, delete permanently, empty; retention is bounded by both age and total size |

After editing mods or config, use "Sync to MC server".
The console lists what will be added, overwritten, or removed before anything runs.
Overwritten and deleted files are backed up.
New mods take effect after the instance restarts; the restart button calls the MCSManager panel API.

## Requirements

| Dependency | Version | Needed for |
| --- | --- | --- |
| Node.js | >= 20 | Server. Provided by the image when using Docker |
| JDK | 17 | Building or running the client agent |
| Docker + Compose | Any recent release | Container deployment |
| MCSManager | — | Only "sync to server instance" and "restart instance" |

## Quick start

### Container

Create the host directories and place the config file.

```bash
sudo mkdir -p /etc/mc-sync /var/lib/mc-sync /srv/mc-sync/repo
sudo cp deploy/config.example.json /etc/mc-sync/config.json
```

Every path in the config file is a container path, matching the compose mount points.
Usually only `pack` and `mcs` need editing. Generate the two token files; do not put tokens in the config file.

```bash
head -c 24 /dev/urandom | base64 | tr -d '/+=' > /etc/mc-sync/submit.token
head -c 24 /dev/urandom | base64 | tr -d '/+=' > /etc/mc-sync/admin.token
```

Start from the repository root.

```bash
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml logs -f
```

The log prints the bound address, repository path, and console state. The container runs as uid 10001, not root.
`/data` and `/repo` must be writable; `/config` is mounted read-only.

After changing environment variables or mounts, run `up -d` to recreate the container. `restart` does not re-read them.

### Bare metal

On Linux, an install script covers Node dependencies, directories, tokens, and a systemd unit.

```bash
git clone https://github.com/doctormdkzrp/MC-Sync-Server.git
cd MC-Sync-Server
sudo bash scripts/install-server.sh --dry-run
sudo bash scripts/install-server.sh -y --repo-root /srv/mc-sync/repo --port 38080
```

Run `--dry-run` first to see the planned actions.
Defaults are `/opt/mc-sync` for the program, `/etc/mc-sync/config.json` for the config, `/var/lib/mc-sync` for data, and `/srv/mc-sync/repo` for the file repository.
Change them with `--prefix`, `--config-dir`, `--data-dir`, and `--repo-root`.
The script registers the systemd unit `mc-sync-server`; control it with `systemctl start|stop|restart|status mc-sync-server`.
It prints the submit token and the console password once.

On Windows, the PowerShell script defaults to `C:\mc-sync` and registers a scheduled task or an nssm service, both named `mc-sync-server`.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-server.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-server.ps1 -Prefix C:\mc-sync -RepoRoot D:\gtnh-repo -Port 38080
```

`-Mode Task` is the default. Use `-Mode Nssm -NssmPath <path to nssm.exe>` for a Windows service.

Without the install script, let the server generate the config first.
`npm run setup` writes the config file, the `dirs` rules, the `pack` block, the console fields, and both token files.

```bash
npm --prefix packages/server ci
npm --prefix packages/web ci
npm --prefix packages/web run build
cd packages/server
npm run setup -- --config /opt/mc-sync/config.json --repo /srv/mc-sync/repo --data /var/lib/mc-sync --port 38080 --yes
```

| Option | Meaning |
| --- | --- |
| `--config <path>` | Where to write the config, default `./config.json` |
| `--repo <path>` | Repository root, default `./repo` |
| `--data <path>` | Runtime data directory, default `./data` |
| `--port <port>` / `--host <addr>` | Bind port and address, default `38080` / `0.0.0.0` |
| `--preset <id>` | Rule template: `gtnh` / `forge-modern` / `fabric` / `vanilla-ish` / `minimal` |
| `--pack-name <name>` / `--mc-version <version>` | Modpack name and Minecraft version |
| `--loader <loader>` | `forge` / `fabric` / `neoforge` / `quilt` / `vanilla` |
| `--mcs` | Also configure MCSManager, which asks a few more questions |
| `--yes` | Take every default, ask nothing |
| `--force` | Overwrite existing files instead of backing them up |

The script runs inside `packages/server`, so relative paths resolve against that directory. Absolute paths avoid the question.
Without `--yes` and with a terminal attached, the command asks questions.
Leave `admin.web_dist` empty so the server derives it.
See [`deploy/config.bare.example.json`](deploy/config.bare.example.json).

Build and start:

```bash
npm run build
npm start -- --config /opt/mc-sync/config.json
```

## First login

The console password comes from `admin.token_file`.
If that file does not exist, the server generates a random password on first start.
It writes the password to `admin/admin.token` under the data directory and prints it to the console.
Use that password to log in.

Leaving both `admin.token_file` and `admin.token` empty also triggers random generation.
Earlier versions defaulted to `admin` when no password was configured; that default is gone.

The password grants read and write access to the repository. Do not expose it over plain HTTP to the public internet.
For external access, put an HTTPS reverse proxy in front and set `admin.trust_proxy` to `true`.
Without that setting, login rate limiting sees only the proxy address.

## Client setup

Add one line to the client launcher's JVM arguments.

```
-javaagent:<path to agent.jar>=<path to local config>
```

In Prism / MultiMC that goes under instance settings → Settings → Java → JVM arguments,
with "Use global arguments" unchecked.
`instance.cfg` then gains `OverrideJavaArgs=true` and a `JvmArgs` value that starts with `-javaagent:`.

This is the only wiring that both aligns before launch and uploads on exit. The agent rides
on the game JVM: it syncs once before the game starts, and the shutdown hook uploads the
union tier (keybinds, maps, saves) when the JVM exits. Its lifetime follows the game process,
so it does not depend on whether the launcher actually runs a pre-launch command.

- The agent jar is shared across machines. The config JSON is per machine, since `instancePath` differs.
- Switching accounts on one machine needs no jar replacement; the agent reads the launcher's current account and matches its profile.
- The config can be generated by the agent's `init` command, described below.

To get automatic updates, replace the agent jar path with the bootstrap `gtnh-sync-bootstrap.jar` and keep the config unchanged.
The bootstrap queries the server version at launch and swaps the agent.
Offline it uses the local copy; any failure leaves the game starting normally.
See [`packages/agent-bootstrap/README.md`](packages/agent-bootstrap/README.md).

The Agent page generates per-machine install scripts, served as `install-agent.ps1` / `install-agent.sh`.
Those scripts currently cover the pre-launch route only: they download the agent jar and config,
drop a pre-launch script next to them, and print the launcher path to fill in.
They do not edit `instance.cfg` and never add `-javaagent`.
For the `-javaagent` route, edit the JVM arguments as shown above.

### Agent command line

When the launcher offers no way to edit JVM arguments, the agent also runs as an ordinary
program in a launcher pre-launch command. That route only aligns, it does not upload:
`sync` exits as soon as it finishes and registers no shutdown hook, so keybinds, maps, and
saves never travel back. Use `-javaagent` when uploads matter.

```
java -jar gtnh-sync-agent.jar <command> [options]

Commands
  sync     Run one synchronisation, then exit
  init     Generate an agent config
  doctor   Check config, connectivity, and directory permissions without changing files
  version  Print the version

Options
  --config <path>   Defaults to ./agent-config.json
  --dry-run         Print what would happen
  --json            Machine-readable summary
```

Exit codes: `0` success, `1` some items failed, `2` configuration or argument error, `3` server unreachable.

`sync` is idempotent and safe to repeat. The console's Agent page offers install and pre-launch scripts per platform.

## Configuration

The config file is JSON. Missing fields fall back to defaults, so an older config still starts.
A full sample is in [`deploy/config.example.json`](deploy/config.example.json).

| Field | Default | Meaning |
| --- | --- | --- |
| `repo_root` | required | Authoritative repository root, containing `mods/`, `config/`, etc. |
| `state_file` | `repo_root/state.json` | Version counter state |
| `snapshot_dir` | `snapshots/` next to `repo_root` | Archive and manifest per upload |
| `snapshot_keep` | `20` | Number of archives to keep |
| `listen.host` / `listen.port` | `0.0.0.0` / `38080` | Bind address and port |
| `submit_token` / `submit_token_file` | — | Client upload token; either one, file wins |
| `log_file` | empty | Request log path; empty disables it |
| `pack` | empty | Modpack info: `name`, `mcVersion`, `loader`, `loaderVersion`, `notes` |
| `dirs` | `[]` | Directory rules, see below |
| `admin.enabled` | `true` | Console on or off |
| `admin.token` / `admin.token_file` | — | Console password; either one, file wins |
| `admin.data_dir` | `admin/` next to `state_file` | Recycle bin, history, agent builds |
| `admin.config_dirs` | `["config"]` | Directories editable in the console |
| `admin.web_dist` | empty | Frontend build directory; derived when empty |
| `admin.client_only_mods` | `[]` | Client-only mod names, skipped when syncing to the instance |
| `admin.login_max_attempts` | `10` | Failed login limit |
| `admin.login_window_seconds` | `300` | Rate-limit window |
| `admin.session_days` | `30` | Session lifetime |
| `admin.trust_proxy` | `false` | Read the client IP from `X-Forwarded-For` behind a proxy |
| `mcs.baseUrl` / `mcs.apiKey` | empty | MCSManager panel address and key |
| `mcs.daemonId` / `mcs.instanceUuid` | empty | Target instance |
| `mcs.instanceModsDir` / `mcs.instanceConfigDir` | empty | Instance mods and config directories |
| `mcs.keepFiles` | `[]` | Filenames never removed when syncing to the instance |

When both `mcs.instanceModsDir` and `mcs.instanceConfigDir` are empty, "sync to server" only reports differences and changes nothing.

Each `dirs` entry accepts the following fields.

| Field | Values | Meaning |
| --- | --- | --- |
| `path` | relative path | Repository path; no `..`, no absolute paths |
| `tier` | `authoritative` / `union` | Ownership tier |
| `owner` | `both` / `client` / `server` | Who may edit; `server` unions reject uploads |
| `mode` | `mirror` / `union` / `line-union` | Merge strategy |
| `perAccount` | `true` / `false` | Store one copy per account |
| `linePrefix` | string | Line prefix for `line-union`, e.g. `key_` |
| `keyStyle` | `prefix` / `option` | Key extraction: first `:` or `=`, or first `=` only |
| `exclude` | glob array | Exclusions such as `**/*.disabled` |
| `syncAdds` / `syncRemoves` | `true` / `false` | Allow additions or removals when pushing to the instance |
| `topLevelOnly` | `true` / `false` | Compare top-level files only |

Rules saved on the console's Sync rules page replace the `dirs` array in the config file as a whole.
"Restore rules from config file" clears that override.

### Built-in modpack templates

The Sync rules page can apply a template to write a whole set of rules at once.
Templates provide rules only; they do not inspect the actual directory contents.

| Template | Fits | Rule summary |
| --- | --- | --- |
| `gtnh` | GTNH (1.7.10 Forge) | mods, config, scripts, resourcepacks, resources shared; journeymap and schematics per player; `options.txt` merged on `key_` lines |
| `forge-modern` | 1.16+ Forge / NeoForge | Adds defaultconfigs, kubejs, serverconfig |
| `fabric` | Fabric / Quilt | Adds defaultconfigs, datapacks |
| `vanilla-ish` | Lightly modded packs | Only mods, config, `options.txt` |
| `minimal` | Bring-up testing | Only mods |

### Environment variables

Container deployments override the matching config fields. Environment variables win over the config file.
`MCSYNC_WEB_DIST` is the exception: a non-empty `admin.web_dist` wins over it.

| Variable | Config field |
| --- | --- |
| `MCSYNC_CONFIG` | Config path (also `--config`) |
| `MCSYNC_HOST` / `MCSYNC_PORT` | `listen.host` / `listen.port` |
| `MCSYNC_REPO_ROOT` | `repo_root` |
| `MCSYNC_DATA_DIR` | `admin.data_dir` |
| `MCSYNC_SUBMIT_TOKEN` | `submit_token` |
| `MCSYNC_ADMIN_TOKEN` | `admin.token` |
| `MCSYNC_PACK_NAME` | `pack.name` |
| `MCSYNC_WEB_DIST` | `admin.web_dist`, only when that field is empty |

## Common tasks

| Goal | Steps |
| --- | --- |
| Add or replace a mod | Upload on the Mods page, set the type, click "Sync to MC server", restart the instance |
| Change config | Edit and save on the Config page, click "Sync to MC server", restart the instance |
| Change sync rules | Add or remove entries on the Sync rules page, or apply a template first, then save; takes effect without a restart |
| Upload resource packs or scripts | Pick the directory on the Other dirs page, then upload |
| Distribute a new agent | Upload a versioned jar on the Agent page; clients running the bootstrap update on next launch |
| Recover a deleted file | Restore it from the Recycle bin page; for config regressions, open per-file history on the Config page |
| Check client versions | The Agent page lists hostname, profile, version, and last seen time for each machine |
| Let one config differ per player | Set that file's or directory's strategy to "per player" on the Config page |
| Merge one setting per player | Choose "merge by key" for that file and fill in the line prefix and key style |

## Project layout

```
packages/
├── server/           Server: sync API + console API + static frontend hosting
│   └── src/admin/    Console backend (routes, storage, strategy, instance control, templates)
├── web/              Console frontend (Vue 3 + Vite)
├── agent/            Client Java agent
└── agent-bootstrap/  Self-updating launcher agent
deploy/               Dockerfile, compose, systemd unit, config sample
docs/                 Architecture, API, requirements, milestones
scripts/              Install and release scripts
.github/              CI and release workflows
```

## Documentation

| Document | Contents |
| --- | --- |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Data layout, client sync protocol, manifest and upload semantics |
| [`docs/ADMIN_API.md`](docs/ADMIN_API.md) | Console API: auth, requests, responses, error codes |
| [`docs/SPEC.md`](docs/SPEC.md) | Requirements and rule semantics for the three tiers |
| [`docs/PLAN.md`](docs/PLAN.md) | Milestones and verification results |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Dev environment, code layout, commit message rules |
| [`SECURITY.md`](SECURITY.md) | Security boundaries and vulnerability reporting |
| [`CHANGELOG.md`](CHANGELOG.md) | Version history |

## Development

```bash
npm --prefix packages/server ci
npm --prefix packages/server test
npm --prefix packages/server run build

npm --prefix packages/web ci
npm --prefix packages/web run type-check
npm --prefix packages/web run build

cd packages/agent && ./gradlew test build
cd packages/agent-bootstrap && ./gradlew test build
```

The console frontend has a Vite dev server that proxies to the backend.
The port is in [`packages/web/vite.config.ts`](packages/web/vite.config.ts).

Update the documentation before changing an interface.
The client sync protocol is defined in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md), the console API in [`docs/ADMIN_API.md`](docs/ADMIN_API.md).

## License

Released under GPL-3.0. See [`LICENSE`](LICENSE).

The client synchronisation approach derives from [ServerSync](https://github.com/superzanti/ServerSync) (GPL-3.0).
The client agent reuses that project's package naming and protocol shape.
GPL-3.0 requires this repository to be released under the same license. Thanks to the original authors.
