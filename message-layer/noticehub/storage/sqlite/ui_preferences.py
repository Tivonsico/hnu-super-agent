"""Persistent workbench display settings."""
import json
import re
import sqlite3

OPTIONS = {
    # Retain legacy values for older clients. The console maps removed palettes to classic.
    "theme": {"cream", "doodle", "pixel", "atelier", "light", "dark", "sage"},
    "motion": {"on", "paused"},
    "font_scale": {"default", "large", "xlarge"},
    "feed_width": {"standard", "narrow", "wide", "full"},
    "notice_tint": {"", "#5C6B44", "#8B5E74", "#B0713F", "#5E7B8B", "#6E6A5E"},
}
TICKET_KEY = re.compile(r"(?:ticket|local):[A-Za-z0-9_-]{1,128}")


def validate(patch):
    if not isinstance(patch, dict) or not patch:
        raise ValueError("请选择要保存的显示设置")
    for key, value in patch.items():
        if key in OPTIONS and isinstance(value, str) and value in OPTIONS[key]:
            continue
        if key == "pinned_height" and type(value) is int and 120 <= value <= 720:
            continue
        if key == "hidden_orders" and isinstance(value, dict) and len(value) <= 2000 and all(
                isinstance(order, str) and TICKET_KEY.fullmatch(order) and type(hidden) is bool
                for order, hidden in value.items()):
            continue
        raise ValueError("显示设置无效")


def read(connection: sqlite3.Connection) -> dict:
    row = connection.execute("SELECT value FROM meta WHERE key='ui_preferences'").fetchone()
    return json.loads(row[0]) if row else {}


def update(connection: sqlite3.Connection, patch: dict, *, migrate: bool = False) -> dict:
    validate(patch)
    connection.execute("BEGIN IMMEDIATE")
    previous = read(connection)
    for key, value in patch.items():
        if key == "hidden_orders":
            orders = previous.setdefault(key, {})
            if migrate:
                for order, hidden in value.items():
                    orders.setdefault(order, hidden)
            else:
                orders.update(value)
        elif not migrate or key not in previous:
            previous[key] = value
    connection.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('ui_preferences', ?)",
        (json.dumps(previous, ensure_ascii=False),),
    )
    return previous
