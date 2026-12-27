"""Read the actual systemd units and run their command without credentials or network."""
import configparser
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def unit(name):
    config = configparser.ConfigParser(interpolation=None)
    with (HERE / "systemd" / name).open(encoding="utf-8") as stream:
        config.read_file(stream)
    return config


class ScheduledSearchTest(unittest.TestCase):
    def test_daily_timer_is_installable_and_invokes_only_the_sync_job(self):
        timer = unit("channel-gsc.timer")
        self.assertEqual(timer["Timer"]["OnCalendar"], "*-*-* 16:30:00 UTC")
        self.assertTrue(timer["Timer"].getboolean("Persistent"))
        self.assertEqual(timer["Install"]["WantedBy"], "timers.target")
        service = unit(timer["Timer"]["Unit"])["Service"]
        self.assertEqual(service["Type"], "oneshot")
        self.assertEqual(service["User"], "channel-insights")
        self.assertEqual(service["EnvironmentFile"], "/run/channel-insights/gsc.env")
        self.assertEqual(service["ProtectSystem"], "strict")
        self.assertNotIn("Restart", service)
        args = shlex.split(service["ExecStart"])
        self.assertEqual(args, ["/usr/bin/node", "--import", "tsx", "src/gsc-cli.ts", "--sync"])
        workdir = ROOT / Path(service["WorkingDirectory"]).relative_to("/opt/channel")
        self.assertEqual(workdir, ROOT / "packages/db")
        # Only substitute the local Node executable and installation prefix.
        result = subprocess.run([shutil.which("node"), *args[1:]], cwd=workdir, timeout=60,
                                env={"PATH": os.environ["PATH"], "TMPDIR": os.environ.get("TMPDIR", "/tmp")},
                                capture_output=True, encoding="utf-8")
        self.assertEqual(result.returncode, 1)
        self.assertIn("Missing GSC_SERVICE_ACCOUNT_FILE", result.stderr)
        self.assertEqual(result.stdout, "")
