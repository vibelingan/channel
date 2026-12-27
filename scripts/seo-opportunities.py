"""Group Search Console reports by the next action, using evidence from each report."""

import argparse
import csv
from datetime import date, timedelta
import json
from math import isfinite
from pathlib import Path
from urllib.parse import urlsplit


def summarize(entries):
    groups = {
        "improve_rank": [],
        "review_result": [],
        "small_sample": [],
        "already_clicked": [],
    }
    for entry in entries:
        if entry["clicks"]:
            group = "already_clicked"
        elif entry["impressions"] < 5:
            group = "small_sample"
        elif entry["position"] > 10:
            group = "improve_rank"
        else:
            group = "review_result"
        groups[group].append(entry)
    for items in groups.values():
        items.sort(key=lambda entry: (
            -entry["impressions"], entry.get("query", ""), entry.get("url", ""),
        ))
    return {
        "rows_in_export": len(entries),
        "impressions_in_export": sum(entry["impressions"] for entry in entries),
        "clicks_in_export": sum(entry["clicks"] for entry in entries),
        **groups,
    }


def check_metrics(clicks, impressions, position):
    if not (
        type(clicks) in (int, float) and type(impressions) in (int, float)
        and type(position) in (int, float)
        and 0 <= clicks <= impressions and isfinite(impressions)
        and int(clicks) == clicks and int(impressions) == impressions
        and isfinite(position) and position >= 1
    ):
        raise ValueError("invalid clicks, impressions or position")
    return {"impressions": int(impressions), "clicks": int(clicks), "position": position}


def check_public_page(label):
    url = urlsplit(label)
    if url.scheme != "https" or url.netloc != "supplychainsai.com":
        raise ValueError("expected the public supplychainsai.com property")


def read_report(path, column, key):
    entries = []
    with path.open(encoding="utf-8-sig", newline="") as source:
        rows = csv.DictReader(source)
        if not {column, "Clicks", "Impressions", "Position"}.issubset(rows.fieldnames or []):
            raise ValueError(f"Expected the English {column} export")
        seen = set()
        for line, row in enumerate(rows, start=2):
            try:
                label = row[column].strip()
                impressions = int(row["Impressions"].replace(",", ""))
                clicks = int(row["Clicks"].replace(",", ""))
                position = float(row["Position"])
                if not label or label in seen:
                    raise ValueError("missing or repeated row label")
                metrics = check_metrics(clicks, impressions, position)
                if key == "url":
                    check_public_page(label)
            except (AttributeError, OverflowError, ValueError) as error:
                raise ValueError(f"{column} row {line}: {error}") from error
            seen.add(label)
            entries.append({key: label, **metrics})
    return summarize(entries)


def read_query_pages(path):
    with path.open(encoding="utf-8-sig") as source:
        report = json.load(source)
    if not isinstance(report, dict) or report.get("responseAggregationType") != "byPage":
        raise ValueError("expected a Search Analytics query and page report grouped by page")
    rows = report.get("rows", [])
    if not isinstance(rows, list):
        raise ValueError("expected query and page report rows")
    seen = set()
    entries = []
    for line, row in enumerate(rows, start=1):
        try:
            query, url = row["keys"]
            if not isinstance(row["keys"], list) or not all(
                isinstance(key, str) and key.strip() for key in (query, url)
            ):
                raise ValueError("expected two non-empty keys")
            check_public_page(url)
            if (query, url) in seen:
                raise ValueError("duplicate query and page pair")
            metrics = check_metrics(row["clicks"], row["impressions"], row["position"])
        except (KeyError, TypeError, OverflowError, ValueError) as error:
            raise ValueError(f"query and page row {line}: {error}") from error
        seen.add((query, url))
        entries.append({"query": query, "url": url, **metrics})
    return summarize(entries)


