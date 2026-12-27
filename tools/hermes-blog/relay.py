"""Fixed VibeKB -> publisher adapter. Publication requires a separate website grant."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import urllib.request
from pathlib import Path

SITE = "supplychainsai.com"
WORKSPACE = 2
# MCP Python SDK eagerly parses JSON for Optional[str]; keep the text record explicit.
SOURCE_PREFIX = "channel-blog-source-v1\n"
MAX_BYTES = 256000
INTENTS = ("oem-development", "private-label", "costs-quotes", "quality", "supply-chain",
           "wholesale", "specs-certifications")
FIELDS = {"title", "intent", "slug", "excerpt", "authorName", "seoTitle", "seoDescription", "format", "body"}


def private_json(path):
    path = Path(path)
    info = path.lstat()
    parent = path.parent.lstat()
    if (not path.is_absolute() or not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or info.st_mode & 0o077 or info.st_size > 16384 or not stat.S_ISDIR(parent.st_mode)
            or parent.st_uid != os.getuid() or parent.st_mode & 0o077):
        raise ValueError("专用连接文件权限不正确")
    return json.loads(path.read_text())


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class KnowledgeBase:
    def __init__(self, url, authorization):
        if url not in ("http://127.0.0.1:9021/mcp", "http://43.157.53.132:9021/mcp"):
            raise ValueError("知识库地址与固定站点不符")
        if not authorization.startswith("Bearer "):
            raise ValueError("知识库认证缺失")
        self.url, self.counter = url, 0
        self.headers = {"Authorization": authorization, "Content-Type": "application/json",
                        "Accept": "application/json, text/event-stream"}
        self.opener = urllib.request.build_opener(NoRedirect())
        self.rpc("initialize", {"protocolVersion": "2024-11-05", "capabilities": {},
                               "clientInfo": {"name": "channel-blog-relay", "version": "1"}})
        self.rpc("notifications/initialized", {}, notification=True)

    def rpc(self, method, params, notification=False):
        self.counter += 1
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notification:
            body["id"] = self.counter
        req = urllib.request.Request(self.url, data=json.dumps(body).encode(),
                                     headers=self.headers, method="POST")
        with self.opener.open(req, timeout=20) as response:
            data = response.read(2 * 1024 * 1024 + 1)
            if len(data) > 2 * 1024 * 1024:
                raise ValueError("知识库回复过大")
            session = response.headers.get("Mcp-Session-Id")
            if session:
                self.headers["Mcp-Session-Id"] = session
        text = data.decode("utf-8")
        if text.startswith(("event:", "data:")):
            text = "\n".join(line[5:].strip() for line in text.splitlines() if line.startswith("data:"))
        value = json.loads(text) if text.strip() else {}
        if value.get("error"):
            raise ValueError("知识库请求未确认")
        return value.get("result", {})

    def call(self, name, arguments):
        result = self.rpc("tools/call", {"name": name, "arguments": arguments})
        if result.get("isError"):
            raise ValueError("知识库操作未确认")
        value = result.get("structuredContent")
        if value is None:
            blocks = [x["text"] for x in result.get("content", []) if x.get("type") == "text"]
            if len(blocks) != 1:
                raise ValueError("知识库回复格式不正确")
            value = blocks[0]
        for _ in range(4):
            if isinstance(value, str):
                value = json.loads(value)
            elif isinstance(value, dict) and set(value) == {"result"}:
                value = value["result"]
            else:
                break
        if not isinstance(value, dict):
            raise ValueError("知识库回复不是记录")
        return value


def validate_markdown_body(body):
    """Enforce website import-markdown.ts and document.ts limits before saving new or updated sources."""
    text = body.replace("\r\n", "\n").replace("\r", "\n")
    fence_char = ""
    fence_len = 0
    for lineno, line in enumerate(text.splitlines(), 1):
        fence_match = re.match(r"^\s{0,3}(`{3,}|~{3,})(.*)$", line)
        if fence_char:
            if fence_match and fence_match.group(1)[0] == fence_char and len(fence_match.group(1)) >= fence_len and not fence_match.group(2).strip():
                fence_char = ""
                fence_len = 0
            continue
        if fence_match:
            candidate_char = fence_match.group(1)[0]
            rest = fence_match.group(2).strip()
            if not (candidate_char == "`" and "`" in rest):
                if len(rest.split()) > 1:
                    raise ValueError(f"正文第 {lineno} 行代码块围栏不允许附带额外属性")
                fence_char = candidate_char
                fence_len = len(fence_match.group(1))
                continue
        if re.match(r"^\s{0,3}#(?!#)(?:\s|$)", line):
            raise ValueError(f"正文第 {lineno} 行不能使用一级标题（# ），请改用二级标题（## ）")
        if re.match(r"^\s{0,3}(?:[-*+]|\d+[.)])\s+\[[ xX]\](?:\s|$)", line):
            raise ValueError(f"正文第 {lineno} 行包含任务复选框语法，网站导入器不支持")
        if re.match(r"^\s{0,3}\[\^[^\]]+\]:", line):
            raise ValueError(f"正文第 {lineno} 行包含脚注语法，网站导入器不支持")
        plain = re.sub(r"`[^`]*`", "", line)
        if re.search(r"<!--|</?[A-Za-z][A-Za-z0-9-]*(?:\s+[^>]*)?>", plain):
            raise ValueError(f"正文第 {lineno} 行包含原始 HTML 标签或注释，网站导入器不支持；JSON-LD 结构化数据请勿放入正文")
        if re.search(r"!\[[^\]]*\]\([^)]+\)", plain):
            raise ValueError(f"正文第 {lineno} 行包含 Markdown 图片语法，请改用 channel_blog_attach_images 上传配图")
        if re.search(r"\[\^[^\]]+\]", plain):
            raise ValueError(f"正文第 {lineno} 行包含脚注引用语法，网站导入器不支持")
        for link_match in re.finditer(r"(?<!!)\[[^\]]*\]\(\s*<?([^>\s)]+)>?", plain):
            href = link_match.group(1)
            allowed = href.startswith("https://") or (href.startswith("/") and not href.startswith("//")) or href.startswith("#")
            if not allowed:
                raise ValueError(f"正文第 {lineno} 行链接格式不支持，仅允许 https://、站内路径 /... 或锚点 #...")


def validate_article(value):
    if not isinstance(value, dict) or set(value) - FIELDS or value.get("format") != "markdown":
        raise ValueError("只接收网站 Markdown 草稿")
    if "intent" in value and value["intent"] not in INTENTS:
        raise ValueError("文章分类必须是七大买家意图之一")
    limits = {"title": 200, "slug": 120, "excerpt": 500, "authorName": 120,
              "seoTitle": 200, "seoDescription": 320, "body": 131072}
    for name, limit in limits.items():
        if name in value and (not isinstance(value[name], str) or len(value[name]) > limit):
            raise ValueError("文章字段格式不正确")
    if not value.get("title", "").strip() or not value.get("body", "").strip():
        raise ValueError("文章标题或正文缺失")
    if not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", value.get("slug", "")):
        raise ValueError("文章需要稳定的英文网址名")
    if not value.get("authorName", "").strip():
        raise ValueError("文章作者缺失")
    return dict(value)


LEGACY_FIELDS = {"SEO title": "seoTitle", "Intro": "excerpt", "Author": "authorName",
                 "Slug": "slug", "Intent": "intent"}


def parse_document(document, *, plain_draft=False):
    if document.get("workspace_id") != WORKSPACE:
        raise ValueError("文章不在 diversity 工作区，未提交网站")
    content = document.get("content")
    title = document.get("title")
    if not isinstance(content, str) or not isinstance(title, str):
        raise ValueError("知识库文章需要文字标题和 Markdown 正文")
    try:
        envelope = json.loads(content.removeprefix(SOURCE_PREFIX))
    except ValueError:
        envelope = None
    if isinstance(envelope, dict) or content.lstrip().startswith(("channel-blog-source-", "{")):
        if (not isinstance(envelope, dict) or set(envelope) != {"channelBlogSource", "siteId", "article"}
                or envelope["channelBlogSource"] != 1 or envelope["siteId"] != SITE):
            raise ValueError("知识库文章格式与站点不符")
        article = validate_article(envelope["article"])
    else:
        # Existing document 201 uses a title followed by explicit metadata, then H2正文.
        parts = content.split("\n## ", 1)
        lines = parts[0].splitlines()
        # A partial metadata block must never be imported as body text with a new author/URL.
        if plain_draft and not any(line.partition(":")[0].strip() in LEGACY_FIELDS and ":" in line
                                   for line in lines):
            first, _, rest = content.partition("\n")
            if first.startswith("# "):
                if first.rstrip() != "# " + title:
                    raise ValueError("文章标题与知识库记录不一致")
                content = re.sub(r"\A(?:[ \t]*\r?\n)+", "", rest)
            article = validate_article({
                "title": title, "format": "markdown", "body": content,
                "authorName": "SupplyChainsAI", "slug": f"vibekb-{document_id(document.get('id'))}",
            })
            validate_markdown_body(article["body"])
            return article
        if len(parts) != 2:
            raise ValueError("现有文章缺少明确的正文起点")
        if not lines or lines[0] != "# " + title:
            raise ValueError("文章标题与知识库记录不一致")
        article = {"title": title, "format": "markdown", "body": "## " + parts[1]}
        for line in lines[1:]:
            if not line.strip():
                continue
            name, separator, value = line.partition(":")
            field = LEGACY_FIELDS.get(name)
            if not separator or not field or field in article:
                raise ValueError("文章元数据需要整理，未猜测或改写正文")
            article[field] = value.strip()
        if len(article.get("excerpt", "")) <= 320:
            article["seoDescription"] = article.get("excerpt", "")
        article = validate_article(article)
    if article["title"] != document.get("title"):
        raise ValueError("文章内容与知识库标题不一致")
    return article


def document_id(value):
    if not isinstance(value, int) or isinstance(value, bool) or not 0 < value <= 9007199254740991:
        raise ValueError("需要真实的知识库文档编号")
    return value


def read_document(kb, value):
    ident = document_id(value)
    document = kb.call("get_document", {"document_id": ident})
    if document_id(document.get("id")) != ident:
        raise ValueError("知识库返回了不同文档")
    if document.get("workspace_id") != WORKSPACE:
        raise ValueError("文章不在 diversity 工作区，未提交网站")
    return document


def fetch_document(kb, value, *, plain_draft=False):
    document = read_document(kb, value)
    parse_document(document, plain_draft=plain_draft)
    return document


def valid_draft_receipt(result):
    return (isinstance(result, dict) and result.get("state") == "ready"
            and bool(re.fullmatch(r"article-[a-f0-9]{64}", result.get("articleId", "")))
            and result.get("editUrl") == "https://supplychainsai.com/admin/?section=articles&article=" + result["articleId"])


class UnconfirmedLegacyCheck(Exception):
    def __init__(self, document_id):
        super().__init__("旧原稿是否已导入网站尚未确认")
        self.document_id = document_id


def save_source(kb, value, confirm_unimported=None):
    article = validate_article(value)
    validate_markdown_body(article["body"])
    digest = hashlib.sha256(json.dumps([SITE, WORKSPACE, article["slug"]], separators=(",", ":")).encode()).hexdigest()
    tag = "channel-blog-source:" + digest
    expected = {"channelBlogSource": 1, "siteId": SITE, "article": article}
    listed = kb.call("list_documents", {"tag": tag, "workspace": str(WORKSPACE), "limit": 2})
    rows = listed.get("documents")
    total = listed.get("total")
    if (not isinstance(rows, list) or not isinstance(total, int) or isinstance(total, bool)
            or total < 0 or total != len(rows)):
        raise ValueError("知识库来源查询格式未确认，未创建文档")
    if total > 1 or len(rows) > 1:
        raise ValueError("知识库存在重复来源，请人工核对，未继续创建")
    if rows:
        document = fetch_document(kb, rows[0]["id"])
        stored = json.loads(document["content"].removeprefix(SOURCE_PREFIX))
        if stored != expected:
            same_without_intent = {**stored["article"], "intent": None} == {**article, "intent": None}
            # A missing import alone is not permission to replace a valid KB draft awaiting handoff.
            repairable = same_without_intent and "intent" not in stored["article"]
            if not same_without_intent:
                try:
                    validate_markdown_body(stored["article"]["body"])
                except ValueError:
                    repairable = True
            if not (repairable and "intent" in article and confirm_unimported is not None
                    and confirm_unimported(document["id"])):
                if same_without_intent:
                    raise ValueError("同一文章已保存过，只是分类不同；改分类请用 channel_blog_set_category，不另建文")
                raise ValueError("同一文章已有不同内容，请编辑原稿，不另建文")
            latest = read_document(kb, document["id"])
            if latest.get("title") != document["title"] or latest.get("content") != document["content"]:
                raise UnconfirmedLegacyCheck(document["id"])
            kb.call("update_document", {"document_id": document["id"], "title": article["title"],
                                        "content": SOURCE_PREFIX + json.dumps(expected, ensure_ascii=False),
                                        "workspace": str(WORKSPACE)})
            updated = fetch_document(kb, document["id"])
            if json.loads(updated["content"].removeprefix(SOURCE_PREFIX)) != expected:
                raise ValueError("知识库保存内容未确认，未提交网站")
        return document["id"]
    if "intent" not in article:
        raise ValueError("新文章必须在七个分类中选择一个，未入库")
    created = kb.call("add_document", {"title": article["title"], "content": SOURCE_PREFIX + json.dumps(expected, ensure_ascii=False),
                                       "tags": [tag, "channel-blog-private-draft"], "workspace": str(WORKSPACE)})
    if created.get("workspace_id") != WORKSPACE:
        raise ValueError("知识库没有按工作区保存，未提交网站")
    document = fetch_document(kb, created.get("id"))
    if json.loads(document["content"].removeprefix(SOURCE_PREFIX)) != expected:
        raise ValueError("知识库保存内容未确认，未提交网站")
    return document["id"]


def category_payload(payload):
    """One target (a saved KB document or a published URL), one of seven categories, the customer's words."""
    targets = {"documentId", "slug"} & set(payload)
    if len(targets) != 1 or set(payload) != targets | {"intent", "approval"}:
        raise ValueError("改分类任务字段不正确")
    if payload["intent"] not in INTENTS:
        raise ValueError("文章分类必须是七大买家意图之一")
    approval = payload["approval"]
    if (not isinstance(approval, dict) or set(approval) != {"messageRef", "instruction"}
            or any(not isinstance(approval[k], str) or not approval[k].strip() for k in approval)
            or len(approval["messageRef"]) > 200 or len(approval["instruction"]) > 1000):
        raise ValueError("改分类需要客户原话和请求引用")
    result = {"intent": payload["intent"], "approval": dict(approval)}
    if "documentId" in payload:
        result["documentId"] = document_id(payload["documentId"])
    elif isinstance(payload["slug"], str) and len(payload["slug"]) <= 120 and re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", payload["slug"]):
        result["slug"] = payload["slug"]
    else:
        raise ValueError("需要官网文章的英文网址名")
    return result


