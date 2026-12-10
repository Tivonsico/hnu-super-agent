from __future__ import annotations

import argparse
import contextlib
import ctypes
import hashlib
import hmac
import json
import logging
import os
import re
import shlex
import sqlite3
import string
import struct
import subprocess
import sys
import tempfile
import threading
import time
from ctypes import wintypes
from pathlib import Path
from typing import Any, Callable, Iterable, Mapping, Optional

from noticehub.platform import ttl_cache
from noticehub.receivers import macos_memory
from noticehub.receivers import wechat_key_candidates as candidate_keys
from noticehub.receivers.dingtalk_receiver import _BCryptAES, _read_shared
from noticehub.receivers.qq.messages import WECHAT_DIR_NOT_FOUND

LOGGER = logging.getLogger("noticehub.receivers.wechat_receiver")

PAGE_SIZE = 4096
RESERVE_SIZE = 80
SQLITE_HEADER = b"SQLite format 3\x00"
WAL_HEADER_SIZE = 32
WAL_FRAME_SIZE = 24 + PAGE_SIZE
WAL_MAGIC = (0x377F0682, 0x377F0683)

MSG_TYPE_TEXT = 1
ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"

DEFAULT_STORAGE_ROOT = Path(r"D:\Wechat files\xwechat_files")
# 手动指定微信数据目录（.env 里写 NOTICEHUB_WECHAT_DIR=...），优先级最高。
STORAGE_DIR_ENV = "NOTICEHUB_WECHAT_DIR"
LEGACY_STORAGE_DIR_ENV = "QQ_DIGEST_WECHAT_DIR"
WECHAT_KEY_ENV = "NOTICEHUB_WECHAT_KEY"
LEGACY_WECHAT_KEY_ENV = "QQ_DIGEST_WECHAT_KEY"
_REGISTRY_STORAGE_KEYS = (r"Software\Tencent\Weixin", r"Software\Tencent\WeChat", r"Software\Tencent\xwechat")
_STORAGE_ROOT_NAMES = ("xwechat_files", "WeChat Files")
_MESSAGE_DB_RE = re.compile(r"^message_\d+\.db$")
_MSG_TABLE_RE = re.compile(r"^Msg_[0-9a-f]{32}$")

# --------------------------------------------------------------------------
_KEY_HEX_RE = re.compile(r"^[0-9a-fA-F]{64}$")


def parse_manual_key(value: Any) -> Optional[bytes]:
    """把 ``NOTICEHUB_WECHAT_KEY``（旧名 ``QQ_DIGEST_WECHAT_KEY`` 仍兼容）解析成 32 字节 raw key；空值返回 None。

    非法值抛 ValueError 并说清哪里不对——用户手改这一行时必须能自己看出来。
    """
    text = str(value or "").strip()
    if not text:
        return None
    if not _KEY_HEX_RE.match(text):
        # 不回显内容：用户贴进来的可能是接近正确的真 key，日志/页面里不该留半截。
        raise ValueError(
            "NOTICEHUB_WECHAT_KEY 必须是 64 位十六进制（32 字节 raw key），当前长度是 %d 个字符" % len(text)
        )
    return bytes.fromhex(text)


def manual_key(settings: Any = None) -> Optional[bytes]:
    """手填密钥：先看设置对象上的 ``wechat_key``，再看环境变量（.env 已被读进 os.environ）。"""
    value = getattr(settings, "wechat_key", "") if settings is not None else ""
    if value:
        return parse_manual_key(value)
    return parse_manual_key(os.environ.get(WECHAT_KEY_ENV, os.environ.get(LEGACY_WECHAT_KEY_ENV, "")))


def _check_page_key(page: bytes, key: bytes) -> bool:
    """SQLCipher v4 HMAC 复核：page[4096-64:] 是否等于 pbkdf2(key, mac_salt, 2) 的 HMAC。"""
    if len(page) < PAGE_SIZE or len(key) != 32:
        return False
    page = page[:PAGE_SIZE]
    salt = page[:16]
    mac_salt = bytes(b ^ 0x3A for b in salt)
    mac_key = hashlib.pbkdf2_hmac("sha512", key, mac_salt, 2, 32)
    mac_data = page[16:PAGE_SIZE - RESERVE_SIZE + 16]
    stored = page[PAGE_SIZE - 64:PAGE_SIZE]
    digest = hmac.new(mac_key, mac_data + struct.pack("<I", 1), hashlib.sha512).digest()
    return hmac.compare_digest(digest, stored)


_LAST_KEY_FAILURE: dict[str, str] = {}
_LAST_KEY_LOCK = threading.Lock()


def _record_key_failure(message: str, category: str) -> None:
    """记下「这次为什么没拿到密钥」，给接口/页面取用；成功则清空。"""
    with _LAST_KEY_LOCK:
        _LAST_KEY_FAILURE.clear()
        if message:
            _LAST_KEY_FAILURE.update({"message": message, "category": category})


def last_key_failure() -> dict[str, str]:
    """最近一次取密钥失败的原因（message/category）；没失败过就是空 dict。"""
    with _LAST_KEY_LOCK:
        return dict(_LAST_KEY_FAILURE)


def _derive_keys(candidate: bytes, salt: bytes) -> list[bytes]:
    """真机实测 raw key 直接命中；另两条 KDF 路线按 wechat_probe 顺序兜底。"""
    return [
        candidate,
        hashlib.pbkdf2_hmac("sha512", candidate, salt, 256000, 32),
        hashlib.pbkdf2_hmac("sha1", candidate, salt, 64000, 32),
    ]


# --------------------------------------------------------------------------
# 进程发现 / 只读内存扫描（移植自 tools/wechat_probe.py）
# --------------------------------------------------------------------------
def _tasklist_pids(image: str) -> list[int]:
    """按进程映像名查 PID；查不到返回空列表。"""
    try:
        output = subprocess.check_output(
            ["tasklist", "/FI", f"IMAGENAME eq {image}", "/FO", "CSV", "/NH"],
            text=True, errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError):
        return []
    pids: list[int] = []
    for line in output.splitlines():
        line = line.strip()
        if image.lower() not in line.lower():
            continue
        fields = re.findall(r'"([^"]*)"', line)
        if len(fields) >= 2 and fields[1].strip().isdigit():
            pids.append(int(fields[1]))
    return pids


def legacy_client_running() -> bool:
    """是否有微信 3.x（WeChat.exe）在跑——本功能只支持 4.0 的 Weixin.exe。"""
    if os.name != "nt":
        return False
    return bool(_tasklist_pids("WeChat.exe"))


def find_pids() -> list[int]:
    """返回所有 Weixin.exe PID；没有进程时抛 RuntimeError（含可读原因）。"""
    if os.name != "nt":
        raise RuntimeError("Weixin.exe 内存扫描仅支持 Windows")
    pids = _tasklist_pids("Weixin.exe")
    if not pids:
        if legacy_client_running():
            raise RuntimeError(
                "检测到的是 WeChat.exe（微信 3.x），本功能只支持微信 4.0（Weixin.exe）："
                "请升级到微信 4.x 后重试"
            )
        raise RuntimeError("没找到 Weixin.exe 进程：微信 4.x 可能没启动，或已退出登录")
    return pids


# Windows 只读内存扫描的原语（自包含移植自 tools/wechat_probe.py：出货包不打包 tools）。
PROCESS_QUERY_INFORMATION = 0x0400
PROCESS_VM_READ = 0x0010
MEM_COMMIT = 0x1000
PAGE_GUARD = 0x100
PAGE_NOACCESS = 0x01
_READABLE_PROTECT = {0x02, 0x04, 0x08, 0x20, 0x40, 0x80}
_SCAN_BLOCK = 1 << 20
_SCAN_CARRY = 256


class _MemoryBasicInformation(ctypes.Structure):
    _fields_ = [
        ("BaseAddress", ctypes.c_void_p),
        ("AllocationBase", ctypes.c_void_p),
        ("AllocationProtect", wintypes.DWORD),
        ("RegionSize", ctypes.c_size_t),
        ("State", wintypes.DWORD),
        ("Protect", wintypes.DWORD),
        ("Type", wintypes.DWORD),
    ]


_KERNEL32: Any = None
_KERNEL32_READY = False


def _kernel32() -> Any:
    global _KERNEL32, _KERNEL32_READY
    if not _KERNEL32_READY:
        _KERNEL32_READY = True
        if os.name == "nt":
            kernel32 = ctypes.windll.kernel32
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.VirtualQueryEx.restype = ctypes.c_size_t
            kernel32.VirtualQueryEx.argtypes = [
                wintypes.HANDLE, ctypes.c_void_p,
                ctypes.POINTER(_MemoryBasicInformation), ctypes.c_size_t,
            ]
            kernel32.ReadProcessMemory.restype = wintypes.BOOL
            kernel32.ReadProcessMemory.argtypes = [
                wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p,
                ctypes.c_size_t, ctypes.POINTER(ctypes.c_size_t),
            ]
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            _KERNEL32 = kernel32
    return _KERNEL32


def _is_readable(protect: int) -> bool:
    if protect & PAGE_GUARD or (protect & 0xFF) == PAGE_NOACCESS:
        return False
    return (protect & 0xFF) in _READABLE_PROTECT


class _KeyFound(Exception):
    """扫描过程中当场命中密钥：立刻收工，别把剩下的内存也读完（少扫一秒少一分风控风险）。"""

    def __init__(self, key: bytes) -> None:
        super().__init__("key found")
        self.key = key


def _readable_regions(handle: Any, kernel32: Any) -> list[tuple[int, int]]:
    """列出进程里所有可读内存区（base, size）。"""
    regions: list[tuple[int, int]] = []
    info = _MemoryBasicInformation()
    address = 0
    limit = 0x7FFFFFFFFFFF
    while address < limit:
        if not kernel32.VirtualQueryEx(
            handle, ctypes.c_void_p(address), ctypes.byref(info), ctypes.sizeof(info)
        ):
            break
        base = info.BaseAddress or 0
        size = info.RegionSize or 0
        if size <= 0:
            break
        if info.State == MEM_COMMIT and _is_readable(info.Protect):
            regions.append((base, size))
        next_address = base + size
        address = next_address if next_address > address else address + 0x1000
    return regions


def _process_reader(handle: Any, kernel32: Any) -> Callable[[int, int], bytes]:
    """只读读取器：读不到就给空字节，调用方按长度判断成败。"""

    def read(address: int, size: int) -> bytes:
        if size <= 0:
            return b""
        buffer = ctypes.create_string_buffer(size)
        got = ctypes.c_size_t(0)
        if not kernel32.ReadProcessMemory(
            handle, ctypes.c_void_p(address), buffer, size, ctypes.byref(got)
        ):
            return b""
        return buffer.raw[: got.value]

    return read


def scan_process(
    pid: int,
    logger: Any = None,
    progress: Optional[Callable[[int], None]] = None,
    validator: Optional[Callable[[bytes], bool]] = None,
    on_denied: Optional[Callable[[int], None]] = None,
) -> set[bytes]:
    """只读遍历单个进程的可读内存区，返回候选密钥集合。

    ``validator`` 给定时，每读到一个候选就当场验一次（SQLCipher v4 HMAC），命中即抛
    ``_KeyFound`` 提前收工——issue #5 的 99.9 秒里有相当一部分是白扫。
    候选按相位无关的方式找：微信 4.1 起密钥藏在一整段异或过的配置块里，
    只按块头相位解是解不出来的。
    ``on_denied``：打不开这个进程（多半是权限不够）时回调一次。没权限和「内存里没有」
    是两回事，调用方要据此给出不同的下一步。
    """
    log = _logger(logger)
    kernel32 = _kernel32()
    if kernel32 is None:
        return set()
    candidates: set[bytes] = set()
    handle = kernel32.OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, False, pid)
    if not handle:
        log.warning("打不开 PID %s 的进程内存（OpenProcess 失败）", pid)
        if on_denied is not None:
            on_denied(pid)
        return candidates
    try:
        read = _process_reader(handle, kernel32)
        carry = b""
        bytes_scanned = 0
        next_progress = 128 * 1024 * 1024
        for base, size in _readable_regions(handle, kernel32):
            offset = base
            end = base + size
            while offset < end:
                length = min(_SCAN_BLOCK, end - offset)
                chunk_bytes = read(offset, length)
                if chunk_bytes:
                    bytes_scanned += len(chunk_bytes)
                    if progress and bytes_scanned >= next_progress:
                        progress(bytes_scanned)
                        next_progress = bytes_scanned + 128 * 1024 * 1024
                    chunk = carry + chunk_bytes
                    found = candidate_keys.candidates_all_forms(chunk)
                    if validator is not None:
                        for candidate in sorted(found):
                            if validator(candidate):
                                raise _KeyFound(candidate)
                    candidates |= found
                    carry = chunk[-_SCAN_CARRY:]
                else:
                    carry = b""
                offset += length
    finally:
        kernel32.CloseHandle(handle)
    return candidates


