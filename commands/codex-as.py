#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = ["pyyaml", "rich"]
# ///
"""codex-as — launch the Codex CLI (`codex`) as one of the tracked accounts.

Each account in `config.yaml` has a dedicated `accounts/<email>/` dir that we
point `CODEX_HOME` at. Before launching, every entry of the shared codex dir
($CODEX_AS_SHARED, else ~/.codex) is symlinked into the account dir, except
per-account state (auth.json, its locks, installation_id, models_cache.json,
slash-command usage, app-server sockets, tmp dirs) and SQLite `-wal`/`-shm`/`-journal` sidecars. Config,
history, sessions and the SQLite state are therefore shared by all accounts;
only the login differs.

The `codex-as` shell launcher runs this script and execs codex itself.

Launching does SETUP ONLY, never auth. If an account isn't logged in it points
at `codex-as login <email>`.

Data dir: $CODEX_AS_HOME, else the ~/.config/codex-as/home symlink. It holds
`accounts/<email>/` and `config.yaml` (`users:`). $CODEX_AS_DEFAULT_LINK names
the default symlink in `accounts/` (default: `default`).

Usage:
  codex-as                        pick an account, launch
  codex-as -- <codex args>        pick an account, pass the args to codex
  codex-as work@example.com       launch as that account
  codex-as work@… -- resume       launch as that account, pass `resume`
  codex-as default [-- args]      launch via the `default` symlink
  codex-as login <sel> [-- args]  `codex login [args]` into that account's own
                                  dir (e.g. `-- --device-auth`; asks before
                                  replacing existing credentials; `default` is
                                  refused)
  codex-as set-default <sel>      point `default` at another account
  codex-as get-default            print the current default account (or none)
  codex-as accounts [--json]      list accounts (email, label, creds, default)

Selectors: exact email, exact label, or a unique case-insensitive substring
of either.
"""
from __future__ import annotations

import contextlib
import fcntl
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import NoReturn

from rich.console import Console

console = Console()

# Entries of the shared dir that stay per-account: the login and its locks,
# the per-install id, the model list fetched for the logged-in plan,
# slash-command usage (codex replaces that file, so a symlink would not last),
# the app-server's sockets and daemon state, and scratch dirs. Lock files that
# guard shared files (session_index.jsonl.lock, thread-writer-locks/) are
# shared with the files they guard.
SKIP = {
    "auth.json", "auth.json.lock", "auth.lock",
    "installation_id",
    "models_cache.json",
    "slash_command_usage.json", "slash_command_usage.lock",
    "app-server-control", "app-server-daemon",
    ".tmp", "tmp",
}
# SQLite sidecars. SQLite resolves the symlinked database and keeps these
# beside the real file in the shared dir, so they are never linked.
SQLITE_SIDECARS = ("-wal", "-shm", "-journal")
BACKUP_SUFFIX = ".bak-per-account"

DEFAULT_NAME = "default"
DEFAULT_LINK_ENV = "CODEX_AS_DEFAULT_LINK"
# Valid default link names. They start with `default` and hold no `@` or `/`,
# so they never name an account dir (folder-emails contain `@`).
DEFAULT_LINK_RE = re.compile(r"default[A-Za-z0-9._-]*")

# set-default holds these (if present) in the CURRENT target while flipping,
# so a login or token refresh in flight finishes in the account it started in.
AUTH_LOCK_NAMES = ("auth.lock", "auth.json.lock")
AUTH_LOCK_POLL_SECS = 0.5
AUTH_LOCK_TIMEOUT_SECS = 70.0


# --- data dir ---------------------------------------------------------------

HOME_ENV = "CODEX_AS_HOME"
SHARED_ENV = "CODEX_AS_SHARED"


def home_link() -> Path:
    return Path.home() / ".config" / "codex-as" / "home"


