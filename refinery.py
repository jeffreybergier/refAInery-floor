#!/usr/bin/env python3
"""Docker-only refAInery: one shared development container per environment."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parent


def production_credentials():
    result = subprocess.run(
        ["op", "item", "get", "Dev Key - refAInery", "--format", "json"],
        capture_output=True, text=True, check=True,
    )
    fields = {field.get("label"): field.get("value")
              for field in json.loads(result.stdout).get("fields", [])}
    credentials = {}
    for name in ("OPENROUTER_API_KEY", "GITHUB_TOKEN"):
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


def compose(args):
    return ["docker", "compose", "--project-name", f"refainery-{args.environment}",
            "--file", str(ROOT / "compose.yaml")]


def start_command(args, detached=False):
    return compose(args) + ["up", "--no-build", "--renew-anon-volumes",
                            *(["--detach"] if detached else []), "app"]


def command(args):
    """All Node/npm commands execute inside the shared Compose app service."""
    base = compose(args)
    if args.action == "build":
        return base + ["build", "app"]
    if args.action == "serve":
        return start_command(args, detached=getattr(args, "detach", False))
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
                            *(["--scenario", args.scenario] if args.scenario else []),
                            *(["--root-agent", args.root_agent] if args.root_agent else [])]
    if args.action == "check":
        return execution + ["app", "bash", "tests/check.sh"]
    if args.action == "seed-demo":
        return execution + ["app", "node", "tests/seed-timeline.mjs"]
    return execution + ["app", "node", "source/reset-test.ts"]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("environment", choices=["test", "prod"])
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("build", help="Build/update the Docker image, including test tools")
    serve = sub.add_parser("serve", help="Start/view the app service; does not dispatch work")
    serve.add_argument("--enable-submit", action="store_true",
                       help="Authorize production web execution using 1Password; no work starts on boot")
    serve.add_argument("--detach", action="store_true", help="Leave the server running in the background")
    run = sub.add_parser("run", help="Execute a request inside the app service")
    run.add_argument("--prompt-file", type=Path)
    run.add_argument("--scenario", help="Test response script (default: happy-path)")
    run.add_argument("--root-agent", help="Agent catalog ID to use as this request's root")
    archive = sub.add_parser("archive", help="Archive a stopped run without replaying or deleting history")
    archive.add_argument("--run-id", required=True)
    check = sub.add_parser("check", help="Run type, unit, integration and browser checks in Docker")
    demo = sub.add_parser("seed-demo", help="Add synthetic timeline showcase jobs (test only; no model calls)")
    reset = sub.add_parser("reset", help="Remove generated test records, retaining fixtures")
    sub.add_parser("stop", help="Stop the service and remove its disposable dependency volume")
    for action in (serve, run, archive, check, reset, demo):
        action.add_argument("--port", type=int, default=8080,
                            help="Local viewer port (use the same value for this environment's commands)")
    args = parser.parse_args(argv)
    if getattr(args, "enable_submit", False) and args.environment != "prod":
        parser.error("--enable-submit is production-only; test submission uses offline scenarios")
    if args.action in ("reset", "check", "seed-demo") and args.environment != "test":
        parser.error(f"{args.action} is a test action")
    if args.action == "run":
        if args.environment == "prod" and (not args.prompt_file or args.scenario):
            parser.error("prod run requires --prompt-file and does not use scenarios")
        if args.prompt_file and not args.prompt_file.is_file():
            parser.error("prompt file does not exist")
    env = dict(os.environ)
    env.update(REFAINERY_ENV=args.environment,
               REFAINERY_SDK_ARCHIVES=str(sdk_archives()),
               REFAINERY_PORT=str(getattr(args, "port", 8080)),
               OPENROUTER_API_KEY="", GITHUB_TOKEN="", GH_TOKEN="")
    try:
        if args.action == "serve" and args.enable_submit:
            result = subprocess.call(start_command(args, detached=True), cwd=ROOT, env=env)
            if result:
                return result
            credentials = production_credentials()
            result = subprocess.run(compose(args) + ["exec", "-T", "app", "node",
                                    "source/enable-submission.ts"], cwd=ROOT, env=env,
                                    input=json.dumps(credentials), text=True)
            credentials.clear()
            if result.returncode or args.detach:
                return result.returncode
            return subprocess.call(compose(args) + ["logs", "--follow", "app"], cwd=ROOT, env=env)
        if args.action not in ("build", "serve", "stop"):
            # Start the server if needed. Pi execution uses exec in this same
            # service; no nested worker containers or host Docker socket.
            result = subprocess.call(start_command(args, detached=True), cwd=ROOT, env=env)
            if result:
                return result
        if args.environment == "prod" and args.action == "run":
            env.update(production_credentials())
        if args.action == "run" and args.prompt_file:
            with args.prompt_file.open("rb") as prompt:
                return subprocess.call(command(args), cwd=ROOT, env=env, stdin=prompt)
        return subprocess.call(command(args), cwd=ROOT, env=env)
    except KeyboardInterrupt:
        # Stop the shared service so interrupted execs/background processes do
        # not continue after the operator has cancelled execution.
        if args.action != "build":
            subprocess.run(compose(args) + ["stop", "--timeout", "60", "app"],
                           check=False, stdout=subprocess.DEVNULL)
        return 130


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
    except (OSError, RuntimeError, ValueError, subprocess.CalledProcessError):
        print("Launch failed. Check Docker, paths, and (for prod run) 1Password access.", file=sys.stderr)
        sys.exit(1)
