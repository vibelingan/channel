"""Check project skill links offline. --install fetches one reviewed revision, only for this checkout."""

import argparse
import hashlib
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LOCK = json.loads(Path(__file__).with_name("quality-skills.lock.json").read_text())
REVISION = LOCK["revision"]
UPSTREAM = "https://github.com/orocsy/engineering-craft.git"
AUDITS = ("technical-seo-audit", "web-performance-audit")


def digest(data):
    return hashlib.sha256(data).hexdigest()


def check_files(folder):
    if not folder.is_dir() or folder.is_symlink():
        return False
    entries = list(folder.rglob("*"))
    if any(p.is_symlink() for p in entries):
        return False
    return {p.relative_to(folder).as_posix(): digest(p.read_bytes())
            for p in entries if p.is_file()} == LOCK["files"]


def download(target):
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        repo = Path(temp) / "git"
        repo.mkdir()
        stage = Path(temp) / "skills"
        env = {k: v for k, v in os.environ.items()
               if k not in {"GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"}}
        env["GIT_TERMINAL_PROMPT"] = "0"

        def git(*args):
            return subprocess.check_output(["git", *args], cwd=repo, timeout=90,
                                           env=env)

        git("init", "-q")
        git("fetch", "-q", "--no-tags", "--depth=1", UPSTREAM, REVISION)
        if git("rev-parse", "FETCH_HEAD").decode().strip() != REVISION:
            raise ValueError("Unexpected upstream revision")
        for name in LOCK["files"]:
            path = Path(name)
            if path.parts[0] not in AUDITS or ".." in path.parts or path.suffix != ".md":
                raise ValueError("Unexpected skill file")
            dest = stage / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(git("show", REVISION + ":skills/" + name))
        if not check_files(stage):
            raise ValueError("Skill checksums do not match the reviewed version")
        stage.rename(target)


def run(root, install=False):
    cache = root / ".quality-skills" / REVISION
    paths = {root / ".agents/skills/channel-seo": root / ".claude/skills/channel-seo"}
    for client in [".agents", ".claude"]:
        for name in AUDITS:
            paths[root / client / "skills" / name] = cache / name
    for directory in [cache.parent, *[p.parent for p in paths]]:
        if directory.resolve() != directory:
            raise ValueError(f"Refusing to write through a linked folder: {directory}")
    for dest, src in paths.items():
        if os.path.lexists(dest) and (not dest.is_symlink() or dest.resolve() != src):
            raise ValueError(f"Existing skill has another source, left untouched: {dest}")
    if install and not os.path.lexists(cache):
        download(cache)
    valid = check_files(cache)
    if install and not valid:
        raise ValueError("Existing cache differs. Inspect local files before updating.")
    ready = valid
    for dest, src in paths.items():
        if install and not os.path.lexists(dest) and (src / "SKILL.md").is_file():
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.symlink_to(os.path.relpath(src, dest.parent), target_is_directory=True)
        present = dest.is_symlink() and (dest / "SKILL.md").is_file()
        print(dest.relative_to(root), "present" if present else "missing")
        ready &= present
    print("Reviewed files", REVISION, "verified" if valid else "missing or different")
    return 0 if ready else 1


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--install", action="store_true")
    try:
        sys.exit(run(ROOT, parser.parse_args().install))
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        sys.exit(str(error))
