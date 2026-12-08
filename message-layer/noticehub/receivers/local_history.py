"""Manual imports from configured channels, independent of live sync cursors."""

from __future__ import annotations

from copy import copy
import logging
from collections import defaultdict

from noticehub.platform.timeutil import now_local, parse_iso
from noticehub.receivers import chaoxing_history, chaoxing_receiver, dingtalk_receiver, wechat_receiver
from noticehub.receivers.ingest import rule_mark

LOGGER = logging.getLogger(__name__)
SOURCES = {"qq": "onebot-catchup", "wechat": "wechat", "dingtalk": "dingtalk", "chaoxing": "chaoxing"}


def subscribed_groups(settings, source: str) -> tuple[str, ...]:
    if source not in SOURCES:
        raise ValueError("历史导入渠道无效")
    return tuple(getattr(settings, "group_whitelist" if source == "qq" else f"{source}_group_whitelist"))


class ImportCancelled(Exception):
    pass


def _read_records(settings, source, groups, since, report, *, until=None, store=None):
    if source == "wechat":
        storage = wechat_receiver.locate_storage(settings.wechat_dir or None)
        if storage is None:
            raise RuntimeError("未找到微信本地消息库，请先在设置中检测微信")
        paths = wechat_receiver._message_dbs(storage)
        if not paths:
            raise RuntimeError("微信本地消息库没有可读分片")
        key = wechat_receiver.manual_key(settings) or wechat_receiver.resolve_account_key(
            storage, progress=report, elevate=False,
        )
        if not key:
            raise RuntimeError("无法读取微信数据库，请在设置中检查微信连接")
        failed = []
        records = wechat_receiver.fetch_messages(
            storage, groups, key, since_ts=int(since.timestamp()), db_paths=paths,
            progress=report, failed_shards=failed,
        )
        return records, f"微信有 {len(failed)} 个分片读取失败，可检查连接后重新导入。" if failed else ""
    if source == "dingtalk":
        config = copy(settings)
        config.dingtalk_status = {}
        reader = dingtalk_receiver.DingTalkLocalReader(config, lambda _: False)
        try:
            return reader.read_history(groups, int(since.timestamp() * 1000), report), ""
        finally:
            reader.stop()
    if not settings.chaoxing_cookie:
        raise RuntimeError("请先在设置中连接学习通")
    client = chaoxing_receiver.ChaoxingClient(settings.chaoxing_cookie, timeout=settings.http_timeout)
    try:
        report("读取学习通课程")
        courses = client.my_courses()
        report("读取学习通当前可见的课程通知")
        records = [record for _, record, _ in chaoxing_receiver.notice_records(client.notices(), courses)]
        warning = chaoxing_history.verify_history(client, records, courses, groups, since, until, report, store)
    except chaoxing_receiver.ChaoxingAuthError as error:
        raise RuntimeError("学习通登录已失效，请在设置中重新连接后导入") from error
    return records, warning


def import_range(settings, store, *, source, groups, since, until, progress, cancel):
    details = {group: {"group_id": group, "inserted": 0, "scanned": 0} for group in groups}
    result = {"ok": False, "inserted": 0, "scanned": 0, "groups": list(details.values()), "error": ""}

    def report(note, done=0, total=0):
        if cancel():
            raise ImportCancelled
        progress("history", done, total, note)

    try:
        report("正在读取历史消息")
        records, read_error = _read_records(settings, source, groups, since, report, until=until, store=store)
        batches = defaultdict(list)
        original_ids = set()
        for index, record in enumerate(records):
            if index % 20 == 0:
                report("正在保存历史消息", index, len(records))
            group_id = record["group_id"]
            if group_id not in details:
                continue
            stamp = parse_iso(record.get("ts"))
            if stamp is None or not since <= stamp <= until:
                continue
            detail = details[group_id]
            detail["scanned"] += 1
            result["scanned"] += 1
            original_ids.add(record["msg_id"])
            rows = [record]
            if record.get("verified_work"):
                rows.append(record["verified_work"])
            for row in rows:
                account = row.get("account_id") or ""
                history_only = bool(row.get("history_only"))
                batches[(group_id, account)].append(dict(
                    capture_origin="backfill", msg_id=row["msg_id"], group_id=group_id, group_name=row.get("group_name") or "",
                    sender_id=row.get("sender_id") or "", sender_name=row.get("sender_name") or "",
                    source=source, event=row["event"], content=row["content"], ts=stamp, received_at=stamp,
                    account_id=account, history_only=history_only, route_to_router=not history_only,
                    inbox_mark=rule_mark(row, group_id, settings=settings, logger=LOGGER),
                ))
        for (group_id, _), batch in batches.items():
            report("正在恢复消息包")
            inserted = store.insert_catchup_messages(sorted(batch, key=lambda row: row["ts"]), now_local())
            imported = len(inserted & original_ids)
            details[group_id]["inserted"] += imported
            result["inserted"] += imported
        report("历史消息已保存", len(records), len(records))
    except ImportCancelled:
        return {**result, "cancelled": True, "error": "已取消"}
    return {**result, "ok": not read_error, "error": read_error}
