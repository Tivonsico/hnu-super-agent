import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from noticehub.receivers import wechat_receiver as wechat


def _serialized_db(setup) -> bytes:
    db = sqlite3.connect(":memory:")
    try:
        setup(db)
        db.commit()
        return db.serialize()
    finally:
        db.close()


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


class SessionListTests(unittest.TestCase):
    def _storage_with(self, relative: str) -> Path:
        storage = Path(tempfile.mkdtemp())
        target = storage / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        target.touch()
        return storage

    def test_session_timestamps_lists_visible_sessions_with_last_time(self):
        blob = _serialized_db(lambda db: (
            db.execute("CREATE TABLE SessionTable (username TEXT, last_timestamp INTEGER, is_hidden INTEGER)"),
            db.executemany("INSERT INTO SessionTable VALUES (?,?,?)", [
                ("g1@chatroom", 300, 0),
                ("wxid_a", 100, 0),
                ("wxid_hidden", 50, 1),  # 用户「不显示该聊天」：不进列表
            ]),
        ))
        storage = self._storage_with("session/session.db")
        with patch.object(wechat, "locate_storage", return_value=storage), \
             patch.object(wechat, "_resolve_names_key", return_value=b"k" * 32), \
             patch.object(wechat, "decrypt_database", return_value=blob):
            sessions = wechat.session_timestamps(storage, b"k" * 32)
        self.assertEqual(sessions, {"g1@chatroom": 300, "wxid_a": 100})

    def test_folded_usernames_reads_contact_fold_flag(self):
        blob = _serialized_db(lambda db: (
            db.execute("CREATE TABLE contact (username TEXT, flag INTEGER)"),
            db.executemany("INSERT INTO contact VALUES (?,?)", [
                ("folded@chatroom", 268435458),  # 0x10000002：折叠
                ("normal@chatroom", 2),
                ("wxid_friend", 3),
            ]),
        ))
        storage = self._storage_with("contact/contact.db")
        with patch.object(wechat, "locate_storage", return_value=storage), \
             patch.object(wechat, "_resolve_names_key", return_value=b"k" * 32), \
             patch.object(wechat, "decrypt_database", return_value=blob):
            folded = wechat.folded_usernames(storage, b"k" * 32)
        self.assertEqual(folded, {"folded@chatroom"})
