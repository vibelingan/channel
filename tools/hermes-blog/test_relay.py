import copy
import importlib.util
import json
import tempfile
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location("relay", Path(__file__).with_name("relay.py"))
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)

ARTICLE = {"title": "A clear enquiry", "slug": "a-clear-enquiry", "authorName": "SupplyChainsAI",
           "intent": "oem-development", "format": "markdown", "body": "## Prepare\n\nTell the factory what you need."}
# A source saved before categories were required.
LEGACY = {k: v for k, v in ARTICLE.items() if k != "intent"}


class KB:
    def __init__(self):
        self.documents = {}
        self.adds = 0
        self.updates = 0
        self.lose_next_reply = False

    def call(self, name, args):
        if name == "list_documents":
            rows = [x for x in self.documents.values() if args["tag"] in x.get("tags", []) and x["workspace_id"] == int(args["workspace"])]
            return {"total": len(rows), "documents": rows}
        if name == "get_document":
            return copy.deepcopy(self.documents[args["document_id"]])
        if name == "add_document":
            self.adds += 1
            row = {"id": self.adds, "title": args["title"], "content": args["content"],
                   "workspace_id": int(args["workspace"]), "tags": args["tags"]}
            self.documents[row["id"]] = row
            if self.lose_next_reply:
                self.lose_next_reply = False
                raise TimeoutError("committed, reply lost")
            return copy.deepcopy(row)
        if name == "update_document":
            self.updates += 1
            row = self.documents[args["document_id"]]
            assert row["workspace_id"] == int(args["workspace"])
            if args.get("title") is not None:
                row["title"] = args["title"]
            if args.get("content") is not None:
                row["content"] = args["content"]
            return copy.deepcopy(row)
        raise AssertionError(name)


