#!/bin/sh
set -eu
root=$(CDPATH='' cd "$(dirname "$0")" && pwd)
case "$#:${1-}" in
    0:) ;;
    1:--mirror) export SUPERDOT_DOWNLOAD_MIRROR=cn ;;
    *) printf '用法：%s [--mirror]\n' "$0" >&2; exit 2 ;;
esac
: "${SUPERDOT_LAUNCHER_HOME:=$HOME/Library/Application Support/SuperDot}"
export SUPERDOT_LAUNCHER_HOME
runtime="$SUPERDOT_LAUNCHER_HOME/source-runtime"
export UV_PYTHON_INSTALL_DIR="$runtime/python" UV_CACHE_DIR="$runtime/cache" PYTHONUTF8=1
uv="$runtime/uv-0.12.17"
tmp=''
finish() {
    status=$?
    if [ -n "$tmp" ]; then rm -rf "$tmp"; fi
    if [ "$status" -ne 0 ] && [ "$status" -ne 130 ] && [ "$status" -ne 143 ]; then
        printf '\nSuperDot 启动失败。请查看上方提示，修复后再次打开 SuperDot。\n' >&2
        if [ -t 0 ]; then printf '按回车关闭。'; read -r _unused || true; fi
    fi
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
umask 077
mkdir -p "$runtime"
if [ "${SUPERDOT_DOWNLOAD_MIRROR:-}" = cn ]; then
    echo '本次启动优先使用国内下载镜像。'
else
    echo '下载卡住时，按 Ctrl+C，然后在仓库根目录的终端输入 ./SuperDot.command --mirror，再按回车。'
fi
if [ ! -x "$uv" ]; then
    case "$(uname -m)" in
        arm64)
            asset=3d/1f/b617a27538bf631e488e2918f02dc22c210ce095baa01e50a3f85cf29621/uv-0.12.17-py3-none-macosx_11_0_arm64.whl
            sha=c33d2fb4fb407678e2da3907376e7f5a7a38ae11e53d608bb7be70c1ecb6f223 ;;
        x86_64)
            asset=e9/14/caf9651b360d432e04bd682af98cf27011d5f80724d1756c152294d8df69/uv-0.12.17-py3-none-macosx_10_12_x86_64.whl
            sha=66d89d88ca5c9539ba09bbc1edf0247d38ee5ad6b2481d8922efa33079d9e130 ;;
        *) echo '当前 Mac 的处理器不受支持。' >&2; exit 1 ;;
    esac
    echo '正在下载 SuperDot 启动工具……'
    tmp=$(mktemp -d "$runtime/.uv.XXXXXX")
    official=https://files.pythonhosted.org/packages
    domestic=https://pypi.tuna.tsinghua.edu.cn/packages
    if [ "${SUPERDOT_DOWNLOAD_MIRROR:-}" = cn ]; then
        set -- "$domestic" "$official"
    else
        set -- "$official" "$domestic"
    fi
    verified=0
    for base in "$@"; do
        printf '正在从 %s 下载启动工具……\n' "$base"
        if /usr/bin/curl --fail --location --proto '=https' --connect-timeout 8 \
                --max-time 120 --speed-time 15 --speed-limit 1024 "$base/$asset" -o "$tmp/uv.zip" &&
                (cd "$tmp" && printf '%s  uv.zip\n' "$sha" | /usr/bin/shasum -a 256 -c -); then
            verified=1
            break
        fi
    done
    if [ "$verified" -ne 1 ]; then
        echo '启动工具下载或校验失败。请检查网络后重试。' >&2
        exit 1
    fi
    /usr/bin/unzip -p "$tmp/uv.zip" 'uv-0.12.17.data/scripts/uv' > "$tmp/uv"
    chmod 700 "$tmp/uv"
    mv -f "$tmp/uv" "$uv"
fi
cd "$root/message-layer"
python_version=3.12.14
python_mirror=https://cdn.npmmirror.com/binaries/python-build-standalone
if ! "$uv" python find --no-config --managed-python --no-python-downloads "$python_version" >/dev/null 2>&1; then
    echo '正在准备 SuperDot 的 Python 运行环境……'
    if [ "${SUPERDOT_DOWNLOAD_MIRROR:-}" = cn ]; then
        "$uv" python install --no-config --no-bin --mirror "$python_mirror" "$python_version" ||
            "$uv" python install --no-config --no-bin "$python_version"
    else
        "$uv" python install --no-config --no-bin "$python_version" ||
            "$uv" python install --no-config --no-bin --mirror "$python_mirror" "$python_version"
    fi
fi
"$uv" run --no-config --no-project --managed-python --no-python-downloads --python "$python_version" -- \
    python -I packaging/source/bootstrap.py "$uv"
