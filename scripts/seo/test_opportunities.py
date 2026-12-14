import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
import json

SCRIPT = Path(__file__).resolve().parents[1] / "seo-opportunities.py"


class SearchOpportunitiesTest(unittest.TestCase):
    def report(self, query_rows, page_rows):
        with tempfile.TemporaryDirectory() as directory:
            queries = Path(directory) / "Queries.csv"
            pages = Path(directory) / "Pages.csv"
            queries.write_text("Top queries,Clicks,Impressions,CTR,Position\n" + query_rows)
            pages.write_text("Top pages,Clicks,Impressions,CTR,Position\n" + page_rows)
            return subprocess.run(
                [sys.executable, str(SCRIPT), "--start", "2026-11-01", "--end",
                 "2026-11-28", "--queries", str(queries), "--pages", str(pages)],
                capture_output=True, encoding="utf-8",
            )

    def test_separates_rank_and_snippet_work_and_preserves_small_samples(self):
        result = self.report(
            '"headset, oem manufacturer",0,9,0%,21.3\nAI toy,1,7,14.3%,9\nrare buyer,0,1,0%,6\n',
            "https://supplychainsai.com/headphones/,0,10,0%,7.6\n",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        out = json.loads(result.stdout)
        self.assertEqual(out["start"], "2026-11-01")
        self.assertEqual(out["queries"]["impressions_in_export"], 17)
        self.assertEqual(out["queries"]["improve_rank"][0]["query"], "headset, oem manufacturer")
        self.assertEqual(out["queries"]["small_sample"][0]["position"], 6)
        self.assertEqual(out["queries"]["already_clicked"][0]["clicks"], 1)
        self.assertEqual(out["pages"]["review_result"][0]["url"], "https://supplychainsai.com/headphones/")

    def test_rejects_foreign_page_and_impossible_counts(self):
        self.assertNotEqual(self.report("", "https://other.example/,0,9,0%,10\n").returncode, 0)
        bad = self.report("typo,10,2,500%,9\n", "")
        self.assertNotEqual(bad.returncode, 0)
        self.assertEqual(bad.stdout, "")


if __name__ == "__main__":
    unittest.main()