def run_json(command, payload, timeout=120):
    completed = subprocess.run(command, input=json.dumps(payload).encode(), capture_output=True,
                               timeout=timeout, env={k: v for k, v in os.environ.items()
                                                     if k in ("PATH", "HOME", "LANG", "LC_ALL")})
    if len(completed.stdout) > 32768:
        raise ValueError("网站交接回复过大，保留原任务")
    value = json.loads(completed.stdout)
    if completed.returncode and not (isinstance(value, dict) and value.get("ok") is False and isinstance(value.get("message"), str)):
        raise ValueError("网站操作尚未确认，保留原任务")
    if not isinstance(value, dict):
        raise ValueError("网站草稿回执不正确")
    return value


def connect_kb(config):
    if config["role"] == "content":
        values = {}
        for line in Path(config["kbEnvironmentFile"]).read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                values[key.strip()] = value.strip().strip("\"'")
        return KnowledgeBase("http://127.0.0.1:9021/mcp", "Bearer " + values["KB_API_KEY"])
    # Reuse the publisher's existing KB read connection; never accept a URL or key from model input.
    import yaml
    entry = yaml.safe_load(Path(config["hermesConfig"]).read_text())["mcp_servers"]["vibekb"]
    return KnowledgeBase(entry["url"], entry.get("headers", {}).get("Authorization", ""))


