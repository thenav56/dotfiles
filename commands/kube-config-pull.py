#!/usr/bin/env -S uv run --script
# /// script
# dependencies = [
#   "rich",
# ]
# ///
"""Pull every 1Password Document tagged k8s/kubeconfig into DESTINATION_DIR.

  kube-config-pull.py                   with the local op (1Password app on this machine)
  kube-config-pull.py --use-op-remote   over SSH, through op-remote: the Mac lists and
                                        downloads them after one approval + Touch ID there
                                        (its allowlist needs `- tag: k8s/kubeconfig` for this host)

The directory is created 0700; files are written 0600.
"""

import argparse
import asyncio
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from rich.console import Console
from rich.progress import Progress, SpinnerColumn, TextColumn

DESTINATION_DIR = Path("/tmp/1password-dumps/kube-configs")
TAG = "k8s/kubeconfig"
CONCURRENCY = 5

console = Console()


def private_dir(path):
    """Create path (and its parent) 0700, or tighten it if it is ours. /tmp is
    shared, so a directory owned by someone else is refused."""
    for d in (path.parent, path):
        try:
            d.mkdir(mode=0o700)
        except FileExistsError:
            pass
        st = d.lstat()
        if not d.is_dir() or d.is_symlink() or st.st_uid != os.getuid():
            sys.exit(f"{d} is not a directory owned by you; refusing to write kubeconfigs there")
        if st.st_mode & 0o077:
            d.chmod(0o700)


def output_path(title):
    return DESTINATION_DIR / f"{title.replace('/', '_')}.yaml"


def write_private(path, data):
    """Replace path atomically with a new 0600 file (never through a symlink)."""
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".kube-config-pull.")  # 0600
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    except BaseException:
        os.unlink(tmp)
        raise


# ---------------------------------------------------------------- local op

async def run_cmd(*args):
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    stdout, _ = await proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(f"Command failed: {' '.join(args)}")
    return stdout.decode()


async def download_document(item, sem, progress, task_id):
    async with sem:
        item_title = item["title"]
        progress.update(task_id, description=f"[yellow]{item_title} (downloading)[/yellow]")
        proc = await asyncio.create_subprocess_exec(
            "op", "document", "get", item["id"],
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        content, _ = await proc.communicate()
        if proc.returncode == 0:
            write_private(output_path(item_title), content)
            description = f"[green]{item_title} (done)[/green]"
        else:
            description = f"[red]{item_title} (failed)[/red]"
        progress.update(task_id, description=description, completed=1, total=1, refresh=True)


async def pull_with_local_op():
    output = await run_cmd("op", "item", "list", "--categories", "Document", "--tags", TAG, "--format=json")
    items = json.loads(output)
    sem = asyncio.Semaphore(CONCURRENCY)
    progress = Progress(SpinnerColumn(finished_text="[green]✔[/green]"), TextColumn("{task.description}"))
    with progress:
        tasks = []
        for item in items:
            task_id = progress.add_task(f"[grey]{item['title']} (queued)[/grey]", total=None)
            tasks.append(asyncio.create_task(download_document(item, sem, progress, task_id)))
        await asyncio.gather(*tasks)


# ---------------------------------------------------------------- op-remote

def pull_with_op_remote():
    sibling = Path(__file__).resolve().parent / "op-remote"  # the copy shipped alongside, if any
    op_remote = str(sibling) if sibling.is_file() else shutil.which("op-remote")
    if not op_remote:
        sys.exit("op-remote not found next to this script or on PATH")
    with console.status("Waiting for the Mac: approve the dialog, then Touch ID…"):
        # op-remote's own errors (refused, denied, no Mac) go straight to stderr.
        result = subprocess.run([op_remote, "documents", "--tag", TAG], stdout=subprocess.PIPE)
    if result.returncode != 0:
        sys.exit(result.returncode)
    documents = json.loads(result.stdout)
    if not documents:
        console.print(f"[yellow]No documents tagged {TAG}[/yellow]")
    for doc in documents:
        title = doc["title"]
        if not doc["ok"]:
            console.print(f"[red]✘ {title} (failed on the Mac)[/red]")
            continue
        path = output_path(title)
        write_private(path, base64.b64decode(doc["content_base64"]))
        console.print(f"[green]✔[/green] {title} → {path}")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--use-op-remote", action="store_true",
                        help="fetch through op-remote from the Mac instead of the local op")
    args = parser.parse_args()
    private_dir(DESTINATION_DIR)
    if args.use_op_remote:
        pull_with_op_remote()
    else:
        asyncio.run(pull_with_local_op())


if __name__ == "__main__":
    main()
