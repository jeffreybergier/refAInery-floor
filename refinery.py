#!/usr/bin/env python3
"""Containerized refAInery: shared data, one service, explicit live authorization."""
import argparse
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys

ROOT = Path(__file__).resolve().parent
AUTOMATION_CREDENTIAL = "op-service-account-token"
AUTOMATION_SECRET = "op://refAInery Automation/refAInery GitHub/GITHUB_TOKEN"


def selected_provider():
    return json.loads((ROOT.parent / "config/model.json").read_text())["provider"]


def production_credentials(provider="openrouter"):
    result = subprocess.run(
        ["op", "item", "get", "Dev Key - refAInery", "--format", "json"],
        capture_output=True, text=True, check=True,
    )
    fields = {field.get("label"): field.get("value")
              for field in json.loads(result.stdout).get("fields", [])}
    credentials = {}
    for name in (("GITHUB_TOKEN",) if provider == "gufo" else ("OPENROUTER_API_KEY", "GITHUB_TOKEN")):
        if not fields.get(name):
            raise RuntimeError(f"1Password item has no {name}")
        credentials[name] = fields[name]
    return credentials


def automation_credentials(credential, env):
    token = credential.read_text().strip()
    if not token:
        raise RuntimeError("Systemd service-account credential is empty")
    op_env = {key: value for key, value in env.items() if not key.startswith("OP_")}
    op_env["OP_SERVICE_ACCOUNT_TOKEN"] = token
    result = subprocess.run(["op", "read", AUTOMATION_SECRET], env=op_env,
                            capture_output=True, text=True, check=True, timeout=60)
    value = result.stdout.rstrip("\r\n")
    if not value.strip():
        raise RuntimeError("Automation item has no GitHub token")
    return {"GITHUB_TOKEN": value}


def sdk_archives(home=None):
    """Mount only SDK archives, never the containing home directory."""
    root = (home or Path.home()) / ".altivec"
    preferred = root / "altivec-sdk"
    legacy = root / ".altivec-sdk"
    return preferred if preferred.is_dir() or not legacy.is_dir() else legacy


def compose(args):
    engine = "docker" if shutil.which("docker") else "podman"
    return [engine, "compose", "--project-name", "refainery",
            "--file", str(ROOT / "compose.yaml")]


def network_hostnames(env=None):
    hostname = socket.gethostname()
    names = {hostname, f"{hostname.split('.')[0]}.local"}
    try:
        result = subprocess.run(["tailscale", "status", "--json"], env=env,
                                capture_output=True, text=True, check=True, timeout=2)
        dns_name = (json.loads(result.stdout).get("Self") or {}).get("DNSName", "")
        if dns_name:
            names.add(dns_name.rstrip("."))
    except (OSError, ValueError, subprocess.SubprocessError):
        pass  # Network mode also works without Tailscale.
    return ",".join(sorted(names))


def start_command(args):
    # Container boot validates/installs SDKs before opening the HTTP server.
    # Wait for health, not merely a running container, before granting keys or
    # executing any action. Podman Compose needs --detach explicitly with --wait.
    return compose(args) + ["up", "--detach", "--no-build", "--renew-anon-volumes",
                            "--wait", "--wait-timeout", "600", "app"]


