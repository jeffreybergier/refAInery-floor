#!/usr/bin/python3
"""Read-only PIM commands for the refAInery host-tools bridge."""
import os
from pathlib import Path
import re
import sys
from datetime import date

HOME = Path.home()
BIN = HOME / ".local/bin"
CONFIG = HOME / ".config"
STORE = HOME / ".local/state/neverest"
HELPER = HOME / ".pi/agent/skills/pim/scripts/pim.py"

PAGE = "page page-size page-token"
MAILBOX = "mailbox"
BOOK = "addressbook"
CAL = "calendar"
# (command prefix): (number of positional values, allowed value-taking options).
# No arbitrary CLI passthrough: rebuild the arguments after parsing.
COMMANDS = {
    ("mail", "mailbox", "list"): (0, ""),
    ("mail", "envelope", "list"): (0, f"{MAILBOX} {PAGE}"),
    ("mail", "envelope", "search"): (1, f"{MAILBOX} {PAGE}"),
    ("mail", "message", "read"): (1, MAILBOX),
    ("contacts", "addressbook", "list"): (0, ""),
    ("contacts", "card", "list"): (0, f"{BOOK} {PAGE}"),
    ("contacts", "card", "search"): (1, f"{BOOK} {PAGE} sort"),
    ("contacts", "card", "read"): (1, BOOK),
    ("calendar", "calendar", "list"): (0, ""),
    ("calendar", "event", "list"): (0, f"{CAL} {PAGE} from to"),
    ("calendar", "event", "search"): (1, f"{CAL} {PAGE} sort"),
    ("calendar", "event", "read"): (1, f"{CAL} recurrence-id"),
    ("calendar", "item", "list"): (0, f"{CAL} {PAGE}"),
    ("calendar", "item", "read"): (1, CAL),
    ("unread",): (0, ""),
    ("status",): (0, ""),
    ("events",): (0, "days start cal"),
    ("tasks",): (0, "limit"),
}
CLIS = {"mail": "himalaya", "contacts": "cardamum", "calendar": "calendula"}


def parse_args(args, allowed, count):
    options, values = {}, []
    args = iter(args)
    for arg in args:
        if arg == "--":
            values.extend(args)
            break
        if arg.startswith("-"):
            name = arg.removeprefix("--")
            if not arg.startswith("--") or name not in allowed or name in options:
                raise ValueError("Unsupported or repeated option; use documented long flags")
            value = next(args, "")
            if not value or value.startswith("-"):
                raise ValueError(f"--{name} needs a value")
            options[name] = value
        else:
            values.append(arg)
    if len(values) != count or any(not value.strip() for value in values):
        raise ValueError(f"Expected {count} positional value(s); put a whole query in one argument")
    return options, values


def validate_options(options):
    for name, maximum in (("page", None), ("page-size", 100), ("days", 90), ("limit", 100)):
        if name in options:
            value = options[name]
            if (not re.fullmatch(r"[1-9][0-9]{0,8}", value) or
                    (maximum is not None and int(value) > maximum)):
                bound = f" (maximum {maximum})" if maximum is not None else ""
                raise ValueError(f"--{name} needs a positive integer{bound}")
    if {"page", "page-token"} <= options.keys():
        raise ValueError("Use --page or --page-token, not both")
    dates = {}
    for name in ("from", "to", "start"):
        if name in options:
            value = options[name]
            if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
                raise ValueError(f"--{name} needs a date in YYYY-MM-DD format")
            dates[name] = date.fromisoformat(value)
    if {"from", "to"} & dates.keys():
        if not {"from", "to"} <= dates.keys() or not 0 <= (dates["to"] - dates["from"]).days < 90:
            raise ValueError("Supply both --from and --to for a window of at most 90 days")


def command(args):
    prefix = tuple(args[:3] if args and args[0] in CLIS else args[:1])
    if prefix not in COMMANDS:
        raise ValueError("Unsupported PIM command; consult the PIM skill for read-only commands")
    count, flags = COMMANDS[prefix]
    allowed = flags.split()
    options, values = parse_args(args[len(prefix):], allowed, count)
    validate_options(options)
    if "page-size" in allowed:
        options.setdefault("page-size", "25")
    forwarded = [f"--{name}={value}" for name, value in options.items()]
    if len(prefix) == 1:
        # The helper uses argparse and takes no positional values after the verb.
        return ["/usr/bin/python3", str(HELPER), f"--store={STORE}", *prefix, *forwarded]
    cli = CLIS[prefix[0]]
    return [str(BIN / cli), f"--config={CONFIG / cli / 'config.toml'}", "--account=icloud",
            "--backend=pimdir", *prefix[1:], *forwarded, *(["--", *values] if values else [])]


def main():
    try:
        argv = command(sys.argv[1:])
        # The cross-calendar helper invokes calendula by name. The systemd
        # bridge's PATH need not include the user's installed PIM binaries.
        os.execve(argv[0], argv, {**os.environ, "PATH": f"{BIN}:/usr/bin"})
    except (ValueError, OSError) as exc:
        sys.exit(f"pim: {exc}")


if __name__ == "__main__":
    main()
