"""Read the question and teacher-provided DOCX from a Chaoxing assignment notice."""
from hashlib import sha256
from html.parser import HTMLParser
from io import BytesIO
import logging
import queue
import re
import threading
from time import monotonic
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from xml.etree import ElementTree
from zipfile import BadZipFile, ZipFile

LOGGER = logging.getLogger(__name__)
_WORK_HOSTS = {"mooc1-api.chaoxing.com", "mooc1.chaoxing.com", "mooc2-ans.chaoxing.com"}
_LIMIT = 8 * 1024 * 1024
# A reference that is still incomplete waits this long before it is fetched again.
RETRY_INTERVAL = 60.0


def _allowed(url, cloud=False):
    target = urlsplit(url)
    host = target.hostname or ""
    return (target.scheme == "https" and not target.username and not target.password and target.port in (None, 443)
            and (host.endswith(".cldisk.com") if cloud else host in _WORK_HOSTS))


def _read(url, headers, deadline, *, cloud=False, post=False):
    class ScopedRedirect(HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, hdrs, newurl):
            if not _allowed(newurl, cloud):
                raise ValueError("登录或跨站跳转")
            return super().redirect_request(req, fp, code, msg, hdrs, newurl)

    if not _allowed(url, cloud):
        raise ValueError("未知站点")
    req = Request(url, data=b"" if post else None, headers=headers)
    remaining = deadline - monotonic()
    if remaining <= 0:
        raise TimeoutError("读取作业超时")
    with build_opener(ScopedRedirect()).open(req, timeout=min(4, remaining)) as response:
        data = response.read(_LIMIT + 1)
        if len(data) > _LIMIT:
            raise ValueError("文件过大")
        return response.geturl(), data


class WorkPage(HTMLParser):
    def __init__(self):
        super().__init__()
        self.heading = None
        self.parts = []
        self.attachments = []
        self.download = ""

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        classes = (a.get("class") or "").split()
        if tag in ("h2", "h3") and "mark_name" in classes:
            self.heading = tag
            self.parts.append("\n")
        if self.heading and tag in ("br", "p"):
            self.parts.append("\n")
        if self.heading and tag == "iframe" and "attach-iframe" in classes:
            self.attachments.append((a.get("filename") or "", a.get("objectid") or ""))
        if tag == "a" and "btnDown" in classes:
            self.download = a.get("href") or ""

    def handle_endtag(self, tag):
        if tag == self.heading:
            self.heading = None

    def handle_data(self, data):
        if self.heading:
            self.parts.append(data)


def _docx_text(data):
    with ZipFile(BytesIO(data)) as doc:
        info = doc.getinfo("word/document.xml")
        if info.file_size > _LIMIT:
            raise ValueError("正文过大")
        root = ElementTree.fromstring(doc.read(info))
    ns = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
    return "\n".join("".join(t.text or "" for t in p.iter(ns + "t")) for p in root.iter(ns + "p")).strip()


def assignment_text(url, cookie, deadline):
    headers = {"Cookie": cookie, "User-Agent": "Mozilla/5.0"}
    final, data = _read(url, headers, deadline)
    page = WorkPage()
    page.feed(data.decode("utf8", "replace"))
    text = ["\n".join(s.strip() for s in "".join(page.parts).splitlines() if s.strip())]
    for name, object_id in page.attachments:
        text.append("题目附件：" + name)
        if not name.lower().endswith(".docx") or not re.fullmatch(r"[a-fA-F0-9]{32}", object_id):
            continue
        try:
            preview = urljoin(final, "/mooc-ans/ueditorupload/read") + "?" + urlencode({"objectId": object_id, "fileOriName": name})
            referer, body = _read(preview, headers, deadline, post=True)
            link = WorkPage()
            link.feed(body.decode("utf8", "replace"))
            if not link.download:
                raise ValueError("未提供下载")
            _, document = _read(link.download, {"Referer": referer, "User-Agent": "Mozilla/5.0"}, deadline, cloud=True)
            text.append(_docx_text(document))
        except (OSError, ValueError, KeyError, ElementTree.ParseError, BadZipFile):
            text.append("附件正文暂未读取。")
    return "\n".join(filter(None, text))


def with_assignment_details(batch, settings):
    deadline = monotonic() + 7
    cookie = getattr(settings, "chaoxing_cookie", "") or getattr(settings, "cookie", "")
    for record in batch.get("records", ()):
        if record.get("source") != "chaoxing":
            continue
        content = record.get("content") or ""
        match = re.search(r"(?:^|\n)(?:作业)?详情：(https://\S+)", content)
        details = content.partition("\n作业详情：\n")[2]
        retry_attachment = "附件正文暂未读取。" in details
        retry_assignment = "学习通作业正文暂未读取。" in content
        if not match or (details and not retry_attachment and not retry_assignment) or not cookie:
            continue
        url = match[1]
        try:
            if not _allowed(url) or urlsplit(url).path not in ("/examApi/intoexamorwork", "/mooc-ans/mooc2/work/dowork", "/mooc-ans/mooc2/work/task"):
                continue
            detail = assignment_text(url, cookie, deadline)
        except (OSError, ValueError):
            detail = ""
        if details:
            prefix = content.partition("\n作业详情：\n")[0]
            if detail:
                prefix = prefix.replace("\n学习通作业正文暂未读取。", "")
                record["content"] = prefix + "\n作业详情：\n" + detail
        else:
            prefix = content.replace("\n学习通作业正文暂未读取。", "")
            if detail:
                record["content"] = prefix + "\n作业详情：\n" + detail
            else:
                record["content"] = content + "\n学习通作业正文暂未读取。"
    return batch


