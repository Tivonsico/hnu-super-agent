"""macOS 微信进程内存扫描：用 mach 接口把候选密钥从微信进程里读出来。

三段链路（与 Windows 的 ``find_pids`` + ``scan_process`` 对齐）：

1. ``pid == os.getpid()``：直接 ``mach_task_self()``，不需要任何授权——测试用它把
   「枚举区域 → 读内存 → 提候选 → 校验」这条链真跑一遍。
2. 别的进程：``task_for_pid()``；被系统拒绝（``KERN_FAILURE``）时抛 ``MemoryAccessDenied``，
   文案说明要一次管理员授权。
3. 管理员路径：``scan_process_elevated()`` 用 ``osascript -e 'do shell script ... with
   administrator privileges'`` 起一个管理员子进程，跑临时目录里的自包含扫描脚本，
   候选密钥 base64 逐行读回。

约束：只读。只调 ``mach_vm_read_overwrite``，不写目标进程内存、不注入、不挂调试器。
纯 ctypes 调 libSystem，不新增第三方依赖。
"""

from __future__ import annotations

import base64
import binascii
import ctypes
import logging
import os
import shlex
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable, Iterator, Optional, Sequence

from noticehub.receivers import wechat_key_candidates as candidate_keys

# libSystem 里的 mach 接口。模块顶层不碰 CDLL：Windows/Linux 上 import 本模块也必须安全。
_LIBSYSTEM_PATH = "/usr/lib/libSystem.B.dylib"
_LIBSYSTEM: Any = None

KERN_SUCCESS = 0
KERN_PROTECTION_FAILURE = 2
KERN_INVALID_ARGUMENT = 4
KERN_FAILURE = 5

VM_PROT_READ = 0x1
VM_PROT_WRITE = 0x2
VM_PROT_EXECUTE = 0x4

# 用户态地址上限：超过它就不会再有区域，循环到此为止。
_MAX_ADDRESS = 0x0000_7FFF_FFFF_FFFF
_MAX_SUBMAP_DEPTH = 16

# 单进程读取预算：默认 2 GB。真机微信 4.x 常驻堆约 1.8 GB，够用；超了就停，别把机器拖死。
DEFAULT_MAX_BYTES = 2 * 1024 * 1024 * 1024

_SCAN_BLOCK = 1 << 20
_SCAN_CARRY = 256
_PROGRESS_STEP = 128 * 1024 * 1024

# 只读大块（dyld 共享缓存的数据段之类）没有堆里的配置块，跳过省预算；堆（rw）永不跳过。
_MAX_READONLY_REGION = 256 * 1024 * 1024

# 微信主程序：macOS 版固定在这个 bundle 里（装在别处时按 …/MacOS/WeChat 结尾匹配）。
WECHAT_MAIN_EXECUTABLE = "/Applications/WeChat.app/Contents/MacOS/WeChat"
_WECHAT_MACOS_FRAGMENT = "/WeChat.app/Contents/MacOS/"
_WECHAT_MAIN_SUFFIX = "/MacOS/WeChat"

# 用户取消过一次管理员授权后，这段时间内不再弹窗（后台每轮扫描都弹一次会把用户逼疯）。
# 只给「用户明确按了取消」用；授权后子进程失败不算取消，不能把人锁在门外 10 分钟。
ELEVATION_COOLDOWN_SECONDS = 600.0
_DECLINED_AT: list[float] = []

# 同一时刻只允许一次管理员授权：两次 osascript 并发会把对方的授权框顶掉，
# 用户看到的就是「输了密码，然后什么都没发生」。
_ELEVATION_LOCK = threading.Lock()
ELEVATION_TIMEOUT_SECONDS = 240.0
ELEVATION_DIAGNOSTIC_NAME = "superdot-wechat-elevation.log"

ELEVATION_MESSAGE = "读取微信进程内存需要一次管理员授权"
STILL_DENIED_MESSAGE = (
    "管理员授权成功了，但系统仍然拒绝读取微信进程内存（%s）。"
    "开着系统完整性保护的 Mac 不允许读取微信进程，管理员权限也不行"
)

