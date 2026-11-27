#!/usr/bin/env python3
"""Opt-in Unix socket bridge for host-approved executables. Run as the desktop user."""
import argparse
import asyncio
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import socket
import stat

LIMIT = 128 * 1024
OUTPUT_LIMIT = 64 * 1024  # per stream, before JSON encoding
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}")


def load_allowlist(path):
    entries = json.loads(path.read_text())
    if not isinstance(entries, dict) or any(
        not NAME.fullmatch(name) or not isinstance(value, str)
        or '\0' in value or not Path(value).is_absolute()
        for name, value in entries.items()
    ):
        raise ValueError("Expected tool names mapped to absolute executable paths")
    return entries


async def capture(stream):
    kept = bytearray()
    truncated = False
    while chunk := await stream.read(8192):
        remaining = OUTPUT_LIMIT - len(kept)
        kept.extend(chunk[:remaining])
        truncated |= len(chunk) > remaining
    return kept.decode(errors="replace"), truncated


async def execute(path, args, reader):
    # No agent-supplied cwd, environment, stdin, or shell interpretation.
    process = await asyncio.create_subprocess_exec(
        path, *args, cwd=Path.home(), stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        start_new_session=True,
    )
    result = asyncio.gather(capture(process.stdout), capture(process.stderr), process.wait())
    disconnected = asyncio.create_task(reader.read(1))
    try:
        done, _ = await asyncio.wait([result, disconnected], timeout=120,
                                     return_when=asyncio.FIRST_COMPLETED)
        if disconnected in done:
            return None
        if result not in done:
            return {"error": "Host tool timed out"}
        (stdout, stdout_cut), (stderr, stderr_cut), status = result.result()
        return {"exitCode": status, "stdout": stdout, "stderr": stderr,
                "truncated": stdout_cut or stderr_cut}
    finally:
        disconnected.cancel()
        if not result.done():
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            # A program can explicitly detach. Don't wait indefinitely for it.
            try:
                await asyncio.wait_for(result, 1)
            except TimeoutError:
                pass


async def handle(reader, writer, allowlist):
    try:
        try:
            line = await asyncio.wait_for(reader.readuntil(b"\n"), 5)
            request = json.loads(line)
            if not isinstance(request, dict) or request.keys() != {"tool", "args"}:
                raise ValueError()
            tool, args = request["tool"], request["args"]
            if not isinstance(tool, str) or not NAME.fullmatch(tool) or not isinstance(args, list) or any(
                not isinstance(arg, str) or "\0" in arg for arg in args
            ):
                raise ValueError()
        except (ValueError, asyncio.LimitOverrunError, asyncio.IncompleteReadError, TimeoutError):
            response = {"error": "Invalid host tool request"}
        else:
            try:
                path = load_allowlist(allowlist).get(tool)
            except (OSError, ValueError):
                response = {"error": "Host tool allowlist unavailable or invalid"}
            else:
                if path is None:
                    response = {"error": "Host tool is not approved on this machine"}
                else:
                    try:
                        response = await execute(path, args, reader)
                    except (OSError, ValueError):
                        response = {"error": "Could not launch the approved host executable"}
        if response is not None:
            writer.write(json.dumps(response, ensure_ascii=False).encode() + b"\n")
            await asyncio.wait_for(writer.drain(), 5)
    except (ConnectionError, TimeoutError):
        pass
    finally:
        writer.close()


def notify_ready():
    address = os.environ.pop("NOTIFY_SOCKET", None)
    if address:
        if address.startswith("@"):
            address = "\0" + address[1:]
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notifier:
            notifier.sendto(b"READY=1", address)


async def serve(directory, allowlist):
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, asyncio.current_task().cancel)
    load_allowlist(allowlist)
    directory.mkdir(mode=0o700, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("Bridge directory must be owned by this user and private (0700)")
    address = directory / "bridge.sock"
    with (directory / "bridge.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        address.unlink(missing_ok=True)
        os.umask(0o077)
        try:
            server = await asyncio.start_unix_server(lambda r, w: handle(r, w, allowlist),
                                                     path=address, limit=LIMIT)
            async with server:
                notify_ready()
                print("refAInery host tools listening", flush=True)
                await server.serve_forever()
        finally:
            address.unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    config = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config"))
    runtime = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
    parser.add_argument("--allowlist", type=Path, default=config / "refainery/host-tools.json")
    parser.add_argument("--socket-dir", type=Path, default=runtime / "refainery-host-tools")
    options = parser.parse_args()
    if os.geteuid() == 0:
        parser.error("Do not run the host-tools bridge as root")
    # Don't pass launcher credentials even if the operator starts from a shell
    # that already has them. Other host environment is chosen by the operator.
    for key in ("CREDENTIALS_DIRECTORY", "OP_SERVICE_ACCOUNT_TOKEN", "OP_CONNECT_HOST", "OP_CONNECT_TOKEN",
                "OPENROUTER_API_KEY", "GITHUB_TOKEN", "GH_TOKEN"):
        os.environ.pop(key, None)
    try:
        asyncio.run(serve(options.socket_dir, options.allowlist))
    except (KeyboardInterrupt, asyncio.CancelledError):
        pass
    except (OSError, ValueError) as error:
        parser.exit(1, f"Host tools: {error}\n")
