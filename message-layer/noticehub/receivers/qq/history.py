"""历史补采编排。NapCat HTTP 仍由调用方传入的客户端完成。"""

from __future__ import annotations

import datetime as dt
import logging
from typing import Any, Callable

from noticehub.receivers.ingest import rule_mark
from noticehub.rules.package import includes_own_qq_messages, subscribed_qq_group
from noticehub.receivers.qq.onebot import flatten_message, mentions_self, onebot_record, raw_metadata
from noticehub.domain.message import MessageEvent
from noticehub.domain.time import iso, parse_iso
from noticehub.platform.clock import SystemClock

LOGGER = logging.getLogger("noticehub.receivers.qq.history_client")


def _now() -> dt.datetime:
    return SystemClock().now()


def _napcat(settings: Any, client: Any) -> Any:
    if client is not None:
        return client
    from noticehub.receivers.qq.history_client import NapCatClient

    return NapCatClient(
        settings.napcat_api_url, settings.napcat_api_token, settings.http_timeout,
        framework_mode=settings.napcat_mode == "framework",
    )


def _history_login_id(api: Any, logger: logging.Logger) -> str:
    try:
        login = api.login_info()
    except Exception as error:  # noqa: BLE001 - 登录信息失败不应影响补采
        logger.warning("历史补采：读取登录信息失败：%s", error)
        return ""
    return str((login or {}).get("user_id") or "")


def history_to_record(
    message: dict[str, Any],
    settings: Any,
    *,
    received_at: Any = None,
    allowed_groups: set[str] | None = None,
    include_self: bool = False,
) -> dict[str, Any] | None:
    """把 NapCat 历史消息转换成和实时上报一致的消息记录。"""
    post_type = str(message.get("post_type") or "message")
    if post_type not in {"message", "message_sent"}:
        return None
    if str(message.get("message_type") or "group") != "group":
        return None

    group_id = str(message.get("group_id") or "")
    if not group_id or (allowed_groups is None and not settings.accepts_group(group_id)) or (
        allowed_groups is not None and group_id not in allowed_groups
    ):
        return None

    user_id = str(message.get("user_id") or "")
    self_id = str(message.get("self_id") or "")
    is_own = bool(user_id and self_id and user_id == self_id)
    if post_type == "message_sent" and not is_own:
        return None
    if is_own and not include_self:
        return None

    content = flatten_message(message.get("message"))
    if not content:
        content = flatten_message(message.get("raw_message"))
    if not content:
        return None

    message_id = str(message.get("message_id") or message.get("real_id") or "")
    if not message_id:
        return None

    sender = message.get("sender") or {}
    sender = sender if isinstance(sender, dict) else {}
    sender_name = str(sender.get("card") or sender.get("nickname") or user_id or "群成员")
    stamp = iso(message.get("time")) or iso(_now())
    segments = message.get("message")
    has_file = isinstance(segments, list) and any(
        isinstance(part, dict) and part.get("type") == "file" for part in segments
    )
    message_kind = "file" if has_file or content.startswith("[文件]") else "image" if content == "[图片]" else "text"
    event = MessageEvent(
        msg_id=f"onebot:{group_id}:{message_id}",
        group_id=group_id,
        source="onebot-catchup",
        content=content,
        ts=stamp,
        received_at=iso(received_at or message.get("time") or _now()),
        event="GROUP_MESSAGE_CREATE",
        sender_id=user_id,
        sender_name=sender_name,
        group_name=settings.group_name(group_id),
        account_id=self_id,
        sender_role=str(sender.get("role") or ""),
        message_kind=message_kind,
    )
    return {**onebot_record(event), "at_me": mentions_self(message), "raw_metadata": raw_metadata(message, event)}


def private_history_to_record(
    message: dict[str, Any],
    settings: Any,
    peer_id: str,
    *,
    received_at: Any = None,
) -> dict[str, Any] | None:
    """把 NapCat 私聊历史消息转换成和实时私聊上报一致的消息记录。"""
    post_type = str(message.get("post_type") or "message")
    if post_type not in {"message", "message_sent"}:
        return None
    if str(message.get("message_type") or "private") != "private":
        return None
    user_id = str(message.get("user_id") or "")
    self_id = str(message.get("self_id") or "")
    if not user_id or (self_id and user_id == self_id) or user_id != str(peer_id):
        return None
    if post_type == "message_sent":
        return None

    content = flatten_message(message.get("message"))
    if not content:
        content = flatten_message(message.get("raw_message"))
    if not content:
        return None

    message_id = str(message.get("message_id") or message.get("real_id") or "")
    if not message_id:
        return None

    sender = message.get("sender") or {}
    sender = sender if isinstance(sender, dict) else {}
    sender_name = str(sender.get("remark") or sender.get("nickname") or user_id)
    stamp = iso(message.get("time")) or iso(_now())
    segments = message.get("message")
    has_file = isinstance(segments, list) and any(
        isinstance(part, dict) and part.get("type") == "file" for part in segments
    )
    message_kind = "file" if has_file or content.startswith("[文件]") else "image" if content == "[图片]" else "text"
    group_id = f"private:{peer_id}"
    event = MessageEvent(
        msg_id=f"onebot:private:{peer_id}:{message_id}",
        group_id=group_id,
        source="onebot-catchup",
        content=content,
        ts=stamp,
        received_at=iso(received_at or message.get("time") or _now()),
        event="PRIVATE_MESSAGE_CREATE",
        sender_id=user_id,
        sender_name=sender_name,
        group_name=sender_name,
        account_id=self_id,
        sender_role="",
        message_kind=message_kind,
    )
    return {**onebot_record(event), "at_me": False, "raw_metadata": raw_metadata(message, event)}


