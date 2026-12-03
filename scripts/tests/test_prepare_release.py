import importlib.util
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

SCRIPT = Path(__file__).resolve().parents[1] / "prepare-release.py"
spec = importlib.util.spec_from_file_location("prepare_release", SCRIPT)
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReleaseTests(unittest.TestCase):
    def test_tag_peels_annotated_tag_to_commit(self):
        first = [{"ref": "refs/tags/v1.2.3", "object": {"type": "tag", "sha": "abc"}}]
        last = {"object": {"type": "commit", "sha": "def"}}
        with patch.object(release, "api", side_effect=[first, last]):
            self.assertEqual(release.tag_commit("repo", "v1.2.3"), "def")

    def test_latest_run_requires_own_repo_push_to_tag_at_exact_sha(self):
        target = dict(head_branch="v1.2.3", head_sha="abc", event="push", run_number=5,
                      run_attempt=1, head_repository={"full_name": "owner/repo"})
        rejected = [dict(target, run_number=6, **change) for change in (
            {"event": "pull_request"}, {"head_sha": "old"}, {"head_branch": "main"},
            {"head_repository": {"full_name": "fork/repo"}})]
        with patch.object(release, "pages", return_value=[target, *rejected, dict(target, run_number=4)]):
            self.assertEqual(release.latest_run("base", "owner/repo", "ci", "v1.2.3", "abc"), target)

    def test_missing_ci_waits_for_auto_and_fails_manual(self):
        env = dict(GITHUB_REPOSITORY="owner/repo", RELEASE_TAG="v1.2.3",
                   TRIGGER_SHA="abc", GITHUB_EVENT_NAME="workflow_run")
        with patch.dict(os.environ, env), patch.object(release, "tag_commit", return_value="abc"), \
             patch.object(release, "api", return_value=[]), patch.object(release, "latest_run", return_value=None), \
             patch.object(release, "summary") as summary, patch.object(release, "gh") as gh:
            release.main()
            summary.assert_called_once()
            os.environ["GITHUB_EVENT_NAME"] = "workflow_dispatch"
            with self.assertRaisesRegex(ValueError, r"macos-ci.yml \(missing\)"):
                release.main()
            gh.assert_not_called()

    def test_published_release_is_untouched(self):
        info = {"draft": False, "html_url": "url"}
        with patch.object(release, "find_release", return_value=info), \
             patch.object(release, "gh") as gh, patch.object(release, "summary"):
            release.draft("repo", "base", "v1.2.3", None, [])
            gh.assert_not_called()

    def test_draft_resumes_only_missing_files_and_rejects_conflicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            files = [Path(tmp) / name for name in ("archive.zip", "SHA256SUMS.txt")]
            for p in files:
                p.write_bytes(p.name.encode())
            assets = [{"name": p.name, "digest": "sha256:" + release.sha256(p)} for p in files]
            complete = dict(draft=True, id=10, assets=assets, html_url="url", body="user notes")
            partial = dict(complete, assets=assets[:1])
            with patch.object(release, "find_release", side_effect=[partial, complete]), \
                 patch.object(release, "api", return_value=partial), patch.object(release, "summary"), \
                 patch.object(release, "gh") as gh:
                release.draft("repo", "base", "v1.2.3", None, files)
                gh.assert_called_once_with("release", "upload", "v1.2.3", "--repo", "repo", str(files[1]))
            extra = assets + [{"name": "old.zip", "digest": ""}]
            for bad in ([dict(assets[0], digest="sha256:bad")], extra):
                with self.subTest(assets=bad), patch.object(release, "find_release", return_value=dict(complete, assets=bad)), \
                     patch.object(release, "gh") as gh:
                    with self.assertRaises(ValueError):
                        release.draft("repo", "base", "v1.2.3", None, files)
                    gh.assert_not_called()
            with patch.object(release, "find_release", side_effect=[complete, dict(complete, assets=extra)]), \
                 self.assertRaisesRegex(ValueError, "Unexpected assets"):
                release.draft("repo", "base", "v1.2.3", None, files)

    def test_raw_zip_single_file_wrapper_and_traversal(self):
        with tempfile.TemporaryDirectory() as tmp:
            raw, out = Path(tmp) / "raw", Path(tmp) / "out"
            name = "TabMemory-macOS-arm64.zip"
            with zipfile.ZipFile(raw, "w") as z:
                z.writestr("TabMemory.app/Contents/Info.plist", b"payload")
            original = raw.read_bytes()
            release.save_payload(raw, name, out)
            self.assertEqual(out.read_bytes(), original)
            with zipfile.ZipFile(raw, "w") as z:
                z.writestr(name, original)
            release.save_payload(raw, name, out)
            self.assertEqual(out.read_bytes(), original)
            with zipfile.ZipFile(raw, "w") as z:
                z.writestr("../escape", b"outside")
            release.save_payload(raw, name, out)
            with self.assertRaisesRegex(ValueError, "Unsafe ZIP member"):
                release.check_package(out, "macOS-arm64.zip", "1.2.3")

    def test_download_digest_failure_precedes_packaging(self):
        artifact = {"id": 11, "name": "TabMemory-Linux-amd64.deb", "expired": False,
                    "digest": "sha256:" + "0" * 64}
        with tempfile.TemporaryDirectory() as tmp, patch.object(release, "pages", return_value=[artifact]), \
             patch.object(release, "gh", side_effect=lambda *args, output: output.write(b"corrupt")), \
             self.assertRaisesRegex(ValueError, "Artifact digest mismatch"):
            release.collect("repo", {"id": 1}, ["Linux-amd64.deb"], "v1.2.3", Path(tmp))


if __name__ == "__main__":
    unittest.main()
