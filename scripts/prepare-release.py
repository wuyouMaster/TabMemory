"""Assemble a draft from the two tag-push CI runs, using the runner's gh CLI."""
import hashlib
import json
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path, PurePosixPath

PACKAGES = {
    "macos-ci.yml": ("macOS-arm64.zip", "macOS-x86_64.zip"),
    "desktop-ci.yml": ("Windows-x86_64-setup.exe", "Linux-amd64.deb", "Linux-arm64.deb"),
}


def gh(*args, output=None):
    return subprocess.run(["gh", *args], check=True, stdout=output or subprocess.PIPE).stdout


def api(path):
    return json.loads(gh("api", path))


def pages(path, key=None):
    data = json.loads(gh("api", "--paginate", "--slurp", path))
    return [item for page in data for item in (page[key] if key else page)]


def summary(message):
    print(message, flush=True)
    if path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(path, "a", encoding="utf-8") as file:
            file.write(message + "\n\n")


def tag_commit(base, tag):
    # An exact match is necessary: the matching-refs endpoint uses a prefix.
    refs = api(f"{base}/git/matching-refs/tags/{tag}")
    ref = next((r for r in refs if r["ref"] == f"refs/tags/{tag}"), None)
    if ref is None:
        return None
    obj = ref["object"]
    while obj["type"] == "tag":
        obj = api(f"{base}/git/tags/{obj['sha']}")["object"]
    if obj["type"] != "commit":
        raise ValueError(f"{tag} does not resolve to a commit")
    return obj["sha"]


def latest_run(base, repo, workflow, tag, sha):
    runs = pages(f"{base}/actions/workflows/{workflow}/runs?event=push&head_sha={sha}&per_page=100",
                 "workflow_runs")
    matching = [r for r in runs if r["head_branch"] == tag and r["head_sha"] == sha
                and r["event"] == "push" and (r["head_repository"] or {}).get("full_name") == repo]
    return max(matching, key=lambda r: (r["run_number"], r["run_attempt"]), default=None)


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def save_payload(raw, name, dest):
    # archive:false returns the original bytes, including a macOS ZIP as-is.
    # A legacy wrapper contains exactly one file under its known artifact name.
    with raw.open("rb") as file:
        is_zip = file.read(4) == b"PK\x03\x04"
    if is_zip:
        with zipfile.ZipFile(raw) as archive:
            if archive.namelist() == [name]:
                with archive.open(name) as source, dest.open("wb") as output:
                    shutil.copyfileobj(source, output)
                return
    raw.replace(dest)


def check_package(path, suffix, version):
    if suffix.startswith("macOS-"):
        plist = "TabMemory.app/Contents/Info.plist"
        with zipfile.ZipFile(path) as archive:
            for member in archive.namelist():
                p = PurePosixPath(member)
                if p.is_absolute() or ".." in p.parts or "\\" in member:
                    raise ValueError(f"Unsafe ZIP member in {path.name}")
            if archive.namelist().count(plist) != 1:
                raise ValueError(f"Missing or duplicate application plist in {path.name}")
            if plistlib.loads(archive.read(plist))["CFBundleShortVersionString"] != version:
                raise ValueError(f"Wrong macOS version in {path.name}")
    elif suffix.endswith(".deb"):
        arch = suffix.removeprefix("Linux-").removesuffix(".deb")
        metadata = subprocess.check_output(
            ["dpkg-deb", "--show", "--showformat=${Package} ${Version} ${Architecture}", path],
            text=True)
        if metadata != f"tabmemory {version} {arch}":
            raise ValueError(f"Unexpected Debian metadata in {path.name}: {metadata}")
    else:
        with path.open("rb") as exe:
            if exe.read(2) != b"MZ":
                raise ValueError(f"Invalid Windows installer in {path.name}")


def collect(base, run, suffixes, tag, folder):
    prefix = "TabMemory-"
    version = tag[1:]
    artifacts = pages(f"{base}/actions/runs/{run['id']}/artifacts?per_page=100", "artifacts")
    names = [a["name"] for a in artifacts]
    if sorted(names) != sorted(prefix + s for s in suffixes):
        raise ValueError(f"Unexpected artifacts for {run['html_url']}: {names}")
    result = []
    for a in artifacts:
        name = a["name"]
        if a["expired"] or not re.fullmatch(r"sha256:[0-9a-f]{64}", a.get("digest") or ""):
            raise ValueError(f"Missing digest or expired artifact: {name}")
        raw = folder / "download.tmp"
        with raw.open("wb") as file:
            gh("api", f"{base}/actions/artifacts/{a['id']}/zip", output=file)
        if f"sha256:{sha256(raw)}" != a["digest"]:
            raise ValueError(f"Artifact digest mismatch for {name}")
        suffix = name.removeprefix(prefix)
        dest = folder / f"{prefix}{version}-{suffix}"
        save_payload(raw, name, dest)
        raw.unlink(missing_ok=True)
        check_package(dest, suffix, version)
        result.append({"name": dest.name, "sha256": sha256(dest), "artifact_name": name,
                       "artifact_id": a["id"], "artifact_digest": a["digest"],
                       "run_id": run["id"], "run_attempt": run["run_attempt"]})
    return result