def _documents_dir() -> Optional[Path]:
    profile = os.environ.get("USERPROFILE") or os.path.expanduser("~")
    return Path(profile) / "Documents" if profile else None


def _looks_like_storage(path: Path) -> bool:
    """这个路径看起来像不像数据目录（而不是安装目录）。"""
    lowered = str(path).lower()
    return "xwechat_files" in lowered or "wechat files" in lowered or lowered.rstrip("\\").endswith("db_storage")


def _registry_storage_roots() -> list[Path]:
    """从注册表读微信数据目录（FileSavePath 等在 HKCU\\Software\\Tencent 下）；读不到返回空。"""
    if os.name != "nt":
        return []
    try:
        import winreg  # noqa: PLC0415 - 只有 Windows 才有
    except ImportError:
        return []
    docs = _documents_dir()
    roots: list[Path] = []
    for key_path in _REGISTRY_STORAGE_KEYS:
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key_path) as key:
                count = winreg.QueryInfoKey(key)[1]
                for index in range(count):
                    try:
                        _name, value, _kind = winreg.EnumValue(key, index)
                    except OSError:
                        continue
                    if not isinstance(value, str) or not value.strip():
                        continue
                    text = os.path.expandvars(value.strip().strip('"'))  # %USERPROFILE% 这类占位符要展开
                    # 微信 3.x 写成 "MyDocument:\\..." 这种占位符
                    if text.lower().rstrip("\\") in ("mydocument:", "mydocument"):
                        if docs is not None:
                            roots.append(docs)
                        continue
                    roots.append(Path(text))
        except OSError:
            continue
    # 注册表里只有 InstallPath、没有 FileSavePath 时（issue #5 就是这种），按安装盘猜：
    # 微信默认把数据放在同盘的 xwechat_files 下，用户改盘时往往整盘一起搬。
    if roots and not any(_looks_like_storage(root) for root in roots):
        for install in list(roots):
            anchor = install.anchor
            if not anchor:
                continue
            for name in _STORAGE_ROOT_NAMES:
                roots.append(Path(anchor) / name)
    return roots


_DRIVE_ROOTS_CACHE_KEY = "wechat_receiver.drive_roots"
_DRIVE_ROOTS_TTL_SECONDS = 300.0


def _scan_drive_roots() -> list[Path]:
    """各盘符下的 xwechat_files / WeChat Files：盘根一层 + 名字像微信的一层子目录。

    issue #5 里用户把微信数据放到 ``E:\\xwechat_files``，默认候选只覆盖 C/D 盘，
    于是报「未找到微信数据目录」。只扫盘根和一层常见目录，不做全盘遍历。
    """
    if os.name != "nt":
        return []
    roots: list[Path] = []
    for letter in string.ascii_uppercase:
        base = Path("%s:\\" % letter)
        try:
            if not base.is_dir():
                continue
        except OSError:
            continue
        for name in _STORAGE_ROOT_NAMES:
            candidate = base / name
            try:
                if candidate.is_dir():
                    roots.append(candidate)
            except OSError:
                continue
        try:
            children = list(base.iterdir())
        except OSError:
            continue
        for child in children:
            try:
                if not child.is_dir():
                    continue
            except OSError:
                continue
            lowered = child.name.lower()
            if not any(token in lowered for token in ("wechat", "weixin", "tencent")):
                continue
            for name in _STORAGE_ROOT_NAMES:
                roots.append(child / name)
    return roots


def _drive_storage_roots() -> list[Path]:
    """盘符扫描结果缓存 5 分钟：每 1.5 秒的状态轮询不该反复列所有盘。"""
    if os.name != "nt":
        return []
    return list(
        ttl_cache.get(
            _DRIVE_ROOTS_CACHE_KEY,
            _DRIVE_ROOTS_TTL_SECONDS,
            _scan_drive_roots,
            cache_empty=False,
        )
    )


PROCESS_CACHE_TTL_SECONDS = 45.0
PROCESS_CACHE_KEY = "wechat_receiver.install_dirs"


def _query_wechat_install_dirs() -> list[Path]:
    """跑一次 PowerShell 取微信进程安装目录；任何失败（含输出解码失败）都返回空。"""
    script = (
        "Get-CimInstance Win32_Process -Filter \"Name='Weixin.exe' or Name='WeChat.exe'\" "
        "| ForEach-Object { $_.ExecutablePath }"
    )
    try:
        completed = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            capture_output=True, text=True, errors="replace", timeout=20,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError, ValueError):
        # ValueError 覆盖 UnicodeDecodeError：控制台代码页乱掉时不能把 500 冒给用户
        return []
    if completed.returncode != 0:
        return []
    dirs: list[Path] = []
    seen: set[str] = set()
    for line in str(completed.stdout or "").splitlines():
        text = line.strip().strip('"')
        if not text:
            continue
        executable = Path(text)
        if not executable.is_absolute():
            continue  # 裸文件名的 parent 是 "." / ".."，探下去就是当前工作目录
        install = executable.parent
        key = str(install).lower()
        if key and key not in seen:
            seen.add(key)
            dirs.append(install)
    return dirs


def _process_install_dirs() -> list[Path]:
    """从运行中的微信进程拿安装目录；结果（含失败）缓存 45 秒，避免轮询时反复起 PowerShell。"""
    if os.name != "nt":
        return []
    return list(
        ttl_cache.get(
            PROCESS_CACHE_KEY,
            PROCESS_CACHE_TTL_SECONDS,
            _query_wechat_install_dirs,
            # 失败的空结果不能缓存：否则用户点「重新检测」后 45 秒内看不到任何变化。
            cache_empty=False,
        )
    )


def _process_storage_roots() -> list[Path]:
    """由微信进程安装目录推导数据目录候选（同级 / 上级 / Documents 下同名目录）；拿不到返回空。"""
    docs = _documents_dir()
    roots: list[Path] = []
    for install in _process_install_dirs():
        roots.append(install)
        roots.append(install.parent)
        for name in _STORAGE_ROOT_NAMES:
            roots.append(install / name)
            roots.append(install.parent / name)
            if docs is not None:
                roots.append(docs / name)
    return roots


_CONFIG_ROOTS_CACHE_KEY = "wechat_receiver.config_roots"
_CONFIG_ROOTS_TTL_SECONDS = 300.0
# 定位结果（含逐层 stat）缓存：本机一次 3–4 秒，状态栏每次刷新都会问一遍。
_LOCATE_CACHE_KEY = "wechat_receiver.locate_storage"
LOCATE_CACHE_SECONDS = 45.0
# 微信 4.x 把「用户改过的存储位置」明文写在 <配置目录>/*.ini 里；两个根都试，
# %LOCALAPPDATA% 那个在多数机器上不存在，跳过即可。
_XWECHAT_CONFIG_ENVS = ("APPDATA", "LOCALAPPDATA")
_XWECHAT_CONFIG_PARTS = ("Tencent", "xwechat", "config")


def _default_config_dirs() -> list[Path]:
    dirs: list[Path] = []
    for name in _XWECHAT_CONFIG_ENVS:
        base = os.environ.get(name, "").strip()
        if base:
            dirs.append(Path(base).joinpath(*_XWECHAT_CONFIG_PARTS))
    return dirs


def _scan_wechat_config_roots(config_dirs: Iterable[Path]) -> list[Path]:
    """读微信 4.x 自己写的存储位置：config 目录下每个 ``*.ini`` 里就是一行路径文本。

    实测内容形如 ``D:\\Wechat files``（xwechat_files 的父目录）。中文路径可能是 GBK，
    所以先按 utf-8-sig 解、失败再按 gbk；解不出路径 / 不是绝对路径 / 目录不存在的一律丢。
    """
    roots: list[Path] = []
    seen: set[str] = set()
    for directory in config_dirs:
        try:
            if not directory.is_dir():
                continue
            entries = [entry for entry in sorted(directory.iterdir()) if entry.suffix.lower() == ".ini"]
        except OSError:
            LOGGER.warning("读取微信设置目录失败，跳过：%s", directory, exc_info=True)
            continue
        for entry in entries:
            try:
                raw = entry.read_bytes()
            except OSError:
                LOGGER.warning("读取微信存储位置配置失败，跳过：%s", entry, exc_info=True)
                continue
            text = ""
            for encoding in ("utf-8-sig", "gbk"):
                try:
                    text = raw.decode(encoding)
                    break
                except UnicodeDecodeError:
                    continue
            value = text.strip().strip("\"'").strip()
            if not value:
                continue
            candidate = Path(value)
            try:
                if not candidate.is_absolute() or not candidate.is_dir():
                    continue
            except OSError:
                continue
            key = str(candidate).replace("\\", "/").lower()
            if key in seen:
                continue
            seen.add(key)
            roots.append(candidate)
    return roots


def _wechat_config_roots(config_dirs: Any = None) -> list[Path]:
    """微信设置里记着的存储位置，缓存 5 分钟；空结果不缓存（改完点「重新检测」要立刻生效）。

    ponytail: 非空结果会缓存满 5 分钟，用户把位置从 A 改到 B 后这段时间仍先试 A；A 若还在就
    会先命中旧库。要更实时可改成每次探测都读 ini（代价是每次探测都扫一遍配置文件）。

    显式传 ``config_dirs`` 时只读这些目录、不走缓存（测试用）；任何读取失败只记 warning。
    """
    if config_dirs is not None:
        return _scan_wechat_config_roots(config_dirs)
    try:
        return list(
            ttl_cache.get(
                _CONFIG_ROOTS_CACHE_KEY,
                _CONFIG_ROOTS_TTL_SECONDS,
                lambda: _scan_wechat_config_roots(_default_config_dirs()),
                cache_empty=False,
            )
        )
    except OSError:
        LOGGER.warning("读取微信设置里的存储位置失败，跳过", exc_info=True)
        return []


READER_PLATFORMS = frozenset({"windows", "macos"})


def reader_platform() -> str:
    if os.name == "nt":
        return "windows"
    return "macos" if sys.platform == "darwin" else "unsupported"


def _macos_storage_root() -> Optional[Path]:
    if sys.platform != "darwin":
        return None
    try:
        return Path.home() / "Library/Containers/com.tencent.xinWeChat/Data/Documents"
    except RuntimeError:
        return None


