"""Group one English Search Console export by next action, without joining its tabs."""

import argparse
import csv
from datetime import date
import json
from math import isfinite
from pathlib import Path
from urllib.parse import urlsplit


def read_report(path, column, key):
    groups = {
        "improve_rank": [],
        "review_result": [],
        "small_sample": [],
        "already_clicked": [],
    }
    with path.open(encoding="utf-8-sig", newline="") as source:
        rows = csv.DictReader(source)
        if not {column, "Clicks", "Impressions", "Position"}.issubset(rows.fieldnames or []):
            raise ValueError(f"Expected the English {column} export")
        seen = set()
        impressions_in_export = 0
        clicks_in_export = 0
        for line, row in enumerate(rows, start=2):
            try:
                label = row[column].strip()
                impressions = int(row["Impressions"].replace(",", ""))
                clicks = int(row["Clicks"].replace(",", ""))
                position = float(row["Position"])
                if not label or label in seen:
                    raise ValueError("missing or repeated row label")
                if not 0 <= clicks <= impressions or not isfinite(position) or position < 1:
                    raise ValueError("invalid clicks, impressions or position")
                if key == "url":
                    url = urlsplit(label)
                    if url.scheme != "https" or url.netloc != "supplychainsai.com":
                        raise ValueError("expected the public supplychainsai.com property")
            except (AttributeError, ValueError) as error:
                raise ValueError(f"{column} row {line}: {error}") from error
            seen.add(label)
            impressions_in_export += impressions
            clicks_in_export += clicks
            if clicks:
                group = "already_clicked"
            elif impressions < 5:
                group = "small_sample"
            elif position > 10:
                group = "improve_rank"
            else:
                group = "review_result"
            groups[group].append({
                key: label,
                "impressions": impressions,
                "clicks": clicks,
                "position": position,
            })
    for entries in groups.values():
        entries.sort(key=lambda entry: (-entry["impressions"], entry[key]))
    return {
        "rows_in_export": len(seen),
        "impressions_in_export": impressions_in_export,
        "clicks_in_export": clicks_in_export,
        **groups,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--start", type=date.fromisoformat, required=True)
    parser.add_argument("--end", type=date.fromisoformat, required=True)
    parser.add_argument("--queries", type=Path, required=True)
    parser.add_argument("--pages", type=Path, required=True)
    args = parser.parse_args()
    if args.start > args.end:
        parser.error("The start date must be on or before the end date")
    try:
        queries = read_report(args.queries, "Top queries", "query")
        pages = read_report(args.pages, "Top pages", "url")
    except (OSError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps({
        "start": args.start.isoformat(),
        "end": args.end.isoformat(),
        "minimum_impressions": 5,
        "top_position_cutoff": 10,
        "queries": queries,
        "pages": pages,
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