class RelayTests(unittest.TestCase):
    def setUp(self):
        self.kb = KB()

    def test_intent_survives_source_read_and_cannot_change_on_retry(self):
        tagged = {**ARTICLE, "intent": "wholesale"}
        ident = relay.save_source(self.kb, tagged)
        self.assertEqual(relay.parse_document(self.kb.documents[ident]), tagged)
        self.assertEqual(relay.save_source(self.kb, tagged), ident)
        # Only the category differs: still refused, and the message names the category tool.
        with self.assertRaisesRegex(ValueError, "channel_blog_set_category"):
            relay.save_source(self.kb, {**tagged, "intent": "quality"})
        with self.assertRaisesRegex(ValueError, "channel_blog_set_category"):
            relay.save_source(self.kb, LEGACY)
        with self.assertRaisesRegex(ValueError, "请编辑原稿"):
            relay.save_source(self.kb, {**tagged, "intent": "quality", "body": "## Other\n\ntext"})
        for invalid in ["", "promote", None, ["quality"], "unclassified"]:
            with self.assertRaises(ValueError):
                relay.validate_article({**ARTICLE, "intent": invalid})
        self.assertEqual(self.kb.adds, 1)

    def test_a_new_article_needs_a_category_but_an_old_source_retries_unchanged(self):
        with self.assertRaisesRegex(ValueError, "七个分类"):
            relay.save_source(self.kb, LEGACY)
        self.assertEqual(self.kb.adds, 0)
        # A document saved before categories were required, retried exactly as it was.
        tag = "channel-blog-source:" + relay.hashlib.sha256(json.dumps(
            [relay.SITE, relay.WORKSPACE, LEGACY["slug"]], separators=(",", ":")).encode()).hexdigest()
        self.kb.documents[7] = {"id": 7, "title": LEGACY["title"], "workspace_id": 2, "tags": [tag],
                                "content": relay.SOURCE_PREFIX + json.dumps(
                                    {"channelBlogSource": 1, "siteId": relay.SITE, "article": LEGACY})}
        self.assertEqual(relay.save_source(self.kb, LEGACY), 7)
        self.assertEqual(self.kb.adds, 0)

    def test_unimported_legacy_source_accepts_intent_backfill_while_imported_legacy_keeps_source_hash(self):
        tag = "channel-blog-source:" + relay.hashlib.sha256(json.dumps(
            [relay.SITE, relay.WORKSPACE, LEGACY["slug"]], separators=(",", ":")).encode()).hexdigest()
        original_content = relay.SOURCE_PREFIX + json.dumps(
            {"channelBlogSource": 1, "siteId": relay.SITE, "article": LEGACY})
        config = {"siteId": relay.SITE, "workspaceId": 2, "role": "content",
                  "sshConfig": "/private/ssh", "sshHost": "publisher"}
        identity = "article-" + "c" * 64
        ready = {"state": "ready", "articleId": identity,
                 "editUrl": "https://supplychainsai.com/admin/?section=articles&article=" + identity}

        # 1. Already imported before categories existed: replay returns ready, KB must NOT be rewritten.
        self.kb.documents[7] = {"id": 7, "title": LEGACY["title"], "workspace_id": 2,
                                "tags": [tag], "content": original_content}
        with self.assertRaisesRegex(ValueError, "channel_blog_set_category"):
            relay.invoke(config, "save", {"article": ARTICLE}, kb=self.kb,
                         execute=lambda *args: {**ready, "replayed": True})
        self.assertEqual(self.kb.updates, 0)
        self.assertEqual(self.kb.documents[7]["content"], original_content)

        # 2. Transient handoff failure during pre-check (503 reply or transport timeout): fail closed without mutating KB.
        for fail_exec in (
            lambda *args: {"ok": False, "status": 503, "message": "unavailable"},
            lambda *args: {"ok": False, "status": 400, "code": "INVALID_REQUEST"},
            lambda *args: {"ok": False, "status": 404, "code": "NOT_FOUND", "serverMessage": "Route not found."},
            lambda *args: (_ for _ in ()).throw(relay.subprocess.TimeoutExpired(cmd="ssh", timeout=12)),
        ):
            transient = relay.invoke(config, "save", {"article": ARTICLE}, kb=self.kb, execute=fail_exec)
            self.assertFalse(transient["ok"])
            self.assertEqual(transient["documentId"], 7)
            self.assertEqual(self.kb.updates, 0)
            self.assertEqual(self.kb.documents[7]["content"], original_content)

        # 3. Never imported (lookup returned the specific missing import error): backfill intent and submit.
        calls = []
        def handoff(command, payload):
            calls.append((command[-1], payload, relay.parse_document(self.kb.documents[7]).get("intent")))
            if len(calls) == 1:
                self.assertEqual(payload, {"documentId": 7, "checkImportOnly": True})
                return {"ok": False, "state": "operation-unconfirmed", "status": 404,
                        "code": "NOT_FOUND", "serverMessage": "Draft import not found."}
            return ready
        saved = relay.invoke(config, "save", {"article": ARTICLE}, kb=self.kb, execute=handoff)
        self.assertEqual(saved["state"], "ready")
        self.assertEqual(saved["documentId"], 7)
        self.assertEqual(self.kb.adds, 0)
        self.assertEqual(self.kb.updates, 1)
        self.assertEqual(relay.parse_document(self.kb.documents[7]), ARTICLE)
        self.assertEqual(calls, [("channel-blog-submit", {"documentId": 7, "checkImportOnly": True}, None),
                                 ("channel-blog-submit", {"documentId": 7}, "oem-development")])

    def test_a_valid_pending_source_and_a_concurrent_kb_edit_are_never_replaced(self):
        ident = relay.save_source(self.kb, ARTICLE)
        with self.assertRaisesRegex(ValueError, "请编辑原稿"):
            relay.save_source(self.kb, {**ARTICLE, "body": "New words"}, lambda _: True)
        doc = self.kb.documents[ident]
        doc["content"] = doc["content"].replace("## Prepare", "<script>")
        def check(_):
            doc["content"] = doc["content"].replace("<script>", "Editor was here")
            return True
        with self.assertRaises(relay.UnconfirmedLegacyCheck):
            relay.save_source(self.kb, ARTICLE, check)
        self.assertIn("Editor was here", doc["content"])
        self.assertEqual(self.kb.updates, 0)

    def test_category_handoff_has_one_target_one_of_seven_and_the_fixed_command(self):
        ident = relay.save_source(self.kb, ARTICLE)
        approval = {"messageRef": "wecom:owner:5", "instruction": "把这篇归到验厂与品质"}
        content = {"siteId": relay.SITE, "workspaceId": 2, "role": "content", "sshConfig": "/private/ssh", "sshHost": "publisher"}
        publisher = {"siteId": relay.SITE, "workspaceId": 2, "role": "publisher", "python": "/usr/bin/python3",
                     "lockedInvoke": "/opt/locked-invoke.py", "node": "/opt/node", "invokeBundle": "/opt/bundle.mjs",
                     "credentialFile": "/private/credential.json"}
        calls = []
        def execute(command, payload):
            calls.append((command, payload))
            return {"articleId": "article-" + "b" * 64, "intent": payload["intent"], "outcome": "published"}
        by_doc = {"documentId": ident, "intent": "quality", "approval": approval}
        self.assertEqual(relay.invoke(content, "category", by_doc, kb=self.kb, execute=execute)["documentId"], ident)
        self.assertEqual(calls[-1], (["/usr/bin/ssh", "-F", "/private/ssh", "-o", "BatchMode=yes", "-o",
                                      "ConnectTimeout=12", "publisher", "channel-blog-category"], by_doc))
        relay.invoke(publisher, "category", by_doc, kb=self.kb, execute=execute)
        self.assertEqual(calls[-1][0][-1], "--category")
        self.assertEqual(calls[-1][1], {"intent": "quality", "approval": approval, "documentId": ident, "workspaceId": "2"})
        by_url = {"slug": "one-month-from-invisible-to-google-one", "intent": "supply-chain", "approval": approval}
        self.assertEqual(relay.invoke(publisher, "category", by_url, kb=object(), execute=execute)["slug"], by_url["slug"])
        self.assertEqual(calls[-1][1], by_url)
        # Another release was running: the category waits in the draft and the receipt says so.
        busy = lambda command, payload: {**execute(command, payload), "outcome": "release-in-progress"}
        self.assertEqual(relay.invoke(publisher, "category", by_url, kb=object(), execute=busy)["outcome"], "release-in-progress")
        with self.assertRaises(ValueError):
            relay.invoke(publisher, "category", by_url, kb=object(),
                         execute=lambda command, payload: {**execute(command, payload), "outcome": "invented"})
        before = len(calls)
        for bad in ({**by_doc, "slug": "a"}, {**by_doc, "intent": "unclassified"}, {**by_url, "slug": "Bad Slug"},
                    {**by_doc, "approval": {"messageRef": "x"}}, {"documentId": ident, "intent": "quality"},
                    {**by_doc, "documentId": "1"}):
            with self.assertRaises(ValueError):
                relay.invoke(content, "category", bad, kb=self.kb, execute=execute)
        self.assertEqual(len(calls), before)
        with self.assertRaises(ValueError):
            relay.invoke(publisher, "category", by_doc, kb=self.kb,
                         execute=lambda *args: {"articleId": "article-" + "b" * 64, "intent": "wholesale", "outcome": "published"})
        refused = relay.invoke(content, "category", by_url, kb=self.kb,
                               execute=lambda *args: {"ok": False, "message": "这个网址没有发布过文章。"})
        self.assertEqual(refused, {"ok": False, "message": "这个网址没有发布过文章。", "slug": by_url["slug"]})

    def test_workspace_two_and_replays_reuse_one_document(self):
        first = relay.save_source(self.kb, ARTICLE)
        self.assertEqual(relay.save_source(self.kb, ARTICLE), first)
        self.assertEqual(self.kb.adds, 1)
        self.assertEqual(self.kb.documents[first]["workspace_id"], 2)
        changed = {**ARTICLE, "body": "## Different\n\ntext"}
        with self.assertRaises(ValueError):
            relay.save_source(self.kb, changed)
        self.assertEqual(self.kb.adds, 1)
        second = relay.save_source(self.kb, {**ARTICLE, "slug": "another-article", "title": "Another article"})
        self.assertNotEqual(first, second)

    def test_string_body_survives_mcp_eager_json_argument_parsing(self):
        class JsonParsingKB(KB):
            def call(self, name, args):
                if name == "add_document":
                    try:
                        decoded = json.loads(args["content"])
                    except ValueError:
                        decoded = args["content"]
                    if not isinstance(decoded, str):
                        raise ValueError("MCP converted JSON text into an object")
                return super().call(name, args)
        kb = JsonParsingKB()
        ident = relay.save_source(kb, ARTICLE)
        self.assertEqual(relay.parse_document(kb.documents[ident]), ARTICLE)
        self.assertEqual(relay.save_source(kb, ARTICLE), ident)
        self.assertEqual(kb.adds, 1)

    def test_a_lost_kb_commit_reply_is_recovered_by_stable_source_tag(self):
        self.kb.lose_next_reply = True
        with self.assertRaises(TimeoutError):
            relay.save_source(self.kb, ARTICLE)
        self.assertEqual(relay.save_source(self.kb, ARTICLE), 1)
        self.assertEqual(self.kb.adds, 1)

    def test_unconfirmed_source_listing_never_creates_a_document(self):
        for value in ({}, {"total": 1, "documents": []}, {"total": True, "documents": []}):
            class BrokenKB:
                def call(self, name, args):
                    if name == "list_documents":
                        return value
                    raise AssertionError("must not write after an invalid source listing")
            with self.assertRaises(ValueError):
                relay.save_source(BrokenKB(), ARTICLE)

    def test_wrong_workspace_and_mismatching_document_identity_never_handoff(self):
        self.kb.documents[201] = {"id": 201, "title": ARTICLE["title"], "workspace_id": 1, "content": "irrelevant"}
        config = {"siteId": relay.SITE, "workspaceId": 2, "role": "content"}
        with self.assertRaises(ValueError):
            relay.invoke(config, "submit", {"documentId": 201}, kb=self.kb,
                         execute=lambda *args: self.fail("must not hand off"))
        self.kb.documents[201]["id"] = 202
        with self.assertRaises(ValueError):
            relay.fetch_document(self.kb, 201)

    def test_failed_remote_handoff_returns_the_persisted_id_for_retry(self):
        config = {"siteId": relay.SITE, "workspaceId": 2, "role": "content", "sshConfig": "/private/ssh", "sshHost": "publisher"}
        def unavailable(*args):
            raise ValueError("remote result lost")
        result = relay.invoke(config, "save", {"article": ARTICLE}, kb=self.kb, execute=unavailable)
        self.assertFalse(result["ok"])
        self.assertEqual(result["documentId"], 1)
        self.assertEqual(self.kb.adds, 1)
        identity = "article-" + "a" * 64
        result = relay.invoke(config, "submit", {"documentId": 1}, kb=self.kb,
                              execute=lambda *args: {"state": "ready", "articleId": identity,
                                                     "editUrl": "https://supplychainsai.com/admin/?section=articles&article=" + identity})
        self.assertEqual(result["articleId"], identity)
        self.assertEqual(self.kb.adds, 1)

    def test_plain_markdown_uses_one_document_both_roles_preserve_intro_and_category(self):
        title = "A clear enquiry"
        body = "Opening words.\r\n\r\n## Prepare\r\n\r\n[Original](https://example.com)\r\n"
        doc = {"id": 42, "workspace_id": 2, "title": title, "content": f"# {title}\r\n\r\n{body}"}
        self.kb.documents[42] = doc
        content = {"siteId": relay.SITE, "workspaceId": 2, "role": "content",
                   "sshConfig": "/private/ssh", "sshHost": "publisher"}
        publisher = {"siteId": relay.SITE, "workspaceId": 2, "role": "publisher",
                     "python": "python3", "lockedInvoke": "lock.py", "node": "node",
                     "invokeBundle": "invoke.mjs", "credentialFile": "/private/config"}
        calls = []
        def save(command, payload):
            self.assertNotIn("--publication", command)
            calls.append(payload)
            article = "article-" + "a" * 64
            return {"state": "ready", "articleId": article,
                    "editUrl": "https://supplychainsai.com/admin/?section=articles&article=" + article}
        def handoff(command, payload):
            self.assertEqual(command[-1], "channel-blog-submit")
            self.assertEqual(payload, {"documentId": 42, "intent": "quality"})
            return relay.invoke(publisher, "submit", payload, self.kb, save)
        result = relay.invoke(content, "submit", {"documentId": 42, "intent": "quality"}, self.kb, handoff)
        self.assertEqual(result["documentId"], 42)
        self.assertEqual(calls[0], {"documentId": 42, "workspaceId": "2", "article": {
            "title": title, "slug": "vibekb-42", "authorName": "SupplyChainsAI",
            "format": "markdown", "body": body, "intent": "quality"}})
        with self.assertRaises(ValueError):
            relay.invoke(publisher, "publish", {"documentId": 42, "approval": {}}, self.kb, save)
        doc["content"] = "No headings required."
        relay.invoke(publisher, "submit", {"documentId": 42}, self.kb, save)
        self.assertNotIn("intent", calls[1]["article"])
        self.assertEqual(calls[1]["article"]["body"], doc["content"])
        self.assertEqual(self.kb.adds + self.kb.updates, 0)

    def test_invalid_sources_do_not_fall_back_to_plain_text_or_change_category(self):
        config = {"siteId": relay.SITE, "workspaceId": 2, "role": "content"}
        doc = {"id": 42, "workspace_id": 2, "title": "Original"}
        self.kb.documents[42] = doc
        for text in ["# Different\n\nText", "# Original\n", relay.SOURCE_PREFIX + "{broken",
                     "channel-blog-source-v2\n{}", '{"channelBlogSource":1,',
                     "# Original\n\nAuthor: A\n\n## Intro\n\nText", "![Photo](https://example.com/p.jpg)",
                     "<script>bad()</script>", '{"channelBlogSource":1,"siteId":"wrong"}',
                     "# Original\nAuthor: A\nSlug: text\nIntent: wholesale\n\n## Body\nKeep."]:
            doc["content"] = text
            result = relay.invoke(config, "submit", {"documentId": 42, "intent": "quality"},
                                  self.kb, lambda *a: self.fail("must not hand off"))
            self.assertEqual(result["documentId"], 42)
            self.assertEqual(result["status"], "article-format-invalid")
            self.assertFalse(result["ok"])
        with self.assertRaises(ValueError):
            relay.invoke(config, "submit", {"documentId": 42, "intent": "other"}, self.kb)

    def test_unimported_check_only_looks_up_the_bound_doc_never_submits_text(self):
        ident = relay.save_source(self.kb, ARTICLE)
        publisher = {"siteId": relay.SITE, "workspaceId": 2, "role": "publisher",
                     "python": "python3", "lockedInvoke": "lock.py", "node": "node",
                     "invokeBundle": "invoke.mjs", "credentialFile": "/private/config"}
        def check(command, payload):
            self.assertEqual(payload, {"documentId": ident, "workspaceId": "2", "checkImportOnly": True})
            self.assertNotIn("--publication", command)
            return {"ok": False, "status": 404, "code": "NOT_FOUND", "serverMessage": "Draft import not found."}
        result = relay.invoke(publisher, "submit", {"documentId": ident, "checkImportOnly": True}, self.kb, check)
        self.assertEqual(result["status"], 404)
        self.kb.documents[ident]["workspace_id"] = 1
        with self.assertRaises(ValueError):
            relay.invoke(publisher, "submit", {"documentId": ident, "checkImportOnly": True}, self.kb,
                         lambda *args: self.fail("wrong workspace"))

    def test_existing_markdown_metadata_is_parsed_without_body_rewriting(self):
        body = "## Prepare\n\nKeep this exact text.\n"
        doc = {"id": 201, "workspace_id": 2, "title": "A clear enquiry", "content":
               "# A clear enquiry\n\nSEO title: Clear enquiry\nIntro: Short introduction\nAuthor: SupplyChainsAI\nSlug: a-clear-enquiry\n\n" + body}
        self.assertEqual(relay.parse_document(doc)["body"], body)
        doc["content"] = doc["content"].replace("Intro:", "Unknown metadata:")
        with self.assertRaises(ValueError):
            relay.parse_document(doc)

    def test_publication_handoff_keeps_author_source_and_fixed_command(self):
        ident = relay.save_source(self.kb, {**ARTICLE, "authorName": "SupplyChainsAI"})
        config = {"siteId": relay.SITE, "workspaceId": 2, "role": "content", "sshConfig": "/private/ssh", "sshHost": "publisher"}
        approval = {"decision": "publish-now", "messageRef": "wecom:approved", "instruction": "Publish this article on our Blog"}
        calls = []
        def execute(command, payload):
            calls.append((command, payload))
            return {"state": "published", "articleId": "article-" + "a"*64, "publicVerified": True}
        result = relay.invoke(config, "publish", {"documentId": ident, "approval": approval}, kb=self.kb, execute=execute)
        self.assertTrue(result["publicVerified"])
        self.assertEqual(calls[0][0][-1], "channel-blog-publish")
        self.assertEqual(calls[0][1], {"documentId": ident, "approval": approval})
        self.assertNotIn("credential", json.dumps(calls))
        for op in ("withdraw", "publication-status"):
            with self.assertRaises(ValueError):
                relay.invoke(config, op, {"documentId": ident}, kb=self.kb, execute=execute)

    def test_private_configuration_and_strict_task_bounds(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)/"binding.json"
            path.write_text("{}")
            path.chmod(0o600)
            self.assertEqual(relay.private_json(path), {})
            path.chmod(0o644)
            with self.assertRaises(ValueError):
                relay.private_json(path)
        for value in (True, 0, -1, "201", 1.2, 9007199254740992):
            with self.assertRaises(ValueError):
                relay.document_id(value)
        with self.assertRaises(ValueError):
            relay.validate_article({**ARTICLE, "credential": "not permitted"})
        with self.assertRaises(ValueError):
            relay.invoke({"siteId": relay.SITE, "workspaceId": 3, "role": "publisher"}, "submit", {"documentId": 1})

    def test_markdown_preflight_blocks_html_jsonld_and_allows_fenced_examples(self):
        for bad_body in (
            '## Structured Data\n\n<script type="application/ld+json">{"@type":"FAQPage"}</script>',
            '<details><summary>Q</summary></details>',
            '<!-- comment -->',
            '# H1 heading',
            '![photo](https://example.com/a.jpg)',
            '- [ ] unchecked task',
            '[insecure](http://example.com)',
            '[mail](mailto:test@example.com)',
            '```json title="faq"\n{"@type":"FAQPage"}\n```',
        ):
            with self.assertRaises(ValueError, msg=bad_body):
                relay.save_source(self.kb, {**ARTICLE, "body": bad_body})
        self.assertEqual(self.kb.adds, 0)

        safe_body = '## Guide\n\nInline `<script>` mention.\n\n```json\n{"@type": "Article"}\n```\n\nRead [docs](/blog/) or [site](https://supplychainsai.com/blog/).'
        ident = relay.save_source(self.kb, {**ARTICLE, "slug": "safe-fenced", "body": safe_body})
        self.assertEqual(ident, 1)

    def test_unimported_400_source_can_update_body_in_place_while_imported_stays_locked(self):
        broken_article = {**ARTICLE, "slug": "headphone-pillar", "body": '## FAQ\n\n<script type="application/ld+json">{}</script>'}
        fixed_article = {**ARTICLE, "slug": "headphone-pillar", "body": "## FAQ\n\nClean pure Markdown."}
        tag = "channel-blog-source:" + relay.hashlib.sha256(json.dumps(
            [relay.SITE, relay.WORKSPACE, broken_article["slug"]], separators=(",", ":")).encode()).hexdigest()
        broken_content = relay.SOURCE_PREFIX + json.dumps(
            {"channelBlogSource": 1, "siteId": relay.SITE, "article": broken_article})
        self.kb.documents[393] = {"id": 393, "title": broken_article["title"], "workspace_id": 2,
                                  "tags": [tag], "content": broken_content}
        config = {"siteId": relay.SITE, "workspaceId": 2, "role": "content",
                  "sshConfig": "/private/ssh", "sshHost": "publisher"}
        identity = "article-" + "d" * 64
        ready = {"state": "ready", "articleId": identity,
                 "editUrl": "https://supplychainsai.com/admin/?section=articles&article=" + identity}

        # Already imported on website -> refuse overwrite!
        with self.assertRaisesRegex(ValueError, "请编辑原稿"):
            relay.invoke(config, "save", {"article": fixed_article}, kb=self.kb, execute=lambda *args: {**ready, "replayed": True})
        self.assertEqual(self.kb.updates, 0)

        # Transient 503 -> fail closed without mutation!
        transient = relay.invoke(config, "save", {"article": fixed_article}, kb=self.kb,
                                 execute=lambda *args: {"ok": False, "status": 503, "message": "unavailable"})
        self.assertFalse(transient["ok"])
        self.assertEqual(self.kb.updates, 0)

        # Confirmed absent via read-only lookup after Markdown validation failed -> updates doc 393 in place and submits!
        calls = []
        def handoff(command, payload):
            calls.append((command[-1], payload, relay.parse_document(self.kb.documents[393])["body"]))
            if len(calls) == 1:
                self.assertEqual(payload, {"documentId": 393, "checkImportOnly": True})
                return {"ok": False, "state": "operation-unconfirmed", "status": 404,
                        "code": "NOT_FOUND", "serverMessage": "Draft import not found."}
            return ready
        saved = relay.invoke(config, "save", {"article": fixed_article}, kb=self.kb, execute=handoff)
        self.assertEqual(saved["state"], "ready")
        self.assertEqual(saved["documentId"], 393)
        self.assertEqual(self.kb.updates, 1)
        self.assertEqual(self.kb.adds, 0)
        self.assertEqual(relay.parse_document(self.kb.documents[393])["body"], fixed_article["body"])


    def test_author_name_accepts_any_non_empty_name_and_rejects_blank(self):
        for name in ("SupplyChainsAI", "Diversity Innovations Limited", "Editorial Team"):
            self.assertEqual(relay.validate_article({**ARTICLE, "authorName": name})["authorName"], name)
        for bad in ("", "   "):
            with self.assertRaises(ValueError):
                relay.validate_article({**ARTICLE, "authorName": bad})


if __name__ == "__main__":
    unittest.main()