def poll_group_messages(
    settings: Any,
    store: Any,
    logger: logging.Logger | None = None,
    *,
    client: Any = None,
    now: dt.datetime | None = None,
    since: dt.datetime,
    stats: dict[str, int] | None = None,
    attachment_sink: Callable[[Any], Any] | None = None,
) -> int:
    """读取在线轮询窗口的消息（含已订阅群聊与私聊），按正常 QQ 规则封包。"""
    logger = logger or LOGGER
    groups = [str(item) for item in settings.group_whitelist if str(item or "").strip()]
    private_ids = [str(item) for item in getattr(settings, "qq_private_ids", ()) if str(item or "").strip()]
    if not groups and not private_ids:
        logger.warning("历史补采未执行：群白名单与私聊订阅均为空。")
        return 0

    api = _napcat(settings, client)
    stamp = now or _now()
    cutoff = since

    self_id = _history_login_id(api, logger)

    inserted_total = 0
    ok_groups = 0
    failed_groups = 0
    for group_id in groups:
        try:
            history_since = getattr(api, "history_since", None)
            messages = (history_since(group_id, settings.catchup_count, cutoff) if history_since
                        else api.group_history(group_id, settings.catchup_count))
        except Exception as error:  # noqa: BLE001 - 单个群失败不影响其他群
            failed_groups += 1
            logger.warning("历史补采失败 group=%s：%s", group_id, error)
            continue
        ok_groups += 1

        rule = store.get_package_rule()
        manages_packages = subscribed_qq_group(group_id, settings.group_whitelist)
        include_self = manages_packages and includes_own_qq_messages(rule, group_id)
        records = []
        original_by_id = {}
        for message in sorted(messages, key=lambda item: float(item.get("time") or 0)):
            message_ts = parse_iso(message.get("time"))
            if message_ts is None or message_ts < cutoff:
                continue
            record = history_to_record(
                {**message, "self_id": message.get("self_id") or self_id},
                settings, received_at=message_ts, include_self=include_self,
            )
            if record is None:
                continue
            original_by_id[record["msg_id"]] = message
            records.append({**_history_fields(record, settings, logger), "subscribed_qq": manages_packages})

        _resolve_roles(api, store, group_id, records, manages_packages)
        inserted_ids = store.insert_catchup_messages(records, stamp)
        inserted = len(inserted_ids)
        if inserted and attachment_sink is not None and not manages_packages:
            from noticehub.storage.attachment_files import attachments_from_history

            for msg_id, original in original_by_id.items():
                if msg_id not in inserted_ids:
                    continue
                try:
                    for attachment in attachments_from_history(original, settings):
                        attachment_sink(attachment)
                except Exception:  # noqa: BLE001 - 补附件失败不影响补采
                    logger.exception("补采附件入队失败：%s", msg_id)

        if inserted:
            logger.info("历史补采 group=%s 新增 %d 条", settings.group_name(group_id), inserted)
        inserted_total += inserted

    friend_history_since = getattr(api, "friend_history_since", None)
    friend_history = getattr(api, "friend_history", None)
    if private_ids and (friend_history_since is not None or friend_history is not None):
        for peer_id in private_ids:
            try:
                messages = (friend_history_since(peer_id, settings.catchup_count, cutoff) if friend_history_since
                            else friend_history(peer_id, settings.catchup_count))
            except Exception as error:  # noqa: BLE001 - 单个私聊失败不影响其他会话
                failed_groups += 1
                logger.warning("私聊补采失败 user=%s：%s", peer_id, error)
                continue
            ok_groups += 1
            records = []
            for message in sorted(messages, key=lambda item: float(item.get("time") or 0)):
                message_ts = parse_iso(message.get("time"))
                if message_ts is None or message_ts < cutoff:
                    continue
                record = private_history_to_record(
                    {**message, "self_id": message.get("self_id") or self_id},
                    settings, peer_id, received_at=message_ts,
                )
                if record is None:
                    continue
                records.append({**_history_fields(record, settings, logger), "route_to_router": True})
            inserted_ids = store.insert_catchup_messages(records, stamp)
            inserted = len(inserted_ids)
            if inserted:
                logger.info("私聊补采 user=%s 新增 %d 条", peer_id, inserted)
            inserted_total += inserted

    if inserted_total:
        logger.info("历史补采完成：新增 %d 条（起始时间 %s）", inserted_total, iso(cutoff))
    else:
        logger.debug("历史补采完成：没有新消息。")
    if stats is not None:
        stats.update(
            {
                "groups": len(groups) + len(private_ids),
                "ok_groups": ok_groups,
                "failed_groups": failed_groups,
                "inserted": inserted_total,
            }
        )
    return inserted_total


