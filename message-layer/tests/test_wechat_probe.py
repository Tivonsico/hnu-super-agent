from __future__ import annotations

import contextlib
import hashlib
import hmac
import struct
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from noticehub.receivers import wechat_key_candidates
from noticehub.receivers.wechat_receiver import (
    PAGE_SIZE,
    READER_PLATFORMS,
    SQLITE_HEADER,
    _cbc_decrypt_page,
    _derive_keys,
    _match_configured_key,
    _page_cipher,
    _page_key_valid,
    _wal_frames,
    decrypt_page,
    reader_platform,
)

# tools/wechat_probe.py 从未进入本仓库：密钥候选、页解密和 WAL 帧解析已自包含移植进
# noticehub.receivers.wechat_receiver（出货包不打包 tools），上面的导入和下面的用例改指向那里。
_TARGET = "message/message_0.db"
_CIPHER_PATCH = "noticehub.receivers.wechat_receiver._page_cipher"


class _ZeroPageCipher:
    """页解密器替身：解出来整页是 0（原来是把 tools.wechat_probe.cbc_crypt 打桩成返回全 0）。"""

    def decrypt(self, page: bytes) -> bytes:
        return bytes(len(page))

    def close(self) -> None:
        pass


def _tagged_page(key: bytes, salt: bytes) -> bytes:
    """带正确 HMAC 的 SQLCipher v4 第 1 页（盐 + 密文 + IV + HMAC）；HMAC 用 hashlib 独立算，不借被测代码。"""
    cipher = b"E" * (PAGE_SIZE - 16 - 80)
    iv = b"I" * 16
    mac_key = hashlib.pbkdf2_hmac("sha512", key, bytes(value ^ 0x3A for value in salt), 2, 32)
    mac = hmac.new(mac_key, cipher + iv + struct.pack("<I", 1), hashlib.sha512).digest()
    return salt + cipher + iv + mac


@contextlib.contextmanager
def _message_db(page: bytes):
    """把一页写成 message/message_0.db：_match_configured_key 只看盘上目标库的第一页。"""
    with tempfile.TemporaryDirectory() as tmp:
        storage = Path(tmp)
        (storage / _TARGET).parent.mkdir(parents=True)
        (storage / _TARGET).write_bytes(page)
        yield storage