def _storage_root_candidates() -> list[Path]:
    """候选根目录，按优先级：环境变量 → 微信 config ini → 微信进程 → 注册表 → 用户文档 → 盘根扫描 → 默认 D 盘。"""
    roots: list[Path] = []
    override = os.environ.get(STORAGE_DIR_ENV, os.environ.get(LEGACY_STORAGE_DIR_ENV, "")).strip().strip('"')
    if override:
        roots.append(Path(override))
    try:
        # 微信设置里记的是用户改过的位置，微信自己一改就更新，比注册表里的旧安装路径可靠。
        roots.extend(_wechat_config_roots())
    except Exception:  # noqa: BLE001 - 读配置失败不能拖累后面的候选
        LOGGER.warning("读取微信设置里的存储位置失败，继续尝试其它候选", exc_info=True)
    try:
        roots.extend(_process_storage_roots())
    except Exception:  # noqa: BLE001 - 发现层坏了也不能拖累后面的候选
        LOGGER.warning("从微信进程推导数据目录失败，继续尝试其它候选", exc_info=True)
    try:
        roots.extend(_registry_storage_roots())
    except Exception:  # noqa: BLE001
        LOGGER.warning("读取注册表里的微信目录失败，继续尝试其它候选", exc_info=True)
    docs = _documents_dir()
    if docs is not None:
        roots.extend(docs / name for name in _STORAGE_ROOT_NAMES)
    macos_root = _macos_storage_root()
    if macos_root is not None:
        roots.append(macos_root)
    try:
        roots.extend(_drive_storage_roots())
    except Exception:  # noqa: BLE001 - 盘符扫描失败不能拖累已有候选
        LOGGER.warning("扫描各盘符下的微信目录失败，继续尝试其它候选", exc_info=True)
    roots.append(DEFAULT_STORAGE_ROOT)
    ordered: list[Path] = []
    seen: set[str] = set()
    for root in roots:
        key = str(root).lower()
        if key not in seen:
            seen.add(key)
            ordered.append(root)
    return ordered


# 判断「哪个账号是当前登录的」只看这几个库的修改时间：微信收到消息就会写会话库和联系人库。
_ACTIVITY_FILES = (
    "session/session.db", "session/session.db-wal",
    "contact/contact.db", "contact/contact.db-wal",
    "message/message_0.db", "message/message_0.db-wal",
)
# 密钥验证通过的账号目录不是默认那个时记在这里，这次运行内都用它（见 ``_find_key``）。
_PREFERRED_STORAGE: Optional[Path] = None


def _last_write(storage: Path) -> int:
    """这个账号目录最近一次写库的时间；一个都读不到按 0。"""
    newest = 0
    for relative in _ACTIVITY_FILES:
        try:
            newest = max(newest, (storage / relative).stat().st_mtime_ns)
        except OSError:
            continue
    return newest


def _storages_in(base: Path) -> list[Path]:
    """base 下的 db_storage：base 本身 / base 的账号子目录。

    一台电脑登录过几个账号就有几份。账号子目录按最近写库时间排：当前登录的那个微信
    一直在写，排第一；按名字排序会取到很久没登的账号，拿到的密钥对不上库。
    """
    if base.name.lower() == "db_storage":
        return [base] if base.is_dir() else []
    found: list[Path] = []
    direct = base / "db_storage"
    if direct.is_dir():
        found.append(direct)
    try:
        children = sorted(base.iterdir())
    except OSError:
        return found
    accounts = [child / "db_storage" for child in children if (child / "db_storage").is_dir()]
    accounts.sort(key=_last_write, reverse=True)
    return found + accounts


def _storage_in(base: Path) -> Optional[Path]:
    """在 base 里找 db_storage（见 ``_storages_in``），取最近写的那个账号；找不到返回 None。"""
    found = _storages_in(base)
    return found[0] if found else None


def _probe_storages(roots: list[Path]) -> tuple[list[Path], list[str]]:
    """按候选根目录找出所有能用的 db_storage，最近写的排第一；第一个就是默认要用的那个。"""
    tried: list[str] = []
    found: list[Path] = []
    for root in roots:
        for base in (root, root / "xwechat_files", root / "WeChat Files"):
            text = str(base)
            if text in tried:
                continue
            tried.append(text)
            for storage in _storages_in(base):
                if storage not in found:
                    found.append(storage)
            if found:
                return found, tried
    return found, tried


def _probe_storage(roots: list[Path]) -> tuple[Optional[Path], list[str]]:
    found, tried = _probe_storages(roots)
    return (found[0] if found else None), tried


def _prefer_storage(storage: Path) -> None:
    """密钥在别的账号目录上验证通过：这次运行内就认它，定位缓存当场作废。"""
    global _PREFERRED_STORAGE
    if _PREFERRED_STORAGE == storage:
        return
    _PREFERRED_STORAGE = storage
    ttl_cache.clear(_LOCATE_CACHE_KEY)


_PROBED_LOG_KEY: tuple[str, ...] = ()


def _log_probe_once(tried: tuple[str, ...]) -> None:
    global _PROBED_LOG_KEY
    if _PROBED_LOG_KEY == tried:
        return
    _PROBED_LOG_KEY = tried
    logging.getLogger("noticehub.receivers.wechat_receiver").warning(
        "未找到微信数据目录，已尝试：%s。可用环境变量 %s 手动指定微信数据目录",
        "；".join(tried) or "（无候选）",
        STORAGE_DIR_ENV,
    )


def locate_storage(storage_dir: Any = None) -> Optional[Path]:
    """返回含 message/contact 的 db_storage 目录；找不到返回 None。

    查找顺序：显式 ``storage_dir`` → 环境变量 ``NOTICEHUB_WECHAT_DIR`` → 微信设置里记的存储位置
    （``%APPDATA%\\Tencent\\xwechat\\config\\*.ini``）→ **运行中的微信进程**推导出的安装目录 →
    注册表 → 用户「文档」目录 → macOS 微信应用目录 → **各盘根目录扫描** → 默认 D 盘。

    找不到时把试过的路径写进日志（同样的清单见 ``storage_unavailable_hint()``）。

    结果缓存 45 秒：这一步要真的去 stat 目录，本机一次 3–4 秒，而状态栏每次刷新都会问。
    ``cache_empty=False``：没找到不缓存，用户改完存储位置点「重新检测」能立刻重试。
    显式传了目录就不走缓存——那是设置页/引导的一次性解析，缓存反而会让用户点完看不到变化。
    """
    if storage_dir:
        return _locate_storage_uncached(storage_dir)
    return ttl_cache.get(
        _LOCATE_CACHE_KEY, LOCATE_CACHE_SECONDS, lambda: _locate_storage_uncached(None), cache_empty=False
    )


def _locate_storage_uncached(storage_dir: Any = None) -> Optional[Path]:
    if storage_dir:
        candidate = Path(storage_dir)
        try:
            if not candidate.is_dir():
                return None
        except OSError:
            return None
        # 用户照引导填的往往是「文件管理」里的父目录（…\Wechat files）或 …\xwechat_files，
        # 而消息库在 <账号>\db_storage 下：显式路径也解析一次，解析不到才退回原目录（兼容旧布局）。
        found, _tried = _probe_storage([candidate])
        return found if found is not None else candidate
    if _PREFERRED_STORAGE is not None and _PREFERRED_STORAGE.is_dir():
        return _PREFERRED_STORAGE
    found, tried = _probe_storage(_storage_root_candidates())
    if found is not None:
        return found
    _log_probe_once(tuple(tried))
    return None


def account_storages() -> list[Path]:
    """本机各账号的 db_storage（最近写的在前）；一个都定位不到返回空列表。"""
    try:
        found, _tried = _probe_storages(_storage_root_candidates())
    except Exception:  # noqa: BLE001 - 只是给取密钥多试几个目录，坏不了主流程
        return []
    return found


def clear_storage_cache() -> None:
    """丢掉「微信设置里的位置 / 微信进程 / 盘根扫描 / 定位结果」四份探测缓存。

    用户把微信存储位置从 A 改到 B 再来点按钮时，缓存里可能还留着 A；点一下就重读，
    比让他等满 TTL（300/45 秒）才生效靠谱。TTL 本身不动。
    """
    for key in (_CONFIG_ROOTS_CACHE_KEY, PROCESS_CACHE_KEY, _DRIVE_ROOTS_CACHE_KEY, _LOCATE_CACHE_KEY):
        ttl_cache.clear(key)


def _storage_diagnosis() -> str:
    """没找到数据目录时，说清是「哪一条线索断了」，而不是只丢一句「没找到」。

    只覆盖两种用户自己就能改的情况：设置里填的目录不对、微信设置里记的路径没有 db_storage。
    """
    override = os.environ.get(STORAGE_DIR_ENV, os.environ.get(LEGACY_STORAGE_DIR_ENV, "")).strip().strip('"')
    if override:
        path = Path(override)
        try:
            exists = path.is_dir()
        except OSError:
            exists = False
        if not exists:
            return f"你在设置页填的微信数据目录「{override}」不存在，请改成微信「设置 → 文件管理」里显示的存储位置目录。"
        if _probe_storage([path])[0] is None:
            return f"你在设置页填的微信数据目录「{override}」里没有 db_storage，请指向真正的微信存储位置目录。"
    try:
        config_roots = _wechat_config_roots()
    except Exception:  # noqa: BLE001 - 诊断失败不能把提示变成异常
        LOGGER.warning("诊断微信存储位置时读取配置失败", exc_info=True)
        config_roots = []
    for root in config_roots:
        if _probe_storage([root])[0] is None:
            return f"微信设置里记的是「{root}」，但那里没有 db_storage，请确认那个目录还在、微信是登录状态。"
    return ""


def storage_unavailable_hint() -> str:
    """给页面/接口用的排查文案：分步告诉用户怎么办，并点明具体卡在哪一步。"""
    found, _tried = _probe_storage(_storage_root_candidates())
    if found is not None:
        if _storage_busy_reason(_target_db(found)):
            # 目录找到了、但库被微信进程占着：这不是「找不到目录」，别让用户去找目录。
            return STORAGE_BUSY_MESSAGE
        return ""
    lines = [
        WECHAT_DIR_NOT_FOUND,
        "1. 先看微信里记的位置：微信 → 设置 → 文件管理，确认「存储位置」那个目录还在、微信是登录状态。",
        "2. 程序会自动读这个位置；仍找不到时，打开设置页 →「微信」→「微信数据目录（可选）」，"
        "填上面那个存储位置目录（例如 D:\\Wechat files，也可以填 …\\xwechat_files 或某个账号的 …\\db_storage），"
        "点「保存目录」立即生效，不用重启。",
        f"3. 也可以改程序目录 .env 里的 {STORAGE_DIR_ENV}（老办法，需要重启SuperDot）。",
    ]
    diagnosis = _storage_diagnosis()
    if diagnosis:
        lines.append("诊断：" + diagnosis)
    if legacy_client_running():
        lines.append("另外检测到 WeChat.exe（微信 3.x）：本功能只支持微信 4.0（Weixin.exe）。")
    return "\n".join(lines)


def _first_message_db(storage: Path) -> Optional[Path]:
    dbs = _message_dbs(storage)
    return dbs[0] if dbs else None


def _message_dbs(storage: Path) -> list[Path]:
    message_dir = storage / "message"
    if not message_dir.is_dir():
        return []
    return sorted(
        (p for p in message_dir.iterdir() if p.is_file() and _MESSAGE_DB_RE.match(p.name)),
        key=lambda p: p.name,
    )


class _CommonCryptoAES:
    """Use macOS CommonCrypto for the same page operation as Windows CNG."""

    def __init__(self, key: bytes) -> None:
        self._key = key
        self._crypt = ctypes.CDLL("/usr/lib/libSystem.B.dylib").CCCrypt
        self._crypt.argtypes = (
            ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32,
            ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p,
            ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t,
            ctypes.POINTER(ctypes.c_size_t),
        )
        self._crypt.restype = ctypes.c_int

    def decrypt(self, page: bytes) -> bytes:
        if len(page) != PAGE_SIZE:
            raise ValueError("AES input must be one full page")
        kCCDecrypt, kCCAlgorithmAES, kCCOptionECBMode = 1, 0, 2
        output = ctypes.create_string_buffer(PAGE_SIZE)
        moved = ctypes.c_size_t()
        status = self._crypt(
            kCCDecrypt, kCCAlgorithmAES, kCCOptionECBMode,
            self._key, len(self._key), None,
            page, len(page), output, len(output), ctypes.byref(moved),
        )
        if status != 0 or moved.value != len(page):
            raise OSError(f"CommonCrypto could not decrypt the page (status {status})")
        return output.raw

    def close(self) -> None:
        self._key = b""


def _page_cipher(key: bytes) -> _BCryptAES | _CommonCryptoAES:
    if reader_platform() == "macos":
        return _CommonCryptoAES(key)
    return _BCryptAES(key)