def find_home() -> Path | None:
    """The data dir, or None when neither $CODEX_AS_HOME nor the
    ~/.config/codex-as/home symlink is set."""
    env = os.environ.get(HOME_ENV)
    if env:
        return Path(env).expanduser().resolve()
    link = home_link()
    if link.exists():
        return link.resolve()
    return None


def as_home() -> Path:
    """The data dir; exits with setup instructions when it is not configured."""
    home = find_home()
    if home is None:
        raise SystemExit(
            f"codex-as: no data dir configured. Set ${HOME_ENV} to it, or "
            f"symlink it: ln -s /path/to/data {home_link()}\n"
            f"The data dir holds accounts/<email>/ and config.yaml.")
    return home


def shared_home() -> Path:
    """The shared codex dir: $CODEX_AS_SHARED, else ~/.codex (unresolved)."""
    env = os.environ.get(SHARED_ENV)
    return Path(env).expanduser() if env else Path.home() / ".codex"


def accounts_root() -> Path:
    return as_home() / "accounts"


def account_dir(email: str) -> Path:
    """`accounts/<email>`, created when missing."""
    d = accounts_root() / email
    d.mkdir(parents=True, exist_ok=True)
    return d


def load_config() -> dict:
    import yaml

    path = as_home() / "config.yaml"
    try:
        with open(path) as fh:
            return yaml.safe_load(fh) or {}
    except FileNotFoundError:
        raise SystemExit(f"codex-as: missing {path}") from None


def parse_users(data) -> list[tuple[str, str | None]]:
    """Parse the config.yaml `users` into [(email, label-or-None), ...].

    Accepts either form:
      users:                       # mapping of label -> email
        Frontend: a@x.com
      users:                       # list of emails or {email, label} maps
        - b@x.com
        - {email: c@x.com, label: QA}
    Entries without an email are dropped; blank labels become None.
    """
    users = (data or {}).get("users")
    out = []
    if isinstance(users, dict):
        for label, email in users.items():
            email = str(email or "").strip()
            label = str(label or "").strip() or None
            if email:
                out.append((email, label))
    elif isinstance(users, list):
        for u in users:
            if isinstance(u, dict):
                email = str(u.get("email") or "").strip()
                raw_label = u.get("label")
                label = str(raw_label).strip() if raw_label else ""
            else:
                email = str(u).strip()
                label = ""
            if email:
                out.append((email, label or None))
    return out


def load_users():
    """config.yaml users minus the reserved `default` name (it is the symlink,
    never an account of its own)."""
    users = []
    for email, label in parse_users(load_config()):
        if email == DEFAULT_NAME:
            print(f"warning: config.yaml user {email!r} is reserved — skipped",
                  file=sys.stderr)
            continue
        users.append((email, label))
    return users


# --- account selection ------------------------------------------------------

def has_credentials(cfg: Path) -> bool:
    """`<cfg>/auth.json` exists and is not empty."""
    try:
        return (cfg / "auth.json").stat().st_size > 0
    except OSError:
        return False


def creds_present(email: str) -> bool:
    """Cheap, no-network check: does the account have stored credentials?"""
    return has_credentials(accounts_root() / email)


def match_selector(selector: str, users) -> str | list[str]:
    """Match a selector against users. Returns the folder-email on a unique
    match, else the (possibly empty) list of candidate emails."""
    for email, _label in users:
        if email == selector:
            return email
    for email, label in users:
        if label and label == selector:
            return email
    needle = selector.lower()
    matches = [
        email for email, label in users
        if needle in email.lower() or (label and needle in label.lower())
    ]
    if len(matches) == 1:
        return matches[0]
    return matches


def resolve_selector(selector: str, users) -> str:
    """Resolve a selector to a folder-email. Exits on no/ambiguous match."""
    got = match_selector(selector, users)
    if isinstance(got, str):
        return got
    if got:
        console.print(f"[red]ambiguous selector[/red] {selector!r} matches:")
        for email in got:
            console.print(f"  {email}")
        raise SystemExit(2)
    console.print(f"[red]unknown account:[/red] {selector!r}")
    console.print("Run [bold]codex-as[/bold] with no selector to pick from the list.")
    raise SystemExit(2)


