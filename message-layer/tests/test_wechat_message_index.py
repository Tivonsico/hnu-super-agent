import sqlite3
import unittest
from pathlib import Path
from unittest.mock import patch

from noticehub.receivers import wechat_receiver as wechat


class MessageIndexTests(unittest.TestCase):
    def test_only_lists_conversations_backed_by_readable_message_tables(self):
        group, direct, sender = "test@chatroom", "test_contact", "test_sender"
        db = sqlite3.connect(":memory:")
        try:
            db.execute("CREATE TABLE Name2Id (user_name TEXT)")
            db.executemany("INSERT INTO Name2Id VALUES (?)", [(group,), (direct,), (sender,)])
            for conversation in (group, direct):
                db.execute(f"CREATE TABLE {wechat.message_table_name(conversation)} (unused TEXT)")
            db.commit()
            blob = db.serialize()
        finally:
            db.close()

        readable = Path("message_0.db")
        unreadable = Path("message_1.db")
        key = b"k" * 32
        with patch.object(wechat, "_message_dbs", return_value=[readable, unreadable]), \
             patch.object(wechat, "_match_configured_key", side_effect=[key, None]), \
             patch.object(wechat, "decrypt_database", return_value=blob) as decrypt:
            self.assertEqual(wechat.message_store_conversations(Path("."), key), {group: group, direct: direct})
        decrypt.assert_called_once_with(readable, None, key)

    def test_activity_reports_latest_message_time_per_conversation(self):
        group, direct, silent = "test@chatroom", "test_contact", "test_silent"
        db = sqlite3.connect(":memory:")
        try:
            db.execute("CREATE TABLE Name2Id (user_name TEXT)")
            db.executemany("INSERT INTO Name2Id VALUES (?)", [(group,), (direct,), (silent,)])
            for conversation, rows in ((group, [(100,), (300,), (200,)]), (direct, [(50,)])):
                db.execute(f"CREATE TABLE {wechat.message_table_name(conversation)} (create_time INTEGER)")
                db.executemany(f"INSERT INTO {wechat.message_table_name(conversation)} VALUES (?)", rows)
            db.commit()
            blob = db.serialize()
        finally:
            db.close()

        key = b"k" * 32
        with patch.object(wechat, "_message_dbs", return_value=[Path("message_0.db")]), \
             patch.object(wechat, "_match_configured_key", return_value=key), \
             patch.object(wechat, "decrypt_database", return_value=blob):
            activity = wechat.conversation_activity(Path("."), key)
        # 按 rowid 倒序取最后一行，不是取 MAX：群里后写入的行才是「最后发言」。
        self.assertEqual(activity, {group: 200, direct: 50})
