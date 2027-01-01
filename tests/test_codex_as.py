"""Tests for codex-as (selectors, shared-state links, credentials, default link,
shell launcher)."""
import fcntl
import importlib.machinery
import importlib.util
import json
import os
import pty
import shlex
import shutil
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

# codex-as.py is the Python half of the codex-as launcher; it lives outside
# any package, so load it with an explicit SourceFileLoader.
_COMMANDS = Path(__file__).resolve().parent.parent / "commands"
_path = _COMMANDS / "codex-as.py"
_loader = importlib.machinery.SourceFileLoader("codex_as", str(_path))
_spec = importlib.util.spec_from_loader("codex_as", _loader)
cx = importlib.util.module_from_spec(_spec)
_loader.exec_module(cx)

USERS = [("a@x.org", "Work"), ("b@x.org", None), ("c@y.org", "Home")]


@pytest.fixture(autouse=True)
def dirs(tmp_path, monkeypatch):
    """Every test gets its own data dir and shared codex dir."""
    home = tmp_path / "data"
    shared = tmp_path / "shared"
    home.mkdir()
    shared.mkdir()
    monkeypatch.setenv("CODEX_AS_HOME", str(home))
    monkeypatch.setenv("CODEX_AS_SHARED", str(shared))
    monkeypatch.delenv("CODEX_AS_DEFAULT_LINK", raising=False)
    return home, shared


@pytest.fixture
def home(dirs):
    return dirs[0]


@pytest.fixture
def shared(dirs):
    return dirs[1]


def _write_config(users=USERS):
    cfg = {"users": [{"email": e, "label": lb} if lb else e for e, lb in users]}
    (cx.as_home() / "config.yaml").write_text(json.dumps(cfg))


def _login(email: str, body: str = '{"tokens": "x"}') -> Path:
    d = cx.account_dir(email)
    (d / "auth.json").write_text(body)
    return d


@pytest.fixture
def execs(monkeypatch):
    """Record os.execvpe calls instead of replacing the test process."""
    calls = []
    monkeypatch.setattr(cx, "codex_exe", lambda: "/fake/bin/codex")

    def fake(file, args, env):
        calls.append((file, list(args), dict(env)))
        raise SystemExit(0)

    monkeypatch.setattr(cx.os, "execvpe", fake)
    return calls


# --- data dir / config ------------------------------------------------------

def test_find_home_none_without_env_or_link(monkeypatch, tmp_path):
    monkeypatch.delenv("CODEX_AS_HOME")
    monkeypatch.setattr(cx, "home_link", lambda: tmp_path / "nope" / "home")
    assert cx.find_home() is None
    with pytest.raises(SystemExit, match="no data dir configured"):
        cx.as_home()


def test_find_home_follows_link(monkeypatch, tmp_path):
    monkeypatch.delenv("CODEX_AS_HOME")
    real = tmp_path / "real"
    real.mkdir()
    link = tmp_path / "cfg" / "home"
    link.parent.mkdir()
    link.symlink_to(real)
    monkeypatch.setattr(cx, "home_link", lambda: link)
    assert cx.find_home() == real.resolve()


def test_parse_users_all_forms():
    assert cx.parse_users({"users": {"Work": "a@x.org", "": "b@x.org"}}) == [
        ("a@x.org", "Work"), ("b@x.org", None)]
    assert cx.parse_users({"users": ["a@x.org", {"email": "b@x.org", "label": "QA"},
                                     {"label": "no email"}]}) == [
        ("a@x.org", None), ("b@x.org", "QA")]
    assert cx.parse_users({}) == []


def test_load_users_skips_reserved_default(home):
    _write_config([("default", None), ("a@x.org", None)])
    assert cx.load_users() == [("a@x.org", None)]


# --- selectors --------------------------------------------------------------

@pytest.mark.parametrize("sel,want", [
    ("a@x.org", "a@x.org"),      # exact email
    ("Work", "a@x.org"),         # exact label
    ("home", "c@y.org"),         # case-insensitive substring of a label
    ("b@", "b@x.org"),           # substring of an email
])
def test_match_selector_unique(sel, want):
    assert cx.match_selector(sel, USERS) == want


