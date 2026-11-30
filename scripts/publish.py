import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path


def gh(*arguments):
    return subprocess.check_output(["gh", *arguments], text=True).strip()


def release_state(repo, tag):
    owner, name = repo.split("/")
    query = """
        query($owner: String!, $name: String!, $tag: String!, $ref: String!) {
          repository(owner: $owner, name: $name) {
            ref(qualifiedName: $ref) { target { oid } }
            release(tagName: $tag) { databaseId isDraft }
            latestRelease { tagName }
          }
        }
    """
    result = gh("api", "graphql", "-f", f"query={query}", "-f", f"owner={owner}", "-f", f"name={name}",
                "-f", f"tag={tag}", "-f", f"ref=refs/tags/{tag}")
    return json.loads(result)["data"]["repository"]


def publish(version):
    repo = os.environ["GITHUB_REPOSITORY"]
    commit = os.environ["GITHUB_SHA"]
    tag = f"v{version}"
    assets = [Path("dist") / f"capster-{browser}.zip" for browser in ("chromium", "firefox")]
    digests = {path.name: "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest() for path in assets}
    state = release_state(repo, tag)
    if state["ref"] is None:
        gh("api", "--method", "POST", f"repos/{repo}/git/refs", "-f", f"ref=refs/tags/{tag}", "-f", f"sha={commit}")
    elif state["ref"]["target"]["oid"] != commit:
        raise SystemExit(f"Tag {tag} already points to a different commit")

    release = state["release"]
    if release is None:
        gh("release", "create", tag, "--verify-tag", "--draft", "--title", f"Capster {version}",
           "--notes", "Download the ZIP for your browser.")
        release = release_state(repo, tag)["release"]

    endpoint = f"repos/{repo}/releases/{release['databaseId']}/assets"
    if release["isDraft"]:
        gh("release", "upload", tag, *assets, "--clobber")
    uploaded = {asset["name"]: asset["digest"] for asset in json.loads(gh("api", endpoint))}
    if set(uploaded) != set(digests) or not all(uploaded.values()):
        raise SystemExit(f"Release {tag} is missing verified browser assets")
    if release["isDraft"]:
        if uploaded != digests:
            raise SystemExit(f"Release {tag} assets differ from the tested ZIPs")
        latest = state["latestRelease"]
        make_latest = not latest or version_parts(tag) > version_parts(latest["tagName"])
        gh("release", "edit", tag, "--draft=false", f"--latest={str(make_latest).lower()}")
    print(f"Published {tag} at {commit}")


def version_parts(tag):
    return tuple(map(int, tag.removeprefix("v").split(".")))


if __name__ == "__main__":
    publish(sys.argv[1])