# None = 还没查到（或查不出来，每次再查）；True/False = 开着 / 关着。
_SYSTEM_PROTECTION_STATUS: Optional[bool] = None


class MemoryAccessDenied(RuntimeError):
    """读目标进程内存被系统拒了：需要一次管理员授权，别把它当成「没找到密钥」。"""


class MemoryStillDenied(MemoryAccessDenied):
    """管理员授权成功了，系统仍然拒绝：不是权限不够，是这台 Mac 不允许读这个进程。"""


def system_protection_enabled() -> Optional[bool]:
    """这台 Mac 是否开着系统完整性保护（SIP）；查不出来返回 None。

    开着 SIP 时，微信这种带运行时加固、不允许调试的程序，管理员权限也读不了它的内存。
    先查一下，免得让用户白输一次密码。SIP 重启才会变，结果在进程内记住。
    """
    global _SYSTEM_PROTECTION_STATUS
    if _SYSTEM_PROTECTION_STATUS is None:
        try:
            done = subprocess.run(
                ["/usr/bin/csrutil", "status"], capture_output=True, text=True, errors="replace", timeout=15,
            )
        except (OSError, subprocess.SubprocessError):
            return None
        text = (done.stdout or "") + (done.stderr or "")
        if "status: enabled" in text:
            _SYSTEM_PROTECTION_STATUS = True
        elif "status: disabled" in text:
            _SYSTEM_PROTECTION_STATUS = False
    return _SYSTEM_PROTECTION_STATUS


# --------------------------------------------------------------------------
# libSystem 绑定
# --------------------------------------------------------------------------
class _VmRegionSubmapInfo64(ctypes.Structure):
    """``vm_region_submap_info_64``（v0 部分）：只有 protection / is_submap 用得上。

    头文件里 ``memory_object_offset_t`` 是 64 位、结构体整体按 4 字节对齐
    （``#pragma pack(push, 4)``），所以必须 ``_pack_ = 4``，否则 offset 之后的字段全错位。
    """

    _pack_ = 4
    _fields_ = [
        ("protection", ctypes.c_int32),
        ("max_protection", ctypes.c_int32),
        ("inheritance", ctypes.c_int32),
        ("offset", ctypes.c_uint64),
        ("user_tag", ctypes.c_uint32),
        ("pages_resident", ctypes.c_uint32),
        ("pages_shared_now_private", ctypes.c_uint32),
        ("pages_swapped_out", ctypes.c_uint32),
        ("pages_dirtied", ctypes.c_uint32),
        ("ref_count", ctypes.c_uint32),
        ("shadow_depth", ctypes.c_uint16),
        ("external_pager", ctypes.c_uint8),
        ("share_mode", ctypes.c_uint8),
        ("is_submap", ctypes.c_int32),
        ("behavior", ctypes.c_int32),
        ("object_id", ctypes.c_uint32),
        ("user_wired_count", ctypes.c_uint16),
        ("flags", ctypes.c_uint16),
        ("pages_reusable", ctypes.c_uint32),
        ("object_id_full", ctypes.c_uint64),
    ]


_REGION_INFO_WORDS = ctypes.sizeof(_VmRegionSubmapInfo64) // ctypes.sizeof(ctypes.c_int32)