def test_match_selector_ambiguous_and_none():
    assert sorted(cx.match_selector("x.org", USERS)) == ["a@x.org", "b@x.org"]
    assert cx.match_selector("zzz", USERS) == []


def test_match_selector_exact_beats_substring():
    users = [("ab@x.org", None), ("b", None)]
    assert cx.match_selector("b", users) == "b"


def test_resolve_selector_exits_on_ambiguous():
    with pytest.raises(SystemExit) as exc:
        cx.resolve_selector("x.org", USERS)
    assert exc.value.code == 2


# --- shared-state links -----------------------------------------------------

def test_link_creates_symlinks_and_skips(shared):
    for name in ("config.toml", "history.jsonl", "session_index.jsonl.lock",
                 "auth.json", "auth.json.lock", "auth.lock", "installation_id",
                 "models_cache.json", "slash_command_usage.json",
                 "slash_command_usage.lock", "state_5.sqlite", "state_5.sqlite-wal",
                 "state_5.sqlite-shm"):
        (shared / name).write_text("x")
    for name in ("sessions", "thread-writer-locks", "tmp", ".tmp",
                 "app-server-control", "app-server-daemon"):
        (shared / name).mkdir()
    cfg = cx.account_dir("a@x.org")
    cx.link_shared(cfg)

    linked = sorted(p.name for p in cfg.iterdir())
    assert linked == ["config.toml", "history.jsonl", "session_index.jsonl.lock",
                      "sessions", "state_5.sqlite", "thread-writer-locks"]
    for name in linked:
        assert (cfg / name).is_symlink()
        assert os.readlink(cfg / name) == str((shared / name).resolve())


def test_link_is_idempotent(shared):
    (shared / "config.toml").write_text("x")
    cfg = cx.account_dir("a@x.org")
    cx.link_shared(cfg)
    ino = os.lstat(cfg / "config.toml").st_ino
    cx.link_shared(cfg)
    assert os.lstat(cfg / "config.toml").st_ino == ino


def test_link_fixes_wrong_symlink(shared, tmp_path):
    (shared / "config.toml").write_text("x")
    other = tmp_path / "other.toml"
    other.write_text("y")
    cfg = cx.account_dir("a@x.org")
    (cfg / "config.toml").symlink_to(other)
    cx.link_shared(cfg)
    assert os.readlink(cfg / "config.toml") == str((shared / "config.toml").resolve())
    assert not any(p.name.endswith(".lnk-tmp") for p in cfg.iterdir())


def test_link_targets_realpath_of_symlinked_shared_entry(shared, tmp_path):
    real = tmp_path / "dotfiles" / "hooks.json"
    real.parent.mkdir()
    real.write_text("{}")
    (shared / "hooks.json").symlink_to(real)
    cfg = cx.account_dir("a@x.org")
    cx.link_shared(cfg)
    assert os.readlink(cfg / "hooks.json") == str(real.resolve())


def test_link_skips_broken_shared_symlink(shared, tmp_path):
    (shared / "gone.json").symlink_to(tmp_path / "missing")
    cfg = cx.account_dir("a@x.org")
    cx.link_shared(cfg)
    assert not os.path.lexists(cfg / "gone.json")


def test_link_backs_up_regular_file_with_sidecars(shared):
    (shared / "state_5.sqlite").write_text("shared")
    cfg = cx.account_dir("a@x.org")
    (cfg / "state_5.sqlite").write_text("mine")
    (cfg / "state_5.sqlite-wal").write_text("wal")
    (cfg / "state_5.sqlite-shm").write_text("shm")
    cx.link_shared(cfg)

    assert (cfg / "state_5.sqlite").is_symlink()
    assert (cfg / "state_5.sqlite.bak-per-account").read_text() == "mine"
    assert (cfg / "state_5.sqlite.bak-per-account-wal").read_text() == "wal"
    assert (cfg / "state_5.sqlite.bak-per-account-shm").read_text() == "shm"
    assert not os.path.lexists(cfg / "state_5.sqlite-wal")
    assert not os.path.lexists(cfg / "state_5.sqlite-shm")


