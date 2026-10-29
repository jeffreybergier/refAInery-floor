"""Launcher construction tests. No real Docker or 1Password calls here."""
import json
import tempfile
from pathlib import Path
import unittest
from unittest.mock import patch
import refinery


class CredentialTests(unittest.TestCase):
    def test_extracts_only_required_fields_and_rejects_missing_credentials(self):
        fields = [{"label": name, "value": value} for name, value in [
            ("OPENROUTER_API_KEY", "model-secret"),
            ("GITHUB_TOKEN", "github-secret"), ("password", "unrelated")]]
        with patch.object(refinery.subprocess, "run") as run:
            run.return_value.stdout = json.dumps({"fields": fields})
            self.assertEqual(refinery.production_credentials(), {
                "OPENROUTER_API_KEY": "model-secret", "GITHUB_TOKEN": "github-secret"})
            for missing in ("OPENROUTER_API_KEY", "GITHUB_TOKEN"):
                run.return_value.stdout = json.dumps({"fields": [
                    field for field in fields if field["label"] != missing]})
                with self.assertRaisesRegex(RuntimeError, missing):
                    refinery.production_credentials()


class LauncherTests(unittest.TestCase):
    def setUp(self):
        self.call = self.enterContext(patch.object(refinery.subprocess, "call", return_value=0))
        self.key = self.enterContext(patch.object(refinery, "production_credentials", return_value={
            "OPENROUTER_API_KEY": "test-secret", "GITHUB_TOKEN": "test-github-secret"}))

    def launch(self, *args):
        self.assertEqual(refinery.main(list(args)), 0)
        return self.call.call_args.args[0], self.call.call_args.kwargs["env"]

    @patch.dict("os.environ", {"GITHUB_TOKEN": "ambient-secret", "GH_TOKEN": "ambient-secret"})
    def test_test_actions_only_use_docker_and_test_mounts(self):
        for action in ["build", "serve", "run", "check", "reset"]:
            with self.subTest(action=action):
                command, env = self.launch("test", action)
                self.assertEqual(command[:2], ["docker", "compose"])
                self.assertEqual(env["REFAINERY_ENV"], "test")
                self.assertTrue(env["REFAINERY_HOST_STORAGE"].endswith("refAInery-storage/test"))
                self.assertEqual(env["OPENROUTER_API_KEY"], "")
                self.assertEqual(env["GITHUB_TOKEN"], "")
                self.assertEqual(env["GH_TOKEN"], "")
                self.assertEqual(env["REFAINERY_GIT_ROOT"], "")
                self.assertFalse(any(":/storage-repo" in part for part in command))
        self.key.assert_not_called()

    def test_prod_view_does_not_require_1password(self):
        command, env = self.launch("prod", "serve", "--port", "8090")
        self.assertIn("--service-ports", command)
        self.assertEqual(env["REFAINERY_ENV"], "prod")
        self.assertEqual(env["REFAINERY_PORT"], "8090")
        self.assertEqual(env["REFAINERY_GIT_ROOT"], "")
        self.assertFalse(any(":/storage-repo" in part for part in command))
        self.key.assert_not_called()

    def test_prod_run_mounts_prompt_and_passes_key_only_in_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            prompt = Path(directory) / "request.md"
            prompt.write_text("Test")
            command, env = self.launch("prod", "run", "--prompt-file", str(prompt))
            self.assertIn(f"{prompt}:/app/request.md:ro", command)
            self.assertEqual(env["OPENROUTER_API_KEY"], "test-secret")
            self.assertEqual(env["GITHUB_TOKEN"], "test-github-secret")
            self.assertNotIn("test-github-secret", " ".join(command))
            self.assertEqual(env["REFAINERY_GIT_ROOT"], "/storage-repo")
            self.assertIn(f"{refinery.ROOT.parent / 'refAInery-storage'}:/storage-repo", command)
            self.assertNotIn("test-secret", " ".join(command))
            self.assertEqual(command[-4:], ["node", "source/run-once.ts", "--prompt-file", "/app/request.md"])
        self.key.assert_called_once()

    def test_archive_mounts_git_without_requesting_credentials(self):
        command, env = self.launch("prod", "archive", "--run-id", "run-example")
        self.assertEqual(command[-4:], ["node", "source/archive-run.ts", "--run-id", "run-example"])
        self.assertEqual(env["OPENROUTER_API_KEY"], "")
        self.assertEqual(env["GITHUB_TOKEN"], "")
        self.assertEqual(env["REFAINERY_GIT_ROOT"], "/storage-repo")
        self.assertIn(f"{refinery.ROOT.parent / 'refAInery-storage'}:/storage-repo", command)
        command, env = self.launch("test", "archive", "--run-id", "run-example")
        self.assertEqual(env["REFAINERY_GIT_ROOT"], "")
        self.assertFalse(any(":/storage-repo" in part for part in command))
        self.key.assert_not_called()

    def test_test_run_accepts_scenario(self):
        command, _ = self.launch("test", "run", "--scenario", "happy-path")
        self.assertEqual(command[-2:], ["--scenario", "happy-path"])

    def test_no_custom_environment_roots(self):
        for option in ["--storage", "--config"]:
            with self.assertRaises(SystemExit):
                refinery.main(["test", "run", option, "/tmp/custom"])
        self.call.assert_not_called()

    def test_production_run_needs_prompt(self):
        with self.assertRaises(SystemExit):
            refinery.main(["prod", "run"])
        self.key.assert_not_called()
        self.call.assert_not_called()

    def test_interrupt_stops_the_owned_container(self):
        self.call.side_effect = KeyboardInterrupt
        with patch.object(refinery.subprocess, "run") as stop:
            self.assertEqual(refinery.main(["test", "serve"]), 130)
            command = stop.call_args.args[0]
            self.assertEqual(command[:4], ["docker", "stop", "--time", "60"])
            self.assertTrue(command[4].startswith("refainery-test-serve-"))

    def test_compatibility_aliases_delegate_to_container_launcher(self):
        import runpy
        for name, args, expected in [
            ("serve.py", ["--test"], ["test", "serve"]),
            ("run-once.py", ["--test", "--scenario", "happy-path"], ["test", "run", "--scenario", "happy-path"]),
        ]:
            with patch.object(refinery, "main", return_value=0) as main:
                with patch("sys.argv", [name, *args]), self.assertRaises(SystemExit):
                    runpy.run_path(str(refinery.ROOT / name), run_name="__main__")
                main.assert_called_once_with(expected)