class WechatProbeTest(unittest.TestCase):
    def test_page_key_is_accepted_only_when_the_hmac_matches(self) -> None:
        # valid_page(page) 已并入 _page_key_valid(page, key)：页 1 解出来固定以 SQLite 头开头（文件头是明文），
        # 所以这里挡住被改坏的页的只有 HMAC 复核。
        key, salt = b"K" * 32, bytes(range(16))
        good = _tagged_page(key, salt)
        bad = good[:-1] + bytes([good[-1] ^ 1])
        with patch(_CIPHER_PATCH, return_value=_ZeroPageCipher()):
            self.assertTrue(_page_key_valid(good, key))
            self.assertFalse(_page_key_valid(bad, key))

    def test_wal_generation_discards_old_salt_and_tail(self) -> None:
        # wal_generation(data) -> (salt, frames) 已不在产品里：微信读取用 _wal_frames(data)，只返回 32 字节 WAL 头（旧用例少 8 字节校验和）里当前盐的连续帧，不再回传盐。
        current, old = (11, 22), (1, 2)
        header = b"\x37\x7f\x06\x82" + b"\0" * 12 + struct.pack(">II", *current) + b"\0" * 8
        def frame(salt: tuple[int, int], page: int) -> bytes:
            return struct.pack(">IIIIII", page, 0, *salt, 0, 0) + bytes([page]) * PAGE_SIZE
        frames = _wal_frames(header + frame(current, 1) + frame(old, 2) + frame(current, 3) + b"tail")
        self.assertEqual([page for page, _, _ in frames], [1])

    @unittest.skipUnless(reader_platform() in READER_PLATFORMS, "needs the Windows CNG / macOS CommonCrypto page cipher")
    def test_aes_cbc_known_vector_decrypts_with_platform_cipher(self) -> None:
        # cbc_crypt(…, decrypt=…) 已不在产品里：微信读取只做解密，CBC 解密在 _cbc_decrypt_page、底层按平台走 CNG / CommonCrypto 页解密器；产品没有加密方向，轮往返改成 NIST SP 800-38A F.2.5 四块整串的已知答案解密。
        key = bytes.fromhex("603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4")
        iv = bytes.fromhex("000102030405060708090a0b0c0d0e0f")
        plain = bytes.fromhex(
            "6bc1bee22e409f96e93d7e117393172a"
            "ae2d8a571e03ac9c9eb76fac45af8e51"
            "30c81c46a35ce411e5fbc1191a0a52ef"
            "f69f2445df4f9b17ad2b417be66c3710"
        )
        cipher = bytes.fromhex(
            "f58c4c04d6e5f1ba779eabfb5f7bfbd6"
            "9cfc4e967edb808d679f777bc6702c7d"
            "39f23369a9d9bacfa530e26304231461"
            "b2eb05e2c39be9fcda6c19078c6a9d1b"
        )
        engine = _page_cipher(key)
        try:
            self.assertEqual(_cbc_decrypt_page(engine, cipher, iv), plain)
        finally:
            engine.close()

    def test_64_hex_candidate_decoded_and_raw_kdf_path_included(self) -> None:
        # sqlcipher_page_candidates 已不在产品里：64 位十六进制由 wechat_key_candidates 在扫内存时解成 32 字节，再由 _derive_keys 按 raw → SHA512 → SHA1 派生，不再固定试 16 把。
        page = b"X" * PAGE_SIZE
        raw = bytes(range(32))
        decoded = wechat_key_candidates.candidates_all_forms(b"cfg x'" + raw.hex().encode() + b"' end")
        self.assertEqual(decoded, {raw})
        keys = _derive_keys(next(iter(decoded)), page[:16])
        self.assertEqual(len(keys), 3)
        self.assertEqual(keys[0], raw)
        self.assertTrue(all(len(key) == 32 for key in keys))

    def test_reference_per_database_kdf_and_hmac_validation(self) -> None:
        # reference_key / reference_page 已不在产品里：按库派生的密钥是 _derive_keys(candidate, salt)[1]，账号密钥解不解得开这一页由 _match_configured_key 判定。
        master, salt = b"M" * 32, bytes(range(16))
        db_key = _derive_keys(master, salt)[1]
        mac_key = hashlib.pbkdf2_hmac("sha512", db_key, bytes(value ^ 0x3A for value in salt), 2, 32)
        iv = b"I" * 16
        encrypted = b"E" * (PAGE_SIZE - 16 - 80)
        mac = hmac.new(mac_key, encrypted + iv + struct.pack("<I", 1), hashlib.sha512).digest()
        page = salt + encrypted + iv + mac
        with _message_db(page) as storage, patch(_CIPHER_PATCH, return_value=_ZeroPageCipher()) as cipher:
            self.assertEqual(_match_configured_key(storage, master, _TARGET), db_key)
            self.assertEqual(decrypt_page(cipher.return_value, page, 1)[:16], SQLITE_HEADER)
            damaged = page[:-1] + bytes([page[-1] ^ 1])
            (storage / _TARGET).write_bytes(damaged)
            self.assertIsNone(_match_configured_key(storage, master, _TARGET))

    def test_decrypt_page_restores_header_and_reserve(self) -> None:
        # decrypt_page 已挪到 wechat_receiver，签名改成 (engine, page, page_no)；被替换的 CBC 原语也从 _cbc_with_aes 换成 _cbc_decrypt_page。
        encrypted = b"S" * PAGE_SIZE
        with patch(
            "noticehub.receivers.wechat_receiver._cbc_decrypt_page",
            side_effect=lambda _engine, data, _iv: b"P" * len(data),
        ) as cbc:
            first = decrypt_page(object(), encrypted, 1)
            other = decrypt_page(object(), encrypted, 2)
        self.assertEqual(first[:16], SQLITE_HEADER)
        self.assertEqual(first[-80:], bytes(80))
        self.assertEqual(other[:PAGE_SIZE - 80], b"P" * (PAGE_SIZE - 80))
        self.assertEqual(cbc.call_count, 2)

    def test_wrong_key_does_not_pass_magic(self) -> None:
        # sqlcipher_page_candidates / valid_page 已不在产品里：候选按 raw → SHA512 → SHA1 各验一次，入口是 _match_configured_key，只收 32 字节的候选。
        page = b"X" * PAGE_SIZE
        with _message_db(page) as storage, patch(_CIPHER_PATCH, return_value=_ZeroPageCipher()), patch(
            "noticehub.receivers.wechat_receiver._page_key_valid", wraps=_page_key_valid
        ) as checked:
            self.assertIsNone(_match_configured_key(storage, bytes(range(64, 96)), _TARGET))
        self.assertEqual(checked.call_count, 3)


if __name__ == "__main__":
    unittest.main()
