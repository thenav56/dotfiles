# codex-as

`codex-as` starts the Codex CLI (`codex`) as one of several OpenAI/ChatGPT
accounts. Each account has its own `accounts/<email>/` dir, used as
`CODEX_HOME`. Config, history, sessions and state are shared by all accounts;
only the login differs. Launching never logs in: when an account has no
credentials it points at `codex-as login <email>`.

Scripts:

- `commands/codex-as.py`: a single-file `uv run --script` (deps `pyyaml` and
  `rich`) that picks the account, sets up its dir and writes the codex command
  line to a temp file
- `commands/codex-as`: a POSIX `sh` launcher that runs `codex-as.py`, then
  sources that file and execs codex. Codex replaces the launcher process, so
  it is the terminal's foreground program rather than a child of `uv`.
- `commands/codex-as.d/run/codex`: on Linux, in a terminal, the launcher runs
  codex under this small script, which holds the foreground. herdr-core up to
  0.1.23 can't name codex itself there, and Heeler lists an agent only by that
  name. Killing only this process leaves codex running; `hc kill` ends both
- `commands/codex-as.d/codex`: a symlink to the launcher, named `codex` so hc
  names the terminal's agent `codex` (herdr shows the Codex icon) when it
  starts codex-as, e.g. `hc run ... ~/.dotfiles/commands/codex-as.d/codex
  default -- exec ...`. Its folder is not on `PATH`, so the launcher's lookup
  of `codex` finds the real binary, not this link

## Setup

`./install` (dotbot) links `~/.local/bin/codex-as` to the launcher
`commands/codex-as`, which finds `codex-as.py` next to its real path.
Other tools it calls:

- `codex` on `PATH`, required
- `fzf` for the account picker (without it, a numbered menu)

### Data dir

Accounts and config sit in one data dir, found in this order:

1. `$CODEX_AS_HOME`
2. the `~/.config/codex-as/home` symlink (resolved)

With neither set, every command except `--help` exits with an error.

```bash
mkdir -p ~/.config/codex-as && ln -s ~/codex-as-data ~/.config/codex-as/home
```

Layout:

```
<data dir>/
  config.yaml
  accounts/
    work@example.com/      # CODEX_HOME for that account
    home@example.com/
    default -> work@example.com
```

`config.yaml`:

```yaml
users:                     # label: email
  Work: work@example.com
  Home: home@example.com
# Also accepted: a list of emails or {email, label} maps.
```

Account dirs are created on first launch or login. To log an account in:

```bash
codex-as login work@example.com
codex-as login Work -- --device-auth     # extra args go to `codex login`
```

It runs `codex login` with `CODEX_HOME` set to that account's dir, calling the
`codex` binary on `PATH` directly (shell aliases do not apply). When the
account already has credentials it asks, then runs `codex logout` first.
`default` is refused.

An account counts as logged in when `<dir>/auth.json` exists and is not empty.

## Launching

```bash
codex-as                           # pick an account (fzf, else a numbered menu)
codex-as work@example.com          # launch as that account
codex-as -- resume --last          # pick, then pass `resume --last` to codex
codex-as Work -- resume            # launch as that account, pass `resume`
codex-as accounts [--json]         # email, label, creds, default
```

A selector matches an exact email, an exact label, or a unique
case-insensitive substring of either. Everything after `--` goes to `codex`
unchanged.

On each launch it links shared state into the account dir (see below), stops
with the login command if the account has no `auth.json`, then execs `codex`
with `CODEX_HOME=<account dir>`.

## Shared state

The shared dir is `$CODEX_AS_SHARED`, else `~/.codex`. On every launch and
login (and for every configured account on `set-default`), each entry in it is
symlinked into the account dir, pointing at `realpath(<shared>/<name>)`. These
stay per-account and are never linked:

- `auth.json`, `auth.json.lock`, `auth.lock`
- `installation_id`, `models_cache.json`
- `slash_command_usage.json`, `slash_command_usage.lock` (codex replaces the
  file on write, which would drop a symlink)
- `app-server-control`, `app-server-daemon`
- `.tmp`, `tmp`
- any name ending in `-wal`, `-shm` or `-journal` (SQLite sidecars)

Lock files that guard shared files (`session_index.jsonl.lock`,
`thread-writer-locks/`) are linked with the files they guard.

For each shared entry:

| account entry | action |
|---|---|
| missing | create the symlink |
| symlink to the wrong target | replace it |
| correct symlink | nothing |
| regular file or dir | rename to `<name>.bak-per-account` (or `.bak-per-account.<n>` when taken), warn, then link |

When a regular file is backed up, its `<name>-wal`, `<name>-shm` and
`<name>-journal` are renamed to `<backup>-wal` and so on, so a SQLite database
stays paired with its sidecars. Account entries with no shared counterpart are
left alone. A missing or broken shared entry is skipped.

codex writes `config.toml` through the symlink and keeps it a symlink. SQLite
resolves a symlinked database, so its `-wal` and `-shm` files are created
beside the real file in the shared dir.

## Default account

`accounts/default` is a relative symlink to one account dir. `codex-as
default` passes the symlink path itself as `CODEX_HOME`. `$CODEX_AS_DEFAULT_LINK`
names a different link (`default` followed by letters, digits, `.`, `_` or
`-`, such as `default-alice`), so several people can share one data dir and
keep their own default.

```bash
codex-as set-default Work          # needs credentials in that account
codex-as get-default               # current default, or "none"
codex-as default -- resume         # launch through the symlink
```

`set-default` first links shared state into every configured account dir.
Then it takes an exclusive `flock` on the current target's `auth.lock` and
`auth.json.lock` (each only if it exists; polls, gives up after about 70s)
and renames a new relative symlink over `default`. It refuses to touch a
`default` that is a regular dir, and prints how many running processes have
`CODEX_HOME` set to the default link path (from `/proc/<pid>/environ`;
children that inherit it are not counted).

Running codex sessions loaded their auth into memory at start. Whether they
pick up the new account before a reload or restart is unverified. New
sessions use the new account.

## Tests

From the repo root:

```bash
uv run --with pytest --with rich --with pyyaml pytest tests/test_codex_as.py -q
```

Each test sets `CODEX_AS_HOME` and `CODEX_AS_SHARED` to its own temp dirs and
replaces `os.execvpe`, so no test runs `codex`.
