#!/bin/sh
set -eu
root=$(CDPATH='' cd "$(dirname "$0")" && pwd)
: "${SUPERDOT_LAUNCHER_HOME:=$HOME/Library/Application Support/SuperDot}"
export SUPERDOT_LAUNCHER_HOME
runtime="$SUPERDOT_LAUNCHER_HOME/source-runtime"
export UV_PYTHON_INSTALL_DIR="$runtime/python" UV_CACHE_DIR="$runtime/cache" PYTHONUTF8=1
uv="$runtime/uv-0.12.17"
tmp=''
finish() {
    status=$?
    if [ -n "$tmp" ]; then rm -rf "$tmp"; fi
    if [ "$status" -ne 0 ]; then
        printf '\nSuperDot 启动失败。请查看上方提示，修复后再次打开 SuperDot。\n' >&2
        if [ -t 0 ]; then printf '按回车关闭。'; read -r _unused || true; fi
    fi
}
trap finish EXIT
umask 077
mkdir -p "$runtime"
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
    /usr/bin/curl --fail --location --retry 2 --proto '=https' "https://files.pythonhosted.org/packages/$asset" -o "$tmp/uv.zip"
    (cd "$tmp" && printf '%s  uv.zip\n' "$sha" | /usr/bin/shasum -a 256 -c -)
    /usr/bin/unzip -p "$tmp/uv.zip" 'uv-0.12.17.data/scripts/uv' > "$tmp/uv"
    chmod 700 "$tmp/uv"
    mv -f "$tmp/uv" "$uv"
fi
cd "$root/message-layer"
"$uv" run --no-config --no-project --managed-python --python 3.12.14 -- python -I packaging/source/bootstrap.py "$uv"
