"""Readback guardrails. No live network, no site changes."""

import contextlib
import importlib.util
import io
import json
import unittest
from pathlib import Path
from unittest.mock import patch

SKILL = (
    Path(__file__).resolve().parents[2]
    / ".claude/skills/channel-seo/scripts/readback.py"
)
spec = importlib.util.spec_from_file_location("readback", SKILL)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


class ReadbackTest(unittest.TestCase):
    def check_site(self, defect=None):
        def serve(host, path, secure=True, method="GET"):
            origin = "https://" + audit.MAIN
            if not secure:
                return (
                    307 if defect == "temporary" else 301,
                    {
                        "location": "https://"
                        + host
                        + (path.split("?")[0] if defect == "lost" else path)
                    },
                    b"",
                )
            if path.startswith("/api/products?"):
                if defect == "outage":
                    return 400, {}, b'{"message":"InsufficientBalance secret"}'
                return 200, {}, b'{"ok":true,"data":{"items":[{}]}}'
            if path == audit.MAPS[2]:
                if defect == "outage":
                    return 503, {}, b'{"code":"SERVICE_FORBIDDEN","message":"secret"}'
                if defect == "invalid":
                    return 200, {}, b'not xml'
                if defect == "timeout":
                    raise TimeoutError("secret")
            if path in audit.MAPS:
                index = path == audit.MAPS[0]
                tag, entry = ("sitemapindex", "sitemap") if index else ("urlset", "url")
                urls = audit.MAPS[1:] if index else audit.SAMPLES[:-1]
                if path == audit.MAPS[2]:
                    urls = [audit.ARTICLE] + (
                        [audit.PRODUCT] if defect == "overlap" else []
                    )
                links = "".join(
                    f"<{entry}><loc>{origin}{u}</loc></{entry}>" for u in urls
                )
                return 200, {}, f"<{tag}>{links}</{tag}>".encode()
            headers = {"cache-control": "no-cache"}
            if host == audit.PILOT and defect != "exposed":
                headers["x-robots-tag"] = (
                    ["googlebot:noindex", "bingbot: index"] if defect == "partial" else "noindex"
                )
            if path == audit.PRODUCT and defect == "private":
                headers["x-robots-tag"] = "none"
            url = origin + ("/" if defect == "canonical" else path)
            body = f'<link rel="canonical" href="{url}"><h1>Sample</h1>'.encode()
            if host == audit.PILOT and defect == "stale":
                body += b" stale"
            return 200, headers, body

        output = io.StringIO()
        with (
            patch.object(audit, "fetch", side_effect=serve),
            patch("sys.argv", ["check", "--pilot"]),
            contextlib.redirect_stdout(output),
        ):
            status = audit.main()
        self.result = json.loads(output.getvalue())
        return status, self.result["errors"]

    def test_healthy(self):
        self.assertEqual(self.check_site(), (0, []))

    def test_outage_does_not_abort_or_mislabel_missing_urls(self):
        for defect in ("outage", "timeout", "invalid"):
            with self.subTest(defect=defect):
                code, errors = self.check_site(defect)
                self.assertEqual(code, 1)
                self.assertIn(audit.MAPS[2], errors)
                self.assertIsNone(self.result["distinct_child_urls"])
                self.assertIsNone(self.result["public_html"][-1]["mapped"])
                self.assertTrue(self.result["apex"]["exact301"])
                self.assertNotIn("secret", json.dumps(self.result))
                if defect == "outage":
                    self.assertEqual(self.result["public_api"]["problem"], "InsufficientBalance")
                    self.assertEqual(self.result["map_checks"][audit.MAPS[2]]["status"], 503)

    def test_directive_scope(self):
        self.assertEqual(audit.exclusions(["googlebot:index", "bingbot:noindex"]), {"bingbot"})
        self.assertEqual(audit.exclusions(["googlebot:index", "noindex"]), audit.BOTS)
        self.assertEqual(audit.exclusions("otherbot: none, noindex"), set())
        self.assertEqual(audit.exclusions("otherbot:none, GoogleBot: nofollow, NOINDEX"), {"googlebot"})
        page = audit.Page()
        page.feed('<meta name="bingbot" content="none"><meta name="robots" content="index">')
        self.assertEqual(page.excluded, {"bingbot"})

    def test_no_false_success(self):
        for reason in (
            "partial",
            "temporary",
            "lost",
            "overlap",
            "exposed",
            "private",
            "canonical",
            "stale",
        ):
            with self.subTest(reason=reason):
                code, errors = self.check_site(reason)
                self.assertEqual(code, 1)
                self.assertTrue(errors)
