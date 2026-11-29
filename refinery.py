#!/usr/bin/env python3
"""Docker-only refAInery: shared data, one service, explicit live authorization."""
import argparse
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys

ROOT = Path(__file__).resolve().parent


def credential_references(config_root=None):
    """Only references are read on the host; values remain in 1Password."""
    path = (config_root or ROOT.parent / "config") / "providers.json"
    if not path.exists():
        return ["OPENROUTER_API_KEY", "GITHUB_TOKEN"]
    config = json.loads(path.read_text())
    refs = ["GITHUB_TOKEN"]
    for provider in config["providers"]:
        auth = provider["auth"]
        if auth["type"] != "none":
            name = auth["credentialRef"]
            if not isinstance(name, str) or not name or not all(
                    c in "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_" for c in name):
                raise ValueError("Invalid credential reference")
            if name not in refs:
                refs.append(name)
    return refs


def production_credentials():
    env = dict(os.environ)
    if directory := env.pop("CREDENTIALS_DIRECTORY", None):
        token = (Path(directory) / "op-service-account-token").read_text().strip()
        if not token:
            raise RuntimeError("Empty 1Password service account credential")
        for key in ("OP_CONNECT_HOST", "OP_CONNECT_TOKEN"):
            env.pop(key, None)
        env["OP_SERVICE_ACCOUNT_TOKEN"] = token
    result = subprocess.run(
        ["op", "item", "get", "refAInery", "--vault", "Development", "--format", "json"],
        env=env, capture_output=True, text=True, check=True, timeout=60,
    )
    fields = {field.get("label"): field.get("value")
              for field in json.loads(result.stdout).get("fields", [])}
    credentials = {}
    for name in credential_references():
        if not fields.get(name):
            raise RuntimeError(f"1Password item has no {name}")
        credentials[name] = fields[name]
    return credentials


def sdk_archives(home=None):
    """Mount only SDK archives, never the containing home directory."""
    root = (home or Path.home()) / ".altivec"
    preferred = root / "altivec-sdk"
    legacy = root / ".altivec-sdk"
    return preferred if preferred.is_dir() or not legacy.is_dir() else legacy


def container_engine():
    return "podman" if os.environ.get("REFAINERY_CONTAINER_ENGINE") == "podman" else "docker"


def host_tools_directory():
    directory = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")) / "refainery-host-tools"
    return directory if (directory / "bridge.sock").is_socket() else None


def compose(args):
    files = ["--file", str(ROOT / "compose.yaml")]
    if getattr(args, "host_tools_dir", None):
        files += ["--file", str(ROOT / "compose.host-tools.yaml")]
    return [container_engine(), "compose", "--project-name", "refainery", *files]


def dependency_refresh_required(args, env):
    """Renew image-owned dependencies only when the service image changes.

    Unconditional --renew-anon-volumes recreates even an otherwise unchanged
    service, interrupting active requests and discarding live authorization.
    """
    def inspect(command):
        return subprocess.run(command, cwd=ROOT, env=env, capture_output=True,
                              text=True, check=True).stdout.strip()
    engine = container_engine()
    if engine == "podman":
        ps = [engine, "ps", "--all", "--quiet", "--filter", "label=com.docker.compose.project=refainery",
              "--filter", "label=com.docker.compose.service=app"]
    else:
        ps = compose(args) + ["ps", "--all", "--quiet", "app"]
    containers = inspect(ps).splitlines()
    if not containers:
        return False
    if len(containers) != 1:
        raise RuntimeError("Expected exactly one app service container")
    current = inspect([engine, "inspect", "--format", "{{.Image}}", containers[0]])
    desired = inspect([engine, "image", "inspect", "--format", "{{.Id}}", "refainery-app:local"])
    return current != desired


def network_hostnames():
    hostname = socket.gethostname()
    names = {hostname, f"{hostname.split('.')[0]}.local"}
    try:
        status = subprocess.run(["tailscale", "status", "--json"], capture_output=True,
                                text=True, check=True, timeout=2)
        dns_name = (json.loads(status.stdout).get("Self") or {}).get("DNSName", "")
        if dns_name:
            names.add(dns_name.rstrip("."))
    except (OSError, ValueError, subprocess.SubprocessError):
        pass  # Tailscale is optional.
    return ",".join(sorted(names))


