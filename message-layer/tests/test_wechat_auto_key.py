"""微信无感接入：自动取密钥这条链的验收。

链路是「定位当前账号的库 → 从运行中的微信进程内存里读出账号密钥 → 按每个库文件的盐派生 →
保存下来下次免授权」。这里锁四件事：

* 候选提取不挑内存布局：异或过的配置块落在任何相位都能解回，明文字面量也认；
* 密钥顺序不许偷偷换：显式 key、手填密钥解不开就报错；自动保存的那把过期才重扫；
* 后台读取器永远不弹管理员授权框，需要授权时在状态里说清楚；
* 一台电脑登过几个账号时，选最近写库的那个，密钥对得上才算数。

真机验证点（只在 macOS 上跑，不 skip）：往本进程内存里埋一份已知密钥，用 mach 接口
把自己扫一遍，要能靠 SQLCipher 页 HMAC 把它认出来。
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import sqlite3
import stat
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from noticehub.platform import ttl_cache
from noticehub.receivers import macos_memory
from noticehub.receivers import wechat_key_candidates as kc
from noticehub.receivers import wechat_receiver as wr

PAGE_SIZE = 4096
RESERVE_SIZE = 80

RAW_KEY = bytes(range(32))  # Windows 形态：raw key 就是库密钥
ACCOUNT_KEY = bytes(range(64, 96))  # macOS 形态：账号级密钥，每个库按自己的盐派生
OTHER_KEY = bytes(range(96, 128))
CONTACT_KEY = bytes(range(160, 192))  # 微信 4.2 形态：联系人库有一把独立的 raw key
RAW_SALT = b"maccfg-salt".ljust(16, b"0")
ACCOUNT_SALT = b"kdf-salt".ljust(16, b"0")
CONTACT_SALT = b"contact-salt".ljust(16, b"0")

# 模块级保活：自进程扫描要真的能在本进程内存里读到这两段配置字面量。
_MASK = kc.CONFIG_XOR_MASK
_PLANTED_MASKED = bytes(
    value ^ _MASK[index % len(_MASK)]
    for index, value in enumerate(b"x'" + RAW_KEY.hex().encode() + b"'")
)
_PLANTED_PLAIN = b"cfg x'" + ACCOUNT_KEY.hex().encode() + b"' end"


def account_db_key(master: bytes = ACCOUNT_KEY, salt: bytes = ACCOUNT_SALT) -> bytes:
    return hashlib.pbkdf2_hmac("sha512", master, salt, 256_000, 32)


def build_page1(db_key: bytes, salt: bytes) -> bytes:
    """造一页 SQLCipher v4 的第 1 页：盐 + 密文 + IV + HMAC。

    HMAC 在这里用 hashlib 独立算出来，不借被测代码；密文随便填，解出来是什么不重要。
    """
    if len(salt) != 16:
        raise AssertionError("盐必须 16 字节")
    cipher = bytes(PAGE_SIZE - 16 - RESERVE_SIZE)
    iv = bytes(range(32, 48))
    mac_key = hashlib.pbkdf2_hmac("sha512", db_key, bytes(value ^ 0x3A for value in salt), 2, 32)
    digest = hmac.new(mac_key, cipher + iv + struct.pack("<I", 1), hashlib.sha512).digest()
    page = salt + cipher + iv + digest
    if len(page) != PAGE_SIZE:
        raise AssertionError("页长度应为 4096，实际 %d" % len(page))
    return page


RAW_PAGE = build_page1(RAW_KEY, RAW_SALT)
ACCOUNT_PAGE = build_page1(account_db_key(), ACCOUNT_SALT)
OTHER_PAGE = build_page1(OTHER_KEY, RAW_SALT)


def make_storage(root: Path, page: bytes, name: str = "message_0.db") -> Path:
    storage = Path(root) / "db_storage"
    (storage / "message").mkdir(parents=True, exist_ok=True)
    (storage / "message" / name).write_bytes(page)
    return storage


def make_contact_db(storage: Path, page: bytes) -> Path:
    contact = Path(storage) / "contact"
    contact.mkdir(parents=True, exist_ok=True)
    (contact / "contact.db").write_bytes(page)
    return contact / "contact.db"


def touch(path: Path, stamp: float) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(b"x")
    os.utime(path, (stamp, stamp))


def make_account(root: Path, account: str, page: bytes, stamp: float) -> Path:
    """造一个账号目录：session/contact 各放一个库并改修改时间，消息库用 ``page``。"""
    storage = root / account / "db_storage"
    touch(storage / "session" / "session.db", stamp)
    touch(storage / "contact" / "contact.db", stamp)
    (storage / "message").mkdir(parents=True, exist_ok=True)
    (storage / "message" / "message_0.db").write_bytes(page)
    os.utime(storage / "message" / "message_0.db", (stamp, stamp))
    return storage


def _completed(returncode: int = 0, stdout: str = "", stderr: str = "") -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(["osascript"], returncode, stdout, stderr)


class _ResetState(unittest.TestCase):
    def setUp(self) -> None:
        wr._KEY_CACHE.clear()
        wr._record_key_failure("", "")
        wr._PREFERRED_STORAGE = None
        wr.set_key_store(None)
        ttl_cache.clear(wr._LOCATE_CACHE_KEY)
        macos_memory.clear_elevation_cooldown()
        self.addCleanup(wr._KEY_CACHE.clear)
        self.addCleanup(wr._record_key_failure, "", "")
        self.addCleanup(self._reset_storage)
        self.addCleanup(wr.set_key_store, None)
        self.addCleanup(macos_memory.clear_elevation_cooldown)

    @staticmethod
    def _reset_storage() -> None:
        wr._PREFERRED_STORAGE = None
        ttl_cache.clear(wr._LOCATE_CACHE_KEY)

    def _use_native_cipher(self) -> None:
        """分支测试会把平台名打桩成另一个系统；页校验仍要用当前系统真有的那套 AES。"""
        native = wr._CommonCryptoAES if sys.platform == "darwin" else wr._BCryptAES
        patcher = mock.patch.object(wr, "_page_cipher", side_effect=native)
        patcher.start()
        self.addCleanup(patcher.stop)


class CandidateExtractionTests(unittest.TestCase):
    def test_masked_literal_is_found_whatever_offset_it_sits_at(self) -> None:
        masked = bytes(value ^ _MASK[i % len(_MASK)] for i, value in enumerate(b"x'" + RAW_KEY.hex().encode() + b"'"))
        for shift in range(len(_MASK) * 2):
            found = kc.candidates_all_forms(b"\x11" * shift + masked + b"\x22" * 8)
            self.assertIn(RAW_KEY, found, "配置块落在偏移 %d 时没解出来" % shift)

    def test_plain_literal_is_found_for_both_cases_of_x(self) -> None:
        lower = b"before x'" + RAW_KEY.hex().encode() + b"' after"
        upper = b"X'" + ACCOUNT_KEY.hex().upper().encode() + b"'"
        found = kc.candidates_all_forms(lower + b"\x00" * 40 + upper)
        self.assertEqual(found, {RAW_KEY, ACCOUNT_KEY})

    def test_truncated_or_unterminated_literal_is_ignored(self) -> None:
        short = b"x'" + RAW_KEY.hex().encode()[:62] + b"'"
        unterminated = b"x'" + RAW_KEY.hex().encode()
        self.assertEqual(kc.candidates_all_forms(short + b"\x00" * 200), set())
        self.assertEqual(kc.candidates_all_forms(unterminated + b"\x00" * 200), set())

    def test_low_entropy_runs_are_not_candidates(self) -> None:
        boring = b"x'" + b"0" * 64 + b"' x'" + (b"ab" * 32) + b"'"
        self.assertEqual(kc.candidates_all_forms(boring), set())


class StorageSelectionTests(_ResetState):
    def test_account_written_most_recently_is_selected(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # 名字靠前的账号很久没登：按字母序会选错，按最近写库才选得对。
            older = make_account(root, "wxid_aaa", OTHER_PAGE, stamp=1_700_000_000)
            newer = make_account(root, "wxid_zzz", ACCOUNT_PAGE, stamp=1_700_000_500)
            self.assertEqual(wr._storage_in(root), newer)
            with mock.patch.object(wr, "_storage_root_candidates", return_value=[root]):
                self.assertEqual(wr.account_storages(), [newer, older])
                self.assertEqual(wr.locate_storage(), newer)

    def test_explicit_account_directory_wins_over_recency(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            older = make_account(root, "wxid_aaa", OTHER_PAGE, stamp=1_700_000_000)
            make_account(root, "wxid_zzz", ACCOUNT_PAGE, stamp=1_700_000_500)
            self.assertEqual(wr.locate_storage(str(older)), older)

    def test_preferred_storage_overrides_the_default_and_invalidates_the_cache(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            older = make_account(root, "wxid_aaa", OTHER_PAGE, stamp=1_700_000_000)
            newer = make_account(root, "wxid_zzz", ACCOUNT_PAGE, stamp=1_700_000_500)
            with mock.patch.object(wr, "_storage_root_candidates", return_value=[root]):
                self.assertEqual(wr.locate_storage(), newer)
                wr._prefer_storage(older)
                self.assertEqual(wr.locate_storage(), older, "定位结果缓存了 45 秒，改偏好必须当场生效")


class ResolveKeyOrderTests(_ResetState):
    def setUp(self) -> None:
        super().setUp()
        self._manual = mock.patch.object(wr, "manual_key", return_value=None)
        self.manual = self._manual.start()
        self.addCleanup(self._manual.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.storage = make_storage(self.root, ACCOUNT_PAGE)
        wr.set_key_store(self.root / "data")

    def test_manual_key_wins_and_nothing_is_scanned(self) -> None:
        self.manual.return_value = ACCOUNT_KEY
        with mock.patch.object(wr, "_find_key") as scan:
            self.assertEqual(wr.resolve_key(self.storage), account_db_key())
            self.assertEqual(wr.resolve_account_key(self.storage), ACCOUNT_KEY)
        scan.assert_not_called()

    def test_wrong_manual_key_is_an_error_and_never_falls_back_to_a_scan(self) -> None:
        """手填错了要立刻知道；悄悄换一把扫出来的密钥，用户会以为自己填对了。"""
        self.manual.return_value = OTHER_KEY
        with mock.patch.object(wr, "_find_key") as scan, self.assertRaises(ValueError) as raised:
            wr.resolve_key(self.storage)
        scan.assert_not_called()
        self.assertIn("NOTICEHUB_WECHAT_KEY", str(raised.exception))
        self.assertEqual(wr.last_key_failure().get("category"), "bad_manual_key")

    def test_explicit_key_that_fails_returns_none_and_says_why(self) -> None:
        self.assertIsNone(wr.resolve_key(self.storage, OTHER_KEY))
        self.assertEqual(wr.last_key_failure().get("category"), "bad_manual_key")
        self.assertEqual(wr.resolve_key(self.storage, ACCOUNT_KEY), account_db_key())
        self.assertEqual(wr.last_key_failure(), {})

    def test_scanned_key_is_the_account_key_and_is_saved_for_next_time(self) -> None:
        store = self.root / "data" / wr.KEY_STORE_NAME
        with mock.patch.object(wr, "_find_key", return_value=ACCOUNT_KEY) as scan:
            self.assertEqual(wr.resolve_account_key(self.storage), ACCOUNT_KEY)
            scan.assert_called_once()
            # 第二次不许再扫：重启后也没有授权框，直接用上次保存的。
            with mock.patch.object(wr, "_find_key", side_effect=AssertionError("保存过就不该再扫")):
                self.assertEqual(wr.resolve_account_key(self.storage), ACCOUNT_KEY)
        saved = json.loads(store.read_text(encoding="utf-8"))
        self.assertEqual(saved["key"], ACCOUNT_KEY.hex())
        self.assertEqual(stat.S_IMODE(store.stat().st_mode), 0o600, "密钥文件只留本机当前用户可读")
        self.assertEqual(wr.saved_key(), ACCOUNT_KEY)

    def test_saved_account_key_is_derived_per_file_by_resolve_key(self) -> None:
        """账号级密钥本身解不开任何一个库；每个文件要按自己的盐派生一次。"""
        second = build_page1(account_db_key(salt=b"second-salt".ljust(16, b"0")), b"second-salt".ljust(16, b"0"))
        (self.storage / "message" / "message_1.db").write_bytes(second)
        with mock.patch.object(wr, "_find_key", return_value=ACCOUNT_KEY):
            wr.resolve_account_key(self.storage)
        self.assertNotEqual(wr.resolve_key(self.storage), ACCOUNT_KEY)
        self.assertEqual(wr.resolve_key(self.storage), account_db_key())
        self.assertEqual(
            wr.resolve_key(self.storage, target_db=Path("message/message_1.db")),
            account_db_key(salt=b"second-salt".ljust(16, b"0")),
        )
        self.assertNotEqual(wr.resolve_key(self.storage), wr.resolve_key(self.storage, target_db=Path("message/message_1.db")))

    def test_stale_saved_key_is_rescanned_and_replaced(self) -> None:
        wr.set_key_store(self.root / "data")
        with mock.patch.object(wr, "_find_key", return_value=ACCOUNT_KEY):
            wr._save_found_key(OTHER_KEY, self.storage)
        with mock.patch.object(wr, "_find_key", return_value=ACCOUNT_KEY) as scan:
            self.assertEqual(wr.resolve_account_key(self.storage), ACCOUNT_KEY)
        scan.assert_called_once()
        self.assertEqual(wr.saved_key(), ACCOUNT_KEY, "重新登录后密钥变了，保存的那把要被新的覆盖")

    def test_nothing_saved_means_nothing_written(self) -> None:
        wr.set_key_store(None)
        with mock.patch.object(wr, "_find_key", return_value=RAW_KEY):
            self.assertEqual(wr.resolve_account_key(make_storage(self.root / "raw", RAW_PAGE)), RAW_KEY)
        self.assertFalse((self.root / "raw" / "data").exists())

    def test_missing_database_without_any_key_points_at_the_authorized_key(self) -> None:
        with self.assertRaises(wr.WechatScanError) as raised:
            wr.resolve_key(Path(self.root / "unused"))
        self.assertEqual(raised.exception.category, "no_database")
        self.assertIn("授权密钥", str(raised.exception))

    def test_scan_that_gives_up_keeps_the_recorded_reason(self) -> None:
        wr._record_key_failure("扫到 3 个候选密钥，但都解不开", "candidates_unmatched")
        with mock.patch.object(wr, "_find_key", return_value=None):
            with self.assertRaises(wr.WechatScanError) as raised:
                wr.resolve_key(self.storage)
        self.assertEqual(raised.exception.category, "candidates_unmatched")
        self.assertIn("都解不开", str(raised.exception))
        self.assertIn("授权密钥", str(raised.exception))

    def test_busy_database_is_not_blamed_on_the_key(self) -> None:
        self.manual.return_value = OTHER_KEY
        with mock.patch.object(wr, "_storage_busy_reason", return_value="sharing violation"):
            with self.assertRaises(wr.WechatScanError) as raised:
                wr.resolve_key(self.storage)
        self.assertEqual(raised.exception.category, "storage_busy")


CONTACT_PAGE = build_page1(CONTACT_KEY, CONTACT_SALT)


class PerDatabaseKeyTests(_ResetState):
    """微信 4.2 起各库密钥互相独立：联系人库的密钥要单独取、单独存，不能顶掉消息库的账号密钥。

    真机实测（微信 4.2.0.13）：message_0.db 与 contact.db 各用一把不相干的 raw key，
    两把都在进程内存里；只拿消息库那把去解联系人库，HMAC 校验过不去。
    """

    def setUp(self) -> None:
        super().setUp()
        self._manual = mock.patch.object(wr, "manual_key", return_value=None)
        self._manual.start()
        self.addCleanup(self._manual.stop)
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.storage = make_storage(self.root, RAW_PAGE)
        make_contact_db(self.storage, CONTACT_PAGE)
        wr.set_key_store(self.root / "data")

    @staticmethod
    def _contact_blob() -> bytes:
        db = sqlite3.connect(":memory:")
        try:
            db.execute("CREATE TABLE contact (username TEXT, nick_name TEXT)")
            db.executemany("INSERT INTO contact VALUES (?, ?)",
                           [("friends@chatroom", "朋友群"), ("wxid_abc", "老王")])
            db.commit()
            return db.serialize()
        finally:
            db.close()

    def test_contact_key_is_saved_per_db_without_replacing_the_account_key(self) -> None:
        with mock.patch.object(wr, "_find_key", return_value=RAW_KEY):
            self.assertEqual(wr.resolve_account_key(self.storage), RAW_KEY)
        with mock.patch.object(wr, "_find_key", return_value=CONTACT_KEY):
            self.assertEqual(
                wr.resolve_key(self.storage, target_db=Path("contact/contact.db")), CONTACT_KEY)
        self.assertEqual(wr.saved_key(), RAW_KEY, "联系人库密钥不许顶掉消息库的账号密钥")
        self.assertEqual(wr.saved_target_key(self.storage, Path("contact/contact.db")), CONTACT_KEY)

    def test_saved_target_key_is_reused_without_rescanning(self) -> None:
        wr._save_db_key(self.storage, CONTACT_KEY, Path("contact/contact.db"))
        wr._KEY_CACHE.clear()
        with mock.patch.object(wr, "_find_key", side_effect=AssertionError("保存过就不该再扫")):
            self.assertEqual(
                wr.resolve_key(self.storage, target_db=Path("contact/contact.db")), CONTACT_KEY)

    def test_group_names_falls_back_to_scan_when_account_key_fails_contact(self) -> None:
        wr._save_found_key(RAW_KEY, self.storage)
        with mock.patch.object(wr, "_find_key", return_value=CONTACT_KEY) as scan, \
                mock.patch.object(wr, "decrypt_database", return_value=self._contact_blob()):
            names = wr.group_names(str(self.storage), RAW_KEY, include_direct=True)
        self.assertEqual(names, {"friends@chatroom": "朋友群", "wxid_abc": "老王"})
        scan.assert_called_once()
        self.assertEqual(wr.saved_target_key(self.storage, Path("contact/contact.db")), CONTACT_KEY,
                         "扫到的联系人库密钥要存下来，重启后不用再扫")

    def test_group_names_without_scan_uses_saved_target_key_only(self) -> None:
        wr._save_db_key(self.storage, CONTACT_KEY, Path("contact/contact.db"))
        with mock.patch.object(wr, "_find_key", side_effect=AssertionError("读取器不许扫内存")), \
                mock.patch.object(wr, "decrypt_database", return_value=self._contact_blob()):
            names = wr.group_names(str(self.storage), RAW_KEY, include_direct=False, allow_scan=False)
        self.assertEqual(names, {"friends@chatroom": "朋友群"})

    def test_group_names_without_scan_and_without_any_key_returns_empty(self) -> None:
        with mock.patch.object(wr, "_find_key", side_effect=AssertionError("读取器不许扫内存")):
            self.assertEqual(wr.group_names(str(self.storage), RAW_KEY, allow_scan=False), {})

    def test_account_key_still_opens_contact_by_kdf_without_scanning(self) -> None:
        """4.1/macOS 形态：联系人库按账号密钥派生，第一级就命中，不该触发兜底扫描。"""
        storage = make_storage(self.root / "kdf", ACCOUNT_PAGE)
        make_contact_db(storage, build_page1(account_db_key(salt=CONTACT_SALT), CONTACT_SALT))
        with mock.patch.object(wr, "_find_key", side_effect=AssertionError("能派生就不该扫")), \
                mock.patch.object(wr, "decrypt_database", return_value=self._contact_blob()):
            names = wr.group_names(str(storage), ACCOUNT_KEY, include_direct=False)
        self.assertEqual(names, {"friends@chatroom": "朋友群"})

    def test_reader_helper_never_scans(self) -> None:
        with mock.patch.object(wr, "group_names", return_value={}) as names:
            wr._safe_group_names(self.storage, RAW_KEY, None)
        self.assertIs(names.call_args.kwargs.get("allow_scan"), False,
                      "后台读取器取群名只许用现成密钥，不许在读消息的空档里扫内存")


class FindKeyMacOSBranchTests(_ResetState):
    """``_find_key`` 的 macOS 分支：mach 扫描 → 被拒 → 管理员授权。"""

    def setUp(self) -> None:
        super().setUp()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.storage = make_storage(Path(self.tmp.name), ACCOUNT_PAGE)
        self._use_native_cipher()
        patcher = mock.patch.object(wr, "reader_platform", return_value="macos")
        patcher.start()
        self.addCleanup(patcher.stop)
        pids = mock.patch.object(macos_memory, "find_wechat_pids", return_value=[4242])
        pids.start()
        self.addCleanup(pids.stop)
        # 管理员授权这条支路只在 SIP 关着的 Mac 上才走得到；各个用例自己决定要不要改这个答案。
        protection = mock.patch.object(macos_memory, "system_protection_enabled", return_value=False)
        protection.start()
        self.addCleanup(protection.stop)

    def test_candidate_from_memory_is_accepted_as_the_account_key(self) -> None:
        with mock.patch.object(macos_memory, "scan_process", return_value={OTHER_KEY, ACCOUNT_KEY}) as scan:
            self.assertEqual(wr._find_key(self.storage), ACCOUNT_KEY)
        scan.assert_called_once()
        self.assertEqual(scan.call_args.args[0], 4242)
        self.assertEqual(wr.last_key_failure(), {})

    def test_key_raised_by_the_scanner_stops_everything(self) -> None:
        with mock.patch.object(macos_memory, "scan_process", side_effect=macos_memory.KeyFound(ACCOUNT_KEY)), \
                mock.patch.object(macos_memory, "scan_process_elevated") as elevated:
            self.assertEqual(wr._find_key(self.storage), ACCOUNT_KEY)
        elevated.assert_not_called()

    def test_no_wechat_process_means_not_logged_in(self) -> None:
        with mock.patch.object(macos_memory, "find_wechat_pids", return_value=[]), \
                mock.patch.object(macos_memory, "scan_process") as scan, \
                self.assertLogs(wr.LOGGER, level="WARNING"):
            with self.assertRaises(wr.WechatScanError) as raised:
                wr._find_key(self.storage)
        self.assertEqual(raised.exception.category, "not_logged_in")
        scan.assert_not_called()
        self.assertEqual(wr.last_key_failure().get("category"), "not_logged_in")

    def test_denied_then_cancelled_authorization_is_needs_admin(self) -> None:
        """task_for_pid 被拒 + 用户取消授权：必须抛 needs_admin，不能悄悄回 None。"""
        with mock.patch.object(macos_memory, "scan_process", side_effect=macos_memory.MemoryAccessDenied("需要授权")), \
                mock.patch.object(macos_memory, "scan_process_elevated", side_effect=macos_memory.MemoryAccessDenied("这次授权被取消了")) as elevated:
            with self.assertRaises(wr.WechatScanError) as raised:
                wr._find_key(self.storage)
        self.assertEqual(raised.exception.category, "needs_admin")
        self.assertIn("管理员授权", str(raised.exception))
        self.assertEqual(wr.last_key_failure().get("category"), "needs_admin")
        elevated.assert_called_once()
        self.assertEqual(list(elevated.call_args.args[0]), [4242])

    def test_elevated_scan_result_is_accepted(self) -> None:
        with mock.patch.object(macos_memory, "scan_process", side_effect=macos_memory.MemoryAccessDenied("需要授权")), \
                mock.patch.object(macos_memory, "scan_process_elevated", return_value={ACCOUNT_KEY}) as elevated:
            self.assertEqual(wr._find_key(self.storage), ACCOUNT_KEY)
        elevated.assert_called_once()
        self.assertEqual(wr.last_key_failure(), {})

    def test_no_candidates_never_prompts_for_admin(self) -> None:
        with mock.patch.object(macos_memory, "scan_process", return_value=set()), \
                mock.patch.object(macos_memory, "scan_process_elevated") as elevated:
            with self.assertRaises(wr.WechatScanError) as raised:
                wr._find_key(self.storage)
        self.assertEqual(raised.exception.category, "no_candidates")
        elevated.assert_not_called()

    def test_candidates_that_open_nothing_are_reported_unmatched(self) -> None:
        with mock.patch.object(macos_memory, "scan_process", return_value={RAW_KEY}), \
                mock.patch.object(wr, "account_storages", return_value=[self.storage]):
            with self.assertRaises(wr.WechatScanError) as raised:
                wr._find_key(self.storage)
        self.assertEqual(raised.exception.category, "candidates_unmatched")
        self.assertIn("1 个候选", str(raised.exception))

    def test_background_reader_is_never_offered_an_authorization_prompt(self) -> None:
        """后台线程弹密码框会吓到人：elevate=False 时权限不够就直接报 needs_admin。"""
        with mock.patch.object(macos_memory, "scan_process", side_effect=macos_memory.MemoryAccessDenied("需要授权")), \
                mock.patch.object(macos_memory, "scan_process_elevated") as elevated:
            with self.assertRaises(wr.WechatScanError) as raised:
                wr._find_key(self.storage, elevate=False)
        self.assertEqual(raised.exception.category, "needs_admin")
        self.assertIn("检测本机微信", str(raised.exception))
        elevated.assert_not_called()

    def test_broken_admin_scan_still_reports_needs_admin_with_the_reason(self) -> None:
        with mock.patch.object(macos_memory, "scan_process", side_effect=macos_memory.MemoryAccessDenied("需要授权")), \
                mock.patch.object(macos_memory, "scan_process_elevated", side_effect=RuntimeError("osascript 不见了")):
            with self.assertRaises(wr.WechatScanError) as raised:
                wr._find_key(self.storage)
        self.assertEqual(raised.exception.category, "needs_admin")
        self.assertIn("osascript 不见了", str(raised.exception))

    def test_enabled_system_protection_skips_the_useless_password_prompt(self) -> None:
        """开着 SIP 的 Mac 上管理员也读不了微信进程（实机验证过）：不要让人白输一次密码。"""
        with mock.patch.object(macos_memory, "system_protection_enabled", return_value=True), \
                mock.patch.object(macos_memory, "scan_process", side_effect=macos_memory.MemoryAccessDenied("需要授权")), \
                mock.patch.object(macos_memory, "scan_process_elevated") as elevated:
            with self.assertRaises(wr.WechatScanError) as raised:
                wr._find_key(self.storage)
        elevated.assert_not_called()
        self.assertEqual(raised.exception.category, "protected_process")
        self.assertIn("系统完整性保护", str(raised.exception))
        self.assertIn("手填密钥", str(raised.exception))
        self.assertEqual(wr.last_key_failure().get("category"), "protected_process")

    def test_try_admin_switch_still_offers_one_prompt(self) -> None:
        with mock.patch.object(macos_memory, "system_protection_enabled", return_value=True), \
                mock.patch.dict(os.environ, {wr.TRY_ADMIN_ENV: "1"}), \
                mock.patch.object(macos_memory, "scan_process", side_effect=macos_memory.MemoryAccessDenied("需要授权")), \
                mock.patch.object(macos_memory, "scan_process_elevated", return_value={ACCOUNT_KEY}) as elevated:
            self.assertEqual(wr._find_key(self.storage), ACCOUNT_KEY)
        elevated.assert_called_once()

    def test_admin_authorized_but_still_denied_is_blamed_on_protection_not_the_user(self) -> None:
        still = macos_memory.MemoryStillDenied("管理员授权成功了，但系统仍然拒绝读取微信进程内存（task_for_pid 被拒）")
        with mock.patch.object(macos_memory, "scan_process", side_effect=macos_memory.MemoryAccessDenied("需要授权")), \
                mock.patch.object(macos_memory, "scan_process_elevated", side_effect=still):
            with self.assertRaises(wr.WechatScanError) as raised:
                wr._find_key(self.storage)
        self.assertEqual(raised.exception.category, "protected_process")
        self.assertIn("系统仍然拒绝", str(raised.exception))

    def test_hint_for_a_protected_process_points_at_the_key_or_windows(self) -> None:
        self.assertIn("手填", wr.scan_error_hint("protected_process"))
        self.assertEqual(wr.classify_scan_error(RuntimeError("这台 Mac 开着系统完整性保护")), "protected_process")

    def test_key_of_the_other_account_switches_to_that_account(self) -> None:
        root = Path(self.tmp.name) / "xwechat_files"
        older = make_account(root, "wxid_aaa", ACCOUNT_PAGE, stamp=1_700_000_000)
        newer = make_account(root, "wxid_zzz", OTHER_PAGE, stamp=1_700_000_500)
        with mock.patch.object(wr, "_storage_root_candidates", return_value=[root]), \
                mock.patch.object(macos_memory, "scan_process", return_value={ACCOUNT_KEY}):
            self.assertEqual(wr.locate_storage(), newer)
            self.assertEqual(wr._find_key(newer), ACCOUNT_KEY)
            self.assertEqual(wr.locate_storage(), older, "密钥在哪个账号目录上验得过，哪个才是当前登录的")

    def test_hint_names_the_button_that_triggers_the_prompt(self) -> None:
        hint = wr.scan_error_hint("needs_admin")
        self.assertIn("管理员", hint)
        self.assertIn("检测本机微信", hint)
        self.assertEqual(wr.classify_scan_error(macos_memory.MemoryAccessDenied("拒了")), "needs_admin")


class FindKeyWindowsBranchTests(_ResetState):
    def setUp(self) -> None:
        super().setUp()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.storage = make_storage(Path(self.tmp.name), RAW_PAGE)
        self._use_native_cipher()
        # Windows 分支按平台选读文件的方式；这里在哪种系统上跑都用普通读法把同一页读出来。
        shared = mock.patch.object(wr, "_read_shared", side_effect=lambda path: Path(path).read_bytes())
        shared.start()
        self.addCleanup(shared.stop)
        for patcher in (
            mock.patch.object(wr, "reader_platform", return_value="windows"),
            mock.patch.object(wr, "find_pids", return_value=[11, 12]),
        ):
            patcher.start()
            self.addCleanup(patcher.stop)

    def test_candidates_from_every_process_are_checked_against_the_page(self) -> None:
        with mock.patch.object(wr, "scan_process", side_effect=[{RAW_KEY}, set()]) as scan:
            self.assertEqual(wr._find_key(self.storage), RAW_KEY)
        self.assertEqual([call.args[0] for call in scan.call_args_list], [11, 12])

    def test_key_seen_during_the_scan_ends_it_early(self) -> None:
        def scan_that_hits(pid, log, validator=None, on_denied=None):
            self.assertTrue(validator(RAW_KEY))
            raise wr._KeyFound(RAW_KEY)
        with mock.patch.object(wr, "scan_process", side_effect=scan_that_hits) as scan:
            self.assertEqual(wr._find_key(self.storage), RAW_KEY)
        self.assertEqual(scan.call_count, 1, "第一个进程就命中，不该再去扫第二个")

    def test_every_process_unreadable_is_a_permission_problem(self) -> None:
        """一个进程都打不开是权限不够，不是「内存里没有」：报 needs_admin，别让用户干等。"""
        def denied(pid, log, on_denied=None, **_kwargs):
            on_denied(pid)
            return set()
        with mock.patch.object(wr, "scan_process", side_effect=denied):
            with self.assertRaises(wr.WechatScanError) as raised:
                wr._find_key(self.storage)
        self.assertEqual(raised.exception.category, "needs_admin")
        self.assertIn("管理员身份", str(raised.exception))

    def test_one_unreadable_process_does_not_hide_a_missing_key(self) -> None:
        def half_denied(pid, log, on_denied=None, **_kwargs):
            if pid == 11:
                on_denied(pid)
            return set()
        with mock.patch.object(wr, "scan_process", side_effect=half_denied):
            with self.assertRaises(wr.WechatScanError) as raised:
                wr._find_key(self.storage)
        self.assertEqual(raised.exception.category, "no_candidates")

    def test_no_weixin_process_is_not_logged_in(self) -> None:
        with mock.patch.object(wr, "find_pids", side_effect=RuntimeError("没找到 Weixin.exe 进程")):
            with self.assertRaises(wr.WechatScanError) as raised:
                wr._find_key(self.storage)
        self.assertEqual(raised.exception.category, "not_logged_in")

    def test_windows_hint_says_to_run_as_administrator(self) -> None:
        self.assertIn("管理员身份", wr.scan_error_hint("needs_admin"))

    def test_scan_process_reports_a_process_it_cannot_open(self) -> None:
        kernel = mock.Mock()
        kernel.OpenProcess.return_value = 0
        denied = []
        with mock.patch.object(wr, "_kernel32", return_value=kernel):
            self.assertEqual(wr.scan_process(4242, on_denied=denied.append), set())
        self.assertEqual(denied, [4242])
        kernel.CloseHandle.assert_not_called()


class ReaderNeverPromptsTests(_ResetState):
    def _reader(self, storage: Path) -> wr.WeChatLocalReader:
        reader = wr.WeChatLocalReader(["wxid_demo"], interval_seconds=30, on_message=None)
        self.addCleanup(reader.stop)
        locate = mock.patch.object(wr, "locate_storage", return_value=storage)
        locate.start()
        self.addCleanup(locate.stop)
        return reader

    def test_reader_asks_for_the_account_key_without_elevation(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            storage = make_storage(Path(tmp), ACCOUNT_PAGE)
            reader = self._reader(storage)
            resolved = mock.patch.object(wr, "resolve_account_key", return_value=ACCOUNT_KEY)
            with resolved as resolve, mock.patch.object(wr, "fetch_messages", return_value=[]) as fetch:
                reader.scan_once()
            self.assertEqual(resolve.call_args.kwargs.get("elevate"), False)
            self.assertEqual(reader._key, ACCOUNT_KEY, "读取器要留住账号级密钥，各分片才能各自派生")
            self.assertEqual(fetch.call_args.kwargs.get("key"), ACCOUNT_KEY)

    def test_reader_drops_a_key_that_no_longer_opens_any_shard(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            storage = make_storage(Path(tmp), ACCOUNT_PAGE)
            reader = self._reader(storage)
            reader._key = OTHER_KEY

            def nothing_opens(storage, groups, db_paths=None, failed_shards=None, **_kwargs):
                failed_shards.extend(path.name for path in db_paths)
                return []
            with mock.patch.object(wr, "fetch_messages", side_effect=nothing_opens):
                reader.scan_once()
            self.assertIsNone(reader._key, "密钥变了还攥着旧密钥，就永远读不到新消息")

    def test_reader_keeps_the_key_when_only_one_shard_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            storage = make_storage(Path(tmp), ACCOUNT_PAGE)
            (storage / "message" / "message_1.db").write_bytes(ACCOUNT_PAGE)
            reader = self._reader(storage)
            reader._key = ACCOUNT_KEY

            def one_opens(storage, groups, db_paths=None, failed_shards=None, **_kwargs):
                failed_shards.append(sorted(path.name for path in db_paths)[0])
                return []
            with mock.patch.object(wr, "fetch_messages", side_effect=one_opens):
                reader.scan_once()
            self.assertEqual(reader._key, ACCOUNT_KEY)


class ProcessDiscoveryTests(unittest.TestCase):
    def test_ps_output_is_parsed_by_executable_path(self) -> None:
        output = "\n".join([
            "  111 /Applications/WeChat.app/Contents/Frameworks/crashpad_handler",
            "  222 /Applications/WeChat.app/Contents/MacOS/WeChat",
            "  333 /Applications/WeChat.app/Contents/MacOS/WeChatAppEx.app/Contents/MacOS/WeChatAppEx",
            "  444 /usr/bin/python3",
        ])
        with mock.patch.object(subprocess, "check_output", return_value=output):
            self.assertEqual(macos_memory.find_wechat_pids(), [222])

    def test_helpers_are_only_a_fallback(self) -> None:
        output = "\n".join([
            "  111 /Applications/WeChat.app/Contents/Frameworks/crashpad_handler",
            "  333 /Applications/WeChat.app/Contents/MacOS/WeChatAppEx.app/Contents/MacOS/WeChatAppEx",
        ])
        with mock.patch.object(subprocess, "check_output", return_value=output):
            self.assertEqual(macos_memory.find_wechat_pids(), [333])

    def test_ps_failure_is_an_empty_list(self) -> None:
        with mock.patch.object(subprocess, "check_output", side_effect=OSError("no ps")):
            self.assertEqual(macos_memory.find_wechat_pids(), [])


class ElevatedScanTests(unittest.TestCase):
    """管理员授权路径：osascript → 管理员子进程 → base64 候选读回。子进程一律打桩，不真弹窗。"""

    def setUp(self) -> None:
        platform = mock.patch.object(sys, "platform", "darwin")
        platform.start()
        self.addCleanup(platform.stop)
        # 微信 PID 固定住：提示文案里要带 PID，别让 find_wechat_pids 真去起 ps（它也走 subprocess.run）。
        pids = mock.patch.object(macos_memory, "find_wechat_pids", return_value=[4242])
        pids.start()
        self.addCleanup(pids.stop)
        macos_memory.clear_elevation_cooldown()
        self.addCleanup(macos_memory.clear_elevation_cooldown)

    @staticmethod
    def _osascript_calls(run: mock.Mock) -> list:
        return [call for call in run.call_args_list if call.args[0][:1] == ["/usr/bin/osascript"]]

    def test_cancel_raises_and_starts_a_cooldown(self) -> None:
        cancelled = _completed(1, "", "execution error: User canceled. (-128)")
        with mock.patch.object(subprocess, "run", return_value=cancelled) as first:
            with self.assertRaises(macos_memory.MemoryAccessDenied) as raised:
                macos_memory.scan_process_elevated(4242)
        self.assertEqual(len(self._osascript_calls(first)), 1)
        self.assertIn("管理员授权", str(raised.exception))
        self.assertTrue(macos_memory.elevation_cooling_down())
        # 冷却期内不再弹窗：第二次必须立刻失败，而不是再起一个 osascript。
        with mock.patch.object(subprocess, "run") as again:
            with self.assertRaises(macos_memory.MemoryAccessDenied):
                macos_memory.scan_process_elevated(4242)
        self.assertEqual(self._osascript_calls(again), [])

    def test_base64_candidates_are_read_back_from_stdout(self) -> None:
        stdout = "\n".join([
            base64.b64encode(ACCOUNT_KEY).decode("ascii"),
            base64.b64encode(RAW_KEY).decode("ascii"),
            "这不是 base64",
        ])
        with mock.patch.object(subprocess, "run", return_value=_completed(0, stdout, "")) as run:
            candidates = macos_memory.scan_process_elevated(4242)
        self.assertEqual(candidates, {ACCOUNT_KEY, RAW_KEY})
        run.assert_called_once()
        argv = run.call_args.args[0]
        self.assertEqual(argv[:2], ["/usr/bin/osascript", "-e"])
        script = argv[2]
        self.assertIn("with administrator privileges", script)
        # 子进程必须跑临时目录里的自包含脚本：root 读桌面上的项目目录会被系统隐私保护拒掉。
        self.assertIn(macos_memory.BUNDLE_DIR_NAME, script)
        self.assertIn("run.py", script)
        self.assertNotIn("noticehub.receivers", script)
        self.assertIn("--pid 4242", script)

    def test_several_pids_share_one_authorization_prompt(self) -> None:
        with mock.patch.object(subprocess, "run", return_value=_completed(0, "", "")) as run:
            macos_memory.scan_process_elevated([4242, 4343])
        run.assert_called_once()
        script = run.call_args.args[0][2]
        self.assertIn("--pid 4242", script)
        self.assertIn("--pid 4343", script)

    def test_validator_hit_raises_key_found(self) -> None:
        stdout = base64.b64encode(ACCOUNT_KEY).decode("ascii")
        with mock.patch.object(subprocess, "run", return_value=_completed(0, stdout, "")):
            with self.assertRaises(macos_memory.KeyFound) as hit:
                macos_memory.scan_process_elevated(
                    4242, validator=lambda candidate: candidate == ACCOUNT_KEY,
                )
        self.assertEqual(hit.exception.key, ACCOUNT_KEY)

    def test_failed_authorization_is_reported_with_detail(self) -> None:
        failed = _completed(1, "", "execution error: 系统不允许这个操作 (-60007)")
        with mock.patch.object(subprocess, "run", return_value=failed):
            with self.assertRaises(macos_memory.MemoryAccessDenied) as raised:
                macos_memory.scan_process_elevated(4242)
        self.assertIn("管理员授权", str(raised.exception))
        self.assertIn("-60007", str(raised.exception))
        self.assertFalse(macos_memory.elevation_cooling_down(), "授权没走通不算用户取消，不能把人锁在门外")

    def test_second_authorization_does_not_race_the_first(self) -> None:
        """两次并发授权会把对方的弹窗顶掉（用户看到的就是「输了密码没事发生」）。"""
        self.assertTrue(macos_memory._ELEVATION_LOCK.acquire(timeout=0))
        try:
            with mock.patch.object(subprocess, "run") as run:
                with self.assertRaises(macos_memory.MemoryAccessDenied) as raised:
                    macos_memory.scan_process_elevated(4242)
            run.assert_not_called()
        finally:
            macos_memory._ELEVATION_LOCK.release()
        self.assertIn("上一次授权还在等系统响应", str(raised.exception))

    def test_slow_authorization_times_out_with_a_readable_reason(self) -> None:
        with mock.patch.object(subprocess, "run", side_effect=subprocess.TimeoutExpired("osascript", 240)):
            with self.assertRaises(macos_memory.MemoryAccessDenied) as raised:
                macos_memory.scan_process_elevated(4242)
        self.assertIn("240", str(raised.exception))
        self.assertFalse(macos_memory._ELEVATION_LOCK.locked(), "超时后锁必须释放，否则永远弹不出授权")

    def test_failure_is_written_to_the_diagnostic_log(self) -> None:
        """弹窗里的事看不到，事后要能读日志：osascript 原文必须落盘。"""
        log_path = macos_memory._diagnostic_path()
        with log_path.open("w", encoding="utf-8"):
            pass
        failed = _completed(1, "", "execution error: 认证被拒绝 (-60007)")
        with mock.patch.object(subprocess, "run", return_value=failed):
            with self.assertRaises(macos_memory.MemoryAccessDenied) as raised:
                macos_memory.scan_process_elevated(4242)
        text = log_path.read_text(encoding="utf-8")
        self.assertIn("-60007", text)
        self.assertIn("run.py", text)
        self.assertIn(str(log_path), str(raised.exception))

    def test_retry_after_cancel_prompts_again_once_cooldown_is_cleared(self) -> None:
        with mock.patch.object(subprocess, "run", return_value=_completed(1, "", "User canceled. (-128)")):
            with self.assertRaises(macos_memory.MemoryAccessDenied):
                macos_memory.scan_process_elevated(4242)
        self.assertTrue(macos_memory.elevation_cooling_down())
        macos_memory.clear_elevation_cooldown()
        with mock.patch.object(subprocess, "run", return_value=_completed(0, "", "")) as run:
            self.assertEqual(macos_memory.scan_process_elevated(4242), set())
        run.assert_called_once()

    def test_manual_command_is_ready_to_paste(self) -> None:
        command = macos_memory.sudo_command([4242])
        self.assertTrue(command.startswith("sudo "), command)
        self.assertIn("--pid 4242", command)
        self.assertIn("run.py", command)
        self.assertNotIn("cd '", command)
        self.assertIn("--pid <微信 PID>", macos_memory.sudo_command([]), "微信没在跑时也要给一条能照着改的命令")

    def test_nonexistent_pids_or_other_platform_are_refused_up_front(self) -> None:
        with self.assertRaises(macos_memory.MemoryAccessDenied):
            macos_memory.scan_process_elevated([])
        with mock.patch.object(sys, "platform", "win32"):
            with self.assertRaises(macos_memory.MemoryAccessDenied):
                macos_memory.scan_process_elevated(4242)

    def test_admin_scan_still_denied_is_not_reported_as_an_authorization_failure(self) -> None:
        """密码输对了还是被拒，就不是「授权没走通」：要说清是系统不允许读这个进程。"""
        # 原样照实机日志造：osascript 自己回 1，子进程的 3 只出现在报错文字的括号里。
        denied = _completed(1, "", "0:243: execution error: 扫描被拒：task_for_pid(PID=4242) 被系统拒绝（kern_return=5） (3)")
        with mock.patch.object(subprocess, "run", return_value=denied):
            with self.assertRaises(macos_memory.MemoryStillDenied) as raised:
                macos_memory.scan_process_elevated(4242)
        self.assertIn("系统仍然拒绝", str(raised.exception))
        self.assertIn("kern_return=5", str(raised.exception))
        self.assertNotIn("授权没走通", str(raised.exception))
        self.assertFalse(macos_memory.elevation_cooling_down())


class SystemProtectionTests(unittest.TestCase):
    def setUp(self) -> None:
        macos_memory._SYSTEM_PROTECTION_STATUS = None
        self.addCleanup(setattr, macos_memory, "_SYSTEM_PROTECTION_STATUS", None)

    @staticmethod
    def _status(text: str) -> subprocess.CompletedProcess:
        return subprocess.CompletedProcess(["csrutil"], 0, text, "")

    def test_enabled_status_is_read_once_and_remembered(self) -> None:
        with mock.patch.object(subprocess, "run", return_value=self._status("System Integrity Protection status: enabled.\n")) as run:
            self.assertIs(macos_memory.system_protection_enabled(), True)
            self.assertIs(macos_memory.system_protection_enabled(), True)
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0], ["/usr/bin/csrutil", "status"])

    def test_disabled_status_is_reported_so_the_prompt_can_be_offered(self) -> None:
        with mock.patch.object(subprocess, "run", return_value=self._status("System Integrity Protection status: disabled.\n")):
            self.assertIs(macos_memory.system_protection_enabled(), False)

    def test_custom_or_broken_status_is_not_guessed(self) -> None:
        with mock.patch.object(subprocess, "run", return_value=self._status("System Integrity Protection status: unknown (Custom Configuration).\n")):
            self.assertIsNone(macos_memory.system_protection_enabled())
        with mock.patch.object(subprocess, "run", side_effect=OSError("no csrutil")):
            self.assertIsNone(macos_memory.system_protection_enabled())


class AutoKeyPossibleTests(unittest.TestCase):
    """页面靠它决定「检测本机微信」亮不亮，所以它必须和 _find_key 实际走不走通是同一个答案。"""

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)

    def test_windows_scans_without_any_key(self) -> None:
        with mock.patch.object(wr, "reader_platform", return_value="windows"):
            self.assertIs(wr.auto_key_possible(), True)

    def test_unsupported_platform_never_reads(self) -> None:
        with mock.patch.object(wr, "reader_platform", return_value=None):
            self.assertIs(wr.auto_key_possible(), False)

    def test_macos_needs_sip_off_unless_asked_to_try(self) -> None:
        with mock.patch.object(wr, "reader_platform", return_value="macos"), \
                mock.patch.dict(os.environ, {wr.TRY_ADMIN_ENV: ""}):
            with mock.patch.object(wr.macos_memory, "system_protection_enabled", return_value=True):
                self.assertIs(wr.auto_key_possible(), False, "开着 SIP 时页面不该让人白点")
            with mock.patch.object(wr.macos_memory, "system_protection_enabled", return_value=False):
                self.assertIs(wr.auto_key_possible(), True)
            # 查不出 SIP 状态就按「可能行」算：让人点了再看真实原因，别把路堵死。
            with mock.patch.object(wr.macos_memory, "system_protection_enabled", return_value=None):
                self.assertIs(wr.auto_key_possible(), True)
        with mock.patch.object(wr, "reader_platform", return_value="macos"), \
                mock.patch.dict(os.environ, {wr.TRY_ADMIN_ENV: "1"}), \
                mock.patch.object(wr.macos_memory, "system_protection_enabled", return_value=True):
            self.assertIs(wr.auto_key_possible(), True, "显式要求试一次管理员授权时要放行")

    def test_sip_answer_and_scan_answer_cannot_disagree(self) -> None:
        """同一个事实只有一个答案：页面说能自动取，_find_key 就不能因为 SIP 把人拦在 protected_process。"""
        storage = make_storage(Path(self.temp.name), RAW_PAGE)
        with mock.patch.object(wr, "reader_platform", return_value="macos"), \
                mock.patch.dict(os.environ, {wr.TRY_ADMIN_ENV: ""}), \
                mock.patch.object(wr.macos_memory, "find_wechat_pids", return_value=[4242]), \
                mock.patch.object(wr.macos_memory, "system_protection_enabled", return_value=True), \
                mock.patch.object(wr.macos_memory, "scan_process", side_effect=macos_memory.MemoryAccessDenied("拒了")):
            self.assertIs(wr.auto_key_possible(), False)
            with self.assertRaises(wr.WechatScanError) as caught:
                wr._find_key(storage, logger=None, elevate=True)
        self.assertEqual(caught.exception.category, "protected_process")

    def test_status_payload_tells_the_page_whether_a_key_can_be_read(self) -> None:
        from types import SimpleNamespace

        from noticehub.web import webapp

        handler = webapp._Handler.__new__(webapp._Handler)
        handler.server = SimpleNamespace(
            settings=SimpleNamespace(wechat_enabled=True, wechat_dir="", wechat_group_whitelist=[],
                                     wechat_scan_interval_seconds=60, wechat_key="", wechat_status={}),
            wechat_reader_provider=lambda: None,
        )
        with mock.patch.object(webapp, "wechat_locate_storage", return_value=None), \
                mock.patch.object(webapp, "wechat_saved_key", return_value=None), \
                mock.patch.object(webapp, "wechat_elevation_command", return_value=""), \
                mock.patch.object(webapp, "wechat_reader_platform", return_value="macos"):
            with mock.patch.object(webapp, "wechat_auto_key_possible", return_value=False):
                self.assertIs(handler._wechat_status_payload()["auto_key"], False)
            with mock.patch.object(webapp, "wechat_auto_key_possible", return_value=True):
                payload = handler._wechat_status_payload()
        self.assertIs(payload["auto_key"], True)
        self.assertIs(payload["supported"], True)


@unittest.skipUnless(sys.platform == "darwin", "mach 内存接口只在 macOS 上存在")
class SelfProcessScanTests(unittest.TestCase):
    """自进程端到端：不需要任何授权就能证明枚举 + 读取 + 提取 + 校验四段都在干活。"""

    def test_planted_masked_raw_key_is_found_and_validated(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            storage = make_storage(Path(tmp), RAW_PAGE)
            validator = lambda candidate: wr._match_configured_key(storage, candidate, None) is not None  # noqa: E731
            with self.assertRaises(macos_memory.KeyFound) as hit:
                macos_memory.scan_process(os.getpid(), validator=validator)
        self.assertEqual(hit.exception.key, RAW_KEY)

    def test_planted_plain_account_key_is_found_and_validated(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            storage = make_storage(Path(tmp), ACCOUNT_PAGE)
            validator = lambda candidate: wr._match_configured_key(storage, candidate, None) is not None  # noqa: E731
            with self.assertRaises(macos_memory.KeyFound) as hit:
                macos_memory.scan_process(os.getpid(), validator=validator)
        self.assertEqual(hit.exception.key, ACCOUNT_KEY)

    def test_own_process_never_calls_task_for_pid(self) -> None:
        """pid 是自己时必须走 mach_task_self()：那条路不该碰 task_for_pid（否则要授权）。"""
        validator = lambda candidate: candidate == RAW_KEY  # noqa: E731
        with mock.patch.object(macos_memory, "task_for_pid", side_effect=AssertionError("自进程不该调 task_for_pid")):
            with self.assertRaises(macos_memory.KeyFound) as hit:
                macos_memory.scan_process(os.getpid(), validator=validator)
        self.assertEqual(hit.exception.key, RAW_KEY)

    def test_reading_someone_else_without_permission_is_an_error_not_nothing(self) -> None:
        with mock.patch.object(macos_memory, "task_for_pid", side_effect=macos_memory.MemoryAccessDenied("拒了")):
            with self.assertRaises(macos_memory.MemoryAccessDenied):
                macos_memory.scan_process(999_999, max_bytes=4096)

    def test_stops_at_max_bytes_and_reports_progress(self) -> None:
        reported: list[int] = []
        candidates = macos_memory.scan_process(os.getpid(), progress=reported.append, max_bytes=4 * 1024 * 1024)
        self.assertIsInstance(candidates, set)
        self.assertTrue(reported, "progress 回调一次都没被调用")
        self.assertGreater(reported[-1], 0)
        self.assertLessEqual(reported[-1], 4 * 1024 * 1024)
        self.assertEqual(reported, sorted(reported), "progress 必须按已读字节递增")

    def test_log_parameter_accepts_both_spellings(self) -> None:
        self.assertEqual(macos_memory.scan_process(os.getpid(), logger=None, max_bytes=1), set())
        self.assertEqual(macos_memory.scan_process(os.getpid(), log=None, max_bytes=1), set())
        with self.assertRaises(TypeError):
            macos_memory.scan_process(os.getpid(), max_bytes=1, unexpected=1)


@unittest.skipUnless(sys.platform == "darwin", "管理员授权子进程只在 macOS 上跑")
class ChildBundleTests(unittest.TestCase):
    """管理员子进程那份临时副本：必须只依赖标准库，且不 import 项目包（TCC 会拒）。"""

    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        patcher = mock.patch.object(macos_memory.tempfile, "gettempdir", return_value=self.temp.name)
        patcher.start()
        self.addCleanup(patcher.stop)

    @staticmethod
    def _imports_project_package(source: str) -> bool:
        return any(
            line.startswith(("from noticehub", "import noticehub"))
            for line in source.splitlines()
        )

    def test_bundle_is_self_contained_and_private(self) -> None:
        runner = macos_memory.ensure_child_bundle()
        self.assertTrue(runner.exists())
        for name in ("run.py", "machscan.py", "candidates.py"):
            path = runner.parent / name
            source = path.read_text(encoding="utf-8")
            self.assertFalse(self._imports_project_package(source), "%s 不许 import 项目包" % name)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, name)
        self.assertEqual(stat.S_IMODE(runner.parent.stat().st_mode), 0o700)

    def test_bundle_is_rewritten_when_the_source_changes(self) -> None:
        runner = macos_memory.ensure_child_bundle()
        (runner.parent / "candidates.py").write_text("import base64  # noqa", encoding="utf-8")
        macos_memory.ensure_child_bundle()
        self.assertNotIn("import base64  # noqa", (runner.parent / "candidates.py").read_text(encoding="utf-8"))

    def test_bundle_runs_outside_the_project_directory(self) -> None:
        runner = macos_memory.ensure_child_bundle()
        environment = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
        done = subprocess.run(
            [sys.executable, str(runner), "--self", "--max-bytes", "2000000"],
            capture_output=True, text=True, cwd=self.temp.name, env=environment, timeout=120,
        )
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_bundle_finds_a_planted_key_by_itself(self) -> None:
        """管理员子进程里没有校验函数可用，但它必须把候选原样交回来，由父进程认。"""
        runner = macos_memory.ensure_child_bundle()
        # 在子进程自己的内存里埋一份已知密钥，再跑正式的入口脚本。
        # 不给扫描上限：Python 解释器自己的可写内存就有近百 MB，埋的密钥排在它们后面。
        planter = runner.parent / "plant_for_test.py"
        planter.write_text(
            "import runpy, sys\n"
            "sys.path.insert(0, %r)\n"
            "PLANTED = b\"cfg x'\" + %r + b\"' end\"\n"
            "sys.argv = ['run.py', '--self']\n"
            "runpy.run_path(%r, run_name='__main__')\n"
            % (str(runner.parent), ACCOUNT_KEY.hex().encode(), str(runner)),
            encoding="utf-8",
        )
        environment = {key: value for key, value in os.environ.items() if key != "PYTHONPATH"}
        done = subprocess.run(
            [sys.executable, str(planter)], capture_output=True, text=True, cwd=self.temp.name,
            env=environment, timeout=120,
        )
        self.assertEqual(done.returncode, 0, done.stderr)
        decoded = set()
        for line in done.stdout.splitlines():
            try:
                decoded.add(base64.b64decode(line.strip(), validate=True))
            except Exception:  # noqa: BLE001 - 坏行跳过，和正式逻辑一致
                continue
        self.assertIn(ACCOUNT_KEY, decoded)


@unittest.skipUnless(sys.platform == "darwin", "微信只在 macOS 上以这个 bundle 跑")
class RunningWechatDiscoveryTest(unittest.TestCase):
    def test_running_wechat_is_discovered(self) -> None:
        pids = macos_memory.find_wechat_pids()
        for pid in pids:
            self.assertIsInstance(pid, int)
            self.assertGreater(pid, 0)
        listing = subprocess.run(
            ["ps", "-axo", "pid=,comm="], capture_output=True, text=True, errors="replace", check=True,
        ).stdout
        if "/WeChat.app/Contents/MacOS/" in listing:
            self.assertTrue(pids, "微信在跑，find_wechat_pids 却一个进程都没找到")


if __name__ == "__main__":
    unittest.main()