def test_link_backup_never_overwrites_earlier_backup(shared):
    (shared / "sessions").mkdir()
    cfg = cx.account_dir("a@x.org")
    (cfg / "sessions.bak-per-account").mkdir()
    (cfg / "sessions").mkdir()
    (cfg / "sessions" / "s1.jsonl").write_text("x")
    cx.link_shared(cfg)
    assert (cfg / "sessions").is_symlink()
    assert (cfg / "sessions.bak-per-account").is_dir()
    assert (cfg / "sessions.bak-per-account.1" / "s1.jsonl").read_text() == "x"


def test_link_leaves_account_only_entries(shared):
    (shared / "config.toml").write_text("x")
    cfg = cx.account_dir("a@x.org")
    (cfg / "local-only.json").write_text("keep")
    (cfg / "auth.json").write_text("tok")
    cx.link_shared(cfg)
    assert (cfg / "local-only.json").read_text() == "keep"
    assert not (cfg / "auth.json").is_symlink()


def test_link_missing_shared_dir_warns(shared, monkeypatch, tmp_path):
    monkeypatch.setenv("CODEX_AS_SHARED", str(tmp_path / "absent"))
    cfg = cx.account_dir("a@x.org")
    cx.link_shared(cfg)
    assert list(cfg.iterdir()) == []


# --- credentials ------------------------------------------------------------

def test_creds_detection(home):
    cfg = cx.account_dir("a@x.org")
    assert not cx.has_credentials(cfg)
    (cfg / "auth.json").write_text("")
    assert not cx.has_credentials(cfg)
    (cfg / "auth.json").write_text("{}")
    assert cx.has_credentials(cfg)
    assert cx.creds_present("a@x.org")
    assert not cx.creds_present("b@x.org")


# --- launch -----------------------------------------------------------------

def test_launch_without_creds_exits_with_hint(home, execs, capsys):
    _write_config()
    with pytest.raises(SystemExit) as exc:
        cx.main(["a@x.org"])
    assert exc.value.code == 1
    assert "codex-as login a@x.org" in capsys.readouterr().out
    assert execs == []


def test_launch_sets_codex_home_and_args(home, shared, execs):
    _write_config()
    (shared / "config.toml").write_text("x")
    cfg = _login("a@x.org")
    with pytest.raises(SystemExit):
        cx.main(["Work", "--", "resume", "--last"])
    [(file, args, env)] = execs
    assert file == "/fake/bin/codex"
    assert args == ["codex", "resume", "--last"]
    assert env["CODEX_HOME"] == str(cfg)
    assert (cfg / "config.toml").is_symlink()


def test_launch_default_uses_unresolved_link(home, execs):
    _write_config()
    _login("a@x.org")
    assert cx.cmd_set_default("a@x.org") == 0
    with pytest.raises(SystemExit):
        cx.main(["default", "--", "exec", "hi"])
    [(_, args, env)] = execs
    assert env["CODEX_HOME"] == str(home / "accounts" / "default")
    assert args == ["codex", "exec", "hi"]


def test_launch_default_without_default(home, execs):
    _write_config()
    assert cx.main(["default"]) == 1
    assert execs == []


def test_main_rejects_flags_before_separator(home):
    assert cx.main(["--resume"]) == 2


# --- login ------------------------------------------------------------------

def test_login_refuses_default(home, execs):
    _write_config()
    assert cx.main(["login", "default"]) == 2
    assert execs == []


def test_login_execs_codex_login_with_args(home, shared, execs):
    _write_config()
    (shared / "config.toml").write_text("x")
    with pytest.raises(SystemExit):
        cx.main(["login", "Home", "--", "--device-auth"])
    [(_, args, env)] = execs
    assert args == ["codex", "login", "--device-auth"]
    cfg = home / "accounts" / "c@y.org"
    assert env["CODEX_HOME"] == str(cfg)
    assert (cfg / "config.toml").is_symlink()


def test_login_existing_creds_declined(home, execs, monkeypatch):
    _write_config()
    _login("a@x.org")
    monkeypatch.setattr("builtins.input", lambda _prompt: "n")
    assert cx.main(["login", "a@x.org"]) == 1
    assert execs == []


