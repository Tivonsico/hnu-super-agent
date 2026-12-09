"""Verify historical assignment notices against the student's current course work list."""
import re
from urllib.parse import urljoin

from noticehub.platform.timeutil import parse_iso
from noticehub.receivers import chaoxing_receiver as cx
from noticehub.receivers.chaoxing_work import assignment_revision, with_assignment_details


def match_notice_work(record, works, *, allow_title=True):
    """Match within one course. A conflicting explicit ID or an ambiguous title is insufficient."""
    content = record["content"]
    ids = set()
    for detail in re.findall(r"^[ \t]*详情[：:]\s*(\S+)", content, re.M):
        try:
            ids.update(cx.work_ids_from_url(detail))
        except ValueError:
            return None
    if ids:
        matches = [work for work in works if cx.work_item_id(work) in ids]
        return matches[0] if len(ids) == len(matches) == 1 else None

    if not allow_title:
        return None
    label = re.search(r"作业名称\s*[：:]\s*([^\n]+?)(?=\s*(?:课程名称|发布人|截止时间)[：:]|\n|$)", content)
    if not label:
        label = re.match(r"\s*作业\s*[：:]\s*([^\n]+)", content)
    if not label:
        return None
    matches = [work for work in works if str(work.get("title") or "").strip() == label[1].strip()]
    return matches[0] if len(matches) == 1 else None


def packaged_work_ids(store, cid, works, *, notices=()):
    """Reuse legacy triggers while avoiding stale notices that only share a title."""
    online_ids = {notice["msg_id"] for notice in notices if notice["group_id"] == cid}
    ids = set()
    for old in store.packaged_chaoxing_notices(cid):
        work = match_notice_work(old, works, allow_title=old.get("msg_id") in online_ids)
        if work and work.get("url"):
            ids.add(cx.work_message_id(cid, work["url"]))
    return ids


def verify_history(client, records, courses, groups, since, until, report, store=None):
    courses_by_id = {str(course["course_id"]): course for course in courses
                     if isinstance(course, dict) and course.get("course_id")}
    works_by_course = {}
    failed = set()
    previously_packaged = set()
    deadlines = {}
    for record in records:
        cid = record["group_id"]
        stamp = parse_iso(record.get("ts"))
        if cid not in groups or stamp is None or stamp < since or (until and stamp > until):
            continue
        if not cx.is_assignment_notice(record):
            continue
        record["history_only"] = True
        if cid not in works_by_course:
            course = courses_by_id.get(cid, {})
            clazz, cpi = (str(course.get(key) or "") for key in ("clazz_id", "cpi"))
            works_by_course[cid] = []
            if not (clazz and cpi):
                failed.add(cid)
                continue
            report("核对学习通作业提交状态")
            try:
                works_by_course[cid] = cx.work_list_for_course(client, cid, clazz, cpi)
                if store is not None and works_by_course[cid]:
                    previously_packaged.update(packaged_work_ids(store, cid, works_by_course[cid], notices=records))
            except cx.ChaoxingError:
                failed.add(cid)
        work = match_notice_work(record, works_by_course[cid])
        if work and cx.is_pending_work_status(work.get("status")) and work.get("url"):
            url = work["url"]
            work_id = cx.work_message_id(cid, url)
            if work_id in previously_packaged:
                continue
            try:
                if work_id not in deadlines:
                    deadlines[work_id] = cx.current_work_deadline(client, url, fresh_notice=stamp.date() == cx.now_local().date())
            except (cx.ChaoxingError, OSError, ValueError):
                failed.add(cid)
                continue
            if not deadlines[work_id]:
                continue
            content = (f"{work['title']}\n作业状态：{work['status']}\n{record['content']}"
                       f"\n截止时间：{deadlines[work_id]}\n作业详情：{urljoin(client.endpoints['course_page'], url)}")
            record["verified_work"] = {
                **record, "msg_id": work_id, "event": "WORK_DUE", "history_only": False,
                "content": content,
            }
            verified = record["verified_work"]
            with_assignment_details({"records": [verified]}, client)
            if not assignment_revision(verified, store):
                del record["verified_work"]
    if failed:
        return f"{len(failed)} 门课程的作业状态暂时无法核对，相关通知已作为历史消息保存。请检查学习通连接后重新补采。"
    return ""