def _cbc_decrypt_page(engine: Any, ciphertext: bytes, iv: bytes) -> bytes:
    """CBC 解密一个页内的密文区。

    ``_BCryptAES`` 只接受整 4096 字节 ECB 调用，所以先 0 填充到 4096 再裁回；
    ECB 逐块独立，尾部填充不影响前段。CBC 的 XOR 用大整数一次算完（比逐块快）。
    """
    if not ciphertext or len(ciphertext) % 16 or len(iv) != 16:
        raise ValueError("CBC 输入必须 16 字节对齐且 IV 为 16 字节")
    if len(ciphertext) > PAGE_SIZE:
        raise ValueError("单页密文不得超过 4096 字节")
    padded = ciphertext + bytes(PAGE_SIZE - len(ciphertext))
    decrypted = engine.decrypt(padded)[: len(ciphertext)]
    shifted = iv + ciphertext[:-16]
    return (
        int.from_bytes(decrypted, "big") ^ int.from_bytes(shifted, "big")
    ).to_bytes(len(ciphertext), "big")


def decrypt_page(engine: Any, page: bytes, page_no: int) -> bytes:
    """解密一个 4096 字节页（reserve=80）。page 1 前 16 字节是盐，保持明文。"""
    if len(page) != PAGE_SIZE:
        raise ValueError("页长度必须为 4096")
    iv = page[PAGE_SIZE - RESERVE_SIZE:PAGE_SIZE - RESERVE_SIZE + 16]
    if page_no == 1:
        body = _cbc_decrypt_page(engine, page[16:PAGE_SIZE - RESERVE_SIZE], iv)
        return SQLITE_HEADER + body + bytes(RESERVE_SIZE)
    body = _cbc_decrypt_page(engine, page[:PAGE_SIZE - RESERVE_SIZE], iv)
    return body + bytes(RESERVE_SIZE)


def _wal_frames(data: bytes) -> list[tuple[int, int, bytes]]:
    """解析 WAL 中当前 salt 的已提交帧：[(page_no, db_size, 4096 字节页), ...]。"""
    if len(data) < WAL_HEADER_SIZE:
        return []
    magic, _version, _page_size, _checkpoint, salt1, salt2 = struct.unpack(">6I", data[:24])
    if magic not in WAL_MAGIC:
        return []
    frames: list[tuple[int, int, bytes]] = []
    offset = WAL_HEADER_SIZE
    while offset + WAL_FRAME_SIZE <= len(data):
        page_no, db_size, fsalt1, fsalt2 = struct.unpack(">4I", data[offset:offset + 16])
        if (fsalt1, fsalt2) != (salt1, salt2):
            break
        frames.append((page_no, db_size, data[offset + 24:offset + WAL_FRAME_SIZE]))
        offset += WAL_FRAME_SIZE
    return frames


def _database_snapshot(db_file: Path, wal_file: Path) -> tuple[bytes, bytes]:
    def signature(path):
        try:
            stat = path.stat()
        except FileNotFoundError:
            return None
        return stat.st_ino, stat.st_size, stat.st_mtime_ns

    for attempt in range(3):
        main_before, wal_before = signature(db_file), signature(wal_file)
        try:
            raw = _read_shared(db_file)
            wal_data = _read_shared(wal_file) if wal_before else b""
        except FileNotFoundError:
            pass
        else:
            if (main_before, wal_before) == (signature(db_file), signature(wal_file)):
                return raw, wal_data
        if attempt < 2:
            time.sleep(0.03)
    raise OSError("微信数据库在复制期间发生变化，下轮重新读取")


def decrypt_database(
    db_path: Any, wal_path: Any = None, key: bytes = None,
    progress: Optional[Callable[[str], None]] = None,
) -> bytes:
    """解密整库为明的 SQLite 字节串（含 WAL 增量），供只读打开。

    ponytail: 整库解密到内存（真机 message_0.db 约 56MB），未按需只解页；
    若日后成为瓶颈，可先只解 sqlite 主表页 / 增量多页。
    """
    if key is None:
        raise ValueError("必须提供密钥")
    db_file = Path(db_path)
    wal_file = Path(wal_path) if wal_path else Path(str(db_file) + "-wal")
    raw, wal_data = _database_snapshot(db_file, wal_file)
    engine = _page_cipher(key)
    try:
        pages: dict[int, bytes] = {}
        total = len(raw) // PAGE_SIZE
        for index in range(total):
            if progress and (index == 0 or (index + 1) % 512 == 0):
                progress(f"解密 {db_file.name}：{index + 1}/{total} 页")
            page_no = index + 1
            pages[page_no] = decrypt_page(engine, raw[index * PAGE_SIZE:(index + 1) * PAGE_SIZE], page_no)
        db_size = total
        frames = _wal_frames(wal_data)
        last_commit = max((index + 1 for index, frame in enumerate(frames) if frame[1]), default=0)
        for page_no, size, page in frames[:last_commit]:
            pages[page_no] = decrypt_page(engine, page, page_no)
            if size:
                db_size = size
        output = bytearray()
        for page_no in range(1, db_size + 1):
            output += pages.get(page_no, bytes(PAGE_SIZE))
        return bytes(output)
    finally:
        engine.close()


# --------------------------------------------------------------------------
# 密钥发现（带进程内缓存，避免 group_names + reader 重复扫 186~239 秒）
# --------------------------------------------------------------------------
_KEY_CACHE: dict[tuple[str, str], bytes] = {}
_KEY_CACHE_LOCK = threading.Lock()


def _target_db(storage: Path, target_db: Any = None) -> Optional[Path]:
    if target_db is None:
        return _first_message_db(storage)
    path = Path(target_db)
    return path if path.is_absolute() else storage / path


def _page_key_valid(page: bytes, key: bytes) -> bool:
    """用这把钥匙核对页 1：HMAC 对得上才算对。

    页 1 的文件头本来就是明文，decrypt_page 会原样放回去，所以「以 SQLite 头开头」换哪把钥匙
    都满足，真正挡住错钥匙的是后面的 HMAC 复核；解密这一步只是顺带确认这把钥匙建得出解密器。
    """
    if len(page) < PAGE_SIZE or len(key) != 32:
        return False
    try:
        engine = _page_cipher(key)
        try:
            if not decrypt_page(engine, page[:PAGE_SIZE], 1).startswith(SQLITE_HEADER):
                return False
        finally:
            engine.close()
    except Exception:
        return False
    return _check_page_key(page, key)


def _key_cache_id(storage: Path, target_db: Any = None) -> tuple[str, str]:
    target = _target_db(storage, target_db)
    if target is None:
        return (str(storage), "")
    try:
        relative = str(target.relative_to(storage))
    except ValueError:
        relative = str(target)
    return (str(storage), relative)


class WechatScanError(RuntimeError):
    """扫描失败，并且知道属于哪一类：调用方据此给下一步动作，而不是让用户干等。"""

    def __init__(self, message: str, category: str = "other") -> None:
        super().__init__(message)
        self.category = category


# 「文件被别的进程占着」的几种 errno：EACCES(13)、WinError 32、个别环境的 EIO(5)。
_SHARING_ERRORNOS = (5, 13, 32)
STORAGE_BUSY_MESSAGE = (
    "微信数据库可能被占用，请稍等几秒，或退出微信后重新检测。"
)


def _is_sharing_error(error: BaseException) -> bool:
    """这个异常是「文件被占用/没权限」，不是密钥不对、也不是库结构不认识。"""
    if isinstance(error, PermissionError):
        return True
    if isinstance(error, OSError):
        if getattr(error, "winerror", None) == 32:
            return True
        return getattr(error, "errno", None) in _SHARING_ERRORNOS
    return False


def _storage_busy_reason(db_path: Optional[Path]) -> str:
    """探一下目标库能不能读；被占用时返回原因，能读就返回空串。"""
    if db_path is None or not db_path.exists():
        return ""
    try:
        _read_shared(db_path)[:PAGE_SIZE]
    except OSError as error:
        if _is_sharing_error(error):
            return str(error) or error.__class__.__name__
    return ""


def _cache_key(storage: Path, key: bytes, target_db: Any = None) -> None:
    with _KEY_CACHE_LOCK:
        _KEY_CACHE[_key_cache_id(storage, target_db)] = key


def _target_page(storage: Path, target_db: Any = None) -> Optional[bytes]:
    """目标库的第一页（开头是盐，结尾是 HMAC）；库不存在或读不到返回 None。"""
    db_path = _target_db(storage, target_db)
    if db_path is None or not db_path.exists():
        # 目标库都不存在：不是「密钥解不开」，别把手填 key 说成错的（issue 自查发现）。
        return None
    try:
        if reader_platform() == "macos":
            with db_path.open("rb") as handle:
                page = handle.read(PAGE_SIZE)
        else:
            page = _read_shared(db_path)[:PAGE_SIZE]
    except OSError:
        return None
    return page if len(page) == PAGE_SIZE else None


def _key_still_valid(storage: Path, key: bytes, target_db: Any = None) -> bool:
    """这把密钥是不是目标库的 raw key（不经派生直接能解开）。"""
    page = _target_page(storage, target_db)
    return page is not None and _page_key_valid(page, key)


def _match_configured_key(storage: Path, candidate: bytes, target_db: Any) -> Optional[bytes]:
    """这把账号密钥能不能打开目标库；能就返回「对目标库有效的那一把」，否则 None。

    微信 4.x 在 Windows 上直接拿 raw key 当库密钥；macOS 的 WCDB 用账号级密钥，
    每个库文件各带一份盐再派生。所以按 raw → PBKDF2-SHA512 → PBKDF2-SHA1 各试一次：
    raw 命中就原样返回（它对同账号的其它库也有效），否则返回只对这一个文件有效的派生密钥。
    """
    candidate = bytes(candidate)
    if _key_still_valid(storage, candidate, target_db):
        return candidate
    page = _target_page(storage, target_db)
    if page is None or len(candidate) != 32:
        return None
    for derived in _derive_keys(candidate, page[:16])[1:]:
        if _page_key_valid(page, derived):
            return derived
    return None


# --------------------------------------------------------------------------
# 密钥保存：连接时取到的账号密钥存进 data 目录，重启后不用再授权
# --------------------------------------------------------------------------
KEY_STORE_NAME = "wechat_key.json"
_KEY_STORE_DIR: Optional[Path] = None


def set_key_store(data_dir: Any) -> None:
    """自动取到的微信密钥存到这个目录（服务启动时按 ``settings.data_dir`` 调一次）。"""
    global _KEY_STORE_DIR
    _KEY_STORE_DIR = Path(data_dir) if data_dir else None


def _key_store_path() -> Optional[Path]:
    return _KEY_STORE_DIR / KEY_STORE_NAME if _KEY_STORE_DIR is not None else None


def _read_key_store() -> dict[str, Any]:
    path = _key_store_path()
    if path is None:
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def saved_key() -> Optional[bytes]:
    """上次连接时保存的账号密钥；没设过目录、没存过或文件读不懂都返回 None。"""
    try:
        return parse_manual_key(_read_key_store().get("key"))
    except (ValueError, AttributeError):
        return None


def clear_saved_key() -> None:
    path = _key_store_path()
    if path is not None:
        with contextlib.suppress(OSError):
            path.unlink(missing_ok=True)


def _write_key_store(data: dict[str, Any]) -> None:
    """整本写回密钥文件：先写临时文件再原子替换，权限只留本机当前用户。"""
    path = _key_store_path()
    if path is None:
        return
    try:
        _KEY_STORE_DIR.mkdir(parents=True, exist_ok=True)
        descriptor, temporary = tempfile.mkstemp(prefix="wechat_key-", dir=str(_KEY_STORE_DIR))
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(json.dumps(data))
            os.replace(temporary, path)
        except BaseException:
            with contextlib.suppress(OSError):
                os.unlink(temporary)
            raise
    except OSError:
        # 存不下不算失败：这次照样能用，只是下次连接要重新授权一次。
        LOGGER.warning("微信密钥没能保存，下次连接还要重新授权", exc_info=True)