def test_login_existing_creds_logs_out_first(home, execs, monkeypatch):
    _write_config()
    cfg = _login("a@x.org")
    monkeypatch.setattr("builtins.input", lambda _prompt: "y")
    runs = []
    monkeypatch.setattr(cx.subprocess, "run",
                        lambda args, env, **_kw: runs.append((args, env["CODEX_HOME"])))
    with pytest.raises(SystemExit):
        cx.main(["login", "a@x.org"])
    assert runs == [(["/fake/bin/codex", "logout"], str(cfg))]
    assert execs[0][1] == ["codex", "login"]


# --- default ----------------------------------------------------------------

def test_set_default_refuses_account_without_creds(home):
    _write_config()
    assert cx.cmd_set_default("a@x.org") == 1
    assert not os.path.lexists(home / "accounts" / "default")


def test_set_default_relative_symlink_and_get_default(home, capsys):
    _write_config()
    _login("a@x.org")
    _login("b@x.org")
    assert cx.cmd_set_default("Work") == 0
    link = home / "accounts" / "default"
    assert os.readlink(link) == "a@x.org"
    assert cx.cmd_set_default("b@x.org") == 0
    assert os.readlink(link) == "b@x.org"
    assert sorted(p.name for p in (home / "accounts").iterdir()) == [
        "a@x.org", "b@x.org", "c@y.org", "default"]
    capsys.readouterr()
    assert cx.cmd_get_default() == 0
    assert capsys.readouterr().out.strip() == "b@x.org"


def test_get_default_none(home, capsys):
    _write_config()
    assert cx.cmd_get_default() == 0
    assert capsys.readouterr().out.strip() == "none"


def test_set_default_refuses_regular_dir(home):
    _write_config()
    _login("a@x.org")
    (home / "accounts" / "default").mkdir()
    assert cx.cmd_set_default("a@x.org") == 1
    assert not (home / "accounts" / "default").is_symlink()


def test_set_default_links_every_account(home, shared):
    _write_config()
    (shared / "config.toml").write_text("x")
    _login("a@x.org")
    assert cx.cmd_set_default("a@x.org") == 0
    for email, _ in USERS:
        assert (home / "accounts" / email / "config.toml").is_symlink()


def test_set_default_custom_link_name(home, monkeypatch):
    monkeypatch.setenv("CODEX_AS_DEFAULT_LINK", "default-alice")
    _write_config()
    _login("a@x.org")
    assert cx.cmd_set_default("a@x.org") == 0
    assert os.readlink(home / "accounts" / "default-alice") == "a@x.org"
    assert not os.path.lexists(home / "accounts" / "default")


def test_invalid_default_link_name_exits(monkeypatch):
    monkeypatch.setenv("CODEX_AS_DEFAULT_LINK", "../evil")
    with pytest.raises(SystemExit, match="invalid"):
        cx.default_link_name()


def test_set_default_waits_for_auth_lock(home):
    _write_config()
    old = _login("a@x.org")
    _login("b@x.org")
    assert cx.cmd_set_default("a@x.org") == 0
    lock = old / "auth.json.lock"
    lock.write_text("")
    fd = os.open(lock, os.O_RDWR)
    fcntl.flock(fd, fcntl.LOCK_EX)
    released = []

    def release():
        time.sleep(0.6)
        released.append(time.monotonic())
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)

    t = threading.Thread(target=release)
    t.start()
    assert cx.cmd_set_default("b@x.org") == 0
    t.join()
    assert released
    assert os.readlink(home / "accounts" / "default") == "b@x.org"


def test_auth_locks_timeout(home):
    cfg = _login("a@x.org")
    lock = cfg / "auth.lock"
    lock.write_text("")
    fd = os.open(lock, os.O_RDWR)
    fcntl.flock(fd, fcntl.LOCK_EX)
    try:
        with pytest.raises(cx.LockTimeout), cx.auth_locks(cfg, timeout=0.2, poll=0.05):
            pass
    finally:
        os.close(fd)


def test_auth_locks_does_not_create_missing(home):
    cfg = _login("a@x.org")
    with cx.auth_locks(cfg):
        pass
    assert not (cfg / "auth.lock").exists()
    assert not (cfg / "auth.json.lock").exists()