def read_daily(path, start, end, previous_end, admin_import=False):
    """Use the property chart only. Page totals can double-count and queries are redacted."""
    by_date = {}
    with path.open(encoding="utf-8-sig", newline="") as source:
        rows = csv.DictReader(source)
        aliases = {
            "日期": "Date", "点击次数": "Clicks", "展示次数": "Impressions",
            "展示": "Impressions", "平均排名": "Position", "排名": "Position",
        }
        columns = [aliases.get(field, field) for field in rows.fieldnames or []]
        if any(columns.count(key) != 1 for key in ("Date", "Clicks", "Impressions", "Position")):
            raise ValueError("Expected a daily Search Console export with clicks, impressions and position")
        rows.fieldnames = columns
        for line, row in enumerate(rows, start=2):
            try:
                day = date.fromisoformat(row["Date"].strip())
                if not start <= day <= end:
                    continue
                if day in by_date:
                    raise ValueError(f"duplicate date {day}")
                clicks = int(row["Clicks"].replace(",", ""))
                impressions = int(row["Impressions"].replace(",", ""))
                position = row["Position"].strip()
                if clicks == impressions == 0 and position in ("", "-", "—", "0", "0.0"):
                    by_date[day] = (0, 0, 0)
                else:
                    metrics = check_metrics(clicks, impressions, float(position))
                    by_date[day] = (clicks, impressions, metrics["position"])
            except (AttributeError, OverflowError, ValueError) as error:
                raise ValueError(f"Dates row {line}: {error}") from error

    days = (end - start).days + 1
    for i in range(days):
        day = start + timedelta(days=i)
        if day not in by_date:
            raise ValueError(f"missing date {day}; use a complete daily export")

    if admin_import:
        if days > 90:
            raise ValueError("Select at most 90 days for the admin import")
        return {
            "property": "https://supplychainsai.com/", "type": "web",
            "days": [
                {"date": day.isoformat(), "clicks": c, "impressions": n, "position": pos}
                for day, (c, n, pos) in sorted(by_date.items())
            ],
        }

    def period(first, last):
        values = [by_date[first + timedelta(days=i)] for i in range((last - first).days + 1)]
        clicks = sum(c for c, _, _ in values)
        impressions = sum(n for _, n, _ in values)
        weighted = sum(n * pos for _, n, pos in values)
        return {
            "start": first.isoformat(), "end": last.isoformat(), "days": len(values),
            "clicks": clicks, "impressions": impressions,
            "ctr_percent": round(100 * clicks / impressions, 2) if impressions else None,
            "position_estimate": round(weighted / impressions, 2) if impressions else None,
        }

    complete, remainder = divmod(days, 7)
    weeks = [period(start + timedelta(weeks=i), start + timedelta(weeks=i, days=6))
             for i in range(complete)]
    return {
        "period": period(start, end),
        "weeks": weeks,
        "partial_week": period(start + timedelta(weeks=complete), end) if remainder else None,
        "latest_seven_days": period(end - timedelta(days=6), end) if complete else None,
        "since_previous": period(previous_end + timedelta(days=1), end) if previous_end else None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start", type=date.fromisoformat, required=True)
    parser.add_argument("--end", type=date.fromisoformat, required=True)
    parser.add_argument("--daily", type=Path, help="Search Console daily CSV (English or Simplified Chinese)")
    parser.add_argument("--previous-end", type=date.fromisoformat,
                        help="Also report the days after the previous inclusive cutoff")
    parser.add_argument("--admin-import", action="store_true",
                        help="Confirm unfiltered supplychainsai.com web chart and output admin JSON")
    parser.add_argument("--queries", type=Path)
    parser.add_argument("--pages", type=Path)
    parser.add_argument(
        "--query-pages", type=Path, help="Search Analytics JSON with dimensions query, page"
    )
    args = parser.parse_args()
    if args.start > args.end:
        parser.error("The start date must be on or before the end date")
    if bool(args.queries) != bool(args.pages):
        parser.error("Provide both --queries and --pages for the CSV export")
    if args.previous_end and not (args.daily and args.start <= args.previous_end < args.end):
        parser.error("--previous-end needs --daily and must be within the period before --end")
    if not args.queries and not args.query_pages and not args.daily:
        parser.error("Provide the two CSV exports, --query-pages or --daily")
    report = {
        "start": args.start.isoformat(),
        "end": args.end.isoformat(),
        "minimum_impressions": 5,
        "top_position_cutoff": 10,
    }
    try:
        if args.admin_import:
            if not args.daily or args.queries or args.query_pages or args.previous_end:
                parser.error("--admin-import requires --daily alone with the date range")
            print(json.dumps(read_daily(args.daily, args.start, args.end, None, admin_import=True)))
            return
        if args.daily:
            report["daily"] = read_daily(args.daily, args.start, args.end, args.previous_end)
        if args.queries:
            report["queries"] = read_report(args.queries, "Top queries", "query")
            report["pages"] = read_report(args.pages, "Top pages", "url")
        if args.query_pages:
            report["query_pages"] = read_query_pages(args.query_pages)
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