def _save_found_key(key: bytes, storage: Path) -> None:
    """取到的账号密钥写进 data 目录；已有的库级密钥条目保留。"""
    if len(key) != 32:
        return
    data = _read_key_store()
    data.update({
        "key": bytes(key).hex(),
        "storage": str(storage),
        "saved_at": time.strftime("%Y-%m-%d %H:%M:%S"),
    })
    _write_key_store(data)


def saved_target_key(storage: Path, target_db: Any) -> Optional[bytes]:
    """指定库自己保存过的库级密钥（微信 4.2 起各库密钥互相独立）；没有返回 None。"""
    relative = _key_cache_id(storage, target_db)[1]
    if not relative:
        return None
    db_keys = _read_key_store().get("db_keys")
    if not isinstance(db_keys, dict):
        return None
    try:
        return parse_manual_key(db_keys.get(relative))
    except (ValueError, AttributeError):
        return None


def _save_db_key(storage: Path, key: bytes, target_db: Any) -> None:
    """库级密钥存进密钥文件的 ``db_keys``，不碰账号密钥那一格。"""
    relative = _key_cache_id(storage, target_db)[1]
    if not relative or len(key) != 32:
        return
    data = _read_key_store()
    db_keys = data.get("db_keys")
    if not isinstance(db_keys, dict):
        db_keys = {}
        data["db_keys"] = db_keys
    db_keys[relative] = bytes(key).hex()
    data.setdefault("storage", str(storage))
    data["saved_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    _write_key_store(data)


def _persist_found_key(storage: Path, found: bytes, target_db: Any) -> None:
    """扫到的密钥落盘：能解开消息库的当账号密钥存；只能解开目标库的存到 ``db_keys``。

    微信 4.2 起各库密钥互相独立：联系人库的密钥要是顶掉消息库的账号密钥，
    下次启动消息就读不了，两把密钥轮流覆盖、每次都得重扫。
    """
    if _match_configured_key(storage, found, None) is not None:
        _save_found_key(found, storage)
    else:
        _save_db_key(storage, found, target_db)


# --------------------------------------------------------------------------
# 自动取密钥：扫运行中的微信进程内存（算法同 notice-hub 上游，macOS 走 mach 接口）
# --------------------------------------------------------------------------
NEEDS_ADMIN_MESSAGE_WINDOWS = "读取微信进程内存被拒绝：请以管理员身份重新运行 SuperDot，再点「检测本机微信」"
PROTECTED_MESSAGE = (
    "这台 Mac 开着系统完整性保护（SIP），微信进程不允许被读取，管理员权限也不行，"
    "所以没法自动取到密钥。展开「本机连接设置」手填密钥，或在 Windows 电脑上连接（那边点一下就能读取）。"
)
# 罕见的系统版本上开着 SIP 管理员也能读：想试一次授权就设这个环境变量（默认不弹，免得白输密码）。
TRY_ADMIN_ENV = "NOTICEHUB_WECHAT_TRY_ADMIN"


def auto_key_possible() -> bool:
    """这台机器能不能不靠手填密钥就读到微信库；页面的「检测本机微信」据此决定亮不亮。

    Windows 直接扫进程。macOS 要一次管理员授权，而且只在关着系统完整性保护时管用；
    查不出 SIP 状态时按「可能行」算，让人点了再看真实原因。
    """
    platform = reader_platform()
    if platform == "windows":
        return True
    if platform != "macos":
        return False
    if os.environ.get(TRY_ADMIN_ENV):
        return True
    return macos_memory.system_protection_enabled() is not True


def _find_key(
    storage: Path, logger: Any = None, target_db: Any = None,
    progress: Optional[Callable[[str], None]] = None, elevate: bool = True,
) -> Optional[bytes]:
    """从运行中的微信进程里读出账号密钥：Windows 扫 Weixin.exe，macOS 扫微信主进程。

    返回账号级密钥，也就是能通过 ``_match_configured_key`` 的那一把；各个库文件再按它派生。
    默认账号目录对不上时，会拿本机其它账号目录的库再验一遍——验得过的才是当前登录的账号。
    ``elevate=False``（后台读取器用）时 macOS 不弹管理员授权框，权限不够直接报 ``needs_admin``。
    """
    log = _logger(logger)
    platform = reader_platform()
    if platform not in READER_PLATFORMS:
        log.warning("微信本地库读取仅支持 Windows 和 macOS")
        return None
    target = _target_db(storage, target_db)
    page = _target_page(storage, target_db)
    if target is None:
        log.error("未找到 message/message_*.db（storage=%s）", storage)
        return None
    if page is None:
        log.error("读不到 %s 的第一页", target)
        return None
    validator = lambda candidate: _match_configured_key(storage, candidate, target) is not None  # noqa: E731 - 只需一个闭包
    started = time.monotonic()
    candidates: set[bytes] = set()

    def accept(key: bytes) -> bytes:
        log.info("扫描过程中已命中 %s 的密钥，提前结束（用时 %.1f 秒）", target.name, time.monotonic() - started)
        _record_key_failure("", "")
        return bytes(key)

    if platform == "windows":
        try:
            pids = find_pids()
        except Exception as exc:
            message = str(exc) or "没找到运行中的微信：微信 4.x 可能没启动或没登录"
            _record_key_failure(message, "not_logged_in")
            raise WechatScanError(message, "not_logged_in") from exc
        unreadable: list[int] = []
        log.info("开始扫描 Weixin.exe 内存寻找 %s 的密钥（PID=%s）", target.name, pids)
        for pid in pids:
            try:
                candidates |= scan_process(pid, log, validator=validator, on_denied=unreadable.append)
            except _KeyFound as hit:
                return accept(hit.key)
        if pids and len(unreadable) == len(pids):
            # 一个进程都打不开：这是权限问题，不是「内存里没有」，别让用户白等。
            _record_key_failure(NEEDS_ADMIN_MESSAGE_WINDOWS, "needs_admin")
            raise WechatScanError(NEEDS_ADMIN_MESSAGE_WINDOWS, "needs_admin")
    else:
        pids = macos_memory.find_wechat_pids()
        if not pids:
            log.warning("未找到微信进程")
            message = "没找到运行中的微信：微信 4.x 可能没启动或没登录"
            _record_key_failure(message, "not_logged_in")
            raise WechatScanError(message, "not_logged_in")
        log.info("开始扫描微信进程内存寻找 %s 的密钥（PID=%s）", target.name, pids)
        denied = ""
        for index, pid in enumerate(pids, 1):
            try:
                if progress is None:
                    candidates |= macos_memory.scan_process(pid, log, validator=validator)
                else:
                    def report_progress(byte_count: int, process_index: int = index) -> None:
                        progress(f"扫描微信进程内存 {process_index}/{len(pids)}，已读 {byte_count // (1024 * 1024)} MB")
                    candidates |= macos_memory.scan_process(pid, log, report_progress, validator=validator)
            except (macos_memory.KeyFound, _KeyFound) as hit:
                return accept(hit.key)
            except macos_memory.MemoryAccessDenied as exc:
                # task_for_pid 被系统拒了。先记下来，全部 PID 都拒了再走管理员授权。
                denied = str(exc) or macos_memory.ELEVATION_MESSAGE
                log.warning("扫描 PID %s 内存需要管理员授权：%s", pid, exc)
            except Exception as exc:  # noqa: BLE001 - 单个 PID 失败不影响其它
                log.warning("扫描 PID %s 内存失败：%s", pid, exc)
        if denied and not candidates:
            if not elevate:
                message = "%s。点「检测本机微信」并输入管理员密码后才能读取" % macos_memory.ELEVATION_MESSAGE
                _record_key_failure(message, "needs_admin")
                raise WechatScanError(message, "needs_admin")
            if not auto_key_possible():
                # 开着 SIP 的 Mac 上管理员也读不了微信进程（实机验证过）：别让人白输一次密码。
                _record_key_failure(PROTECTED_MESSAGE, "protected_process")
                raise WechatScanError(PROTECTED_MESSAGE, "protected_process")
            try:
                candidates |= macos_memory.scan_process_elevated(pids, log, progress, validator=validator)
            except (macos_memory.KeyFound, _KeyFound) as hit:
                return accept(hit.key)
            except macos_memory.MemoryStillDenied as exc:
                _record_key_failure(str(exc), "protected_process")
                raise WechatScanError(str(exc), "protected_process") from exc
            except macos_memory.MemoryAccessDenied as exc:
                # 这里不能再加前缀：exc 已经把「要一次管理员授权」和具体原因写全了。
                message = str(exc) or macos_memory.ELEVATION_MESSAGE
                if "管理员授权" not in message:
                    message = "%s：%s" % (macos_memory.ELEVATION_MESSAGE, message)
                _record_key_failure(message, "needs_admin")
                raise WechatScanError(message, "needs_admin") from exc
            except Exception as exc:  # noqa: BLE001 - 管理员子进程出错也要带着原因回去
                message = "%s：管理员扫描没有完成（%s）" % (macos_memory.ELEVATION_MESSAGE, exc)
                _record_key_failure(message, "needs_admin")
                raise WechatScanError(message, "needs_admin") from exc
    log.info("内存扫描完成：%d 个候选，耗时 %.1f 秒", len(candidates), time.monotonic() - started)
    owners = [storage] + [other for other in account_storages() if other != storage]
    for candidate in sorted(candidates):
        for owner in owners:
            owner_target = target if owner == storage else _first_message_db(owner)
            if owner_target is not None and _match_configured_key(owner, candidate, owner_target) is not None:
                if owner != storage:
                    # 默认按「最近写库」选的账号不对：密钥在哪个账号目录上验得过，哪个才是当前登录的。
                    log.info("密钥属于另一个微信账号目录，改用：%s", owner)
                    _prefer_storage(owner)
                log.info("已找到可解开 %s 的密钥", owner_target.name)
                _record_key_failure("", "")
                return candidate
    log.warning("内存扫描未找到可解开 %s 的密钥", target.name)
    if not candidates:
        message = (
            "扫完微信进程内存没有找到任何候选密钥：微信可能刚启动、还没写库。"
            "别关微信，等 3–6 分钟再点「检测本机微信」"
        )
        _record_key_failure(message, "no_candidates")
        raise WechatScanError(message, "no_candidates")
    message = (
        "扫到 %d 个候选密钥，但都解不开 %s：当前微信版本可能改了密钥存放方式，"
        "或密钥属于别的账号" % (len(candidates), target.name)
    )
    _record_key_failure(message, "candidates_unmatched")
    raise WechatScanError(message, "candidates_unmatched")


def _require_readable_target(storage: Path, target_db: Any, *, manual: bool) -> Path:
    """目标库要在、要能读；否则按「目录没找到 / 库被占用」报出去，别算到密钥头上。"""
    db_path = _target_db(storage, target_db)
    if db_path is None or not db_path.exists():
        message = (
            "还没找到微信数据目录或目标数据库：先确认微信已登录、数据目录能探测到"
            "（可用 NOTICEHUB_WECHAT_DIR 手动指定）"
        )
        message += "，目录就位后手填密钥才会生效" if manual else "；也可以在设置里填写授权密钥"
        _record_key_failure(message, "no_database")
        raise WechatScanError(message, "no_database")
    if _storage_busy_reason(db_path):
        # 库被微信自己占着时读不到首页，看起来像「密钥不对」，其实用户什么都不用改。
        _record_key_failure(STORAGE_BUSY_MESSAGE, "storage_busy")
        raise WechatScanError(STORAGE_BUSY_MESSAGE, "storage_busy")
    return db_path


def _resolve_keys(
    storage: Path, key: Any, logger: Any, target_db: Any,
    progress: Optional[Callable[[str], None]], elevate: bool,
) -> tuple[Optional[bytes], Optional[bytes]]:
    """(账号级密钥, 能直接解开目标库的密钥)；解不开时两个都是 None。

    顺序：显式 ``key`` → 手填密钥（.env）→ 上次连接保存的 → 扫运行中的微信进程内存。
    显式 key 和手填密钥解不开时直接报错、不悄悄换一把：用户要立刻知道自己填错了。
    上次自动保存的那把解不开（重新登录过）就重新扫，扫到后覆盖保存。
    """
    log = _logger(logger)
    if key:
        candidate = bytes(key)
        usable = _match_configured_key(storage, candidate, target_db)
        if usable is not None:
            _record_key_failure("", "")
            return candidate, usable
        db_path = _target_db(storage, target_db)
        if db_path is not None and _storage_busy_reason(db_path):
            _record_key_failure(STORAGE_BUSY_MESSAGE, "storage_busy")
        else:
            _record_key_failure("当前授权密钥无法读取微信数据库。", "bad_manual_key")
        return None, None
    manual = manual_key()
    if manual is not None:
        usable = _match_configured_key(storage, manual, target_db)
        if usable is not None:
            _record_key_failure("", "")
            _cache_key(storage, manual, target_db)
            log.info("使用已配置的微信解密密钥")
            return manual, usable
        _require_readable_target(storage, target_db, manual=True)
        message = "NOTICEHUB_WECHAT_KEY 填的密钥解不开当前微信数据库：确认它是这台机器上当前登录账号的 32 字节 raw key"
        _record_key_failure(message, "bad_manual_key")
        raise ValueError(message)
    stored = saved_key()
    if stored is not None:
        usable = _match_configured_key(storage, stored, target_db)
        if usable is not None:
            _record_key_failure("", "")
            log.info("使用上次连接时保存的微信密钥")
            return stored, usable
        log.warning("上次保存的微信密钥已解不开当前数据库（可能重新登录过），重新获取")
    if target_db is not None:
        # 微信 4.2 起各库密钥独立：账号密钥解不开联系人库是常态，先试这个库自己存过的那把。
        stored_target = saved_target_key(storage, target_db)
        if stored_target is not None and stored_target != stored:
            usable = _match_configured_key(storage, stored_target, target_db)
            if usable is not None:
                _record_key_failure("", "")
                log.info("使用上次连接时保存的库级微信密钥")
                return stored_target, usable
    target = _require_readable_target(storage, target_db, manual=False)
    cache_id = _key_cache_id(storage, target_db)
    with _KEY_CACHE_LOCK:
        cached = _KEY_CACHE.get(cache_id)
    if cached is not None:
        usable = _match_configured_key(storage, cached, target_db)
        if usable is not None:
            return cached, usable
    found = _find_key(storage, log, target, progress, elevate=elevate)
    if found is None:
        failure = last_key_failure()
        message = "%s；也可以在设置里填写授权密钥" % (
            failure.get("message") or "没能自动读到微信密钥"
        ).rstrip("。")
        category = failure.get("category") or "missing_key"
        _record_key_failure(message, category)
        raise WechatScanError(message, category)
    usable = _match_configured_key(storage, found, target_db)
    _cache_key(storage, found, target_db)
    _persist_found_key(storage, found, target_db)
    return found, usable


def resolve_account_key(
    storage: Path, key: Any = None, logger: Any = None, target_db: Any = None,
    progress: Optional[Callable[[str], None]] = None, elevate: bool = True,
) -> Optional[bytes]:
    """返回账号级密钥：同一个账号的各个库文件都能按它派生出自己的密钥。

    读取器要把它留住逐个分片用；只解某一个文件时用 ``resolve_key``。
    ``elevate=False`` 表示不允许弹管理员授权框（后台线程用）。
    """
    return _resolve_keys(storage, key, logger, target_db, progress, elevate)[0]


def resolve_key(
    storage: Path, key: Any = None, logger: Any = None, target_db: Any = None,
    progress: Optional[Callable[[str], None]] = None, elevate: bool = True,
) -> Optional[bytes]:
    """返回能直接解开 ``target_db``（缺省指第一个消息库）的密钥；解不开返回 None。"""
    return _resolve_keys(storage, key, logger, target_db, progress, elevate)[1]


def verify_message_store(storage: Path, key: bytes) -> None:
    """Confirm that the configured key can open the first message database."""
    target = _first_message_db(storage)
    if target is None:
        raise WechatScanError("还没找到微信消息数据库。请打开并登录桌面微信后重试。", "no_database")
    if _match_configured_key(storage, key, target) is not None:
        return
    if _storage_busy_reason(target):
        raise WechatScanError(STORAGE_BUSY_MESSAGE, "storage_busy")
    raise WechatScanError("当前密钥无法解开消息数据库。请检查密钥后重新检测。", "bad_manual_key")


# --------------------------------------------------------------------------
# 解密后库的读取
# --------------------------------------------------------------------------
@contextlib.contextmanager
def _temp_db(db_bytes: bytes):
    with contextlib.closing(sqlite3.connect(":memory:")) as connection:
        # The snapshot already includes committed WAL pages. Open it as a standalone DB.
        snapshot = bytearray(db_bytes)
        if snapshot[:16] == b"SQLite format 3\0":
            snapshot[18:20] = b"\x01\x01"
        connection.deserialize(snapshot)
        connection.execute("PRAGMA query_only = ON")
        connection.text_factory = bytes
        yield connection



def _as_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, (bytes, bytearray, memoryview)):
        blob = bytes(value)
        if blob[:4] == ZSTD_MAGIC:
            return ""
        try:
            return blob.decode("utf-8")
        except UnicodeDecodeError:
            return ""
    return str(value)


