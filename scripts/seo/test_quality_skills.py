"""Exercise clean setup, an offline check, and preservation of other agents' work."""
import contextlib
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import quality_skills as skills


class SetupTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        entry = self.root / ".claude/skills/channel-seo/SKILL.md"
        entry.parent.mkdir(parents=True)
        entry.write_text("local")
        self.cache = self.root / ".quality-skills" / skills.REVISION
        self.data = {f"{name}/SKILL.md": skills.digest(name.encode()) for name in skills.AUDITS}
        self.enterContext(patch.dict(skills.LOCK, files=self.data))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def fake_fetch(self, target):
        for name in skills.AUDITS:
            (target / name).mkdir(parents=True)
            (target / name / "SKILL.md").write_text(name)

    def test_fresh_and_repeat(self):
        with patch.object(skills, "download", side_effect=self.fake_fetch) as download:
            self.assertEqual(skills.run(self.root), 1)
            download.assert_not_called()
            self.assertEqual(skills.run(self.root, True), 0)
            self.assertEqual(skills.run(self.root, True), 0)
            self.assertEqual(skills.run(self.root), 0)
            download.assert_called_once_with(self.cache)
        self.assertEqual((self.root / ".agents/skills/channel-seo/SKILL.md").read_text(), "local")
        (self.cache / "unexpected.py").write_text("changed")
        self.assertEqual(skills.run(self.root), 1)
        with self.assertRaises(ValueError):
            skills.run(self.root, True)

    def test_no_takeover(self):
        previous = self.root / ".agents/skills/web-performance-audit"
        previous.mkdir(parents=True)
        (previous / "SKILL.md").write_text("edit")
        with patch.object(skills, "download") as download, self.assertRaises(ValueError):
            skills.run(self.root, True)
        download.assert_not_called()
        self.assertEqual((previous / "SKILL.md").read_text(), "edit")

    def test_no_global_links(self):
        (self.root / ".agents").symlink_to(self.root / ".claude", target_is_directory=True)
        with self.assertRaises(ValueError):
            skills.run(self.root, True)
        self.assertFalse(self.cache.exists())