def _marker(email: str) -> str:
    return "[green]✓ creds[/green]" if creds_present(email) else "[red]✗ creds[/red]"


def pick_account(users) -> str:
    """Interactive picker: fzf if available, numbered menu otherwise."""
    if not users:
        raise SystemExit("no accounts configured in config.yaml")

    if shutil.which("fzf"):
        # First tab-field is the email (the key, hidden via --with-nth=2..).
        lines = []
        for email, label in users:
            cred = "✓ creds" if creds_present(email) else "✗ creds"
            lines.append(f"{email}\t{label or email}\t[{cred}]")
        proc = subprocess.run(
            ["fzf", "--prompt=codex-as ❯ ", "--height=~40%", "--reverse",
             "--delimiter=\t", "--with-nth=2.."],
            input="\n".join(lines), capture_output=True, text=True, check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            raise SystemExit("no account selected")
        return proc.stdout.strip().split("\t", 1)[0]

    # Numbered-menu fallback (SSH/plain-TTY safe).
    console.print("[bold]Select an account:[/bold]")
    for i, (email, label) in enumerate(users, 1):
        name = label or email
        console.print(f"  [cyan]{i}[/cyan]) {name}  [dim]<{email}>[/dim]  {_marker(email)}")
    raw = input(f"Number [1-{len(users)}]: ").strip()
    try:
        idx = int(raw)
        if not 1 <= idx <= len(users):
            raise ValueError
    except ValueError:
        raise SystemExit(f"invalid selection: {raw!r}")
    return users[idx - 1][0]


# --- shared state -----------------------------------------------------------

def is_shared_name(name: str) -> bool:
    """Whether a shared-dir entry is linked into account dirs."""
    return name not in SKIP and not name.endswith(SQLITE_SIDECARS)


def _free_backup(cfg: Path, name: str) -> str:
    """First `<name>.bak-per-account[.<n>]` that is free in `cfg`, together
    with its `-wal`/`-shm`/`-journal` names."""
    base = f"{name}{BACKUP_SUFFIX}"
    bak, n = base, 1
    while any(os.path.lexists(cfg / f"{bak}{s}") for s in ("", *SQLITE_SIDECARS)):
        bak = f"{base}.{n}"
        n += 1
    return bak


def _back_up(cfg: Path, name: str) -> str:
    """Rename the regular entry `cfg/name`, and any SQLite sidecars beside it,
    to a free `<name>.bak-per-account` name. Returns the new name."""
    bak = _free_backup(cfg, name)
    os.rename(cfg / name, cfg / bak)
    for suffix in SQLITE_SIDECARS:
        side = cfg / f"{name}{suffix}"
        if os.path.lexists(side) and not side.is_symlink():
            os.rename(side, cfg / f"{bak}{suffix}")
    return bak


def _link(name: str, cfg: Path, shared: Path) -> None:
    """Point cfg/name at realpath(shared/name) via a symlink.

    Skips a missing/broken source. Replaces a wrong symlink atomically. A
    regular file/dir (a per-account copy codex created) is backed up with its
    SQLite sidecars, then linked.
    """
    src = shared / name
    if not src.exists():  # follows symlinks: broken/missing source -> skip
        return
    real = src.resolve()
    target = cfg / name

    if target.is_symlink():
        if target.resolve() == real:
            return
        tmp = cfg / f".{name}.lnk-tmp"
        if os.path.lexists(tmp):
            tmp.unlink()
        os.symlink(real, tmp)
        os.replace(tmp, target)
        console.print(f"[yellow]relinked[/yellow] {name}")
    elif target.exists():
        bak = _back_up(cfg, name)
        os.symlink(real, target)
        console.print(f"[yellow]warning:[/yellow] {cfg.name}/{name} was a per-account "
                      f"copy — moved to {bak}, then linked to {real}")
    else:
        os.symlink(real, target)


def link_shared(cfg: Path, shared: Path | None = None) -> None:
    """Symlink every shared-dir entry, except SKIP and SQLite sidecars, into
    the account dir. Account entries with no shared counterpart stay."""
    shared = shared or shared_home()
    if shared.resolve() == cfg.resolve():
        return
    try:
        names = sorted(os.listdir(shared))
    except OSError as exc:
        console.print(f"[yellow]warning:[/yellow] cannot read shared dir {shared}: {exc}")
        return
    for name in names:
        if is_shared_name(name):
            _link(name, cfg, shared)


# --- login / launch ---------------------------------------------------------

def codex_exe() -> str:
    """The codex binary on PATH (shell aliases do not apply)."""
    exe = shutil.which("codex")
    if not exe:
        raise SystemExit("codex not found on PATH")
    return exe


EXEC_FILE_ENV = "CODEX_AS_EXEC_FILE"


def exec_codex(exe: str, args: list[str], env: dict[str, str]) -> NoReturn:
    """Replace this process with codex, or hand the exec to the shell launcher.

    With $CODEX_AS_EXEC_FILE set, the file gets a POSIX-sh snippet (env
    changes, then `set -- <exe> <args>`) that the `codex-as` launcher sources
    and execs, so codex runs in the process the user started.
    """
    exec_file = os.environ.get(EXEC_FILE_ENV)
    if not exec_file:
        os.execvpe(exe, args, env)
    lines = []
    for key, val in env.items():
        if key != EXEC_FILE_ENV and os.environ.get(key) != val:
            lines.append(f"export {key}={shlex.quote(val)}")
    for key in os.environ:
        if key != EXEC_FILE_ENV and key not in env:
            lines.append(f"unset {key}")
    lines.append(" ".join(["set", "--", *map(shlex.quote, [exe, *args[1:]])]))
    console.file.flush()
    sys.stdout.flush()
    sys.stderr.flush()
    Path(exec_file).write_text("\n".join(lines) + "\n")
    raise SystemExit(0)


def login_cmd(email: str) -> str:
    """Shell command that logs `email` in to its own account dir."""
    return f"codex-as login {shlex.quote(email)}"


def cmd_login(selector: str, passthrough: list[str]) -> int:
    """`codex login [args]` with CODEX_HOME = the account's real dir."""
    if selector == DEFAULT_NAME:
        console.print(f"[red]{DEFAULT_NAME!r} is not an account[/red] — pass an "
                      f"email, label, or substring")
        return 2
    email = resolve_selector(selector, load_users())
    cfg = account_dir(email)
    link_shared(cfg)
    exe = codex_exe()
    env = dict(os.environ)
    env["CODEX_HOME"] = str(cfg)
    if has_credentials(cfg):
        ans = input(f"{email} already has credentials. Log out and log in "
                    f"again? [y/N] ").strip().lower()
        if ans != "y":
            console.print("skipped")
            return 1
        subprocess.run([exe, "logout"], env=env, check=False)
    console.print(f"[dim]log in as {email} — a browser already signed in as "
                  f"someone else reuses that account[/dim]")
    exec_codex(exe, ["codex", "login", *passthrough], env)


def _not_logged_in(email: str) -> None:
    console.print(f"[red]not logged in:[/red] {email} has no auth.json")
    console.print(f"Log in first: [bold]{login_cmd(email)}[/bold]", soft_wrap=True)


def launch(email: str, passthrough: list[str], codex_home: Path | None = None) -> None:
    """Set up the account's real dir, then exec codex.

    `codex_home` is what CODEX_HOME gets (the unresolved `default` symlink
    path for `codex-as default`); setup always runs on the real account dir.
    """
    cfg = account_dir(email)
    if not has_credentials(cfg):
        _not_logged_in(email)
        raise SystemExit(1)
    link_shared(cfg)
    exe = codex_exe()
    env = dict(os.environ)
    env["CODEX_HOME"] = str(codex_home if codex_home is not None else cfg)
    if codex_home is not None:
        console.print(f"[green]launching[/green] codex as [bold]{DEFAULT_NAME}[/bold] "
                      f"→ [bold]{email}[/bold]")
    else:
        console.print(f"[green]launching[/green] codex as [bold]{email}[/bold]")
    exec_codex(exe, ["codex", *passthrough], env)


# --- default account --------------------------------------------------------

class DefaultError(Exception):
    """The default link is in a state set-default must not touch."""


class LockTimeout(Exception):
    """An auth lock stayed held past the timeout."""


def default_link_name() -> str:
    """File name of the default symlink in `accounts/`: $CODEX_AS_DEFAULT_LINK,
    else `default`. Exits when the name does not match DEFAULT_LINK_RE."""
    name = os.environ.get(DEFAULT_LINK_ENV) or DEFAULT_NAME
    if not DEFAULT_LINK_RE.fullmatch(name):
        raise SystemExit(
            f"codex-as: invalid ${DEFAULT_LINK_ENV} {name!r}: it must be "
            f"`default` followed by letters, digits, `.`, `_` or `-` "
            f"(e.g. default-alice), or unset")
    return name


def _default_link_note() -> str:
    """` (accounts/<link>)` when the default link is not `default`, else ``."""
    name = default_link_name()
    return "" if name == DEFAULT_NAME else f" (accounts/{name})"


def default_link(accounts_dir: Path | None = None) -> Path:
    """Path of the default symlink, `accounts/<default_link_name()>` (never
    resolved)."""
    return (accounts_dir or accounts_root()) / default_link_name()


def current_default(accounts_dir: Path | None = None) -> str | None:
    """Folder-email `default` points at, or None when there is no symlink.

    Raises DefaultError when `default` exists but is not a symlink.
    """
    link = default_link(accounts_dir)
    if link.is_symlink():
        return Path(os.readlink(link)).name
    if link.exists():
        raise DefaultError(f"{link} is a real file/dir, not a symlink — "
                           f"move it aside by hand")
    return None


def flip_default(email: str, accounts_dir: Path | None = None) -> None:
    """Atomically point `default` at `email` (relative target).

    Builds `<link>.tmp-<pid>` then renames it over `<link>`, so readers see
    either the old or the new target, never a gap. Refuses to replace a real
    file/dir.
    """
    accounts_dir = accounts_dir or accounts_root()
    link = default_link(accounts_dir)
    if link.exists() and not link.is_symlink():
        raise DefaultError(f"{link} is a real file/dir, not a symlink — "
                           f"move it aside by hand")
    if not (accounts_dir / email).is_dir():
        raise DefaultError(f"account dir missing: {accounts_dir / email}")
    tmp = accounts_dir / f"{link.name}.tmp-{os.getpid()}"
    if tmp.is_symlink():
        tmp.unlink()
    os.symlink(email, tmp)
    try:
        os.replace(tmp, link)
    except BaseException:
        with contextlib.suppress(OSError):
            tmp.unlink()
        raise


@contextlib.contextmanager
def auth_locks(cfg: Path, *, timeout: float = AUTH_LOCK_TIMEOUT_SECS,
               poll: float = AUTH_LOCK_POLL_SECS):
    """Hold an exclusive flock on each existing AUTH_LOCK_NAMES file in `cfg`.

    A held lock is polled every `poll`s, up to `timeout`s in total, then
    LockTimeout. Missing lock files are not created.
    """
    deadline = time.monotonic() + timeout
    fds: list[int] = []
    try:
        for name in AUTH_LOCK_NAMES:
            path = cfg / name
            try:
                fd = os.open(path, os.O_RDWR)
            except FileNotFoundError:
                continue
            fds.append(fd)
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    pass
                if time.monotonic() >= deadline:
                    raise LockTimeout(f"{path} still held after {timeout:.0f}s — "
                                      f"a login or token refresh may be stuck; retry later")
                time.sleep(poll)
        yield
    finally:
        for fd in reversed(fds):
            with contextlib.suppress(OSError):
                fcntl.flock(fd, fcntl.LOCK_UN)
            os.close(fd)


def _ppid(proc_dir: Path) -> str | None:
    """Parent pid from /proc/<pid>/stat (field after the `(comm)`)."""
    try:
        stat = (proc_dir / "stat").read_text()
        return stat.rsplit(")", 1)[1].split()[1]
    except (OSError, IndexError):
        return None


def _codex_home_procs(proc_root: Path) -> list[tuple[str, str | None, str]]:
    """(pid, ppid, CODEX_HOME) for each readable /proc process that sets it."""
    out = []
    try:
        entries = list(os.scandir(proc_root))
    except OSError:
        return out
    for entry in entries:
        if not entry.name.isdigit():
            continue
        try:
            raw = Path(entry.path, "environ").read_bytes()
        except OSError:
            continue
        for var in raw.split(b"\0"):
            if var.startswith(b"CODEX_HOME="):
                val = var.split(b"=", 1)[1].decode(errors="replace")
                out.append((entry.name, _ppid(Path(entry.path)), val))
                break
    return out


def count_default_sessions(default_path: Path, proc_root: Path = Path("/proc")) -> int:
    """Count running processes whose CODEX_HOME is `default_path`.

    Compares the normalised, unresolved string. Child processes (tool shells,
    MCP servers) inherit the env, so only matching processes whose parent
    does not match are counted.
    """
    want = os.path.normpath(str(default_path))
    matched = {pid: ppid for pid, ppid, val in _codex_home_procs(proc_root)
               if val and os.path.normpath(val) == want}
    return len([pid for pid, ppid in matched.items() if ppid not in matched])


def _who(email: str | None, labels: dict[str, str | None]) -> str:
    if email is None:
        return "[dim]none[/dim]"
    label = labels.get(email)
    return f"[bold]{label}[/bold] [dim]<{email}>[/dim]" if label else f"[bold]{email}[/bold]"


def cmd_get_default() -> int:
    labels = dict(load_users())
    try:
        email = current_default()
    except DefaultError as exc:
        console.print(f"[red]error:[/red] {exc}")
        return 1
    if email is None:
        print("none")
        return 0
    console.print(_who(email, labels))
    if not (accounts_root() / email).is_dir():
        console.print(f"[yellow]warning:[/yellow] target dir missing: "
                      f"{accounts_root() / email}")
    return 0


def cmd_set_default(selector: str) -> int:
    """Point `default` at another account."""
    default_link_name()  # exits on an invalid $CODEX_AS_DEFAULT_LINK
    if selector == DEFAULT_NAME:
        console.print(f"[red]{DEFAULT_NAME!r} is not an account[/red] — pass an "
                      f"email, label, or substring")
        return 2
    users = load_users()
    labels = dict(users)
    email = resolve_selector(selector, users)
    if not creds_present(email):
        _not_logged_in(email)
        return 1
    try:
        old = current_default()
    except DefaultError as exc:
        console.print(f"[red]error:[/red] {exc}")
        return 1
    if old == email:
        console.print(f"already default: {_who(email, labels)}")
        return 0

    # Shared state is linked in every dir before a flip, so a session on
    # `default` finds the same config and history whichever dir it lands on.
    dirs = [account_dir(e) for e, _ in users]
    old_dir = accounts_root() / old if old is not None else None
    if old_dir is not None and old_dir.is_dir() and old_dir not in dirs:
        dirs.append(old_dir)
    for cfg in dirs:
        link_shared(cfg)

    try:
        if old_dir is not None and old_dir.is_dir():
            with auth_locks(old_dir):
                flip_default(email)
        else:
            flip_default(email)
    except (DefaultError, LockTimeout) as exc:
        console.print(f"[red]error:[/red] {exc}")
        return 1

    console.print(f"[green]default:[/green] {_who(old, labels)} → {_who(email, labels)}")
    n = count_default_sessions(default_link())
    console.print(f"{n} running codex process(es) use {DEFAULT_NAME}; new sessions "
                  f"start as the new account")
    return 0


def cmd_accounts(as_json: bool) -> int:
    """List accounts with creds and default."""
    users = load_users()
    try:
        default = current_default()
    except DefaultError as exc:
        print(f"warning: {exc}", file=sys.stderr)
        default = None
    rows = [
        {
            "email": email,
            "label": label,
            "creds": creds_present(email),
            "default": email == default,
        }
        for email, label in users
    ]
    if as_json:
        print(json.dumps({"accounts": rows}, indent=2))
        return 0
    if not rows:
        console.print("no accounts configured in config.yaml")
        return 0
    for row in rows:
        default_mark = f"  [magenta]{DEFAULT_NAME}[/magenta]" if row["default"] else ""
        name = row["label"] or row["email"]
        console.print(f"  {name}  [dim]<{row['email']}>[/dim]  "
                      f"{_marker(row['email'])}{default_mark}")
    return 0


# --- main -------------------------------------------------------------------

HELP = __doc__


def main(argv: list[str]) -> int:
    if "--" in argv:
        idx = argv.index("--")
        left, passthrough = argv[:idx], argv[idx + 1:]
    else:
        left, passthrough = argv, []

    if "--help" in left or "-h" in left:
        print(HELP)
        return 0
    if left and left[0] == "accounts":
        extra = [a for a in left[1:] if a != "--json"]
        if extra or passthrough:
            console.print(f"[red]accounts takes only --json, got:[/red] "
                          f"{' '.join(extra + passthrough)}")
            return 2
        return cmd_accounts("--json" in left[1:])
    if left and left[0] == "get-default":
        if left[1:] or passthrough:
            console.print("[red]get-default takes no arguments[/red]")
            return 2
        return cmd_get_default()
    if left and left[0] == "login":
        if len(left) != 2:
            console.print("[red]usage:[/red] codex-as login <selector> [-- <codex login args>]")
            return 2
        return cmd_login(left[1], passthrough)
    if left and left[0] == "set-default":
        if len(left) != 2 or passthrough:
            console.print("[red]usage:[/red] codex-as set-default <selector>")
            return 2
        return cmd_set_default(left[1])

    flags = [a for a in left if a.startswith("-")]
    if flags:
        console.print(f"[red]unknown option(s):[/red] {' '.join(flags)}")
        console.print("Put codex arguments after [bold]--[/bold] "
                      "(e.g. [bold]codex-as -- resume[/bold]).")
        return 2
    if len(left) > 1:
        console.print(f"[red]expected at most one account selector, got:[/red] "
                      f"{' '.join(left)}")
        return 2

    if left and left[0] == DEFAULT_NAME:
        return launch_default(passthrough)
    users = load_users()
    email = resolve_selector(left[0], users) if left else pick_account(users)
    launch(email, passthrough)  # execs; does not return
    return 0


def launch_default(passthrough: list[str]) -> int:
    """Launch with CODEX_HOME = the unresolved default symlink path."""
    try:
        email = current_default()
    except DefaultError as exc:
        console.print(f"[red]error:[/red] {exc}")
        return 1
    if email is None:
        console.print(f"[red]no default account set[/red]{_default_link_note()} — run "
                      f"[bold]codex-as set-default <selector>[/bold] first")
        return 1
    if not (accounts_root() / email).is_dir():
        console.print(f"[red]default{_default_link_note()} points at a missing dir:[/red] "
                      f"{accounts_root() / email} — run [bold]codex-as set-default[/bold]")
        return 1
    launch(email, passthrough, codex_home=default_link())  # execs; does not return
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
