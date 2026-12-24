"""Read only public Channel URLs. Never follow a redirect or send data to an unknown host."""

import argparse
import hashlib
import http.client
import json
import sys
import xml.etree.ElementTree as ET
from datetime import UTC, datetime
from html.parser import HTMLParser

MAIN = "supplychainsai.com"
PILOT = "seo-https-check." + MAIN
PRODUCT = "/products/p-01121e8b-9503-4095-a889-0742a14c7f4c/"
ARTICLE = "/blog/cost-to-prototype-tool-and-land-a-product-from-china/"
SAMPLES = ["/", "/oem/", "/headphones/", PRODUCT, ARTICLE]
MAPS = ["/sitemap-index.xml", "/sitemap-0.xml", "/blog/sitemap.xml"]
LIMIT = 5 * 1024 * 1024


class Page(HTMLParser):
    def __init__(self):
        super().__init__()
        self.canonical = []
        self.noindex = False
        self.h1 = 0

    def handle_starttag(self, tag, attrs):
        a = {k: v or "" for k, v in attrs}
        if tag == "link" and "canonical" in a.get("rel", "").lower().split():
            self.canonical.append(a.get("href"))
        if tag == "meta" and a.get("name", "").lower() in (
            "robots",
            "googlebot",
            "bingbot",
        ):
            self.noindex |= blocked(a.get("content", ""))
        if tag == "h1":
            self.h1 += 1


def blocked(value):
    return any(
        x in value.replace(",", " ").lower().split() for x in ("noindex", "none")
    )


def fetch(host, path, secure=True, method="GET"):
    conn = (http.client.HTTPSConnection if secure else http.client.HTTPConnection)(
        host, timeout=15
    )
    try:
        conn.request(method, path, headers={"User-Agent": "Channel-SEO-Readback/1.0"})
        res = conn.getresponse()
        data = res.read(LIMIT + 1)
        if len(data) > LIMIT:
            raise ValueError("unexpected response size")
        return res.status, {k.lower(): res.getheader(k) for k in res.headers}, data
    finally:
        conn.close()


def check_redirect(host, path, method):
    status, headers, _ = fetch(host, path, False, method)
    ok = status == 301 and headers.get("location") == "https://" + host + path
    return {"method": method, "path": path, "status": status, "exact301": ok}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--pilot", action="store_true", help="Check the temporary test routes too"
    )
    args = parser.parse_args()
    result = {"utc": datetime.now(UTC).isoformat(), "errors": []}
    errors = result["errors"]
    maps, pages = {}, []
    for path in MAPS:
        status, headers, data = fetch(MAIN, path)
        root = ET.fromstring(data)
        links = [x.text for x in root.findall("./*/{*}loc")]
        kind = "sitemapindex" if path == MAPS[0] else "urlset"
        if (
            status != 200
            or root.tag.split("}")[-1] != kind
            or not links
            or len(set(links)) != len(links)
            or any(not u or not u.startswith("https://" + MAIN + "/") for u in links)
        ):
            errors.append(path)
        maps[path] = set(links)
    if maps[MAPS[0]] != {"https://" + MAIN + p for p in MAPS[1:]}:
        errors.append("unexpected child maps")
    if maps[MAPS[1]] & maps[MAPS[2]]:
        errors.append("child overlap")
    result["map_counts"] = {p: len(urls) for p, urls in maps.items()}
    result["distinct_child_urls"] = len(maps[MAPS[1]] | maps[MAPS[2]])
    for path in SAMPLES:
        status, headers, data = fetch(MAIN, path)
        page = Page()
        page.feed(data.decode("utf-8"))
        url = "https://" + MAIN + path
        row = {
            "path": path,
            "status": status,
            "canonical": page.canonical,
            "h1": page.h1,
            "noindex": page.noindex or blocked(headers.get("x-robots-tag", "")),
            "mapped": url in maps[MAPS[2] if path == ARTICLE else MAPS[1]],
        }
        pages.append(row)
        if (
            status != 200
            or row["noindex"]
            or not row["mapped"]
            or not page.h1
            or page.canonical != [url]
        ):
            errors.append(path)
    result["public_html"] = pages
    path = "/headphones/?page=2&from=seo%20check"
    result["apex"] = check_redirect(MAIN, path, "GET")
    if not result["apex"]["exact301"]:
        errors.append("apex redirect")
    if args.pilot:
        result["pilot"] = []
        for sample in (path, PRODUCT, ARTICLE, "/favicon.ico"):
            row = check_redirect(PILOT, sample, "GET")
            row["head301"] = check_redirect(PILOT, sample, "HEAD")["exact301"]
            status, headers, data = fetch(PILOT, sample)
            normal, _, source = fetch(MAIN, sample)
            row.update(
                https=status,
                same=source == data,
                noindex=blocked(headers.get("x-robots-tag", "")),
                cache=headers.get("cache-control"),
                edge=headers.get("eo-cache-status"),
                bytes=len(data),
                sha256=hashlib.sha256(data).hexdigest(),
            )
            if (
                status != 200
                or normal != 200
                or not data
                or not row["exact301"]
                or not row["head301"]
                or not row["same"]
                or not row["noindex"]
                or row["cache"] not in ("no-cache", "no-store")
            ):
                errors.append("pilot " + sample)
            result["pilot"].append(row)
    print(json.dumps(result, indent=2))
    return int(bool(errors))


if __name__ == "__main__":
    sys.exit(main())
