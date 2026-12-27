import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
import json

SCRIPT = Path(__file__).resolve().parents[1] / "seo-opportunities.py"


class SearchOpportunitiesTest(unittest.TestCase):
    def report(self, query_rows, page_rows, *, query_pages=None):
        with tempfile.TemporaryDirectory() as directory:
            queries = Path(directory) / "Queries.csv"
            pages = Path(directory) / "Pages.csv"
            command = [
                sys.executable, str(SCRIPT), "--start", "2026-11-01", "--end",
                "2026-11-28",
            ]
            if query_rows is not None and page_rows is not None:
                queries.write_text("Top queries,Clicks,Impressions,CTR,Position\n" + query_rows)
                pages.write_text("Top pages,Clicks,Impressions,CTR,Position\n" + page_rows)
                command.extend(["--queries", str(queries), "--pages", str(pages)])
            if query_pages is not None:
                pairs = Path(directory) / "query-pages.json"
                pairs.write_text(json.dumps(query_pages))
                command.extend(["--query-pages", str(pairs)])
            return subprocess.run(command, capture_output=True, encoding="utf-8")

    def daily(self, rows, *options, header="Date,Clicks,Impressions,CTR,Position"):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "Dates.csv"
            path.write_text(header + "\n" + rows, encoding="utf-8-sig")
            return subprocess.run([
                sys.executable, str(SCRIPT), "--start", "2026-12-01", "--end",
                "2026-12-08", "--daily", str(path), *options,
            ], capture_output=True, encoding="utf-8")

    def test_admin_import_only_exports_daily_property_data(self):
        rows = "".join(f"2026-12-0{i},1,5,20%,2\n" for i in range(8, 0, -1))
        result = self.daily(rows, "--admin-import")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {
            "property": "https://supplychainsai.com/", "type": "web",
            "days": [{"date": f"2026-12-0{i}", "clicks": 1, "impressions": 5, "position": 2}
                     for i in range(1, 9)],
        })
        self.assertNotEqual(self.daily(rows + rows, "--admin-import").returncode, 0)

    def test_daily_splits_complete_weeks_and_excludes_previous_cutoff(self):
        rows = "2026-12-08,1,20,5%,10\n2026-12-01,1,5,20%,2\n"
        rows += "".join(f"2026-12-0{i},0,0,0%,0\n" for i in range(2, 8))
        result = self.daily(rows, "--previous-end", "2026-12-07")
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)["daily"]
        self.assertEqual(data["period"]["ctr_percent"], 8)
        self.assertEqual(data["period"]["position_estimate"], 8.4)
        self.assertEqual(len(data["weeks"]), 1)
        self.assertEqual(data["weeks"][0]["impressions"], 5)
        self.assertEqual(data["partial_week"]["days"], 1)
        self.assertEqual(data["since_previous"]["start"], "2026-12-08")
        self.assertEqual(data["since_previous"]["impressions"], 20)
        self.assertEqual(data["latest_seven_days"]["start"], "2026-12-02")
        self.assertEqual(data["latest_seven_days"]["clicks"], 1)

    def test_daily_distinguishes_no_impressions_from_zero_ctr_and_filters_dates(self):
        result = self.daily(
            "".join(f"2026-12-0{i},0,0,0%,—\n" for i in range(1, 9))
            + "2026-12-09,1,10,10%,3\n", header="日期,点击次数,展示,点击率,排名",
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        data = json.loads(result.stdout)["daily"]
        self.assertEqual(data["period"]["impressions"], 0)
        self.assertIsNone(data["period"]["ctr_percent"])
        self.assertIsNone(data["period"]["position_estimate"])

    def test_daily_rejects_missing_or_duplicate_dates_and_invalid_cutoff(self):
        row = "2026-12-01,0,1,0%,10\n"
        for body, options, reason in [
            (row, [], "missing"),
            (row * 2, [], "duplicate"),
            (row, ["--previous-end", "2026-12-08"], "previous-end"),
            ("2026-12-01,1,0,0%,0\n", [], "invalid"),
        ]:
            with self.subTest(reason=reason):
                result = self.daily(body, *options)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(reason, result.stderr)
                self.assertEqual(result.stdout, "")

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


    def test_keeps_search_console_query_page_pairs_separate_from_totals(self):
        result = self.report(None, None, query_pages={
            "responseAggregationType": "byPage",
            "rows": [
                {"keys": ["oem headset", "https://supplychainsai.com/headphones/"],
                 "clicks": 0, "impressions": 18, "position": 21},
                {"keys": ["oem headset", "https://supplychainsai.com/blog/headsets/"],
                 "clicks": 0, "impressions": 6, "position": 6.5},
            ],
        })
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertNotIn("queries", report)
        pairs = report["query_pages"]
        self.assertEqual(pairs["rows_in_export"], 2)
        self.assertEqual(pairs["improve_rank"][0]["query"], "oem headset")
        self.assertEqual(pairs["review_result"][0]["url"], "https://supplychainsai.com/blog/headsets/")

    def test_rejects_reversed_dimensions_and_foreign_site(self):
        for keys in [
            ["https://supplychainsai.com/headphones/", "oem headset"],
            ["oem headset", "https://other.example/headphones/"],
        ]:
            with self.subTest(keys=keys):
                result = self.report("", "", query_pages={
                    "responseAggregationType": "byPage",
                    "rows": [{"keys": keys, "clicks": 0, "impressions": 18, "position": 21}],
                })
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("query and page", result.stderr)


if __name__ == "__main__":
    unittest.main()
