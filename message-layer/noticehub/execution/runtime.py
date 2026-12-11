"""Start one local DSH Web profile for SuperDot, shared by every ticket."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import tempfile
import socket
import subprocess
import sys
import time
from urllib.error import URLError
from urllib.request import ProxyHandler, build_opener
from urllib.parse import urlsplit

from noticehub.platform.npm import install_locked_dependencies

PROJECT = Path(__file__).resolve().parents[2]
BUILD = PROJECT / "packaging" / "execution"
DEFAULT_PORT = 18765
LOCAL_HTTP = build_opener(ProxyHandler({}))


def runtime_directory() -> Path:
    base = Path.home() / ("Library/Application Support" if sys.platform == "darwin" else ".local/share")
    return Path(os.environ.get("SUPERDOT_RUNTIME_DIR") or base / "SuperDot/execution").expanduser().resolve()


def runtime_execution_token(runtime_dir=None):
    """Create a project-only bearer, atomically publishing a complete private file."""
    root = Path(runtime_dir).expanduser().resolve() if runtime_dir else runtime_directory()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = root / "execution.token"
    if not target.exists():
        fd, name = tempfile.mkstemp(dir=root)
        try:
            with os.fdopen(fd, "w") as handle:
                handle.write(secrets.token_urlsafe(32))
                handle.flush()
                os.fsync(handle.fileno())
            try:
                os.link(name, target)
            except FileExistsError:
                pass
        finally:
            os.unlink(name)
    return target.read_text(encoding="utf-8").strip()


def _command():
    managed_js = os.environ.get("SUPERDOT_DSH_JS")
    if managed_js and not os.environ.get("SUPERDOT_DSH_BIN"):
        return ["node", managed_js]
    cli = os.environ.get("SUPERDOT_DSH_BIN") or shutil.which("dsh")
    if cli:
        return [cli]
    bundled = Path("/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh")
    if bundled.is_file():
        return [str(bundled)]
    raise RuntimeError("找不到 DSH Web 启动器。安装 DeepSeek Harness 或设置 SUPERDOT_DSH_BIN。")


def _plugin_bundle_fingerprint(package: Path, dssa: Path) -> str:
    hasher = hashlib.sha256()
    roots = [
        (BUILD, ("build-plugin.mjs", "build-client.mjs", "package-lock.json")),
        (package, ("src", "prompts", "skills", "locale", "package.json")),
        (dssa, ("src", "prompts", "skills", "locale", "package.json", "cordis.patch.yml")),
    ]
    for base, names in roots:
        for name in names:
            target = base / name
            if target.is_file():
                files = [target]
            elif target.is_dir():
                files = sorted(p for p in target.rglob("*") if p.is_file())
            else:
                continue
            for file in files:
                rel = file.relative_to(base.parent).as_posix()
                hasher.update(rel.encode("utf-8"))
                hasher.update(b"\0")
                hasher.update(file.read_bytes())
                hasher.update(b"\0")
    return hasher.hexdigest()


def _prepare(root, message_url):
    package = PROJECT.parent / "execution-layer/core"
    dssa = PROJECT.parent / "execution-layer/dsh-superagent-prototype"
    for source in (package, dssa):
        if not (source / "src").is_dir():
            raise RuntimeError(f"缺少项目插件源码：{source}")
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    tools = root / "plugins"
    tools.mkdir(exist_ok=True)
    lock = (BUILD / "package-lock.json").read_bytes()
    marker = tools / "installed.sha256"
    digest = hashlib.sha256(lock).hexdigest()
    if not marker.is_file() or marker.read_text(encoding="utf-8") != digest or not (tools / "node_modules/.bin/esbuild").exists():
        for file in ("package.json", "package-lock.json"):
            shutil.copyfile(BUILD / file, tools / file)
        npm_js = os.environ.get("SUPERDOT_NPM_CLI")
        npm = ["node", npm_js] if npm_js else [shutil.which("npm") or "npm"]
        install_locked_dependencies(npm, tools)
        marker.write_text(digest)
    # Keep installed package paths stable for existing DSH profiles across source moves.
    destinations = {package: tools / "hnu-execution", dssa: tools / dssa.name}
    entries = [(package, "src/dsh/plugin.ts"), (dssa, "src/index.ts")]
    bundle_marker = tools / "bundle.sha256"
    bundle_digest = _plugin_bundle_fingerprint(package, dssa)
    bundle_outputs = [
        destinations[package] / "lib/plugin.mjs",
        destinations[package] / "lib/client.js",
        destinations[package] / "package.json",
        destinations[dssa] / "lib/plugin.mjs",
        destinations[dssa] / "lib/client.js",
        destinations[dssa] / "package.json",
    ]
    if not (bundle_marker.is_file() and bundle_marker.read_text(encoding="utf-8") == bundle_digest
            and all(path.is_file() for path in bundle_outputs)):
        for source, entry in entries:
            output = destinations[source] / "lib/plugin.mjs"
            output.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(["node", str(BUILD / "build-plugin.mjs"), str(tools), str(source / entry),
                            str(output)], check=True)
            for name in ("prompts", "skills", "locale"):
                if (source / name).is_dir():
                    shutil.copytree(source / name, output.parent.parent / name, dirs_exist_ok=True)
            shutil.copyfile(source / "package.json", output.parent.parent / "package.json")

        hnu_manifest_path = destinations[package] / "package.json"
        manifest = json.loads(hnu_manifest_path.read_text(encoding="utf-8"))
        manifest["exports"] = {".": "./lib/plugin.mjs", "./client": "./lib/client.js", "./package.json": "./package.json"}
        manifest["dsh"] = {"manifestVersion": 1, "client": {"platform": "web", "inject": [
            "@deepseek-ai/dsh-client-ui-renderer", "@deepseek-ai/dsh-client-ui-layout", "@deepseek-ai/dsh-client-ui-sidebar",
            "@deepseek-ai/dsh-client-ui-workspace",
        ]}}
        hnu_manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        shutil.copyfile(package / "src/dsh/workbench-client.js", destinations[package] / "lib/client.js")
        subprocess.run(["node", str(BUILD / "build-client.mjs"), str(tools), str(dssa),
                        str(tools / dssa.name / "lib/client.js")], check=True)
        bundle_marker.write_text(bundle_digest, encoding="utf-8")

    # Keep DSSA's own Router/Worker role definitions. The project consumes local message
    # packages, so does not start DSSA's GitHub or Feishu source watchers.
    template = (dssa / "cordis.patch.yml").read_text(encoding="utf-8")
    presets = template[template.index("    - id: dsh-superagent-worker-preset"):]
    p = lambda path: json.dumps(str(path), ensure_ascii=False)
    directory = root / "superdot"
    directory.mkdir(exist_ok=True)
    session_dir = root / "dsh/sessions"
    session_dir.mkdir(parents=True, exist_ok=True)
    # Register the linked project bundles in the DSH profile itself so its Plugins
    # panel can inspect them and the sidebar uses the same installed packages.
    profile = root / "dsh/profiles/web"
    manifest_path = profile / "package.json"
    if not manifest_path.is_file():
        subprocess.run([*_command(), "web", "--dump-config"], env={**os.environ, "DSH_HOME": str(root / "dsh")},
                       stdout=subprocess.DEVNULL, check=True)
    profile_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    modules = profile / "node_modules"
    modules.mkdir(exist_ok=True)
    for source, block in [
        (dssa, f"    - id: dsh-superagent\n      name: dsh-superagent\n      config:\n        stateDir: {p(root / 'dssa')}\n" + presets),
        (package, f"    - id: hnu-execution\n      name: hnu-execution\n      config:\n        superdot: {p(directory)}\n        messageServiceUrl: {p(message_url)}\n"),
    ]:
        destination = destinations[source]
        manifest_file = destination / "package.json"
        pkg = json.loads(manifest_file.read_text(encoding="utf-8"))
        name = pkg["name"]
        pkg["exports"]["."] = "./lib/plugin.mjs"
        pkg["dsh"]["bundle"] = {"patch": "./project.patch.yml"}
        (destination / "project.patch.yml").write_text("- insert:\n" + block, encoding="utf-8")
        manifest_file.write_text(json.dumps(pkg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        link = modules / name
        if not link.exists():
            if os.name == "nt":
                # Node creates directory junctions without Developer Mode or elevation.
                subprocess.run(["node", "-e",
                                "require('node:fs').symlinkSync(process.argv[1], process.argv[2], 'junction')",
                                str(destination), str(link)], check=True)
            else:
                link.symlink_to(destination, target_is_directory=True)
        if link.resolve() != destination:
            raise RuntimeError(f"DSH profile 已存在其他来源的 {name}")
        dependencies = profile_manifest.setdefault("dependencies", {})
        bundles = profile_manifest["dsh"]["profile"]["bundles"]
        if name not in dependencies and name not in bundles:
            bundles.append(name)
        dependencies[name] = "link:" + str(destination)
    profile_manifest_tmp = manifest_path.with_suffix(".json.tmp")
    profile_manifest_tmp.write_text(json.dumps(profile_manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    profile_manifest_tmp.replace(manifest_path)
    patch = root / "execution.patch.yml"
    patch.write_text(f"- id: session-persistence-jsonl\n  config:\n    root: {p(session_dir)}\n    compression: none\n", encoding="utf-8")
    return patch


def _save_callback_token(root, token):
    # The Web service may rotate its own token while the shared host continues
    # serving active Worker sessions. Publish a private, complete replacement.
    fd, name = tempfile.mkstemp(dir=root)
    try:
        with os.fdopen(fd, "w") as output:
            output.write(token)
        os.replace(name, root / "callback.token")
    finally:
        Path(name).unlink(missing_ok=True)


def _identity(url, expected):
    try:
        with LOCAL_HTTP.open(url + "/superdot-runtime", timeout=1) as response:
            return json.load(response) == expected
    except (OSError, ValueError, URLError):
        return False


def runtime_identity(root, message_url, model_file):
    model_path = str(Path(model_file).resolve()) if model_file else None
    identity = hashlib.sha256(json.dumps([str(root), model_path]).encode()).hexdigest()
    return {"id": identity, "messageServiceUrl": message_url}


def runtime_ready(root, message_url, model_file, port):
    return _identity(f"http://127.0.0.1:{port}", runtime_identity(root, message_url, model_file))


def ensure_execution_runtime(runtime_dir=None, *, message_url, port=DEFAULT_PORT, execution_token=None, web_token=None, model_env_file=None):
    """Return a ready loopback execution host. Never attach to an unrelated listener."""
    parsed = urlsplit(message_url)
    if parsed.scheme != "http" or parsed.hostname not in {"127.0.0.1", "localhost", "::1"} or parsed.path not in {"", "/"} or parsed.username or parsed.query or parsed.fragment:
        raise ValueError("消息服务必须使用本机 HTTP 源地址")
    message_url = message_url.rstrip("/")
    if not (0 < port < 65536):
        raise ValueError("DSH 端口无效")
    root = Path(runtime_dir).expanduser().resolve() if runtime_dir else runtime_directory()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    url = f"http://127.0.0.1:{port}"
    legacy = {"id": hashlib.sha256(str(root).encode()).hexdigest(), "messageServiceUrl": message_url}
    model_path = Path(model_env_file).resolve() if model_env_file else None
    expected = runtime_identity(root, message_url, model_path)
    if web_token is not None or not (root / "callback.token").exists():
        _save_callback_token(root, web_token or os.environ.get("NOTICEHUB_WEB_TOKEN", ""))
    from main import acquire_lock

    deadline = time.monotonic() + 150
    while True:
        if _identity(url, expected):
            return url
        lock = acquire_lock(root / "startup.lock")
        if lock:
            break
        if time.monotonic() >= deadline:
            raise RuntimeError("等待共享 DSH 启动超时")
        time.sleep(.2)
    try:
        if _identity(url, expected):
            return url
        with socket.socket() as sock:
            if sock.connect_ex(("127.0.0.1", port)) == 0:
                if _identity(url, legacy):
                    raise RuntimeError("执行端仍在使用旧配置，请退出执行端后重启 SuperDot。")
                raise RuntimeError(f"端口 {port} 已由其他进程或其他项目使用")
        cli = _command()
        patch = _prepare(root, message_url)
        env_names = {"HOME", "PATH", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "USERPROFILE"}
        if os.name == "nt":
            # Python normalizes Windows environment keys to uppercase.
            env_names = {name.upper() for name in env_names} | {"COMSPEC", "PATHEXT", "LOCALAPPDATA", "APPDATA"}
        env = {k: v for k, v in os.environ.items() if k in env_names}
        env.update(DSH_HOME=str(root / "dsh"), SUPERDOT_RUNTIME_ID=expected["id"],
                   SUPERDOT_CALLBACK_TOKEN_FILE=str(root / "callback.token"), DSH_PERMISSION_MODE="workspace-write")
        if model_path:
            env["SUPERDOT_MODEL_ENV_FILE"] = str(model_path)
        endpoint_file = root / "model-endpoint.txt"
        if endpoint_file.is_file():
            endpoint = endpoint_file.read_text(encoding="utf-8").strip()
            if urlsplit(endpoint).scheme not in {"https", "http"}:
                raise ValueError("模型服务地址必须使用 HTTP(S)")
            env["DEEPSEEK_BASE_URL"] = endpoint
        if os.environ.get("NOTICEHUB_LLM_MODEL"):
            env["HNU_EXECUTION_MODEL"] = os.environ["NOTICEHUB_LLM_MODEL"]
        execution_token = execution_token or os.environ.get("NOTICEHUB_EXECUTION_TOKEN") or runtime_execution_token(root)
        for key, value in (("NOTICEHUB_EXECUTION_TOKEN", execution_token), ("NOTICEHUB_WEB_TOKEN", web_token)):
            if value is None:
                value = os.environ.get(key)
            if value:
                env[key] = value
        log = root / "host.log"
        with open(os.open(log, os.O_CREAT | os.O_WRONLY | os.O_APPEND, 0o600), "ab") as output:
            process = subprocess.Popen([*cli, "web", "--patch", str(patch), "--host", "127.0.0.1",
                                        "--port", str(port), "--no-open"], cwd=root, env=env,
                                       stdin=subprocess.DEVNULL, stdout=output, stderr=output, start_new_session=os.name != "nt",
                                       creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        for _ in range(180):
            if _identity(url, expected):
                (root / "host.pid").write_text(str(process.pid))
                return url
            if process.poll() is not None:
                break
            time.sleep(.25)
        if process.poll() is None:
            process.terminate()
        raise RuntimeError(f"共享 DSH 插件启动失败，详见 {log}")
    finally:
        lock.close()
