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

    def test_gufo_only_needs_the_existing_github_credential(self):
        with patch.object(refinery.subprocess, "run") as run:
            run.return_value.stdout = json.dumps({"fields": [{"label": "GITHUB_TOKEN", "value": "git"}]})
            self.assertEqual(refinery.production_credentials("gufo"), {"GITHUB_TOKEN": "git"})

    def test_sdk_mount_is_only_the_archive_directory_with_legacy_fallback(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            preferred = home / ".altivec" / "altivec-sdk"
            legacy = home / ".altivec" / ".altivec-sdk"
            self.assertEqual(refinery.sdk_archives(home), preferred)
            legacy.mkdir(parents=True)
            self.assertEqual(refinery.sdk_archives(home), legacy)
            preferred.mkdir()
            self.assertEqual(refinery.sdk_archives(home), preferred)


class LauncherTests(unittest.TestCase):
    def setUp(self):
        self.call = self.enterContext(patch.object(refinery.subprocess, "call", return_value=0))
        self.engine = self.enterContext(patch.object(refinery.shutil, "which", return_value="/usr/bin/docker"))
        self.enterContext(patch.object(refinery, "selected_provider", return_value="openrouter"))
        self.key = self.enterContext(patch.object(refinery, "production_credentials", return_value={
            "OPENROUTER_API_KEY": "test-secret", "GITHUB_TOKEN": "test-github-secret"}))

    def launch(self, *args):
        self.assertEqual(refinery.main(list(args)), 0)
        return self.call.call_args.args[0], self.call.call_args.kwargs["env"]

    @patch.dict("os.environ", {"GITHUB_TOKEN": "ambient-secret", "GH_TOKEN": "ambient-secret"})
    def test_test_actions_only_use_docker_without_credentials_or_extra_mounts(self):
        for action in ["build", "serve", "check", "stop"]:
            with self.subTest(action=action):
                command, env = self.launch("test", action)
                self.assertEqual(command[:4], ["docker", "compose", "--project-name", "refainery"])
                self.assertEqual(env["REFAINERY_ENV"], "test")
                self.assertEqual(env["REFAINERY_SDK_ARCHIVES"], str(refinery.sdk_archives()))
                self.assertEqual(env["OPENROUTER_API_KEY"], "")
                self.assertEqual(env["GITHUB_TOKEN"], "")
                self.assertEqual(env["GH_TOKEN"], "")
                self.assertNotIn("--volume", command)
        self.key.assert_not_called()

    def test_podman_fallback_and_default_ui_port(self):
        self.engine.return_value = None
        command, env = self.launch("test", "serve")
        self.assertEqual(command[:4], ["podman", "compose", "--project-name", "refainery"])
        self.assertEqual(env["REFAINERY_PORT"], "8000")
        self.assertEqual(env["REFAINERY_BIND"], "127.0.0.1")
        self.assertEqual(env["REFAINERY_NETWORK_HOSTNAMES"], "")

    def test_whole_network_publishes_all_interfaces_with_host_aliases(self):
        with patch.object(refinery, "network_hostnames", return_value="refainery,refainery.local"):
            _, env = self.launch("test", "serve", "--bind", "0.0.0.0")
        self.assertEqual(env["REFAINERY_BIND"], "0.0.0.0")
        self.assertEqual(env["REFAINERY_NETWORK_HOSTNAMES"], "refainery,refainery.local")

    def test_prod_view_does_not_require_1password(self):
        command, env = self.launch("prod", "serve", "--port", "8090")
        self.assertEqual(command[-3:], ["logs", "--follow", "app"])
        self.assertEqual(self.call.call_args_list[0].args[0][-8:],
                         ["up", "--detach", "--no-build", "--renew-anon-volumes", "--wait", "--wait-timeout", "600", "app"])
        self.assertEqual(env["REFAINERY_ENV"], "prod")
        self.assertEqual(env["REFAINERY_PORT"], "8090")
        self.assertEqual(env["GITHUB_TOKEN"], "")
        self.key.assert_not_called()

    def test_prod_web_execution_is_explicit_and_credentials_use_stdin_only(self):
        with patch.object(refinery.subprocess, "run") as activate:
            activate.return_value.returncode = 0
            self.assertEqual(refinery.main(["prod", "serve", "--enable-submit", "--detach", "--port", "8090"]), 0)
        start = self.call.call_args
        self.assertEqual(start.args[0][-8:], ["up", "--detach", "--no-build", "--renew-anon-volumes", "--wait", "--wait-timeout", "600", "app"])
        self.assertEqual(start.kwargs["env"]["GITHUB_TOKEN"], "")
        self.key.assert_called_once()
        invocation = activate.call_args
        self.assertEqual(invocation.args[0][-3:], ["app", "node", "source/enable-submission.ts"])
        self.assertEqual(json.loads(invocation.kwargs["input"]), {
            "OPENROUTER_API_KEY": "test-secret", "GITHUB_TOKEN": "test-github-secret"})
        self.assertEqual(invocation.kwargs["env"]["OPENROUTER_API_KEY"], "")
        self.assertNotIn("test-secret", " ".join(invocation.args[0]))

    def test_systemd_launch_reads_only_the_automation_field_and_keeps_its_token_out_of_compose(self):
        self.call.side_effect = lambda *args, **kwargs: calls.append("compose") or 0
        calls = []
        with tempfile.TemporaryDirectory() as directory, \
                patch.dict("os.environ", {"CREDENTIALS_DIRECTORY": directory,
                                          "OP_CONNECT_TOKEN": "ambient-connect",
                                          "OP_SERVICE_ACCOUNT_TOKEN": "ambient-service"}), \
                patch.object(refinery, "selected_provider", return_value="gufo"), \
                patch.object(refinery.subprocess, "run") as run:
            (Path(directory) / refinery.AUTOMATION_CREDENTIAL).write_text("service-token\n")

            def capture(command, **kwargs):
                env = kwargs["env"]
                self.assertNotIn("CREDENTIALS_DIRECTORY", env)
                self.assertNotIn("OP_CONNECT_TOKEN", env)
                if command[0] == "op":
                    calls.append("op")
                    self.assertEqual(command, ["op", "read", refinery.AUTOMATION_SECRET])
                    self.assertEqual(env["OP_SERVICE_ACCOUNT_TOKEN"], "service-token")
                    return refinery.subprocess.CompletedProcess(command, 0, stdout="narrow-github-token\n")
                calls.append("activate")
                self.assertNotIn("OP_SERVICE_ACCOUNT_TOKEN", env)
                self.assertEqual(json.loads(kwargs["input"]), {"GITHUB_TOKEN": "narrow-github-token"})
                return refinery.subprocess.CompletedProcess(command, 0)

            run.side_effect = capture
            command, env = self.launch("prod", "serve", "--enable-submit", "--detach", "--systemd-credentials")
        self.assertEqual(calls, ["compose", "op", "activate"])
        self.assertEqual(command[-1], "app")
        self.assertNotIn("OP_SERVICE_ACCOUNT_TOKEN", env)
        self.assertNotIn("CREDENTIALS_DIRECTORY", env)
        self.key.assert_not_called()

    def test_systemd_launch_without_a_credential_never_starts_compose(self):
        with patch.dict("os.environ", {"CREDENTIALS_DIRECTORY": ""}), self.assertRaises(SystemExit):
            refinery.main(["prod", "serve", "--enable-submit", "--detach", "--systemd-credentials"])
        self.call.assert_not_called()
        self.key.assert_not_called()

    def test_test_web_cannot_request_production_credentials(self):
        with self.assertRaises(SystemExit):
            refinery.main(["test", "serve", "--enable-submit"])
        self.key.assert_not_called()
        self.call.assert_not_called()

    def test_prod_run_uses_same_service_and_passes_prompt_via_stdin(self):
        seen = []
        def capture(command, **kwargs):
            seen.append((command, dict(kwargs["env"]),
                         kwargs["stdin"].read() if "stdin" in kwargs else None))
            return 0
        self.call.side_effect = capture
        with tempfile.TemporaryDirectory() as directory:
            prompt = Path(directory) / "request.md"
            prompt.write_text("Test")
            command, env = self.launch("prod", "run", "--prompt-file", str(prompt))
        start, startup_env, _ = seen[0]
        self.assertEqual(start[-8:], ["up", "--detach", "--no-build", "--renew-anon-volumes", "--wait", "--wait-timeout", "600", "app"])
        self.assertEqual(startup_env["OPENROUTER_API_KEY"], "")
        self.assertEqual(startup_env["GITHUB_TOKEN"], "")
        self.assertEqual(seen[1][2], b"Test")
        self.assertIn("exec", command)
        self.assertNotIn("--volume", command)
        self.assertIn("GITHUB_TOKEN", command)
        self.assertIn("OPENROUTER_API_KEY", command)
        self.assertEqual(env["OPENROUTER_API_KEY"], "test-secret")
        self.assertEqual(env["GITHUB_TOKEN"], "test-github-secret")
        self.assertNotIn("test-secret", " ".join(command))
        self.assertNotIn("test-github-secret", " ".join(command))
        self.assertEqual(command[-4:], ["app", "node", "source/run-once.ts", "--prompt-stdin"])
        self.key.assert_called_once()

    def test_archive_runs_in_service_without_requesting_credentials(self):
        for mode in ["prod"]:
            command, env = self.launch(mode, "archive", "--run-id", "run-example")
            self.assertEqual(command[-4:], ["node", "source/archive-run.ts", "--run-id", "run-example"])
            self.assertIn("exec", command)
            self.assertNotIn("--env", command)
            self.assertEqual(env["OPENROUTER_API_KEY"], "")
            self.assertEqual(env["GITHUB_TOKEN"], "")
        self.key.assert_not_called()

    def test_shared_data_has_no_reset_or_seed_commands(self):
        for mode in ["test", "prod"]:
            for action in ["reset", "seed-demo"]:
                with self.assertRaises(SystemExit):
                    refinery.main([mode, action])
        self.key.assert_not_called()
        self.call.assert_not_called()

    def test_test_mode_rejects_all_shared_data_mutation(self):
        for args in [["run"], ["archive", "--run-id", "run-example"]]:
            with self.assertRaises(SystemExit):
                refinery.main(["test", *args])
        self.key.assert_not_called()
        self.call.assert_not_called()

    def test_request_can_select_root_agent(self):
        with tempfile.TemporaryDirectory() as directory:
            prompt = Path(directory) / "request.md"
            prompt.write_text("Test")
            command, _ = self.launch("prod", "run", "--prompt-file", str(prompt), "--root-agent", "tester")
        self.assertEqual(command[-2:], ["--root-agent", "tester"])
        self.key.assert_called_once()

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

    def test_failed_service_start_prevents_dispatch_and_credential_lookup(self):
        self.call.return_value = 17
        with tempfile.TemporaryDirectory() as directory:
            prompt = Path(directory) / "request.md"
            prompt.write_text("Test")
            self.assertEqual(refinery.main(["prod", "run", "--prompt-file", str(prompt)]), 17)
        self.assertEqual(self.call.call_count, 2)
        self.assertEqual(self.call.call_args.args[0][-4:], ["logs", "--tail", "80", "app"])
        self.key.assert_not_called()

    def test_unhealthy_sdk_boot_prevents_web_authorization_and_all_exec_actions(self):
        self.call.return_value = 23
        for args in [["prod", "serve", "--enable-submit", "--detach"],
                     ["test", "serve"], ["test", "check"],
                     ["prod", "archive", "--run-id", "run-example"]]:
            with self.subTest(args=args):
                self.call.reset_mock()
                self.assertEqual(refinery.main(args), 23)
                self.assertEqual(self.call.call_count, 2)
                self.assertIn("--wait", self.call.call_args_list[0].args[0])
                self.assertTrue(all("exec" not in call.args[0] for call in self.call.call_args_list))
        self.key.assert_not_called()

    def test_detached_view_waits_for_health_without_attaching_logs(self):
        command, _ = self.launch("test", "serve", "--detach")
        self.assertIn("--wait", command)
        self.assertEqual(self.call.call_count, 1)
        self.key.assert_not_called()

    def test_interrupt_stops_the_shared_service(self):
        self.call.side_effect = KeyboardInterrupt
        with patch.object(refinery.subprocess, "run") as stop:
            self.assertEqual(refinery.main(["test", "serve"]), 130)
            self.assertEqual(stop.call_args.args[0][-4:], ["stop", "--timeout", "60", "app"])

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