def _libsystem() -> Any:
    """绑定一次 libSystem；非 macOS 平台直接报清楚。"""
    global _LIBSYSTEM
    if _LIBSYSTEM is not None:
        return _LIBSYSTEM
    if sys.platform != "darwin":
        raise OSError("mach 内存接口只在 macOS 上存在（当前平台 %s）" % sys.platform)
    library = ctypes.CDLL(_LIBSYSTEM_PATH, use_errno=True)

    library.mach_vm_region_recurse.restype = ctypes.c_int
    library.mach_vm_region_recurse.argtypes = [
        ctypes.c_uint32,
        ctypes.POINTER(ctypes.c_uint64),
        ctypes.POINTER(ctypes.c_uint64),
        ctypes.POINTER(ctypes.c_uint32),
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_uint32),
    ]
    library.mach_vm_read_overwrite.restype = ctypes.c_int
    library.mach_vm_read_overwrite.argtypes = [
        ctypes.c_uint32,
        ctypes.c_uint64,
        ctypes.c_uint64,
        ctypes.c_void_p,
        ctypes.POINTER(ctypes.c_uint64),
    ]
    library.mach_port_deallocate.restype = ctypes.c_int
    library.mach_port_deallocate.argtypes = [ctypes.c_uint32, ctypes.c_uint32]
    library.task_for_pid.restype = ctypes.c_int
    library.task_for_pid.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.POINTER(ctypes.c_uint32)]
    _LIBSYSTEM = library
    return library


class KeyFound(RuntimeError):
    """扫描过程中 validator 命中：带上密钥提前收工（不依赖 receiver，子进程也能用）。"""

    def __init__(self, key: bytes) -> None:
        super().__init__("found")
        self.key = bytes(key)


def _logger(logger: Any = None) -> Any:
    """调用方给了 logger 就用它；没给就用本模块的（不 import receiver，子进程可独立跑）。"""
    return logger or logging.getLogger("noticehub.receivers.macos_memory")


def mach_task_self() -> int:
    """本进程的 task 端口：读自己内存不需要任何授权。"""
    library = _libsystem()
    try:
        return int(ctypes.c_uint32.in_dll(library, "mach_task_self_").value)
    except ValueError:  # pragma: no cover - 老系统把宏导成函数
        function = library.mach_task_self
        function.restype = ctypes.c_uint32
        return int(function())


def task_for_pid(pid: int) -> int:
    """拿目标进程的 task 端口；被系统拒绝时抛 ``MemoryAccessDenied``。"""
    library = _libsystem()
    port = ctypes.c_uint32(0)
    result = library.task_for_pid(mach_task_self(), int(pid), ctypes.byref(port))
    if result != KERN_SUCCESS:
        raise MemoryAccessDenied(
            "%s：task_for_pid(PID=%d) 被系统拒绝（kern_return=%d）。"
            "请在系统弹窗里输入管理员密码授权一次，或用管理员身份重试"
            % (ELEVATION_MESSAGE, int(pid), result)
        )
    return int(port.value)


def mach_port_deallocate(port: int) -> int:
    """还掉 task_for_pid 拿到的端口，别把端口名泄漏在进程里。"""
    library = _libsystem()
    return int(library.mach_port_deallocate(ctypes.c_uint32(mach_task_self()), ctypes.c_uint32(port)))


def mach_vm_read_overwrite(task_port: int, address: int, size: int) -> bytes:
    """只读读一段内存；读不到返回空字节（调用方按长度判断成败，与 Windows 读取器同形）。"""
    if size <= 0:
        return b""
    buffer = ctypes.create_string_buffer(size)
    return _read_into(int(task_port), int(address), int(size), buffer)


def _read_into(task_port: int, address: int, size: int, buffer: Any) -> bytes:
    library = _libsystem()
    got = ctypes.c_uint64(0)
    result = library.mach_vm_read_overwrite(
        ctypes.c_uint32(task_port),
        ctypes.c_uint64(address),
        ctypes.c_uint64(size),
        buffer,
        ctypes.byref(got),
    )
    if result != KERN_SUCCESS or not got.value:
        return b""
    return buffer.raw[: got.value]