def assignment_incomplete(content):
    return bool(
        "学习通作业正文暂未读取。" in content or "附件正文暂未读取。" in content
        or (re.search(r"(?:^|\n)(?:作业)?详情：https://\S+", content) and "\n作业详情：\n" not in content)
    )


def mark_unavailable_details(batch):
    unavailable = []
    for record in batch.get("records", ()):
        if record.get("source") != "chaoxing":
            continue
        content = record.get("content", "")
        if assignment_incomplete(content):
            unavailable.append(record["ref"])
    if unavailable:
        batch["degraded_refs"] = unavailable
    return batch


class DetailRetries:
    """Complete degraded Chaoxing text away from the request path.

    A read only returns what the store already holds. The fetch itself runs on
    one background thread, never twice for the same reference at a time, and a
    reference that is still incomplete waits before it is fetched again.
    """

    def __init__(self, interval: float = RETRY_INTERVAL) -> None:
        self.interval = interval
        self._queue: queue.Queue = queue.Queue()
        self._lock = threading.Lock()
        self._pending: set[str] = set()
        self._next_attempt: dict[str, float] = {}
        self._worker: threading.Thread | None = None

    def schedule(self, batch, settings, store) -> int:
        """Queue the degraded records of a batch and return how many were queued."""
        degraded = {}
        for record in batch.get("records", ()):
            if record.get("source") != "chaoxing" or not assignment_incomplete(record.get("content", "")):
                continue
            raw_id = (record.get("ref") or {}).get("id")
            if isinstance(raw_id, str) and raw_id:
                degraded[raw_id] = record.get("content", "")
        if not degraded:
            return 0
        with self._lock:
            now = monotonic()
            queued = [(raw_id, content) for raw_id, content in degraded.items()
                      if raw_id not in self._pending and now >= self._next_attempt.get(raw_id, 0)]
            if not queued:
                return 0
            self._pending.update(raw_id for raw_id, _ in queued)
            if self._worker is None:
                self._worker = threading.Thread(target=self._run, name="chaoxing-detail-retry", daemon=True)
                self._worker.start()
        # The worker gets its own copies: the batch is still being sent to the caller.
        self._queue.put((queued, settings, store))
        return len(queued)

    def wait(self) -> None:
        """Block until every queued retry has finished."""
        self._queue.join()

    def _run(self) -> None:
        while True:
            queued, settings, store = self._queue.get()
            try:
                self._retry(queued, settings, store)
            except Exception:  # noqa: BLE001 - one failed retry must not stop the ones behind it
                LOGGER.exception("学习通作业正文补抓失败")
                self._defer(raw_id for raw_id, _ in queued)
            finally:
                with self._lock:
                    self._pending.difference_update(raw_id for raw_id, _ in queued)
                self._queue.task_done()

    def _retry(self, queued, settings, store) -> None:
        batch = {"records": [{"source": "chaoxing", "ref": {"id": raw_id}, "content": content}
                             for raw_id, content in queued]}
        with_assignment_details(batch, settings)
        complete = getattr(store, "complete_chaoxing_work", None)
        for record, (raw_id, previous) in zip(batch["records"], queued):
            content = record.get("content", "")
            if content != previous and not assignment_incomplete(content) and callable(complete):
                complete(raw_id, previous, content)
            else:
                self._defer((raw_id,))

    def _defer(self, raw_ids) -> None:
        with self._lock:
            later = monotonic() + self.interval
            for raw_id in raw_ids:
                self._next_attempt[raw_id] = later


DETAIL_RETRIES = DetailRetries()


def retry_degraded_details(batch, settings, store, retries: DetailRetries | None = None):
    """Mark degraded Chaoxing records from local data and queue a background retry."""
    if batch.get("code") == "OK":
        (DETAIL_RETRIES if retries is None else retries).schedule(batch, settings, store)
    return mark_unavailable_details(batch)


def assignment_revision(record, store):
    """Keep the original work ID for the first capture and version changed requirements."""
    if store is None or not hasattr(store, "latest_chaoxing_work"):
        return True
    previous = store.latest_chaoxing_work(record["group_id"], record["msg_id"])
    if not isinstance(previous, dict):
        return True

    def snapshot(content):
        cutoff = re.findall(r"^截止时间：(.*)$", content, re.M)
        details = content.partition("\n作业详情：\n")[2]
        if "附件正文暂未读取。" in details:
            details = ""
        return (cutoff[-1] if cutoff else "", details)

    deadline, details = snapshot(record["content"])
    old_deadline, old_details = snapshot(previous["content"])
    if deadline == old_deadline and details and assignment_incomplete(previous["content"]):
        recover = getattr(store, "complete_chaoxing_work", None)
        if callable(recover):
            recover(previous["msg_id"], previous["content"], record["content"])
            return False
    if not old_deadline or (deadline == old_deadline and (not details or details == old_details)):
        return False
    version = sha256(repr((previous["msg_id"], deadline, details)).encode()).hexdigest()[:24]
    record["msg_id"] += ":revision:" + version
    return True