def command(args):
    """All Node/npm commands execute inside the shared Compose app service."""
    base = compose(args)
    if args.action == "build":
        return base + ["build", "app"]
    if args.action == "serve":
        return base + ["logs", "--follow", "app"]
    if args.action == "stop":
        return base + ["down", "--volumes"]
    execution = base + ["exec", "-T"]
    if args.action == "run" and args.environment == "prod":
        # Compose resolves the values from the client environment; values never
        # appear in argv or the persistent service/container configuration.
        execution += ["--env", "OPENROUTER_API_KEY", "--env", "GITHUB_TOKEN"]
    if args.action == "archive":
        return execution + ["app", "node", "source/archive-run.ts", "--run-id", args.run_id]
    if args.action == "run":
        return execution + ["app", "node", "source/run-once.ts",
                            *(["--prompt-stdin"] if args.prompt_file else []),
                            *(["--root-agent", args.root_agent] if args.root_agent else [])]
    if args.action == "check":
        return execution + ["--env", "REFAINERY_MODE=test", "app", "bash", "tests/check.sh"]
    raise ValueError("Unknown action")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("environment", choices=["test", "prod"],
                        help="Execution permission only; both modes use the same data")
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("build", help="Build/update the Docker image, including test tools")
    serve = sub.add_parser("serve", help="Start/view the app service; does not dispatch work")
    serve.add_argument("--enable-submit", action="store_true",
                       help="Authorize production web execution using 1Password; no work starts on boot")
    serve.add_argument("--detach", action="store_true", help="Leave the server running in the background")
    serve.add_argument("--systemd-credentials", action="store_true",
                       help="Read the dedicated Gufo automation item using a systemd credential")
    run = sub.add_parser("run", help="Execute a request inside the app service")
    run.add_argument("--prompt-file", type=Path)
    run.add_argument("--root-agent", help="Agent catalog ID to use as this request's root")
    archive = sub.add_parser("archive", help="Archive a stopped run without replaying or deleting history")
    archive.add_argument("--run-id", required=True)
    check = sub.add_parser("check", help="Run type, unit, integration and browser checks in Docker")
    sub.add_parser("stop", help="Stop the service and remove its disposable dependency volume")
    for action in (serve, run, archive, check):
        action.add_argument("--port", type=int, default=8000,
                            help="Host UI port (use the same value for all service commands)")
        action.add_argument("--bind", choices=("127.0.0.1", "0.0.0.0"), default="127.0.0.1",
                            help="Host IPv4 listen address (0.0.0.0 allows network submissions when enabled)")
    args = parser.parse_args(argv)
    if getattr(args, "enable_submit", False) and args.environment != "prod":
        parser.error("--enable-submit is production-only; test mode is viewer-only")
    if args.action == "check" and args.environment != "test":
        parser.error("check is a test action")
    if args.environment == "test" and args.action in ("run", "archive"):
        parser.error("test mode is viewer-only; use test check for disposable offline execution")
    if args.action == "run":
        if not args.prompt_file:
            parser.error("prod run requires --prompt-file")
        if args.prompt_file and not args.prompt_file.is_file():
            parser.error("prompt file does not exist")
    automation = getattr(args, "systemd_credentials", False)
    credential = None
    if automation:
        if args.environment != "prod" or not args.enable_submit or not args.detach:
            parser.error("--systemd-credentials requires prod serve --enable-submit --detach")
        directory = os.environ.get("CREDENTIALS_DIRECTORY")
        if not directory or not (credential := Path(directory) / AUTOMATION_CREDENTIAL).is_file():
            parser.error("The systemd service-account credential is not provisioned")
        if selected_provider() != "gufo":
            parser.error("The systemd automation item supports Gufo only")
    bind = getattr(args, "bind", "127.0.0.1")
    env = dict(os.environ)
    # Keep host-side 1Password configuration out of Compose and app activation.
    for name in tuple(env):
        if name.startswith("OP_") or name == "CREDENTIALS_DIRECTORY":
            env.pop(name)
    env.update(REFAINERY_ENV=args.environment,
               REFAINERY_SDK_ARCHIVES=str(sdk_archives()),
               REFAINERY_PORT=str(getattr(args, "port", 8000)),
               REFAINERY_BIND=bind,
               REFAINERY_NETWORK_HOSTNAMES=network_hostnames(env) if bind == "0.0.0.0" else "",
               OPENROUTER_API_KEY="", GITHUB_TOKEN="", GH_TOKEN="")
    try:
        if args.action not in ("build", "stop"):
            result = subprocess.call(start_command(args), cwd=ROOT, env=env)
            if result:
                # Surface SDK validation/extraction errors without requesting
                # credentials or continuing into execution.
                subprocess.call(compose(args) + ["logs", "--tail", "80", "app"],
                                cwd=ROOT, env=env)
                return result
        if args.action == "serve" and args.enable_submit:
            credentials = (automation_credentials(credential, env) if credential is not None
                           else production_credentials(selected_provider()))
            result = subprocess.run(compose(args) + ["exec", "-T", "app", "node",
                                    "source/enable-submission.ts"], cwd=ROOT, env=env,
                                    input=json.dumps(credentials), text=True)
            credentials.clear()
            if result.returncode or args.detach:
                return result.returncode
            return subprocess.call(compose(args) + ["logs", "--follow", "app"], cwd=ROOT, env=env)
        if args.action == "serve" and args.detach:
            return 0
        if args.environment == "prod" and args.action == "run":
            env.update(production_credentials(selected_provider()))
        if args.action == "run" and args.prompt_file:
            with args.prompt_file.open("rb") as prompt:
                return subprocess.call(command(args), cwd=ROOT, env=env, stdin=prompt)
        return subprocess.call(command(args), cwd=ROOT, env=env)
    except KeyboardInterrupt:
        # Stop the shared service so interrupted execs/background processes do
        # not continue after the operator has cancelled execution.
        if args.action != "build":
            subprocess.run(compose(args) + ["stop", "--timeout", "60", "app"],
                           cwd=ROOT, env=env, check=False, stdout=subprocess.DEVNULL)
        return 130


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError):
        print("Launch failed. Check Compose, paths, and (for prod run) 1Password access.", file=sys.stderr)
        sys.exit(1)
