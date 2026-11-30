import json
import subprocess
from io import BytesIO
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile, ZipInfo

from release_version import release_version

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "extension"
DIST = ROOT / "dist"
PRIVATE_IDENTIFIERS = tuple(
    value.encode("ascii") for value in json.loads((ROOT / "scripts/private-identifiers.json").read_text())
)


def contains_identifier(data):
    lowercase = data.lower()
    return any(value in lowercase for value in PRIVATE_IDENTIFIERS)


FLAVOR_SUFFIXES = {"extension": "", "evil": "-evil"}


def read_icon(source, filename):
    data = (source / filename).read_bytes()
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise ValueError("Invalid release icon")
    offset = 8
    while offset + 12 <= len(data):
        size = int.from_bytes(data[offset:offset + 4], "big")
        kind = data[offset + 4:offset + 8]
        offset += 12 + size
        if kind == b"IEND" and size == 0 and offset == len(data):
            return data
        if kind not in (b"IHDR", b"PLTE", b"IDAT", b"tRNS", b"sRGB", b"gAMA", b"cHRM", b"bKGD", b"sBIT", b"pHYs"):
            raise ValueError("Unexpected metadata in release icon")
    raise ValueError("Invalid release icon length")


def release_archive(files):
    for name, data in files.items():
        if contains_identifier(name.encode()) or contains_identifier(data):
            raise ValueError("Personal identifier in a release member")
    for compression in (ZIP_DEFLATED, ZIP_STORED):
        buffer = BytesIO()
        with ZipFile(buffer, "w") as package:
            for name, data in sorted(files.items()):
                entry = ZipInfo(name)
                entry.create_system = 3
                entry.external_attr = 0o100644 << 16
                package.writestr(entry, data, compress_type=compression)
        content = buffer.getvalue()
        if not contains_identifier(content):
            return content
    raise ValueError("Personal identifier in ZIP metadata")


def build(flavor, browser, assets, version):
    source = ROOT / flavor
    suffix = FLAVOR_SUFFIXES[flavor]
    manifest = json.loads((source / "manifest.json").read_text(encoding="utf-8"))
    manifest["version"] = version
    manifest["content_scripts"][0]["js"] = ["content.js"]
    if "declarative_net_request" in manifest:
        manifest["declarative_net_request"]["rule_resources"][0]["path"] = "requests.json"
    manifest["background"] = {"service_worker": "background.js"}
    if browser == "firefox":
        manifest["background"] = {"scripts": ["background.js"]}
        gecko = {
            "id": "{0414e4dc-d886-4376-8b8f-881ff4d36468}",
            "strict_min_version": "140.0",
            "data_collection_permissions": {"required": ["none"]},
        }
        if "browser_specific_settings" in manifest:
            manifest["browser_specific_settings"].setdefault("gecko", gecko)
        else:
            manifest["browser_specific_settings"] = {"gecko": gecko}

    files = {"manifest.json": (json.dumps(manifest, indent=2) + "\n").encode()}
    files.update(assets)
    for name, license_file in (
        ("javascript-obfuscator", "LICENSE.BSD"),
        ("fflate", "LICENSE"),
        ("@noble/hashes", "LICENSE"),
    ):
        files[f"licenses/{name}.txt"] = (ROOT / "node_modules" / name / license_file).read_bytes()
    icon_source = source if (source / "icons").exists() else ROOT / "extension"
    for state in ("on", "off"):
        for size in manifest["icons"]:
            filename = f"icons/{state}-{size}.png"
            files[filename] = read_icon(icon_source, filename)

    archive = DIST / f"capster{suffix}-{browser}.zip"
    if contains_identifier(archive.name.encode()):
        raise ValueError("Personal identifier in release filename")
    archive.write_bytes(release_archive(files))
    print(archive.relative_to(ROOT))


if __name__ == "__main__":
    version = release_version(ROOT)
    DIST.mkdir(exist_ok=True)
    for flavor in ("extension", "evil"):
        bundles = subprocess.check_output(["node", ROOT / "scripts" / "bundle.mjs", flavor], cwd=ROOT)
        assets = {name: content.encode() for name, content in json.loads(bundles).items()}
        compiled = ROOT / flavor / "compiled"
        compiled.mkdir(exist_ok=True)
        for name, content in assets.items():
            (compiled / name).write_bytes(content)
        for browser in ("chromium", "firefox"):
            build(flavor, browser, assets, version)
    (DIST / "version.txt").write_text(version + "\n", encoding="utf-8")
