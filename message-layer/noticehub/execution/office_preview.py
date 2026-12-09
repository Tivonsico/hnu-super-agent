"""Convert a published Office artifact to a temporary browser-readable PDF."""

from __future__ import annotations

import os
import shutil
import subprocess
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import BoundedSemaphore
from typing import BinaryIO, Iterator

OFFICE_EXTENSIONS = frozenset({".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx"})
_MAX_INPUT_BYTES = 32 * 1024 * 1024
_MAX_PDF_BYTES = 64 * 1024 * 1024
_CONVERTERS = BoundedSemaphore(2)
_PROFILE = """<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
    <prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
  </item>
</oor:items>
"""


class OfficePreviewError(Exception):
    """A reason the file can still be downloaded as an original."""

    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


@contextmanager
def open_office_preview(file: BinaryIO, suffix: str, size: int) -> Iterator[tuple[BinaryIO, int]]:
    if size > _MAX_INPUT_BYTES:
        raise OfficePreviewError(413, "文件超过 32 MB，请下载后查看。")
    mac_office = Path("/Applications/LibreOffice.app/Contents/MacOS/soffice")
    converter = shutil.which("soffice") or shutil.which("libreoffice")
    if not converter and mac_office.is_file():
        converter = str(mac_office)
    if not converter and os.name == "nt":
        for prefix in ("ProgramFiles", "ProgramFiles(x86)"):
            install = os.environ.get(prefix)
            if install:
                path = Path(install) / "LibreOffice/program/soffice.exe"
                if path.is_file():
                    converter = str(path)
                    break
    if not converter:
        raise OfficePreviewError(503, "本机暂时无法转换 Office 文件，请下载原件。")
    if not _CONVERTERS.acquire(blocking=False):
        raise OfficePreviewError(503, "正在转换其他成果，请稍后重试，或下载原件。")
    try:
        with TemporaryDirectory(prefix="superdot-office-") as directory:
            root = Path(directory)
            source = root / ("artifact" + suffix)
            with source.open("wb") as staged:
                remaining = _MAX_INPUT_BYTES
                while chunk := file.read(min(65536, remaining + 1)):
                    remaining -= len(chunk)
                    if remaining < 0:
                        raise OfficePreviewError(413, "文件超过 32 MB，请下载后查看。")
                    staged.write(chunk)
            profile = root / "profile"
            (profile / "user").mkdir(parents=True)
            (profile / "user" / "registrymodifications.xcu").write_text(_PROFILE, encoding="utf-8")
            command = [
                converter, "-env:UserInstallation=" + profile.as_uri(), "--headless", "--nologo",
                "--nodefault", "--norestore", "--convert-to", "pdf", "--outdir", str(root), str(source),
            ]
            sandbox = Path("/usr/bin/sandbox-exec")
            if sandbox.is_file():
                command[:0] = [str(sandbox), "-p", "(version 1) (allow default) (deny network*)"]
            try:
                subprocess.run(
                    command, check=True, timeout=60, stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                destination = root / "artifact.pdf"
                with destination.open("rb") as preview:
                    length = destination.stat().st_size
                    if length > _MAX_PDF_BYTES or preview.read(5) != b"%PDF-":
                        raise OfficePreviewError(422, "文件未能生成可用的 PDF 预览，请下载原件。")
                    preview.seek(0)
                    yield preview, length
            except subprocess.TimeoutExpired as error:
                raise OfficePreviewError(503, "转换超时，请下载原件。") from error
            except (subprocess.CalledProcessError, OSError) as error:
                raise OfficePreviewError(422, "此文档暂时无法预览，请下载原件。") from error
    except OSError as error:
        raise OfficePreviewError(503, "无法准备预览文件，请下载原件。") from error
    finally:
        _CONVERTERS.release()
