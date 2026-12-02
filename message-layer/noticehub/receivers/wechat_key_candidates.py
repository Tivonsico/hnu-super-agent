"""从内存块里提出微信 4.x 的 32 字节候选密钥（纯标准库）。

单独成模块、只依赖标准库：macOS 的管理员授权子进程要在临时目录里跑，不能 import 项目
目录里的包（TCC 会拦住 root 进程读 ~/Desktop 这类受保护目录）。项目内和临时副本用同一份逻辑。
"""

from __future__ import annotations

import re
from typing import Optional

# 微信 4.1 起把密钥藏在整段异或过的配置块里，这串就是异或用的掩码。
CONFIG_XOR_MASK = bytes.fromhex("d2c7442458020000004889442450488b450048844c2448488944254048584c24")
# 单字节 0 的掩码等于不解码：微信 4.0 以及部分平台的构建仍是明文 x'<十六进制>'。
PLAIN_MASK = b"\x00"
_CONFIG_LITERAL_RE = re.compile(rb"[xX]'([0-9a-fA-F]{64,192})'")
_HEX_BYTES = frozenset(b"0123456789abcdefABCDEF")
# 一条字面量最多看这么多字节：收尾引号不在这段里就当不是它，别把后面的内存也读成十六进制。
_LITERAL_RUN = 192


def decode_config(blob: bytes, mask: Optional[bytes] = None) -> bytes:
    mask = CONFIG_XOR_MASK if mask is None else mask
    return bytes(b ^ mask[i % len(mask)] for i, b in enumerate(blob))


def candidates_from_text(text: bytes) -> set[bytes]:
    """从已解出明文的 ``x'<十六进制>'`` 字面量里取出 32 字节候选密钥。"""
    keys: set[bytes] = set()
    for match in _CONFIG_LITERAL_RE.finditer(text):
        run = match.group(1)
        starts = {0}
        starts.update(range(0, max(0, len(run) - 63), 32))
        if len(run) >= 64:
            starts.add(len(run) - 64)
        for start in sorted(starts):
            piece = run[start:start + 64]
            if len(piece) != 64:
                continue
            try:
                key = bytes.fromhex(piece.decode("ascii"))
            except ValueError:
                continue
            if len(key) != 32 or len(set(key)) < 15:
                continue
            if key == bytes(32) or key == b"\xff" * 32:
                continue
            keys.add(key)
    return keys


def candidates_any_phase(buf: bytes, mask: bytes = CONFIG_XOR_MASK) -> set[bytes]:
    """按相位 0..掩码长度-1 各搜一遍被掩码盖住的 ``x'<十六进制>'`` 字面量。

    两字节签名用 ``bytes.find``（C 速度）定起点，命中后逐字节解出连续十六进制与收尾引号；
    这样既不管配置块摆在内存哪一处，也不管块首落在块的哪个偏移。
    明文形态（单字节掩码）只有一个相位，大小写的 x 都认。
    """
    keys: set[bytes] = set()
    size = len(mask)
    limit_total = len(buf)
    for phase in range(size):
        signatures = {bytes((0x78 ^ mask[phase], 0x27 ^ mask[(phase + 1) % size]))}
        if size == 1:
            signatures.add(bytes((0x58 ^ mask[phase], 0x27 ^ mask[0])))
        for signature in signatures:
            start = 0
            while True:
                pos = buf.find(signature, start)
                if pos < 0:
                    break
                start = pos + 1
                end = pos + 2
                limit = min(limit_total, pos + 2 + _LITERAL_RUN)
                while end < limit:
                    if (buf[end] ^ mask[(phase + end - pos) % size]) not in _HEX_BYTES:
                        break
                    end += 1
                run = end - pos - 2
                if run < 64:
                    continue
                if end >= limit_total or (buf[end] ^ mask[(phase + end - pos) % size]) != 0x27:
                    continue
                text = bytes(buf[pos + 2 + i] ^ mask[(phase + 2 + i) % size] for i in range(run))
                keys |= candidates_from_text(b"x'" + text + b"'")
    return keys


def candidates(blob: bytes, mask: Optional[bytes] = None) -> set[bytes]:
    """从原始内存块里提取候选密钥（``mask`` 缺省用固定掩码），按块头相位解。"""
    return candidates_from_text(decode_config(blob, mask))


def candidates_all_forms(buf: bytes) -> set[bytes]:
    """一段内存里所有形态的候选：异或过的配置块 + 明文字面量。"""
    return candidates_any_phase(buf, CONFIG_XOR_MASK) | candidates_any_phase(buf, PLAIN_MASK)