def parse_wechat_text(content: Any) -> str:
    """把 message_content 归一成文本；非文本（二进制/zstd 压缩帧/非法 UTF-8）返回 ""。"""
    text = _as_text(content)
    if "\x01" in text:  # WeChat 长文本填充
        text = text.split("\x01", 1)[0]
    return text.replace("\x00", "").strip()


def _md5_suffix(group_id: str) -> str:
    return hashlib.md5(group_id.encode("utf-8")).hexdigest()


def message_table_name(group_id: str) -> str:
    """群 id → 消息分片表名 ``Msg_<md5(group_id)>``。"""
    return "Msg_" + _md5_suffix(group_id)


def parse_contact_names(db_bytes: bytes, *, include_direct: bool = False) -> dict[str, str]:
    """读取群名和可选的本机联系人显示名。"""
    names: dict[str, str] = {}
    try:
        with _temp_db(db_bytes) as connection:
            sql = "SELECT username, nick_name FROM contact"
            if not include_direct:
                sql += " WHERE username LIKE '%@chatroom'"
            rows = connection.execute(sql).fetchall()
    except sqlite3.Error:
        return {}
    for username, nickname in rows:
        group_id = _as_text(username).strip()
        name = _as_text(nickname).strip()
        if group_id and name and (include_direct or group_id.endswith("@chatroom")):
            names[group_id] = name
    return names


def _name2id(connection: sqlite3.Connection) -> dict[int, str]:
    mapping: dict[int, str] = {}
    try:
        rows = connection.execute("SELECT rowid, user_name FROM Name2Id").fetchall()
    except sqlite3.Error:
        return mapping
    for rowid, user_name in rows:
        mapping[int(rowid)] = _as_text(user_name)
    return mapping


def message_store_conversations(storage: Path, key: bytes) -> dict[str, str]:
    """List IDs backed by a readable message table, without querying message rows."""
    conversations: dict[str, str] = {}
    for path in _message_dbs(storage):
        resolved = _match_configured_key(storage, key, path)
        if resolved is None:
            continue
        try:
            with _temp_db(decrypt_database(path, None, resolved)) as connection:
                tables = {_as_text(row[0]) for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'Msg_*'"
                )}
                for conversation_id in _name2id(connection).values():
                    if conversation_id and message_table_name(conversation_id) in tables:
                        conversations[conversation_id] = conversation_id
        except (OSError, ValueError, sqlite3.Error, RuntimeError):
            _logger(None).warning("无法从微信消息分片读取会话索引：%s", path.name)
    return conversations


def conversation_activity(storage: Path, key: bytes) -> dict[str, int]:
    """每个有消息表的会话的最近一条消息时间（epoch 秒）；读不到的分片跳过。

    按 rowid 倒序取第一行：rowid 是主键，再大的群也不用全表扫。
    同一个会话只落在一个分片里，但保险起见还是取最大值。
    """
    activity: dict[str, int] = {}
    for path in _message_dbs(storage):
        resolved = _match_configured_key(storage, key, path)
        if resolved is None:
            continue
        try:
            with _temp_db(decrypt_database(path, None, resolved)) as connection:
                tables = {_as_text(row[0]) for row in connection.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'Msg_*'"
                )}
                for conversation_id in _name2id(connection).values():
                    table = message_table_name(conversation_id) if conversation_id else ""
                    if not table or table not in tables:
                        continue
                    try:
                        row = connection.execute(
                            "SELECT create_time FROM %s ORDER BY rowid DESC LIMIT 1" % table
                        ).fetchone()
                    except sqlite3.Error:
                        continue
                    if row and row[0]:
                        activity[conversation_id] = max(activity.get(conversation_id, 0), int(row[0]))
        except (OSError, ValueError, sqlite3.Error, RuntimeError):
            _logger(None).warning("无法从微信消息分片读取会话活跃时间：%s", path.name)
    return activity


