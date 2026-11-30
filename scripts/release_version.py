import re
import subprocess
from pathlib import Path


def release_version(root: Path) -> str:
    def git(*arguments: str) -> str:
        return subprocess.check_output(["git", *arguments], cwd=root, text=True).strip()

    if git("rev-parse", "--is-shallow-repository") != "false":
        raise ValueError("Release version requires full Git history")

    base = (root / "VERSION").read_text(encoding="utf-8").strip()
    if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:\.(?:0|[1-9][0-9]*)){2}", base):
        raise ValueError("VERSION must contain a three-part numeric base version")

    additions = git(
        "log", "--first-parent", "--diff-filter=A", "--no-patch", "--format=%H", "HEAD", "--", "VERSION"
    ).splitlines()
    if not additions:
        raise ValueError("The release version epoch is missing from this commit's history")
    revision = git("rev-list", "--first-parent", "--count", f"{additions[-1]}..HEAD")
    version = f"{base}.{revision}"
    components = [int(component) for component in version.split(".")]
    if max(components) > 65535 or not any(components):
        raise ValueError(f"Version {version} is outside the browser manifest version range")
    return version