def iter_regions(task_port: int) -> Iterator[tuple[int, int, int]]:
    """枚举目标 task 里的内存区：(base, size, protection)。

    用 ``mach_vm_region_recurse`` 从低到高扫；碰到 submap 就把 nesting_depth 加一往下钻，
    钻到叶子为止——堆区有时藏在 submap 里，跳过 submap 会整片漏掉。
    """
    library = _libsystem()
    address = ctypes.c_uint64(0)
    depth = ctypes.c_uint32(0)
    last_seen = -1
    stuck = 0
    while address.value < _MAX_ADDRESS:
        size = ctypes.c_uint64(0)
        info = _VmRegionSubmapInfo64()
        count = ctypes.c_uint32(_REGION_INFO_WORDS)
        result = library.mach_vm_region_recurse(
            ctypes.c_uint32(task_port),
            ctypes.byref(address),
            ctypes.byref(size),
            ctypes.byref(depth),
            ctypes.byref(info),
            ctypes.byref(count),
        )
        if result != KERN_SUCCESS:
            return
        base = int(address.value)
        length = int(size.value)
        if length <= 0:
            return
        if info.is_submap:
            if int(depth.value) >= _MAX_SUBMAP_DEPTH:
                # 钻太深就整块跳过：宁可少扫，也不能原地打转。
                address.value = base + length
                depth.value = 0
                continue
            depth.value += 1
            continue
        yield base, length, int(info.protection)
        if base <= last_seen:
            stuck += 1
            if stuck > 16:
                return
        else:
            stuck = 0
        last_seen = base
        address.value = base + length
        depth.value = 0


def _scannable(protection: int, size: int) -> bool:
    """这块区域值不值得读：只要可读、且不是明显的代码/共享缓存大块。"""
    if not protection & VM_PROT_READ:
        return False
    if protection & VM_PROT_EXECUTE and not protection & VM_PROT_WRITE:
        return False  # __TEXT、共享缓存里的代码页：密钥不会在这
    if not protection & VM_PROT_WRITE and size > _MAX_READONLY_REGION:
        return False  # 共享缓存里的只读数据大块
    return True


def _resolve_log(logger: Any, aliases: dict[str, Any]) -> Any:
    """日志参数两种叫法都收：receiver 的 Windows 版叫 ``logger``，这里的调用方习惯写 ``log``。"""
    if "log" in aliases:
        if logger is None:
            logger = aliases.pop("log")
        else:
            aliases.pop("log")
    if aliases:
        raise TypeError("不认识的参数：%s" % "、".join(sorted(aliases)))
    return logger


def _scan_task(
    task_port: int,
    log: Any,
    progress: Optional[Callable[[int], None]],
    validator: Optional[Callable[[bytes], bool]],
    max_bytes: int,
) -> set[bytes]:
    if max_bytes <= 0:
        return set()
    # 可写区（堆）排前面：密钥就在堆里，别让只读大块先把预算吃光。
    regions = sorted(
        ((base, size, protection) for base, size, protection in iter_regions(task_port)),
        key=lambda item: (0 if item[2] & VM_PROT_WRITE else 1, item[0]),
    )
    candidates: set[bytes] = set()
    buffer = ctypes.create_string_buffer(_SCAN_BLOCK)
    carry = b""
    scanned = 0
    skipped = 0
    reported = 0
    next_progress = _PROGRESS_STEP
    started = time.monotonic()
    for base, size, protection in regions:
        if scanned >= max_bytes:
            break
        if not _scannable(protection, size):
            skipped += size
            continue
        offset = base
        end = base + size
        while offset < end and scanned < max_bytes:
            length = min(_SCAN_BLOCK, end - offset, max_bytes - scanned)
            chunk = _read_into(task_port, offset, length, buffer)
            if chunk:
                scanned += len(chunk)
                if progress is not None and scanned >= next_progress:
                    progress(scanned)
                    reported = scanned
                    next_progress = scanned + _PROGRESS_STEP
                data = carry + chunk
                found = candidate_keys.candidates_all_forms(data)
                if validator is not None:
                    for candidate in sorted(found):
                        if validator(candidate):
                            raise KeyFound(candidate)
                candidates |= found
                carry = data[-_SCAN_CARRY:]
            else:
                carry = b""
            offset += length
    if progress is not None and scanned and scanned != reported:
        progress(scanned)
    log.debug(
        "macOS 内存扫描：读取 %d MB，跳过 %d MB，%d 个候选，耗时 %.1f 秒",
        scanned // (1024 * 1024), skipped // (1024 * 1024), len(candidates), time.monotonic() - started,
    )
    return candidates