def start_command(args, renew_dependencies=False):
    # Container boot validates/installs SDKs before opening the HTTP server.
    # Wait for health, not merely a running container, before granting keys or
    # executing any action. Podman Compose also needs explicit --detach.
    return compose(args) + ["up", *(["--detach"] if container_engine() == "podman" else []), "--no-build",
                            *(["--renew-anon-volumes"] if renew_dependencies else []),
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
    if args.action == "archive":
        return execution + ["app", "node", "source/archive-run.ts", "--run-id", args.run_id]
    if args.action == "run":
        return execution + ["app", "node", "source/run-once.ts",
                            *(["--prompt-stdin"] if args.prompt_file else []),
                            *(["--priority", args.priority] if args.priority != "user-initiated" else []),
                            *(["--request-key", args.request_key] if args.request_key else []),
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
                       help="Authorize production scheduling using 1Password; queued work may then execute")
    serve.add_argument("--detach", action="store_true", help="Leave the server running in the background")
    run = sub.add_parser("run", help="Authorize the coordinator and durably queue a request")
    run.add_argument("--prompt-file", type=Path)
    run.add_argument("--root-agent", help="Agent catalog ID to use as this request's root")
    run.add_argument("--priority", choices=["user-interactive", "user-initiated", "background"], default="user-initiated")
    run.add_argument("--request-key", help="Reuse this non-secret intake key to retry a submission safely")
    archive = sub.add_parser("archive", help="Archive a stopped run without replaying or deleting history")
    archive.add_argument("--run-id", required=True)
    check = sub.add_parser("check", help="Run type, unit, integration and browser checks in Docker")
    sub.add_parser("stop", help="Stop the service and remove its disposable dependency volume")
    for action in (serve, run, archive, check):
        action.add_argument("--port", type=int, default=8000,
                            help="Host UI port (use the same value for all service commands)")
        action.add_argument("--bind", choices=("127.0.0.1", "0.0.0.0"), default="127.0.0.1",
                            help="Host IPv4 listen address (use the same value for all service commands)")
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
    env = dict(os.environ)
    for key in ("CREDENTIALS_DIRECTORY", "OP_SERVICE_ACCOUNT_TOKEN", "OP_CONNECT_HOST", "OP_CONNECT_TOKEN"):
        env.pop(key, None)
    env.pop("REFAINERY_HOST_TOOLS_DIR", None)
    if args.environment == "prod" and args.action not in ("build", "stop"):
        args.host_tools_dir = host_tools_directory()
        if args.host_tools_dir:
            env["REFAINERY_HOST_TOOLS_DIR"] = str(args.host_tools_dir)
    bind = getattr(args, "bind", "127.0.0.1")
    env.update(REFAINERY_ENV=args.environment,
               REFAINERY_SDK_ARCHIVES=str(sdk_archives()),
               REFAINERY_PORT=str(getattr(args, "port", 8000)),
               REFAINERY_BIND=bind,
               REFAINERY_NETWORK_HOSTNAMES=network_hostnames() if bind == "0.0.0.0" else "",
               OPENROUTER_API_KEY="", GITHUB_TOKEN="", GH_TOKEN="")
    for reference in credential_references():
        env[reference] = ""
    try:
        if args.action not in ("build", "stop"):
            renew = dependency_refresh_required(args, env)
            result = subprocess.call(start_command(args, renew), cwd=ROOT, env=env)
            if result:
                # Surface SDK validation/extraction errors without requesting
                # credentials or continuing into execution.
                subprocess.call(compose(args) + ["logs", "--tail", "80", "app"],
                                cwd=ROOT, env=env)
                return result
        if args.environment == "prod" and (args.action == "run" or
                args.action == "serve" and args.enable_submit):
            credentials = production_credentials()
            result = subprocess.run(compose(args) + ["exec", "-T", "app", "node",
                                    "source/enable-submission.ts"], cwd=ROOT, env=env,
                                    input=json.dumps(credentials), text=True)
            credentials.clear()
            if result.returncode:
                # Podman Compose can report success from up --wait even if the
                # app exits. Surface its final config error after the failed exec.
                logs = subprocess.run(compose(args) + ["logs", "--no-color", "--no-log-prefix", "--tail", "1", "app"],
                                      cwd=ROOT, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
                for line in logs.stdout.splitlines():
                    line = re.sub(r"\x1b\[[0-9;]*m", "", line)
                    if line.startswith("Configuration error ("):
                        print(line, file=sys.stderr)
                return result.returncode
            if getattr(args, "detach", False):
                return 0
            if args.action == "serve":
                return subprocess.call(compose(args) + ["logs", "--follow", "app"], cwd=ROOT, env=env)
        if args.action == "serve" and args.detach:
            return 0
        if args.action == "run" and args.prompt_file:
            with args.prompt_file.open("rb") as prompt:
                return subprocess.call(command(args), cwd=ROOT, env=env, stdin=prompt)
        return subprocess.call(command(args), cwd=ROOT, env=env)
    except KeyboardInterrupt:
        # Stopping a viewer attachment retains the previous explicit shutdown
        # behavior. Interrupting an intake client must not stop other requests.
        if args.action not in ("build", "run"):
            subprocess.run(compose(args) + ["stop", "--timeout", "60", "app"],
                           cwd=ROOT, env=env, check=False, stdout=subprocess.DEVNULL)
        return 130


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError):
        print("Launch failed. Check Docker, paths, and (for prod run) 1Password access.", file=sys.stderr)
        sys.exit(1)
