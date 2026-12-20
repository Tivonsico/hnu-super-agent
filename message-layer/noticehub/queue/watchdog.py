"""Deliver eligible package batches and record only matching execution-host receipts."""

from __future__ import annotations

import logging
import threading

from noticehub.execution.client import ExecutionHost, REQUEST_TIMEOUT
from noticehub.platform.timeutil import now_local

LOGGER = logging.getLogger(__name__)
POLL_SECONDS = 5
BATCH_LIMIT = 100


def _batch_receipt_matches(receipt: dict, batch_id: str, package_ids: list[str]) -> bool:
    return (
        receipt.get("code") in ("OK", "REPLAYED")
        and receipt.get("batch_id") == batch_id
        and receipt.get("package_refs") == [{"id": package_id} for package_id in package_ids]
    )


def deliver_package_batch(store, execution: ExecutionHost) -> str:
    """整批提交当前可投递包。旧执行层不懂批次时回退到单包协议。"""
    batch = store.next_package_delivery_batch(now_local(), BATCH_LIMIT)
    if not batch:
        return "NO_WORK"
    batch_id, package_ids = batch
    payload = {
        "batch_id": batch_id,
        "package_refs": [{"id": package_id} for package_id in package_ids],
    }
    status, receipt = execution.request("/api/router/notify", payload)
    stamp = now_local()
    if status == 200 and _batch_receipt_matches(receipt, batch_id, package_ids):
        if store.acknowledge_package_delivery_batch(batch_id, package_ids, receipt, stamp):
            return "ACCEPTED"
    if status == 400 and receipt.get("code") == "INVALID_INPUT":
        LOGGER.warning("执行层暂不支持 package_batch，回退逐包协议")
        results = [deliver_next_package(store, execution) for _ in package_ids]
        if all(result in ("ACCEPTED", "REPLAYED") for result in results):
            store.complete_package_delivery_batch(batch_id, package_ids, stamp)
        return "ACCEPTED" if all(result in ("ACCEPTED", "REPLAYED") for result in results) else "ACK_UNKNOWN"
    error = "ACK_MISMATCH" if status == 200 else (
        receipt.get("code") if receipt.get("code") in ("EXECUTION_UNAVAILABLE", "INVALID_EXECUTION_RESPONSE")
        else f"HTTP_{status}"
    )
    for package_id in package_ids:
        store.record_package_delivery_failure(package_id, error, stamp)
    return "ACK_UNKNOWN"


def deliver_next_package(store, execution: ExecutionHost) -> str:
    """Send one eligible package, using the original ID on every attempt."""
    package_id = store.next_package_delivery(now_local())
    if package_id is None:
        return "NO_WORK"
    status, receipt = execution.request("/api/router/notify", {"package_ref": {"id": package_id}})
    stamp = now_local()
    if status == 200 and store.acknowledge_package_delivery(package_id, receipt, stamp):
        return "ACCEPTED"
    if status == 200:
        error = "ACK_MISMATCH"
    elif receipt.get("code") in ("EXECUTION_UNAVAILABLE", "INVALID_EXECUTION_RESPONSE"):
        error = receipt["code"]
    else:
        error = f"HTTP_{status}"
    store.record_package_delivery_failure(package_id, error, stamp)
    return "ACK_UNKNOWN"


class PackageWatchdog:
    def __init__(self, store, execution: ExecutionHost, *, dispatch_enabled=lambda: True) -> None:
        self.store = store
        self.execution = execution
        self.dispatch_enabled = dispatch_enabled
        self.stopped = threading.Event()
        self.worker: threading.Thread | None = None
        self.delivery_lock = threading.Lock()

    def start(self) -> None:
        if not self.execution.base_url:
            return
        if self.worker and self.worker.is_alive() and not self.stopped.is_set():
            return
        self.stopped = threading.Event()
        self.worker = threading.Thread(
            target=self._run, args=(self.stopped,), name="package-watchdog", daemon=True,
        )
        self.worker.start()

    def stop(self) -> None:
        self.stopped.set()
        if self.worker is not None:
            self.worker.join(timeout=REQUEST_TIMEOUT + 1)

    def _run(self, stopped: threading.Event) -> None:
        unavailable = False
        while not stopped.is_set():
            try:
                with self.delivery_lock:
                    if stopped.is_set():
                        return
                    result = (deliver_package_batch(self.store, self.execution)
                              if self.execution.configured and self.dispatch_enabled() else "NO_WORK")
                if result == "ACK_UNKNOWN" and not unavailable:
                    LOGGER.warning("消息包接管回执未确认，将使用原包 ID 重试")
                if result == "ACCEPTED" and unavailable:
                    LOGGER.info("消息包接管已恢复")
                unavailable = result == "ACK_UNKNOWN"
                if result == "ACCEPTED":
                    continue
            except Exception:
                LOGGER.exception("读取或更新消息包队列失败")
            stopped.wait(POLL_SECONDS)