def test_count_default_sessions_fake_proc(tmp_path):
    proc = tmp_path / "proc"
    link = "/data/accounts/default"

    def mk(pid, ppid, codex_home):
        d = proc / str(pid)
        d.mkdir(parents=True)
        env = b"PATH=/bin\0" + (f"CODEX_HOME={codex_home}".encode() if codex_home else b"")
        (d / "environ").write_bytes(env + b"\0")
        (d / "stat").write_text(f"{pid} (codex) S {ppid} 0 0")

    mk(10, 1, link)
    mk(11, 10, link)          # child of a counted process
    mk(20, 1, link + "/")     # trailing slash still matches
    mk(30, 1, "/data/accounts/a@x.org")
    mk(40, 1, None)
    assert cx.count_default_sessions(Path(link), proc_root=proc) == 2


# --- accounts ---------------------------------------------------------------

def test_accounts_json(home, capsys):
    _write_config()
    _login("a@x.org")
    assert cx.cmd_set_default("a@x.org") == 0
    capsys.readouterr()
    assert cx.main(["accounts", "--json"]) == 0
    data = json.loads(capsys.readouterr().out)
    assert data == {"accounts": [
        {"email": "a@x.org", "label": "Work", "creds": True, "default": True},
        {"email": "b@x.org", "label": None, "creds": False, "default": False},
        {"email": "c@y.org", "label": "Home", "creds": False, "default": False},
    ]}


def test_accounts_rejects_extra_args(home):
    _write_config()
    assert cx.main(["accounts", "--bogus"]) == 2


# --- exec hand-off to the shell launcher -------------------------------------

NASTY = ["a b", "it's", 'say "hi"', "$HOME", "`id`", "line1\nline2", "--flag=x y", ""]


def _source(exec_file: Path) -> list[str]:
    """Source the exec file with sh; return [CODEX_HOME, exe, *args]."""
    out = subprocess.run(
        ["sh", "-c", '. "$1"; printf "%s\\0" "$CODEX_HOME" "$@"', "sh", str(exec_file)],
        capture_output=True, check=True,
    ).stdout.decode()
    return out.split("\0")[:-1]


@pytest.fixture
def exec_file(tmp_path, monkeypatch):
    f = tmp_path / "exec.sh"
    monkeypatch.setenv("CODEX_AS_EXEC_FILE", str(f))
    monkeypatch.delenv("CODEX_HOME", raising=False)
    return f


def test_launch_writes_exec_file(home, execs, exec_file):
    _write_config()
    cfg = _login("a@x.org")
    with pytest.raises(SystemExit) as exc:
        cx.launch("a@x.org", NASTY)
    assert exc.value.code == 0
    assert execs == []
    assert _source(exec_file) == [str(cfg), "/fake/bin/codex", *NASTY]
    assert "CODEX_AS_EXEC_FILE" not in exec_file.read_text()


def test_launch_default_writes_exec_file(home, execs, exec_file):
    _write_config()
    _login("a@x.org")
    assert cx.cmd_set_default("a@x.org") == 0
    with pytest.raises(SystemExit) as exc:
        cx.launch_default(NASTY)
    assert exc.value.code == 0
    assert execs == []
    assert _source(exec_file) == [str(home / "accounts" / "default"),
                                  "/fake/bin/codex", *NASTY]


def test_login_writes_exec_file(home, execs, exec_file):
    _write_config()
    with pytest.raises(SystemExit) as exc:
        cx.cmd_login("Home", NASTY)
    assert exc.value.code == 0
    assert execs == []
    assert _source(exec_file) == [str(home / "accounts" / "c@y.org"),
                                  "/fake/bin/codex", "login", *NASTY]


def test_exec_codex_exports_changes_and_unsets_removed(exec_file, monkeypatch):
    monkeypatch.setenv("CODEX_AS_KEEP", "same")
    monkeypatch.setenv("CODEX_AS_GONE", "x")
    env = {k: v for k, v in os.environ.items() if k != "CODEX_AS_GONE"}
    env["CODEX_AS_NEW"] = "it's $new"
    with pytest.raises(SystemExit):
        cx.exec_codex("/bin/x", ["argv0", "a"], env)
    lines = exec_file.read_text().splitlines()
    assert lines == ["export CODEX_AS_NEW='it'\"'\"'s $new'",
                     "unset CODEX_AS_GONE",
                     "set -- /bin/x a"]