def invoke(config, operation, payload, kb=None, execute=run_json):
    if config.get("siteId") != SITE or config.get("workspaceId") != WORKSPACE:
        raise ValueError("专用连接与企业工作区不符")
    if config.get("role") not in ("content", "publisher") or not isinstance(payload, dict):
        raise ValueError("专用连接角色不正确")
    if operation in ("publish", "withdraw", "publication-status"):
        if config["role"] == "content" and operation != "publish":
            raise ValueError("内容侧只能交接明确的发布任务")
        fields = {"documentId"} if operation == "publication-status" else {"documentId", "approval"}
        if set(payload) != fields:
            raise ValueError("发布任务字段不正确")
        ident = document_id(payload["documentId"])
        kb = kb or connect_kb(config)
        document = fetch_document(kb, ident)
        if config["role"] == "content":
            result = execute(["/usr/bin/ssh", "-F", config["sshConfig"], "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", config["sshHost"], "channel-blog-publish"], payload)
        else:
            command = [config["python"], config["lockedInvoke"], "--node", config["node"], "--bundle", config["invokeBundle"], "--credential", config["credentialFile"], "--publication"]
            selected = {"documentId": ident, "workspaceId": str(WORKSPACE), "article": parse_document(document), "action": "status" if operation == "publication-status" else operation}
            if operation != "publication-status": selected["approval"] = payload["approval"]
            result = execute(command, selected)
        if result.get("ok") is False: return {**result, "documentId": ident, "workspaceId": WORKSPACE}
        if (not re.fullmatch(r"article-[a-f0-9]{64}", result.get("articleId", "")) or result.get("state") not in ("ready", "published", "withdrawn")):
            raise ValueError("网站发布回执未确认")
        return {**result, "documentId": ident, "workspaceId": WORKSPACE}
    if operation == "category":
        payload = category_payload(payload)
        if config["role"] == "content":
            result = execute(["/usr/bin/ssh", "-F", config["sshConfig"], "-o", "BatchMode=yes", "-o", "ConnectTimeout=12", config["sshHost"], "channel-blog-category"], payload)
        else:
            selected = {"intent": payload["intent"], "approval": payload["approval"]}
            if "documentId" in payload:
                ident = fetch_document(kb or connect_kb(config), payload["documentId"], plain_draft=True)["id"]
                selected.update({"documentId": ident, "workspaceId": str(WORKSPACE)})
            else:
                selected["slug"] = payload["slug"]
            result = execute([config["python"], config["lockedInvoke"], "--node", config["node"], "--bundle", config["invokeBundle"], "--credential", config["credentialFile"], "--category"], selected)
        if result.get("ok") is False:
            return {**result, **{k: payload[k] for k in ("documentId", "slug") if k in payload}}
        if (not re.fullmatch(r"article-[a-f0-9]{64}", result.get("articleId", "")) or result.get("intent") != payload["intent"]
                or result.get("outcome") not in ("unchanged", "published", "saved-to-draft", "release-in-progress")):
            raise ValueError("网站分类回执未确认")
        return {**result, **{k: payload[k] for k in ("documentId", "slug") if k in payload}}
    if config["role"] == "publisher" and operation == "get-import":
        if set(payload) != {"operationId"} or not re.fullmatch(r"article-import-[a-f0-9]{64}", payload["operationId"]):
            raise ValueError("草稿结果编号不正确")
        return execute([config["python"], config["lockedInvoke"], "--node", config["node"],
                        "--bundle", config["invokeBundle"], "--credential", config["credentialFile"],
                        "--get-import", payload["operationId"]], {})
    if operation not in ("save", "submit") or (operation == "save" and config["role"] != "content"):
        raise ValueError("此连接不支持该操作")
    # Internal SSH probe only. Never send a KB body to the website to check whether it exists.
    if (config["role"] == "publisher" and operation == "submit"
            and set(payload) == {"documentId", "checkImportOnly"} and payload["checkImportOnly"] is True):
        ident = document_id(payload["documentId"])
        read_document(kb or connect_kb(config), ident)
        return execute([config["python"], config["lockedInvoke"], "--node", config["node"],
                        "--bundle", config["invokeBundle"], "--credential", config["credentialFile"]],
                       {"documentId": ident, "workspaceId": str(WORKSPACE), "checkImportOnly": True})
    if operation == "save":
        if set(payload) != {"article"}:
            raise ValueError("草稿任务字段不正确")
    elif (set(payload) not in ({"documentId"}, {"documentId", "intent"})
          or ("intent" in payload and payload["intent"] not in INTENTS)):
        raise ValueError("草稿任务字段不正确")
    kb = kb or connect_kb(config)
    def confirm_unimported(existing_id):
        try:
            probe = execute(["/usr/bin/ssh", "-F", config["sshConfig"], "-o", "BatchMode=yes",
                             "-o", "ConnectTimeout=12", config["sshHost"], "channel-blog-submit"],
                            {"documentId": existing_id, "checkImportOnly": True})
        except (ValueError, OSError, subprocess.TimeoutExpired) as exc:
            raise UnconfirmedLegacyCheck(existing_id) from exc
        if valid_draft_receipt(probe):
            return False
        # A bad source (400) says nothing about whether a previous version was imported.
        if (probe.get("ok") is False and probe.get("status") == 404 and probe.get("code") == "NOT_FOUND"
                and probe.get("serverMessage") == "Draft import not found."):
            return True
        raise UnconfirmedLegacyCheck(existing_id)
    if operation == "save":
        try:
            ident = save_source(kb, payload["article"], confirm_unimported=confirm_unimported)
        except UnconfirmedLegacyCheck as exc:
            return {"ok": False, "documentId": exc.document_id, "workspaceId": WORKSPACE,
                    "status": "stored-awaiting-handoff",
                    "message": "原稿尚未确认是否已导入网站，暂未改写；连接恢复后请重试。"}
    else:
        ident = document_id(payload["documentId"])
    document = read_document(kb, ident)
    try:
        article = parse_document(document, plain_draft=True)
        if "intent" in payload:
            if "intent" in article and article["intent"] != payload["intent"]:
                raise ValueError("分类与原稿不符。改分类请用 channel_blog_set_category。")
            article["intent"] = payload["intent"]
    except ValueError as error:
        return {"ok": False, "documentId": ident, "workspaceId": WORKSPACE,
                "status": "article-format-invalid", "message": str(error)}
    if config["role"] == "content":
        handoff = {"documentId": ident}
        if "intent" in payload:
            handoff["intent"] = payload["intent"]
        try:
            result = execute(["/usr/bin/ssh", "-F", config["sshConfig"], "-o", "BatchMode=yes",
                              "-o", "ConnectTimeout=12", config["sshHost"], "channel-blog-submit"],
                             handoff)
        except (ValueError, OSError, subprocess.TimeoutExpired):
            return {"ok": False, "documentId": ident, "workspaceId": WORKSPACE,
                    "status": "stored-awaiting-handoff", "message": "文章已入库，网站草稿尚未确认；重试请沿用此文档编号。"}
    else:
        result = execute([config["python"], config["lockedInvoke"], "--node", config["node"],
                          "--bundle", config["invokeBundle"], "--credential", config["credentialFile"]],
                         {"documentId": ident, "workspaceId": str(WORKSPACE), "article": article})
    if result.get("ok") is False: return {**result, "documentId": ident, "workspaceId": WORKSPACE}
    if not valid_draft_receipt(result):
        raise ValueError("网站草稿结果身份未确认")
    return {**result, "documentId": ident, "workspaceId": WORKSPACE}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True)
    parser.add_argument("--operation", choices=("save", "submit", "get-import", "publish", "withdraw", "publication-status", "category"), required=True)
    parser.add_argument("--ssh", action="store_true")
    args = parser.parse_args()
    config = private_json(args.config)
    expected_ssh = {"submit": "channel-blog-submit", "publish": "channel-blog-publish",
                    "category": "channel-blog-category"}.get(args.operation)
    if args.ssh and (config.get("role") != "publisher" or expected_ssh is None
                     or os.environ.get("SSH_ORIGINAL_COMMAND") != expected_ssh):
        raise ValueError("只允许专用草稿交接命令")
    data = sys.stdin.buffer.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("文章输入过大")
    lock_path = str(Path(args.config).with_suffix(".lock"))
    descriptor = os.open(lock_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
            raise ValueError("专用连接锁权限不正确")
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        result = invoke(config, args.operation, json.loads(data))
        print(json.dumps(result, ensure_ascii=False))
    finally:
        os.close(descriptor)


if __name__ == "__main__":
    try:
        main()
    except Exception:
        print("网站草稿操作未确认；请保留原文档编号检查此专用连接。", file=sys.stderr)
        sys.exit(1)