def _history_fields(record: dict[str, Any], settings: Any, logger: logging.Logger) -> dict[str, Any]:
    keys = (
        "msg_id", "group_id", "content", "source_text", "ts", "received_at", "source", "event",
        "sender_id", "sender_name", "group_name", "account_id", "sender_role", "message_kind", "raw_metadata",
    )
    return {
        **{key: record.get(key, "") for key in keys},
        "inbox_mark": rule_mark(record, record["group_id"], settings=settings, logger=logger),
    }


def _resolve_roles(api, store, group_id, records, manages_packages):
    lookup = getattr(api, "member_role", None)
    if lookup and records:
        known = store.known_message_ids(
            [record["msg_id"] for record in records], package_managed_only=manages_packages,
        )
        roles = {}
        for record in records:
            sender = record["sender_id"]
            if record["msg_id"] in known or not sender:
                continue
            # NapCat includes the sender's role on each history message. Trust
            # that per-message snapshot over the short-lived member lookup cache;
            # a promotion/demotion must affect the message that carries it.
            if record["sender_role"] in {"owner", "admin", "member"}:
                continue
            if sender not in roles:
                roles[sender] = lookup(group_id, sender, "")
            record["sender_role"] = roles[sender]


def backfill_range(
    settings: Any,
    store: Any,
    *,
    groups: Any = None,
    since: Any = None,
    until: Any = None,
    max_messages: int = 20000,
    client: Any = None,
    progress: Callable[..., Any] | None = None,
    cancel: Callable[[], bool] | None = None,
) -> dict[str, Any]:
    selected = [str(item) for item in (settings.group_whitelist if groups is None else groups) if str(item or "").strip()]
    start, end = parse_iso(since), parse_iso(until)
    api = _napcat(settings, client)
    total_inserted = total_scanned = 0
    details: list[dict[str, Any]] = []
    stopped = False
    limit = max(0, int(max_messages))
    rule = store.get_package_rule()
    self_id: str | None = None
    for index, group_id in enumerate(selected):
        include_self = subscribed_qq_group(group_id, settings.group_whitelist) and includes_own_qq_messages(rule, group_id)
        detail: dict[str, Any] = {
            "group_id": group_id,
            "inserted": 0,
            "scanned": 0,
            "floor_ts": None,
            "capped": False,
            "error": "",
        }
        recovered = {}
        sequence = None
        oldest = None
        seen: set[int] = set()
        try:
            while total_scanned < limit and not (cancel and cancel()):
                messages = api.group_history(group_id, 1000, sequence)
                if not messages:
                    break
                page_oldest = min(messages, key=lambda item: float(item.get("time") or 0))
                if oldest is None or (
                    parse_iso(page_oldest.get("time"))
                    and (
                        parse_iso(oldest.get("time")) is None
                        or parse_iso(page_oldest.get("time")) < parse_iso(oldest.get("time"))
                    )
                ):
                    oldest = page_oldest
                for message in messages:
                    if total_scanned >= limit:
                        detail["capped"] = True
                        break
                    total_scanned += 1
                    detail["scanned"] += 1
                    stamp = parse_iso(message.get("time"))
                    if stamp is None or (start and stamp < start) or (end and stamp > end):
                        continue
                    if not message.get("self_id"):
                        if self_id is None:
                            self_id = _history_login_id(api, LOGGER)
                        message = {**message, "self_id": self_id}
                    record = history_to_record(
                        message, settings, received_at=stamp, allowed_groups={group_id}, include_self=include_self,
                    )
                    if record:
                        recovered[record["msg_id"]] = {
                            **_history_fields(record, settings, LOGGER),
                            "subscribed_qq": subscribed_qq_group(group_id, settings.group_whitelist),
                        }
                page_ts = parse_iso(page_oldest.get("time"))
                if detail["capped"] or (start and page_ts and page_ts < start):
                    break
                try:
                    next_seq = int(page_oldest.get("message_seq"))
                except (TypeError, ValueError):
                    break
                if next_seq in seen:
                    break
                seen.add(next_seq)
                sequence = next_seq
            if total_scanned >= limit:
                detail["capped"] = True
        except Exception as exc:  # noqa: BLE001
            detail["error"] = str(exc)
        records = sorted(recovered.values(), key=lambda record: record["received_at"])
        _resolve_roles(api, store, group_id, records, subscribed_qq_group(group_id, settings.group_whitelist))
        for record in records:
            record["capture_origin"] = "backfill"
        inserted = store.insert_catchup_messages(records, _now())
        detail["inserted"] = len(inserted)
        total_inserted += len(inserted)
        detail["floor_ts"] = iso(oldest.get("time")) if oldest else None
        details.append(detail)
        if progress:
            progress("history", index + 1, len(selected), group_id)
        if cancel and cancel():
            stopped = True
            break
    return {
        "ok": not any(item["error"] for item in details),
        "inserted": total_inserted,
        "scanned": total_scanned,
        "groups": details,
        "error": "已取消" if stopped else "",
    }