# --- shell launcher (end to end) -------------------------------------------

needs_uv = pytest.mark.skipif(shutil.which("uv") is None, reason="uv not on PATH")


@pytest.fixture
def launcher_env(tmp_path, home, shared):
    """Env for running commands/codex-as with a recording stub first on PATH."""
    bindir = tmp_path / "bin"
    bindir.mkdir()
    out = tmp_path / "stub.out"
    stub = bindir / "codex"
    stub.write_text(
        "#!/bin/sh\n"
        "{\n"
        "  printf '%s\\0' \"$$\" \"$CODEX_HOME\" \"${CODEX_AS_EXEC_FILE+set}\"\n"
        "  printf '%s\\0' \"$@\"\n"
        f"}} > {shlex.quote(str(out))}\n"
    )
    stub.chmod(0o755)
    tmpdir = tmp_path / "tmpdir"
    tmpdir.mkdir()
    env = {k: v for k, v in os.environ.items()
           if k not in ("CODEX_HOME", "CODEX_AS_EXEC_FILE", "CODEX_AS_DEFAULT_LINK")}
    env.update(PATH=f"{bindir}{os.pathsep}{env.get('PATH', '')}",
               CODEX_AS_HOME=str(home), CODEX_AS_SHARED=str(shared), TMPDIR=str(tmpdir))
    return env, out, tmpdir


def _run_launcher(args: list[str], env: dict) -> tuple[subprocess.Popen, str]:
    proc = subprocess.Popen([str(_COMMANDS / "codex-as"), *args], env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, text=True)
    output, _ = proc.communicate(timeout=300)
    return proc, output


@needs_uv
def test_launcher_execs_codex_in_its_own_process(home, launcher_env):
    env, out, tmpdir = launcher_env
    _write_config()
    cfg = _login("a@x.org")
    proc, output = _run_launcher(["a@x.org", "--", *NASTY], env)
    assert proc.returncode == 0, output
    pid, codex_home, exec_file_set, *args = out.read_bytes().decode().split("\0")[:-1]
    assert int(pid) == proc.pid
    assert codex_home == str(cfg)
    assert exec_file_set == ""
    assert args == NASTY
    assert list(tmpdir.glob("codex-as.*")) == []


@needs_uv
@pytest.mark.skipif(sys.platform != "linux", reason="Linux /proc behavior")
def test_launcher_keeps_parent_named_codex_in_a_terminal(home, launcher_env, tmp_path):
    env, out, tmpdir = launcher_env
    _write_config()
    _login("a@x.org")
    parent = tmp_path / "parent"
    with (tmp_path / "bin" / "codex").open("a") as stub:
        stub.write(f"{{ echo $PPID; cat /proc/$PPID/comm; readlink /proc/$PPID/cwd; }} "
                   f"> {shlex.quote(str(parent))}\nexit 7\n")
    master, slave = pty.openpty()
    drain = threading.Thread(target=_drain, args=(master,), daemon=True)
    drain.start()
    try:
        proc = subprocess.Popen([str(_COMMANDS / "codex-as"), "a@x.org", "--", *NASTY],
                                env=env, cwd=tmp_path, stdin=slave, stdout=slave, stderr=slave)
        try:
            assert proc.wait(timeout=300) == 7
        finally:
            proc.kill()
    finally:
        os.close(slave)
        drain.join(timeout=5)
        os.close(master)
    pid, _, _, *args = out.read_bytes().decode().split("\0")[:-1]
    assert int(pid) != proc.pid
    assert args == NASTY
    assert parent.read_text().splitlines() == [str(proc.pid), "codex", str(tmp_path)]
    assert list(tmpdir.glob("codex-as.*")) == []


def _drain(fd: int) -> None:
    try:
        while os.read(fd, 4096):
            pass
    except OSError:  # every slave end is closed
        pass


@needs_uv
def test_launcher_python_failure_skips_codex(launcher_env):
    env, out, tmpdir = launcher_env
    _write_config()
    proc, output = _run_launcher(["nobody@zzz.org"], env)
    assert proc.returncode != 0, output
    assert not out.exists()
    assert list(tmpdir.glob("codex-as.*")) == []
