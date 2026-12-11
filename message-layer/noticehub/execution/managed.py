"""Start or reconnect the managed host without blocking the workbench."""
import logging
import threading

from noticehub.execution.client import ExecutionHost


class ManagedExecutionHost(ExecutionHost):
    def __init__(self, url, token, prepare, is_ready, *, initial_ready=False):
        super().__init__(url, token)
        self._prepare = prepare
        self._is_ready = is_ready
        self._state = "ready" if initial_ready else "idle"
        self._lock = threading.Lock()
        self.worker = None

    @property
    def configured(self):
        return self._state == "ready"

    def startup_status(self):
        with self._lock:
            if self._state in {"ready", "unreachable"}:
                self._state = "ready" if self._is_ready() else "unreachable"
            return "failed" if self._state == "unreachable" else self._state

    def connect(self):
        with self._lock:
            if self._state == "starting" or (self.configured and self._is_ready()):
                return
            self._state = "starting"
            self.worker = threading.Thread(target=self._start, name="execution-startup", daemon=True)
            self.worker.start()

    def _start(self):
        try:
            self._prepare()
            if not self._is_ready():
                raise RuntimeError("执行服务未通过启动检查")
            state = "ready"
        except Exception:
            logging.getLogger(__name__).exception("执行服务启动失败")
            state = "failed"
        with self._lock:
            self._state = state