def scan_process(
    pid: int,
    logger: Any = None,
    progress: Optional[Callable[[int], None]] = None,
    validator: Optional[Callable[[bytes], bool]] = None,
    max_bytes: int = DEFAULT_MAX_BYTES,
    **aliases: Any,
) -> set[bytes]:
    """只读遍历单个进程的可读内存区，返回候选密钥集合（签名与 receiver 的 Windows 版一致）。

    ``pid`` 就是本进程时走 ``mach_task_self()``，不需要授权；否则走 ``task_for_pid()``，
    被拒时抛 ``MemoryAccessDenied``。``validator`` 命中即抛 ``KeyFound``
    提前收工——扫完 2 GB 再回头验会白读很久。
    """
    log = _logger(_resolve_log(logger, aliases))
    if max_bytes is None:
        max_bytes = DEFAULT_MAX_BYTES
    pid = int(pid)
    if pid == os.getpid():
        port = mach_task_self()
        owned = False
    else:
        port = task_for_pid(pid)
        owned = True
    try:
        return _scan_task(port, log, progress, validator, int(max_bytes))
    finally:
        if owned:
            mach_port_deallocate(port)


# --------------------------------------------------------------------------
# 进程发现：不依赖 psutil
# --------------------------------------------------------------------------
def find_wechat_pids() -> list[int]:
    """返回微信进程 PID；先按主程序路径找，找不到再退到 WeChat.app 里的其它可执行文件。

    ``ps -axo pid=,comm=`` 拿完整可执行路径（``psutil`` 不保证装了，这里不用）。
    主程序 ``/Applications/WeChat.app/Contents/MacOS/WeChat`` 才是配置块/密钥所在地，
    所以它优先；装到别处时按 ``…/MacOS/WeChat`` 结尾匹配。
    """
    try:
        output = subprocess.check_output(
            ["ps", "-axo", "pid=,comm="], text=True, errors="replace",
        )
    except (OSError, subprocess.SubprocessError):
        return []
    main: list[int] = []
    others: list[int] = []
    for line in output.splitlines():
        parts = line.split(None, 1)
        if len(parts) != 2 or not parts[0].isdigit():
            continue
        pid = int(parts[0])
        executable = parts[1].strip()
        if executable == WECHAT_MAIN_EXECUTABLE or executable.endswith(_WECHAT_MAIN_SUFFIX):
            main.append(pid)
        elif _WECHAT_MACOS_FRAGMENT in executable:
            # WeChatAppEx / WeChatHelper 这类同 bundle 的进程：主程序不在时兜底。
            others.append(pid)
    return main or others


# --------------------------------------------------------------------------
# 管理员授权路径：osascript → 管理员子进程 → base64 候选读回
# --------------------------------------------------------------------------
def elevation_cooling_down() -> bool:
    """刚被用户取消过授权吗（冷却期内不再弹窗）。"""
    if not _DECLINED_AT:
        return False
    return (time.monotonic() - _DECLINED_AT[-1]) < ELEVATION_COOLDOWN_SECONDS


def clear_elevation_cooldown() -> None:
    """清掉「刚被取消」的冷却：用户手动重新点扫描时用得上，测试也用它隔离。"""
    _DECLINED_AT.clear()


def _record_decline() -> None:
    _DECLINED_AT.append(time.monotonic())


