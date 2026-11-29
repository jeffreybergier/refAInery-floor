import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/pim-host.py"
ECHO = """#!/usr/bin/python3
import json, os, sys
print(json.dumps({'argv': sys.argv, 'path': os.environ['PATH']}))
"""


class PIMHostTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.bin = self.home / ".local/bin"
        self.bin.mkdir(parents=True)
        for cli in ("himalaya", "cardamum", "calendula"):
            script = self.bin / cli
            script.write_text(ECHO)
            script.chmod(0o700)
        self.helper = self.home / ".pi/agent/skills/pim/scripts/pim.py"
        self.helper.parent.mkdir(parents=True)
        self.helper.write_text(ECHO)

    def invoke(self, *args):
        return subprocess.run([str(SCRIPT), *args], capture_output=True, text=True, timeout=5,
                              env={**os.environ, "HOME": str(self.home), "PATH": "/usr/bin",
                                   "PIM_STORE": "/ignored", "XDG_CONFIG_HOME": "/ignored"})

    def accepted(self, *args):
        result = self.invoke(*args)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stderr, "")
        return json.loads(result.stdout)

    def cli(self, name, *args):
        return [str(self.bin / name), f"--config={self.home}/.config/{name}/config.toml",
                "--account=icloud", "--backend=pimdir", *args]

    def test_search_keeps_the_full_query_and_pins_local_backend(self):
        query = 'from ana and subject "NH 1072" ; $(anything)'
        result = self.accepted("mail", "envelope", "search", query, "--mailbox", "inbox",
                               "--page-token", "next")
        self.assertEqual(result["argv"], self.cli("himalaya", "envelope", "search", "--mailbox=inbox",
                                                  "--page-token=next", "--page-size=25", "--", query))

    def test_arguments_are_values_not_new_options(self):
        result = self.accepted("mail", "message", "read", "--", "--seen")
        self.assertEqual(result["argv"], self.cli("himalaya", "message", "read", "--", "--seen"))
        result = self.accepted("contacts", "card", "read", "2177", "--addressbook", "card")
        self.assertEqual(result["argv"], self.cli("cardamum", "card", "read", "--addressbook=card",
                                                  "--", "2177"))

    def test_calendar_window_and_cross_calendar_helper(self):
        result = self.accepted("calendar", "event", "list", "--calendar", "icloud-dav/caldav/cal-id",
                               "--from", "2026-12-01", "--to", "2026-12-14")
        self.assertEqual(result["argv"], self.cli("calendula", "event", "list",
                                                  "--calendar=icloud-dav/caldav/cal-id",
                                                  "--from=2026-12-01", "--to=2026-12-14",
                                                  "--page-size=25"))
        result = self.accepted("events", "--days", "14", "--cal", "Not Fun Stuff")
        self.assertEqual(result["argv"], [str(self.helper), f"--store={self.home}/.local/state/neverest",
                                          "events", "--days=14", "--cal=Not Fun Stuff"])
        self.assertEqual(result["path"], f"{self.bin}:/usr/bin")

    def test_refuses_writes_overrides_and_out_of_range_arguments(self):
        for args in [
            (), ("sync-now",), ("mail", "message", "delete", "1"), ("mail", "attachment", "download", "1"),
            ("contacts", "card", "update", "1"), ("calendar", "event", "add", "anything"),
            ("mail", "repl"), ("mail", "message", "read", "1", "--seen"),
            ("mail", "--backend", "imap", "message", "read", "1"),
            ("mail", "message", "read", "--config", "/tmp/config", "1"),
            ("contacts", "card", "read", "--log-file=/tmp/log", "1"),
            ("contacts", "card", "list", "--addressbook", "--log-file", "/tmp/log"),
            ("contacts", "card", "list", "--page", "1", "--page-token", "2"),
            ("contacts", "card", "list", "--page-size", "101"),
            ("mail", "envelope", "search", "one", "two"),
            ("calendar", "event", "list", "--from", "2026-01-01"),
            ("calendar", "event", "list", "--from", "2026-01-01", "--to", "2026-04-01"),
            ("calendar", "event", "list", "--from", "2026-12-14", "--to", "2026-12-01"),
            ("events", "--start", "2026-02-29"), ("events", "--days", "91"),
            ("status", "--store", "/tmp/other-store"), ("tasks", "--limit", "0"),
            ("tasks", "--limit", "2", "--limit", "3"),
        ]:
            with self.subTest(args=args):
                result = self.invoke(*args)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, "")
                self.assertTrue(result.stderr.startswith("pim: "), result.stderr)
