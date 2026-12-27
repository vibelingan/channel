"""Read only public Channel URLs. Never follow a redirect or send data to an unknown host."""

import argparse
import hashlib
import http.client
import json
import re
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
        self.excluded = set()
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
            who = a["name"].lower()
            if blocked(a.get("content", "")):
                self.excluded.update(BOTS if who == "robots" else [who])
        if tag == "h1":
            self.h1 += 1


BOTS = {"googlebot", "bingbot"}


def exclusions(fields):
    """Keep each X-Robots-Tag boundary. Unscoped directives apply to both bots."""
    result = set()
    for value in ([fields] if isinstance(fields, str) else fields):
        scope = BOTS
        for part in value.lower().split(","):
            agent, sep, directive = part.partition(":")
            agent = agent.strip()
            if sep and re.fullmatch(r"[a-z0-9_*-]+", agent) and agent not in {
                "max-snippet", "max-image-preview", "max-video-preview", "unavailable_after"
            }:
                scope = BOTS if agent == "*" else BOTS & {agent}
                part = directive
            if blocked(part):
                result.update(scope)
    return result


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
        headers = {k.lower(): res.getheader(k) for k in res.headers}
        headers["x-robots-tag"] = res.headers.get_all("x-robots-tag", [])
        return res.status, headers, data
    finally:
        conn.close()


def probe(host, path, secure=True, method="GET"):
    try:
        return fetch(host, path, secure, method)
    except (OSError, http.client.HTTPException, ValueError) as exc:
        return None, {"failure": type(exc).__name__}, b""


def reason(headers, data):
    # Never include arbitrary server messages, access tokens or HTML in the report.
    try:
        payload = json.loads(data)
    except (ValueError, RecursionError):
        payload = {}
    if isinstance(payload, dict):
        if "InsufficientBalance" in str(payload.get("message", "")):
            return "InsufficientBalance"
        if payload.get("code") in ("SERVICE_FORBIDDEN", "FUNCTIONS_INVOCATION_FAILED"):
            return payload["code"]
    return headers.get("failure", "unexpected response")


def check_redirect(host, path, method):
    status, headers, _ = probe(host, path, False, method)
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
    result["map_checks"] = {}
    result["public_api"] = {}
    status, headers, data = probe(MAIN, "/api/products?page=1&pageSize=1&media=responsive-v1")
    try:
        response = json.loads(data)
    except (ValueError, RecursionError):
        response = None
    api = result["public_api"]
    api["status"] = status
    if not (
        status == 200 and isinstance(response, dict) and response.get("ok") is True
        and isinstance(response.get("data"), dict)
        and isinstance(response["data"].get("items"), list) and response["data"]["items"]
    ):
        errors.append("public product list")
        api["problem"] = reason(headers, data)
    for path in MAPS:
        status, headers, data = probe(MAIN, path)
        record = result["map_checks"][path] = {"status": status}
        try:
            if status != 200:
                raise ValueError
            root = ET.fromstring(data)
        except (ET.ParseError, ValueError, LookupError):
            errors.append(path)
            maps[path] = None
            record["problem"] = reason(headers, data) if status != 200 else "invalid XML"
            continue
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
    if maps[MAPS[0]] is not None and maps[MAPS[0]] != {"https://" + MAIN + p for p in MAPS[1:]}:
        errors.append("unexpected child maps")
    if (maps[MAPS[1]] or set()) & (maps[MAPS[2]] or set()):
        errors.append("child overlap")
    result["map_counts"] = {p: None if urls is None else len(urls) for p, urls in maps.items()}
    result["distinct_child_urls"] = (None if any(maps[p] is None for p in MAPS[1:]) else len(maps[MAPS[1]] | maps[MAPS[2]]))
    for path in SAMPLES:
        status, headers, data = probe(MAIN, path)
        if status != 200:
            pages.append({"path": path, "status": status, "problem": reason(headers, data)})
            errors.append(path)
            continue
        page = Page()
        page.feed(data.decode("utf-8", errors="replace"))
        bots = page.excluded | exclusions(headers.get("x-robots-tag", []))
        child = maps[MAPS[2] if path == ARTICLE else MAPS[1]]
        url = "https://" + MAIN + path
        row = {
            "path": path,
            "status": status,
            "canonical": page.canonical,
            "h1": page.h1,
            "noindex": bool(bots),
            "blocked_bots": sorted(bots),
            "mapped": None if child is None else url in child,
        }
        pages.append(row)
        if (
            status != 200
            or row["noindex"]
            or row["mapped"] is False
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
            status, headers, data = probe(PILOT, sample)
            normal, _, source = probe(MAIN, sample)
            row.update(
                https=status,
                same=source == data,
                noindex=exclusions(headers.get("x-robots-tag", [])) == BOTS,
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