def find_release(base, tag):
    return next((r for r in pages(f"{base}/releases?per_page=100") if r["tag_name"] == tag), None)


def missing_assets(release, files):
    expected = {p.name: "sha256:" + sha256(p) for p in files}
    uploaded = {asset["name"]: asset.get("digest") for asset in release["assets"]}
    extra = sorted(uploaded.keys() - expected.keys())
    if extra:
        raise ValueError(f"Unexpected assets in existing release: {extra}")
    for name, digest in uploaded.items():
        if digest != expected[name]:
            raise ValueError(f"Existing release asset digest mismatch: {name}")
    return [p for p in files if p.name not in uploaded]


def draft(repo, base, tag, notes, files):
    release = find_release(base, tag)
    if release and not release["draft"]:
        summary(f"{tag} is already published. {release['html_url']}")
        return
    if release:
        # Preserve user-edited notes and all previously uploaded bytes.
        pending = missing_assets(release, files)
        if pending:
            if not api(f"{base}/releases/{release['id']}")["draft"]:
                raise ValueError(f"{tag} was published before the upload; stopping")
            gh("release", "upload", tag, "--repo", repo, *map(str, pending))
    else:
        gh("release", "create", tag, "--repo", repo, "--draft", "--verify-tag",
           "--title", f"TabMemory {tag}", "--notes-file", str(notes), *map(str, files))
    result = find_release(base, tag)
    if not result or missing_assets(result, files):
        raise ValueError("Release assets are missing; rerun to resume the draft")
    summary(f"[{tag} release]({result['html_url']})\n\n" + "\n".join(f"- {p.name}" for p in files))


def main():
    repo, tag = os.environ["GITHUB_REPOSITORY"], os.environ["RELEASE_TAG"]
    automatic = os.environ["GITHUB_EVENT_NAME"] == "workflow_run"
    if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag):
        if automatic:
            return
        raise ValueError("Expected an existing tag in vX.Y.Z format")
    base = f"repos/{repo}"
    sha = tag_commit(base, tag)
    if not sha or (automatic and sha != os.environ["TRIGGER_SHA"]):
        if automatic:
            summary(f"Skipping push without a matching current {tag} tag and commit.")
            return
        raise ValueError(f"Cannot find tag {tag}")
    # workflow_run supplies head_branch without refs/heads or refs/tags.
    if any(r["ref"] == f"refs/heads/{tag}" for r in api(f"{base}/git/matching-refs/heads/{tag}")):
        raise ValueError(f"Ambiguous CI ref: both a branch and a tag are named {tag}")
    runs = {}
    missing = []
    for workflow in PACKAGES:
        run = latest_run(base, repo, workflow, tag, sha)
        if run and run["status"] == "completed" and run["conclusion"] == "success":
            runs[workflow] = run
        else:
            status = (run["conclusion"] or run["status"]) if run else "missing"
            missing.append(f"{workflow} ({status})")
    if missing:
        message = f"{tag} needs successful tag CI at {sha}: " + ", ".join(missing)
        if automatic:
            summary(message)
            return
        raise ValueError(message)
    notes = Path(f"docs/releases/{tag}.md")
    if not notes.is_file():
        raise ValueError(f"Missing release notes: {notes}")
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        assets = []
        for workflow, run in runs.items():
            assets.extend(collect(base, run, PACKAGES[workflow], tag, folder))
        assets.sort(key=lambda a: a["name"])
        provenance = {"repository": repo, "tag": tag, "commit": sha,
                      "runs": [{"workflow": w, "id": r["id"], "attempt": r["run_attempt"],
                                "url": r["html_url"]} for w, r in runs.items()], "assets": assets}
        record = folder / "provenance.json"
        record.write_text(json.dumps(provenance, indent=2) + "\n", encoding="utf-8")
        files = [folder / a["name"] for a in assets] + [record]
        sums = folder / "SHA256SUMS.txt"
        sums.write_text("".join(f"{sha256(p)}  {p.name}\n" for p in files), encoding="utf-8")
        if tag_commit(base, tag) != sha:
            raise ValueError(f"{tag} moved during verification")
        draft(repo, base, tag, notes, files + [sums])


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, zipfile.BadZipFile, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