def read_messages_from_db(
    db_bytes: bytes,
    groups: Iterable[str],
    names: Optional[dict[str, str]] = None,
    since_ts: int = 0,
    since_rowids: Optional[Mapping[str, int]] = None,
    rowid_updates: Optional[dict[str, int]] = None,
    progress: Optional[Callable[[str], None]] = None,
) -> list[dict]:
    """从一个已解密的消息分片库字节里读出白名单群的文本消息。

    fail-closed：``groups`` 为空 → 空列表。
    """
    whitelist = {g for g in (groups or ()) if g}
    if not whitelist:
        return []
    names = names or {}
    targets = {message_table_name(g): g for g in whitelist}
    records: list[dict] = []
    with _temp_db(db_bytes) as connection:
        try:
            present = {_as_text(row[0]) for row in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table'")}
        except sqlite3.Error:
            return []
        senders = _name2id(connection)
        for table, group_id in targets.items():
            if table not in present:
                continue
            cursor = int((since_rowids or {}).get(group_id) or 0)
            try:
                if cursor:
                    rows = connection.execute(
                        "SELECT rowid, local_id, local_type, real_sender_id, create_time, message_content "
                        "FROM %s WHERE rowid > ? ORDER BY rowid" % table,
                        (cursor,),
                    ).fetchall()
                else:
                    rows = connection.execute(
                        "SELECT rowid, local_id, local_type, real_sender_id, create_time, message_content "
                        "FROM %s ORDER BY rowid" % table
                    ).fetchall()
                has_rowid = True
            except sqlite3.Error:
                try:
                    rows = connection.execute(
                        "SELECT local_id, local_type, real_sender_id, create_time, message_content "
                        "FROM %s" % table
                    ).fetchall()
                except sqlite3.Error:
                    continue
                has_rowid = False
                cursor = 0
                if progress:
                    progress("无法按 rowid 增量定位，回退全量扫描")
                if rowid_updates is not None:
                    rowid_updates[group_id] = 0
            for row in rows:
                if has_rowid:
                    rowid, local_id, local_type, real_sender_id, create_time, content = row
                    if rowid_updates is not None:
                        rowid_updates[group_id] = max(rowid_updates.get(group_id, 0), int(rowid))
                else:
                    local_id, local_type, real_sender_id, create_time, content = row
                if int(local_type or 0) != MSG_TYPE_TEXT:
                    continue
                ts = int(create_time or 0)
                if has_rowid and not cursor and since_ts and ts < int(since_ts):
                    continue
                text = parse_wechat_text(content)
                if not text:
                    continue
                sender = senders.get(int(real_sender_id)) if real_sender_id is not None else None
                records.append({
                    "msg_id": f"wechat:{group_id}:{local_id}",
                    "source": "wechat",
                    "event": "GROUP_MESSAGE_CREATE" if group_id.endswith("@chatroom") else "C2C_MESSAGE_CREATE",
                    "group_id": group_id,
                    "group_name": names.get(group_id),
                    "sender_id": sender or ("" if real_sender_id is None else str(real_sender_id)),
                    "ts": ts,
                    "content": text,
                })
    records.sort(key=lambda record: (record["ts"], record["msg_id"]))
    return records


def _resolve_names_key(storage: Path, key: Any, log: Any, contact: Path, *, allow_scan: bool) -> Optional[bytes]:
    """联系人库的可用密钥；拿不到返回 None（原因记在 last_key_failure / 日志里）。

    微信 4.2 起各库密钥互相独立，账号密钥解不开联系人库是常态、不是密钥填错，
    所以这里逐级兜底而不是报错：传入密钥 → 手填密钥 → 保存的账号密钥 →
    保存的库级密钥 → 进程内缓存 → 扫微信进程内存。
    ``allow_scan=False``（后台读取器）只试现成密钥，绝不在读消息的空档里扫内存。
    """
    candidates: list[bytes] = []
    if key:
        candidates.append(bytes(key))
    try:
        manual = manual_key()
    except ValueError:
        manual = None  # 手填格式错已在取消息密钥时报过，这里不再打断读名称
    if manual is not None:
        candidates.append(manual)
    stored = saved_key()
    if stored is not None:
        candidates.append(stored)
    saved_target = saved_target_key(storage, contact)
    if saved_target is not None:
        candidates.append(saved_target)
    with _KEY_CACHE_LOCK:
        cached = _KEY_CACHE.get(_key_cache_id(storage, contact))
    if cached is not None:
        candidates.append(cached)
    seen: set[bytes] = set()
    for candidate in candidates:
        if candidate in seen:
            continue
        seen.add(candidate)
        usable = _match_configured_key(storage, candidate, contact)
        if usable is not None:
            _cache_key(storage, candidate, contact)
            return usable
    if not allow_scan:
        return None
    try:
        found = _find_key(storage, log, contact)
    except WechatScanError as exc:
        log.warning("没能拿到联系人库密钥：%s", exc)
        return None
    if found is None:
        return None
    usable = _match_configured_key(storage, found, contact)
    _cache_key(storage, found, contact)
    _persist_found_key(storage, found, contact)
    return usable


def group_names(storage_dir: Any = None, key: Any = None, *, include_direct: bool = False, allow_scan: bool = True) -> dict[str, str]:
    """解密 contact/contact.db，返回 ``{群id: 真实群名}``（取 contact.nick_name）。

    失败（无库 / 无密钥 / 库损坏）一律返回 ``{}`` 并打日志，绝不抛到外面。
    微信 4.2 起联系人库有独立密钥：传入的账号密钥解不开时会按保存的库级密钥、
    进程内存逐级兜底；``allow_scan=False`` 时不扫内存（后台读取器走这条）。
    """
    log = _logger(None)
    storage = locate_storage(storage_dir)
    if storage is None:
        log.warning("未找到微信 db_storage 目录（storage_dir=%s）", storage_dir)
        return {}
    contact = storage / "contact" / "contact.db"
    if not contact.exists():
        log.warning("未找到 contact/contact.db（%s）", contact)
        return {}
    try:
        resolved = _resolve_names_key(storage, key, log, contact, allow_scan=allow_scan)
        if not resolved:
            log.warning("未取得密钥，无法读取 %s", contact.name)
            return {}
        return parse_contact_names(decrypt_database(contact, None, resolved), include_direct=include_direct)
    except Exception as exc:
        log.warning("读取微信会话失败（%s）：%s", contact.name, exc)
        return {}


def session_timestamps(storage_dir: Any = None, key: Any = None, *, allow_scan: bool = True) -> dict[str, int]:
    """session/session.db 的会话列表和每个会话的最后消息时间（epoch 秒）；失败返回 {}。

    这就是微信会话列表本身：联系人库里上万条陌生人在这里天然不存在。
    用户「不显示该聊天」的会话（is_hidden）一并排除。
    """
    log = _logger(None)
    storage = locate_storage(storage_dir)
    if storage is None:
        log.warning("未找到微信 db_storage 目录（storage_dir=%s）", storage_dir)
        return {}
    session_db = storage / "session" / "session.db"
    if not session_db.exists():
        log.warning("未找到 session/session.db（%s）", session_db)
        return {}
    try:
        resolved = _resolve_names_key(storage, key, log, session_db, allow_scan=allow_scan)
        if not resolved:
            log.warning("未取得密钥，无法读取 %s", session_db.name)
            return {}
        with _temp_db(decrypt_database(session_db, None, resolved)) as connection:
            rows = connection.execute(
                "SELECT username, last_timestamp, is_hidden FROM SessionTable"
            ).fetchall()
    except Exception as exc:  # 和 group_names 一样：读不到就空，绝不抛到外面
        log.warning("读取微信会话列表失败（%s）：%s", session_db.name, exc)
        return {}
    sessions: dict[str, int] = {}
    for username, last_ts, is_hidden in rows:
        conversation_id = _as_text(username).strip()
        if conversation_id and not int(is_hidden or 0):
            sessions[conversation_id] = int(last_ts or 0)
    return sessions


# 微信 4.2 实测：被用户折叠的群聊，contact.flag 带这个位（54 个全部对上）。
FOLDED_CONTACT_FLAG = 0x10000000


def folded_usernames(storage_dir: Any = None, key: Any = None, *, allow_scan: bool = True) -> set[str]:
    """contact.db 里被用户折叠的会话 ID 集合；读不到返回空集（等于都不折叠）。"""
    log = _logger(None)
    storage = locate_storage(storage_dir)
    if storage is None:
        return set()
    contact = storage / "contact" / "contact.db"
    if not contact.exists():
        return set()
    try:
        resolved = _resolve_names_key(storage, key, log, contact, allow_scan=allow_scan)
        if not resolved:
            return set()
        with _temp_db(decrypt_database(contact, None, resolved)) as connection:
            rows = connection.execute(
                "SELECT username FROM contact WHERE flag & %d" % FOLDED_CONTACT_FLAG
            ).fetchall()
    except Exception as exc:
        log.warning("读取微信折叠标记失败（%s）：%s", contact.name, exc)
        return set()
    return {_as_text(row[0]).strip() for row in rows if _as_text(row[0]).strip()}


def fetch_messages(
    storage_dir: Any = None,
    groups: Iterable[str] = None,
    key: Any = None,
    since_ts: int = 0,
    logger: Any = None,
    db_paths: Optional[Iterable[Path]] = None,
    since_rowids: Optional[Mapping[str, Mapping[str, int]]] = None,
    rowid_updates: Optional[dict[str, dict[str, int]]] = None,
    progress: Optional[Callable[[str], None]] = None,
    names: Optional[dict[str, str]] = None,
    failed_shards: Optional[list[str]] = None,
) -> list[dict]:
    """解密 message/message_*.db（含 WAL 增量）→ 白名单群的文本 record 列表。

    ``failed_shards``：取密钥失败或解密失败的分片名会被追加进来。调用方靠它把这些
    分片的签名留在原地，下一轮仍判为「有变化」再试——否则签名一推进，这些消息
    就永远读不到了。
    """
    log = _logger(logger)
    whitelist = {g for g in (groups or ()) if g}
    if not whitelist:
        return []
    storage = locate_storage(storage_dir)
    if storage is None:
        log.warning("未找到微信 db_storage 目录（storage_dir=%s）", storage_dir)
        return []
    records: list[dict] = []
    selected_paths = list(db_paths) if db_paths is not None else _message_dbs(storage)
    for index, db_path in enumerate(selected_paths, 1):
        if progress:
            progress(f"打开微信分片 {index}/{len(selected_paths)}：{db_path.name}")
        resolved = resolve_key(storage, key, log, target_db=db_path)
        if not resolved:
            if failed_shards is not None:
                failed_shards.append(db_path.name)
            continue
        db_names = names if names is not None else _safe_group_names(storage, resolved, log)
        try:
            blob = decrypt_database(db_path, None, resolved, progress=progress)
        except Exception as exc:
            log.warning("解密 %s 失败：%s", db_path.name, exc)
            if failed_shards is not None:
                failed_shards.append(db_path.name)
            continue
        cursor_by_db = (since_rowids or {}).get(db_path.name, {})
        updates_by_db = rowid_updates.setdefault(db_path.name, {}) if rowid_updates is not None else None
        records.extend(read_messages_from_db(
            blob, whitelist, db_names, since_ts, cursor_by_db, updates_by_db, progress
        ))
    records.sort(key=lambda record: (record["ts"], record["msg_id"]))
    return records


def _safe_group_names(storage: Path, key: bytes, logger: Any) -> dict[str, str]:
    try:
        # 后台读取器绝不扫内存：检测时拿到的库级密钥已在缓存/密钥文件里，直接试现成的。
        return group_names(storage, key=key, include_direct=True, allow_scan=False)
    except Exception as exc:  # group_names 自身已兜底，这里再保一层
        _logger(logger).warning("读取微信会话名失败：%s", exc)
        return {}


def _logger(logger: Any) -> Any:
    return logger if logger is not None else LOGGER


def _needs_admin_hint() -> str:
    if reader_platform() == "macos":
        return ("读取微信进程内存要一次管理员授权：点「检测本机微信」，在系统弹窗里输入本机管理员密码；"
                "不想授权就在本机连接设置里手填 32 字节 raw key。")
    return "读取微信进程内存被拒绝：以管理员身份重新运行 SuperDot，再点「检测本机微信」。"


SCAN_ERROR_HINTS = {
    "missing_key": "没能自动读到微信密钥：点「检测本机微信」再试一次；仍不行再展开「本机连接设置」手填 32 字节 raw key。",
    "bad_manual_key": "填的密钥解不开当前数据库：清空它改用自动读取，或换成当前登录账号的 32 字节 raw key。",
    "storage_busy": STORAGE_BUSY_MESSAGE,
    "no_database": "请确认微信已登录，或在本机连接设置中指定微信数据目录。",
    "not_logged_in": "没找到运行中的微信：请先登录微信桌面版，再点「检测本机微信」。",
    "no_candidates": "扫完微信进程内存没找到候选密钥：微信可能刚启动、还没写库。别关微信，等 3–6 分钟再点「检测本机微信」。",
    "candidates_unmatched": "扫到了候选密钥但都解不开当前数据库：当前微信版本可能未适配，或密钥属于别的账号。",
    "needs_admin": _needs_admin_hint(),
    "protected_process": "开着系统完整性保护的 Mac 读不了微信进程内存，自动取密钥走不通："
                         "手填 32 字节 raw key，或改用 Windows 电脑连接。",
    "version_unsupported": "当前微信数据库格式暂不支持：请升级微信到 4.x 后再试。",
    "other": "请重新读取会话；仍失败时在服务自检里查看日志原文。",
}


def clear_elevation_cooldown() -> None:
    """用户主动重试时清掉「上次取消授权」的冷却；非 macOS 上是空操作。"""
    with contextlib.suppress(Exception):
        macos_memory.clear_elevation_cooldown()


_ELEVATION_COMMAND_CACHE_KEY = "wechat_receiver.elevation_command"
_ELEVATION_COMMAND_TTL_SECONDS = 30.0


def _elevation_command_uncached(pid: Any = None) -> str:
    if reader_platform() != "macos":
        return ""
    try:
        pids = [int(pid)] if pid else macos_memory.find_wechat_pids()
    except Exception:  # noqa: BLE001 - 只是给提示文案找 PID，找不到就留占位符
        pids = []
    try:
        return macos_memory.sudo_command(pids)
    except Exception:  # noqa: BLE001
        LOGGER.warning("生成微信管理员扫描命令失败", exc_info=True)
        return ""


def elevation_command(pid: Any = None) -> str:
    """给用户自己跑的命令：管理员弹窗不灵时，在终端里跑这条一样能扫（仅 macOS）。

    状态接口每次刷新都会要这条命令，而找微信 PID 要起一次 ps：结果缓存 30 秒。
    """
    if pid:
        return _elevation_command_uncached(pid)
    return ttl_cache.get(
        _ELEVATION_COMMAND_CACHE_KEY, _ELEVATION_COMMAND_TTL_SECONDS,
        lambda: _elevation_command_uncached(), cache_empty=False,
    )


def scan_error_hint(category: Any) -> str:
    """几类扫描失败各给一句下一步动作，未知类别返回空串（调用方回退旧文案）。"""
    name = str(category or "")
    if name == "needs_admin":
        return _needs_admin_hint()
    return SCAN_ERROR_HINTS.get(name, "")


def classify_scan_error(exc: BaseException) -> str:
    """把扫描异常归到某一类。只看异常类型与已有报错文案，不重跑扫描。"""
    if isinstance(exc, WechatScanError):
        return exc.category
    if isinstance(exc, macos_memory.MemoryAccessDenied):
        return "needs_admin"
    if isinstance(exc, sqlite3.Error):
        return "version_unsupported"
    if _is_sharing_error(exc):
        # 文件被占用：绝不能归到 bad_manual_key，否则用户会去改一个本来没问题的密钥。
        return "storage_busy"
    text = str(exc) or exc.__class__.__name__
    if "被占用" in text:
        return "storage_busy"
    if "NOTICEHUB_WECHAT_KEY" in text or "QQ_DIGEST_WECHAT_KEY" in text:
        return "bad_manual_key"
    if "系统完整性保护" in text or "系统仍然拒绝" in text:
        return "protected_process"
    if "微信 3.x" in text or "只支持微信 4.0" in text or "数据库分片" in text:
        return "version_unsupported"
    if "管理员授权" in text or "管理员身份" in text:
        return "needs_admin"
    if "密钥" in text or "Weixin.exe" in text or "内存扫描" in text:
        return "no_candidates"
    if "未找到微信" in text or "登录" in text:
        return "not_logged_in"
    return "other"


# --------------------------------------------------------------------------
# 后台读取器（与 DingTalkLocalReader 同形：is_alive / start / stop）
# --------------------------------------------------------------------------
class WeChatLocalReader:
    """按 ``interval_seconds`` 轮询微信本地库，把新消息交给 ``on_message``。"""

    def __init__(
        self,
        groups: Iterable[str],
        interval_seconds: int = 60,
        on_message: Any = None,
        storage_dir: Any = None,
        logger: Any = None,
        status: Optional[dict[str, Any]] = None,
    ) -> None:
        self.groups = {g for g in (groups or ()) if g}
        self.interval_seconds = max(5, int(interval_seconds or 60))
        self.on_message = on_message
        self.storage_dir = str(storage_dir) if storage_dir else None
        self.logger = _logger(logger)
        self.status = status if status is not None else {}
        self._stop = threading.Event()
        self._thread: Optional[threading.Thread] = None
        self._scan_thread: Optional[threading.Thread] = None
        self._scan_lock = threading.Lock()
        self._status_lock = threading.Lock()
        self._closing = False
        self._key: Optional[bytes] = None
        self._since = int(time.time())
        self._scan_baseline: Optional[int] = None
        self._signatures: dict[str, tuple[int, int, int, int, int, int]] = {}
        self._rowids: dict[str, dict[str, int]] = {}
        enabled = bool(self.groups)
        defaults = {
            "scan_state": "idle" if enabled else "disabled",
            "scan_stage": "等待扫描" if enabled else "未启用",
            "scan_started_monotonic": 0.0,
            "scan_started_at": "",
            "last_read_at": "",
            "last_read_seconds": 0.0,
            "last_error": "",
            "error_category": "",
        }
        for name, value in defaults.items():
            self.status.setdefault(name, value)
        if self.status.get("scan_state") != "running":
            self.status["scan_state"] = defaults["scan_state"]
            self.status["scan_stage"] = defaults["scan_stage"]

    def _set_scan_stage(self, stage: str) -> None:
        with self._status_lock:
            if not self._closing and self.status.get("scan_state") == "running":
                self.status["scan_stage"] = stage

    def _finish_scan(self, error: str = "", error_category: str = "") -> None:
        with self._status_lock:
            if self._closing:
                return
            started = float(self.status.get("scan_started_monotonic") or 0.0)
            stage = self.status.get("scan_stage")
            self.status.update({
                "scan_state": "error" if error else "idle",
                "scan_stage": f"失败：{error}" if error else (stage if stage == "数据库未变化，跳过" else "完成"),
                "scan_started_monotonic": 0.0,
                "scan_started_at": "",
                "last_read_at": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime()),
                "last_read_seconds": max(0.0, time.monotonic() - started) if started else 0.0,
                "last_error": error,
                "error_category": (error_category or "other") if error else "",
            })

    def _run_scan_worker(self) -> None:
        error = ""
        error_category = ""
        try:
            self.scan_once()
        except Exception as exc:
            error = str(exc) or exc.__class__.__name__
            error_category = classify_scan_error(exc)
            self.logger.exception("微信本地库读取异常：%s", exc)
        finally:
            self._finish_scan(error, error_category)
            self._scan_lock.release()

    @property
    def is_alive(self) -> bool:
        return bool(self._thread and self._thread.is_alive())

    def start_scan(self) -> bool:
        if self._stop.is_set() or not self.is_alive or not self.groups:
            return False
        if not self._scan_lock.acquire(blocking=False):
            return False
        with self._status_lock:
            self.status.update({
                "scan_state": "running",
                "scan_stage": "查找微信本地数据库",
                "scan_started_monotonic": time.monotonic(),
                "scan_started_at": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime()),
                "last_error": "",
                "error_category": "",
            })
        worker = threading.Thread(target=self._run_scan_worker, name="wechat-scan", daemon=True)
        self._scan_thread = worker
        try:
            worker.start()
        except Exception:
            self._finish_scan("无法启动扫描线程")
            self._scan_lock.release()
            raise
        return True

    def start(self) -> bool:
        if reader_platform() not in READER_PLATFORMS:
            self.logger.warning("微信本地库读取仅支持 Windows 和 macOS，未启动")
            return False
        if self.is_alive:
            return True
        self._stop.clear()
        self._closing = False
        self._thread = threading.Thread(target=self._run, name="wechat-local-reader", daemon=True)
        self._thread.start()
        return True

    def stop(self, timeout: float = 5) -> None:
        self._stop.set()
        self._closing = True
        with self._status_lock:
            self.status.update({
                "scan_state": "idle" if self.groups else "disabled",
                "scan_stage": "等待扫描" if self.groups else "未启用",
                "scan_started_at": "",
                "scan_started_monotonic": 0.0,
            })
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout)
        scan = self._scan_thread
        if scan is not None and scan.is_alive():
            scan.join(timeout)
        self._thread = None

    def _run(self) -> None:
        while not self._stop.is_set():
            self.start_scan()
            self._stop.wait(self.interval_seconds)

    def _file_signatures(self, storage: Path) -> dict[str, tuple[int, ...]]:
        signatures = {}
        for path in _message_dbs(storage):
            try:
                db_stat = path.stat()
            except OSError:
                continue
            sidecars = []
            for suffix in ("-wal", "-shm"):
                try:
                    sidecar_stat = Path(str(path) + suffix).stat()
                except OSError:
                    sidecar_stat = None
                sidecars.extend((
                    sidecar_stat.st_mtime_ns if sidecar_stat else 0,
                    sidecar_stat.st_size if sidecar_stat else 0,
                    getattr(sidecar_stat, "st_ino", 0) if sidecar_stat else 0,
                ))
            signatures[path.name] = (
                db_stat.st_mtime_ns, db_stat.st_size, getattr(db_stat, "st_ino", 0),
                *sidecars,
            )
        return signatures

    def scan_once(self) -> int:
        storage = locate_storage(self.storage_dir)
        if storage is None:
            detail = "" if self.storage_dir else "\n" + storage_unavailable_hint()
            raise RuntimeError("未找到微信本地数据库目录" + detail)
        started = time.monotonic()
        current_signatures = self._file_signatures(storage)
        if not current_signatures:
            raise RuntimeError("未找到微信消息数据库分片")
        changed = [storage / "message" / name for name, signature in current_signatures.items()
                   if self._signatures.get(name) != signature]
        removed = set(self._signatures) - set(current_signatures)
        for name in removed:
            self._rowids.pop(name, None)
        if not changed:
            self._set_scan_stage("数据库未变化，跳过")
            self.logger.info("微信本地库无变化，跳过解密和消息扫描。")
            return 0
        for path in changed:
            previous, current = self._signatures.get(path.name), current_signatures[path.name]
            if previous and (current[1] < previous[1] or current[2] != previous[2]):
                self._rowids.pop(path.name, None)
                self.logger.info("微信消息分片已重置，回退为时间范围扫描：%s", path.name)
        if self._key is None:
            self._set_scan_stage("正在连接本机微信数据库")
            # 后台读取不弹管理员授权框：需要授权时在状态里说清楚，等用户点「检测本机微信」。
            # 留住的是账号级密钥，各个分片按自己的盐派生。
            self._key = resolve_account_key(
                storage, None, self.logger, progress=self._set_scan_stage, elevate=False,
            )
        if self._key is None:
            raise RuntimeError("无法读取微信数据库，请检查授权配置")
        self._set_scan_stage("读取微信会话名")
        names = _safe_group_names(storage, self._key, self.logger)
        rowid_updates: dict[str, dict[str, int]] = {}
        since_by_db = {path.name: self._rowids.get(path.name, {}) for path in changed}
        rowid_fallback = False

        def report_progress(stage: str) -> None:
            nonlocal rowid_fallback
            if "无法按 rowid 增量定位" in stage:
                rowid_fallback = True
            self._set_scan_stage(stage)

        self._set_scan_stage(f"解密微信消息分片（{len(changed)} 个有变化）")
        failed_shards: list[str] = []
        if self._scan_baseline is None:
            self._scan_baseline = self._since
        # 新分片和新会话没有 rowid 游标，重扫本次运行以来的消息由入库去重兜底。
        # 已读分片的最新时间不能截断其他分片在故障期间积累的消息。
        records = fetch_messages(
            storage, self.groups, key=self._key, since_ts=self._scan_baseline, logger=self.logger,
            db_paths=changed, since_rowids=since_by_db, rowid_updates=rowid_updates,
            progress=report_progress, names=names, failed_shards=failed_shards,
        )
        if self._file_signatures(storage) != current_signatures:
            raise RuntimeError("微信数据库扫描期间发生变化，将在下轮重新读取")
        if changed and len(failed_shards) == len(changed):
            # 这一轮要读的分片全都解不开，多半是密钥变了（微信重新登录过）：
            # 丢掉手里的密钥，下一轮重新取，别拿着一把旧密钥永远读下去。
            self._key = None
            self.logger.warning("微信分片全部解不开，下一轮重新获取密钥")
        delivered = 0
        newest = self._since
        delivery_failed = False
        for record in records:
            if self.on_message is not None:
                try:
                    self.on_message(record)
                except Exception as exc:
                    delivery_failed = True
                    self.logger.error("on_message 回调异常：%s", exc)
            delivered += 1
            newest = max(newest, int(record.get("ts") or 0))
        if delivery_failed:
            raise RuntimeError("微信消息交付失败，将在下轮重试")
        self._rowids.update(rowid_updates)
        if not rowid_fallback:
            # 失败分片的签名留在原地，下一轮仍判为「有变化」，重试同一批分片。
            merged = dict(self._signatures)
            for name, signature in current_signatures.items():
                if name not in failed_shards:
                    merged[name] = signature
            self._signatures = merged
            if failed_shards:
                self.logger.warning(
                    "微信分片解密失败，签名不推进、下轮重试：%s", "、".join(failed_shards)
                )
        else:
            self.logger.warning("微信消息表无法按 rowid 增量定位，保留全量扫描以避免漏消息。")
        if records:
            self._since = newest
        self.logger.info("微信本地库扫描结束：%d 条消息，耗时 %.1f 秒", delivered, time.monotonic() - started)
        return delivered


# --------------------------------------------------------------------------
