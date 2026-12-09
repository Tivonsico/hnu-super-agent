$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
if (-not $env:SUPERDOT_LAUNCHER_HOME) {
    $env:SUPERDOT_LAUNCHER_HOME = Join-Path $env:LOCALAPPDATA 'SuperDot'
}
$runtime = Join-Path $env:SUPERDOT_LAUNCHER_HOME 'source-runtime'
$env:UV_PYTHON_INSTALL_DIR = Join-Path $runtime 'python'
$env:UV_CACHE_DIR = Join-Path $runtime 'cache'
$env:PYTHONUTF8 = '1'
$mirrorFirst = $env:SUPERDOT_DOWNLOAD_MIRROR -eq 'cn'
if ($mirrorFirst) {
    Write-Host '本次启动优先使用国内下载镜像。'
} else {
    Write-Host '下载卡住时，按 Ctrl+C，然后在仓库根目录的终端输入 .\SuperDot.cmd --mirror，再按回车。'
}
$uv = Join-Path $runtime 'uv-0.12.17.exe'
[IO.Directory]::CreateDirectory($runtime) | Out-Null
if (-not (Test-Path -LiteralPath $uv -PathType Leaf)) {
    $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
    if ($arch -notin @('AMD64', 'ARM64')) { throw "Unsupported Windows architecture: $arch" }
    # Use the x64 Python and dependency wheels on Windows 11 ARM via x64 emulation.
    $asset = '54/19/1d5009571cecd0b1c4260823e95dc0c11ccc9429ad0a7cadebab855886cc/uv-0.12.17-py3-none-win_amd64.whl'
    $hash = '7a14aafc5d5816cebfb8b61b8529fe6f9b99210363523fe2a9d441e757bd3cb7'
    Write-Host '正在下载 SuperDot 启动工具……'
    $tmp = Join-Path $runtime ([guid]::NewGuid().ToString())
    [IO.Directory]::CreateDirectory($tmp) | Out-Null
    try {
        $zip = Join-Path $tmp 'uv.zip'
        $ProgressPreference = 'SilentlyContinue'
        $verified = $false
        $bases = @('https://files.pythonhosted.org/packages', 'https://pypi.tuna.tsinghua.edu.cn/packages')
        if ($mirrorFirst) { [Array]::Reverse($bases) }
        foreach ($base in $bases) {
            Write-Host "正在从 $base 下载启动工具……"
            try {
                Invoke-WebRequest -UseBasicParsing "$base/$asset" -OutFile $zip -TimeoutSec 120
                if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash -eq $hash) {
                    $verified = $true
                    break
                }
                Write-Warning "$base 下载校验失败。"
            } catch {
                Write-Warning "$base 下载失败。"
            }
        }
        if (-not $verified) { throw '启动工具下载失败，请检查网络后重新打开 SuperDot。' }
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($zip, $tmp)
        $binary = Join-Path $tmp 'uv-0.12.17.data\scripts\uv.exe'
        try { [IO.File]::Move($binary, $uv) }
        catch [IO.IOException] { if (-not [IO.File]::Exists($uv)) { throw } }
    } finally {
        Remove-Item -LiteralPath $tmp -Recurse -Force
    }
}
Set-Location -LiteralPath (Join-Path $PSScriptRoot '..\..')
$pythonVersion = 'cpython-3.12.14-windows-x86_64-none'
$pythonMirror = 'https://cdn.npmmirror.com/binaries/python-build-standalone'
# Suppress the expected lookup failure without redirecting native stderr into a PowerShell error.
& $uv python find --quiet --no-config --managed-python --no-python-downloads $pythonVersion | Out-Null
if ($LASTEXITCODE -ne 0) {
    Write-Host '正在准备 SuperDot 的 Python 运行环境……'
    $install = @('python', 'install', '--no-config', '--no-bin', '--no-registry')
    if ($mirrorFirst) {
        & $uv @install --mirror $pythonMirror $pythonVersion
        if ($LASTEXITCODE -ne 0) { & $uv @install $pythonVersion }
    } else {
        & $uv @install $pythonVersion
        if ($LASTEXITCODE -ne 0) { & $uv @install --mirror $pythonMirror $pythonVersion }
    }
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
& $uv run --no-config --no-project --managed-python --no-python-downloads --python $pythonVersion -- python -I packaging/source/bootstrap.py $uv
exit $LASTEXITCODE
