"""Launcher construction tests. No real Docker or 1Password calls here."""
import io
import json
from contextlib import redirect_stderr
from types import SimpleNamespace
import socket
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

    @patch.dict("os.environ", {"OP_CONNECT_HOST": "https://unused.invalid"})
    def test_systemd_token_only_goes_to_the_scoped_op_lookup(self):
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / "op-service-account-token").write_text("fake-token\n")
            with patch.dict("os.environ", {"CREDENTIALS_DIRECTORY": directory}), \
                    patch.object(refinery, "credential_references", return_value=[]), \
                    patch.object(refinery.subprocess, "run") as run:
                run.return_value.stdout = '{"fields": []}'
                self.assertEqual(refinery.production_credentials(), {})
                self.assertEqual(run.call_args.args[0],
                                 ["op", "item", "get", "refAInery", "--vault", "Development", "--format", "json"])
                env = run.call_args.kwargs["env"]
                self.assertEqual(env["OP_SERVICE_ACCOUNT_TOKEN"], "fake-token")
                self.assertNotIn("OP_CONNECT_HOST", env)
                self.assertNotIn("CREDENTIALS_DIRECTORY", env)

    def test_provider_credential_references_allow_multiple_keys_and_no_auth(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            self.assertEqual(refinery.credential_references(root), ["OPENROUTER_API_KEY", "GITHUB_TOKEN"])
            (root / "providers.json").write_text(json.dumps({"providers": [
                {"auth": {"type": "none"}},
                {"auth": {"type": "api-key", "credentialRef": "ANTHROPIC_KEY"}},
                {"auth": {"type": "header", "credentialRef": "OTHER_KEY"}},
                {"auth": {"type": "api-key", "credentialRef": "ANTHROPIC_KEY"}},
            ]}))
            refs = refinery.credential_references(root)
            self.assertEqual(refs, ["GITHUB_TOKEN", "ANTHROPIC_KEY", "OTHER_KEY"])
            with patch.object(refinery, "credential_references", return_value=refs), \
                    patch.object(refinery.subprocess, "run") as run:
                run.return_value.stdout = json.dumps({"fields": [
                    {"label": name, "value": "value-" + name} for name in refs + ["UNUSED_KEY"]]})
                self.assertEqual(set(refinery.production_credentials()), set(refs))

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


class DependencyRefreshTests(unittest.TestCase):
    def test_startup_or_same_image_reuses_service_but_a_new_image_renews_dependencies(self):
        for responses, expected in [([""], False), (["container", "sha256:same", "sha256:same"], False),
                                    (["container", "sha256:old", "sha256:new"], True)]:
            with self.subTest(responses=responses), patch.object(refinery.subprocess, "run") as run:
                run.side_effect = [SimpleNamespace(stdout=value) for value in responses]
                renew = refinery.dependency_refresh_required(SimpleNamespace(), {"REFAINERY_ENV": "test"})
                self.assertEqual(renew, expected)
                command = refinery.start_command(SimpleNamespace(), renew)
                self.assertEqual("--renew-anon-volumes" in command, expected)
                self.assertNotIn("--force-recreate", command)
                self.assertTrue(all(call.kwargs["check"] for call in run.call_args_list))

    def test_multiple_service_instances_are_not_silently_selected(self):
        with patch.object(refinery.subprocess, "run") as run:
            run.return_value.stdout = "one\ntwo\n"
            with self.assertRaisesRegex(RuntimeError, "exactly one"):
                refinery.dependency_refresh_required(None, {})


class LauncherTests(unittest.TestCase):
    def setUp(self):
        self.call = self.enterContext(patch.object(refinery.subprocess, "call", return_value=0))
        self.run = self.enterContext(patch.object(refinery.subprocess, "run"))
        self.run.return_value.returncode = 0
        self.refresh = self.enterContext(patch.object(refinery, "dependency_refresh_required", return_value=False))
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

    def test_only_production_mounts_the_opt_in_bridge_socket_directory(self):
        with tempfile.TemporaryDirectory() as runtime, \
                patch.dict("os.environ", {"XDG_RUNTIME_DIR": runtime, "REFAINERY_HOST_TOOLS_DIR": "/ignored"}), \
                socket.socket(socket.AF_UNIX) as sock:
            directory = Path(runtime) / "refainery-host-tools"
            directory.mkdir()
            address = directory / "bridge.sock"
            address.touch()
            command, env = self.launch("prod", "serve", "--detach")
            self.assertNotIn("REFAINERY_HOST_TOOLS_DIR", env)
            self.assertNotIn(str(refinery.ROOT / "compose.host-tools.yaml"), command)
            address.unlink()
            sock.bind(str(address))
            sock.listen()
            command, env = self.launch("prod", "serve", "--detach")
            self.assertEqual(env["REFAINERY_HOST_TOOLS_DIR"], str(directory))
            self.assertIn(str(refinery.ROOT / "compose.host-tools.yaml"), command)
            command, env = self.launch("test", "serve", "--detach")
            self.assertNotIn("REFAINERY_HOST_TOOLS_DIR", env)
            self.assertNotIn(str(refinery.ROOT / "compose.host-tools.yaml"), command)

    def test_prod_view_does_not_require_1password(self):
        command, env = self.launch("prod", "serve", "--port", "8090")
        self.assertEqual(command[-3:], ["logs", "--follow", "app"])
        self.assertEqual(self.call.call_args_list[0].args[0][-6:],
                         ["up", "--no-build", "--wait", "--wait-timeout", "600", "app"])
        self.assertEqual(env["REFAINERY_ENV"], "prod")
        self.assertEqual(env["REFAINERY_PORT"], "8090")
        self.assertEqual(env["GITHUB_TOKEN"], "")
        self.key.assert_not_called()

    @patch.dict("os.environ", {"REFAINERY_CONTAINER_ENGINE": "podman",
                               "CREDENTIALS_DIRECTORY": "/fake-credentials",
                               "OP_SERVICE_ACCOUNT_TOKEN": "fake-token"})
    def test_podman_launch_does_not_inherit_op_credentials(self):
        command, env = self.launch("prod", "serve", "--port", "8000")
        self.assertEqual(command[:2], ["podman", "compose"])
        self.assertIn("--detach", self.call.call_args_list[0].args[0])
        self.assertEqual(env["REFAINERY_BIND"], "127.0.0.1")
        self.assertEqual(env["REFAINERY_NETWORK_HOSTNAMES"], "")
        self.assertNotIn("CREDENTIALS_DIRECTORY", env)
        self.assertNotIn("OP_SERVICE_ACCOUNT_TOKEN", env)
        self.key.assert_not_called()

    @patch.object(refinery, "network_hostnames", return_value="refainery,refainery.local")
    def test_network_bind_keeps_viewer_read_only_unless_authorized(self, names):
        _, env = self.launch("prod", "serve", "--bind", "0.0.0.0")
        self.assertEqual(env["REFAINERY_BIND"], "0.0.0.0")
        self.assertEqual(env["REFAINERY_NETWORK_HOSTNAMES"], "refainery,refainery.local")
        names.assert_called_once()
        self.key.assert_not_called()

    def test_prod_web_execution_is_explicit_and_credentials_use_stdin_only(self):
        with patch.object(refinery.subprocess, "run") as activate:
            activate.return_value.returncode = 0
            self.assertEqual(refinery.main(["prod", "serve", "--enable-submit", "--detach", "--port", "8090"]), 0)
        start = self.call.call_args
        self.assertEqual(start.args[0][-6:], ["up", "--no-build", "--wait", "--wait-timeout", "600", "app"])
        self.assertEqual(start.kwargs["env"]["GITHUB_TOKEN"], "")
        self.key.assert_called_once()
        invocation = activate.call_args
        self.assertEqual(invocation.args[0][-3:], ["app", "node", "source/enable-submission.ts"])
        self.assertEqual(json.loads(invocation.kwargs["input"]), {
            "OPENROUTER_API_KEY": "test-secret", "GITHUB_TOKEN": "test-github-secret"})
        self.assertEqual(invocation.kwargs["env"]["OPENROUTER_API_KEY"], "")
        self.assertNotIn("test-secret", " ".join(invocation.args[0]))

    def test_failed_activation_surfaces_the_last_app_configuration_error(self):
        error = 'Configuration error (/config-repo): agents/programmer.yaml: missing worker'
        self.run.side_effect = [SimpleNamespace(returncode=255),
                                SimpleNamespace(stdout=f'Other output\n\x1b[0m{error}\n')]
        stderr = io.StringIO()
        with redirect_stderr(stderr):
            self.assertEqual(refinery.main(["prod", "serve", "--enable-submit", "--detach"]), 255)
        self.assertEqual(stderr.getvalue(), error + "\n")
        invocation = self.run.call_args
        self.assertEqual(invocation.args[0][-6:], ["logs", "--no-color", "--no-log-prefix", "--tail", "1", "app"])
        self.assertNotIn("input", invocation.kwargs)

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
        self.assertEqual(start[-6:], ["up", "--no-build", "--wait", "--wait-timeout", "600", "app"])
        self.assertEqual(startup_env["OPENROUTER_API_KEY"], "")
        self.assertEqual(startup_env["GITHUB_TOKEN"], "")
        self.assertEqual(seen[1][2], b"Test")
        self.assertIn("exec", command)
        self.assertNotIn("--volume", command)
        self.assertNotIn("--env", command)
        self.assertNotIn("GITHUB_TOKEN", command)
        self.assertNotIn("OPENROUTER_API_KEY", command)
        self.assertEqual(env["OPENROUTER_API_KEY"], "")
        self.assertEqual(env["GITHUB_TOKEN"], "")
        self.assertEqual(self.run.call_args.args[0][-3:], ["app", "node", "source/enable-submission.ts"])
        self.assertEqual(json.loads(self.run.call_args.kwargs["input"]), {
            "OPENROUTER_API_KEY": "test-secret", "GITHUB_TOKEN": "test-github-secret"})
        self.assertNotIn("test-secret", " ".join(command))
        self.assertNotIn("test-github-secret", " ".join(command))
        self.assertEqual(command[-4:], ["app", "node", "source/run-once.ts", "--prompt-stdin"])
        self.key.assert_called_once()

    def test_priority_retry_identity_and_interrupt_never_stop_other_requests(self):
        with tempfile.TemporaryDirectory() as directory:
            prompt = Path(directory) / "request.md"
            prompt.write_text("Test")
            command, _ = self.launch("prod", "run", "--prompt-file", str(prompt),
                                     "--priority", "background", "--request-key", "repeatable-key")
            self.assertEqual(command[-4:], ["--priority", "background", "--request-key", "repeatable-key"])
            self.call.side_effect = KeyboardInterrupt
            self.run.reset_mock()
            self.assertEqual(refinery.main(["prod", "run", "--prompt-file", str(prompt)]), 130)
            self.run.assert_not_called()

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

    def test_image_change_explicitly_renews_the_image_installed_dependency_volume(self):
        self.refresh.return_value = True
        self.launch("test", "serve", "--detach")
        self.assertIn("--renew-anon-volumes", self.call.call_args.args[0])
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