def _cooldown_message() -> str:
    return (
        "%s：上一次管理员授权被取消了，%d 分钟内不再弹窗。"
        "点「连接微信」可以重新授权，或在终端手动执行：%s"
        % (
            ELEVATION_MESSAGE,
            int(ELEVATION_COOLDOWN_SECONDS // 60),
            sudo_command(_wechat_pids_or_placeholder()),
        )
    )


def _wechat_pids_or_placeholder() -> list[int]:
    try:
        return find_wechat_pids()
    except Exception:  # noqa: BLE001 - 只是给提示文案补参数，拿不到就留占位符
        return []


BUNDLE_DIR_NAME = "superdot-wechat-scan"
# 临时副本里这两个文件并排放在同一个目录，所以 import 改成同目录的 candidates。
_PROJECT_IMPORT_LINE = "from noticehub.receivers import wechat_key_candidates as candidate_keys"
_BUNDLE_IMPORT_LINE = "import candidates as candidate_keys"
_CHILD_RUNNER = """\
\"\"\"管理员授权子进程：只读扫微信进程内存，候选密钥按 base64 逐行打到 stdout。

这个文件由 SuperDot 生成到临时目录里跑，故意不 import 项目包：macOS 的 TCC 会拦住
root 进程读 ~/Desktop 这类受保护目录，实测授权成功后子进程 0.2 秒就被
kTCCServiceSystemPolicyAllFiles 拒掉。所以扫描端只依赖同目录下的两个纯标准库文件。
\"\"\"
import argparse
import base64
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import machscan  # noqa: E402


def main() -> int:
    parser = argparse.ArgumentParser(prog="superdot-wechat-scan")
    parser.add_argument("--pid", type=int, action="append", required=False)
    parser.add_argument("--self", action="store_true", help="扫自己（自检用）")
    parser.add_argument("--max-bytes", type=int, default=machscan.DEFAULT_MAX_BYTES)
    args = parser.parse_args()
    pids = list(args.pid or [])
    if args.self:
        pids.append(os.getpid())
    if not pids:
        print("没有要扫描的 PID", file=sys.stderr)
        return 2
    found = set()
    for pid in pids:
        try:
            found |= machscan.scan_process(pid, logger=None, max_bytes=args.max_bytes)
        except machscan.MemoryAccessDenied as exc:
            print("扫描被拒：%s" % exc, file=sys.stderr)
            return 3
        except Exception as exc:  # noqa: BLE001 - 失败要带原因回去
            print("扫描失败：%s" % exc, file=sys.stderr)
            return 4
    for key in sorted(found):
        print(base64.b64encode(key).decode("ascii"))
    print("候选 %d 个" % len(found), file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
"""


def _bundle_files() -> dict[str, str]:
    here = Path(__file__).resolve().parent
    lines = (here / "macos_memory.py").read_text(encoding="utf-8").split("\n")
    imports = [index for index, line in enumerate(lines) if line == _PROJECT_IMPORT_LINE]
    if len(imports) != 1:
        # 替换点被改掉时必须当场炸：否则临时副本还带着项目包的 import，root 一跑就被 TCC 拒。
        raise RuntimeError("macos_memory.py 里候选密钥模块的 import 行应当只有一行，无法生成自包含扫描脚本")
    lines[imports[0]] = _BUNDLE_IMPORT_LINE
    return {
        "candidates.py": (here / "wechat_key_candidates.py").read_text(encoding="utf-8"),
        "machscan.py": "\n".join(lines),
        "run.py": _CHILD_RUNNER,
    }


_CHILD_BUNDLE_LOCK = threading.Lock()
_child_bundle: Path | None = None


def ensure_child_bundle() -> Path:
    """Keep the privileged entry point in a private, randomly named directory."""
    global _child_bundle
    parent = Path(tempfile.gettempdir())
    with _CHILD_BUNDLE_LOCK:
        target = _child_bundle
        if target is None or target.parent != parent or target.is_symlink() or not target.is_dir():
            target = _child_bundle = Path(tempfile.mkdtemp(prefix=BUNDLE_DIR_NAME + "-", dir=parent))
        for name, source in _bundle_files().items():
            path = target / name
            if not path.is_symlink() and path.is_file() and path.read_text(encoding="utf-8") == source:
                continue
            fd, temporary = tempfile.mkstemp(prefix="bundle-", dir=target)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as handle:
                    handle.write(source)
                os.replace(temporary, path)
            finally:
                if os.path.exists(temporary):
                    os.unlink(temporary)
        return target / "run.py"


def _child_python() -> str:
    """管理员子进程用的解释器：取真实路径，绕开桌面、文稿这类受系统隐私保护的目录。"""
    for candidate in (getattr(sys, "_base_executable", ""), sys.executable):
        if not candidate:
            continue
        resolved = os.path.realpath(candidate)
        if os.path.exists(resolved):
            return resolved
    return sys.executable


def scan_command(pids: Sequence[int], max_bytes: int = DEFAULT_MAX_BYTES) -> str:
    """管理员子进程要跑的那条 shell 命令（一条命令扫完所有 PID，只弹一次授权框）。"""
    args = "".join(" --pid %d" % int(pid) for pid in pids)
    return "%s -I %s%s --max-bytes %d" % (
        shlex.quote(_child_python()),
        shlex.quote(str(ensure_child_bundle())),
        args,
        int(max_bytes),
    )


def sudo_command(pids: Sequence[int], max_bytes: int = DEFAULT_MAX_BYTES) -> str:
    """给用户自己在终端里跑的命令：管理员弹窗不灵时，跑这条一样能扫。"""
    try:
        body = scan_command(pids or [], max_bytes)
    except Exception:  # noqa: BLE001 - 只是在拼提示文案，生成不了就给能看懂的占位
        return "sudo <python> <SuperDot>/noticehub/receivers/macos_memory.py"
    # 微信没在跑时也要给出一条能照着改的命令，而不是一个扫不了任何进程的空命令。
    return "sudo " + (body if pids else body + " --pid <微信 PID>")


def _apple_script(shell_command: str) -> str:
    escaped = shell_command.replace("\\", "\\\\").replace('"', '\\"')
    return 'do shell script "%s" with administrator privileges' % escaped


def scan_process_elevated(
    pid: Any,
    logger: Any = None,
    progress: Optional[Callable[[str], None]] = None,
    validator: Optional[Callable[[bytes], bool]] = None,
    max_bytes: int = DEFAULT_MAX_BYTES,
    **aliases: Any,
) -> set[bytes]:
    """管理员授权扫描（``pid`` 可以是单个 PID 或一组 PID，一组只弹一次授权框）。

    父进程读子进程 stdout：每行一个 base64 的 32 字节候选，解码后再用 ``validator`` 复核。
    用户取消授权 → ``MemoryAccessDenied``（绝不吞掉异常假装扫过了），并记下冷却时间。
    """
    log = _logger(_resolve_log(logger, aliases))
    pids = _as_pid_list(pid)
    if not pids:
        raise MemoryAccessDenied("%s：没有可扫描的微信进程" % ELEVATION_MESSAGE)
    if sys.platform != "darwin":
        raise MemoryAccessDenied("%s：这条路径只在 macOS 上有" % ELEVATION_MESSAGE)
    if elevation_cooling_down():
        raise MemoryAccessDenied(_cooldown_message())
    if max_bytes is None:
        max_bytes = DEFAULT_MAX_BYTES
    if not _ELEVATION_LOCK.acquire(timeout=1.0):
        # 上一次授权还开着：再起一个 osascript 会把它的授权框顶掉，两个都失败。
        raise MemoryAccessDenied(
            "%s：上一次授权还在等系统响应，先等那个弹窗（或关掉它）再点一次" % ELEVATION_MESSAGE
        )
    started = time.monotonic()
    try:
        command = scan_command(pids, int(max_bytes))
        if progress is not None:
            progress("等待 macOS 管理员授权读取微信进程内存")
        try:
            completed = subprocess.run(
                ["/usr/bin/osascript", "-e", _apple_script(command)],
                capture_output=True, text=True, errors="replace",
                timeout=ELEVATION_TIMEOUT_SECONDS,
            )
        except subprocess.TimeoutExpired as exc:
            _log_elevation("timeout", command, "", int(ELEVATION_TIMEOUT_SECONDS))
            raise MemoryAccessDenied(
                "%s：授权后扫描超过 %d 秒还没结束（微信内存太大），关掉微信再试一次"
                % (ELEVATION_MESSAGE, int(ELEVATION_TIMEOUT_SECONDS))
            ) from exc
        except OSError as exc:
            _log_elevation("osascript-error", command, str(exc), time.monotonic() - started)
            raise MemoryAccessDenied(
                "%s：osascript 起不来（%s）" % (ELEVATION_MESSAGE, exc)
            ) from exc
        if progress is not None:
            progress("正在从微信进程内存里找密钥（管理员权限）")
        if completed.returncode != 0:
            detail = (completed.stderr or completed.stdout or "").strip()
            _log_elevation("rc=%d" % completed.returncode, command, detail, time.monotonic() - started)
            if "User canceled" in detail or "(-128)" in detail:
                _record_decline()
                raise MemoryAccessDenied(_cooldown_message())
            if "扫描被拒" in detail:
                # 子进程已经是管理员了还是被拒：再输几次密码都一样，别说成「授权没走通」。
                # 按报错文字认，不看退出码：osascript 自己一律回 1，子进程的码只在括号里。
                raise MemoryStillDenied(STILL_DENIED_MESSAGE % _short(detail))
            raise MemoryAccessDenied(
                "%s：授权没走通（%s）。完整原因在 %s"
                % (
                    ELEVATION_MESSAGE,
                    _short(detail) or "osascript 退出码 %d" % completed.returncode,
                    _diagnostic_path(),
                )
            )
        candidates = _decode_candidates(completed.stdout)
        _log_elevation(
            "ok candidates=%d" % len(candidates), command,
            (completed.stderr or "").strip(), time.monotonic() - started,
        )
        log.info(
            "管理员授权扫描完成：%d 个候选（PID=%s，用时 %.1f 秒）",
            len(candidates), pids, time.monotonic() - started,
        )
        if validator is not None:
            for candidate in sorted(candidates):
                if validator(candidate):
                    raise KeyFound(candidate)
        return candidates
    finally:
        _ELEVATION_LOCK.release()


def _as_pid_list(pid: Any) -> list[int]:
    if isinstance(pid, int):
        return [pid]
    try:
        return [int(item) for item in pid]
    except TypeError:
        return [int(pid)]


def _short(text: str, limit: int = 200) -> str:
    """一行化报错文本：osascript 的 stderr 常带换行与路径，界面上一行就够。"""
    line = " ".join(str(text or "").split())
    return line[:limit] + ("…" if len(line) > limit else "")


def _diagnostic_path() -> Path:
    return Path(tempfile.gettempdir()) / ELEVATION_DIAGNOSTIC_NAME


def _log_elevation(tag: str, command: str, detail: str, seconds: float = 0.0) -> None:
    """把每次授权尝试落到临时目录的日志里：失败了要能看见 osascript 原文。"""
    try:
        with _diagnostic_path().open("a", encoding="utf-8") as handle:
            handle.write(
                "%s\t%s\t%.1fs\t%s\n"
                % (time.strftime("%Y-%m-%d %H:%M:%S"), tag, float(seconds or 0.0), _short(detail, 2000))
            )
            handle.write("\tcmd: %s\n" % _short(command, 2000))
    except OSError:
        pass


def _decode_candidates(stdout: str) -> set[bytes]:
    """子进程 stdout 每行一个 base64 候选；坏行跳过，别让一行噪声毁掉整次扫描。"""
    candidates: set[bytes] = set()
    for line in (stdout or "").splitlines():
        text = line.strip()
        if not text:
            continue
        try:
            raw = base64.b64decode(text, validate=True)
        except (binascii.Error, ValueError):
            continue
        if len(raw) == 32:
            candidates.add(raw)
    return candidates
