# 安装与升级

装完之后长这样：一个 `QQ-Notice-Hub.exe`，双击它启动服务、打开网页、在右下角放一个托盘图标。之后所有操作都在网页里做。

建议让 agent 来装：把这一段发给它，或者让它直接接手这台电脑。

## Windows：解压包

1. 从 [Releases](https://github.com/ExpertKT/notice-hub/releases) 下 `QQ-Notice-Hub.zip`。
2. 解压到你想放的位置，例如 `D:\notice-hub`。别在压缩包里直接双击 exe，也别把 exe 单独拖出去——`_internal`、`_launcher_internal` 这些运行时目录要跟它在一起。
3. 双击 `QQ-Notice-Hub.exe`。第一次会生成 `.env`、启动服务、打开浏览器，并在桌面建一个快捷方式。
4. 防火墙弹窗选「允许访问」，勾上「专用网络」。手机扫码和日历订阅都要靠它，点「取消」手机就连不上。
5. 页面里按向导走：扫码登录 QQ → 勾选要盯的群 → 保存。

首次启动要几秒。托盘图标出现就说明服务起来了。开启「开机启动 SuperDot」时，打包版会登记安装目录下的托盘启动器。Windows 源码版使用默认配置时会登记 SuperDot.cmd。

### 从源码跑

使用仓库自带的源码启动器时，首次安装依赖需要联网。默认源失败后会尝试国内镜像。下载卡住时，可按 Ctrl+C，然后在仓库根目录运行以下命令，优先使用国内镜像。

| 系统 | 命令 |
|---|---|
| macOS | `./SuperDot.command --mirror` |
| Windows | `.\SuperDot.cmd --mirror` |

这次启动会优先通过清华镜像下载 uv 和 Python 依赖，通过 npmmirror 下载 Python 解释器、Node 与 npm 依赖。启动桌宠时，npm 依赖和 Electron 也会优先使用国内镜像；即使工作台复用了已运行的消息服务，这次选择仍会生效。uv、Python 解释器和 Node 版本及哈希校验沿用原有配置。Windows 首次下载 uv 时，每个下载源最多等待 120 秒。已安装的组件会直接复用。源码启动后，macOS 会在后台运行本机看门狗，服务异常退出后自动重启；Windows 继续使用计划任务看门狗。源码启动后，也可从本机的「设置 → 首次配置」重启或退出消息服务。

```powershell
git clone https://github.com/ExpertKT/notice-hub.git
cd notice-hub
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
Copy-Item .env.example .env
.\.venv\Scripts\python.exe main.py doctor   # 检查配置和依赖
.\.venv\Scripts\python.exe main.py run      # 启动，网页端口默认 8766
```

### Linux（Ubuntu / Debian）

```bash
git clone https://github.com/ExpertKT/notice-hub.git ~/notice-hub
cd ~/notice-hub
bash packaging/linux/install.sh
```

装的是用户级 systemd 服务，浏览器打开 <http://127.0.0.1:8766/>。NapCat 要在 Docker 或别的机器上自己跑，Linux 版没有托盘。

### macOS

macOS 暂未适配（安装脚本 `packaging/macos/` 保留但未验证）。

### 安卓 App

在同一个 Releases 页面下 `notice-hub-android-*.apk`。装好后，电脑端「设置 → 手机 App」会显示二维码，用 App 扫它；扫不动就手输那 6 位配对码。

App 是电脑端服务的壳，消息和待办还在电脑上。

## 开机自启

注册脚本就在解压出来的目录根下，在**管理员** PowerShell 里跑 `.\install-task.ps1`；从源码仓库用时它挪到了 `windows\` 子目录，命令相应换成 `.\windows\install-task.ps1`。先空跑看一眼它会注册什么：

```powershell
.\install-task.ps1 -InstallDir '安装目录' -WhatIf
```

确认 `Execute` / `Arguments` 对了，去掉 `-WhatIf` 真注册。它会幂等地建三个计划任务：`NapCat-QQ`、`NoticeHub`、`NapCat-QQ-Watchdog`；机器上如果还留着旧名字 `QQ-Live-Digest`，脚本会顺手删掉，免得开机起两个实例抢同一个端口。卸载用同目录的 `uninstall-task.ps1`（源码仓库里在 `windows\`）。

`NapCat-QQ-Watchdog` 开机跑一次，之后每 5 分钟查一次服务还在不在，没了就拉起来。脚本注册完会再查一遍：任务不在、或者没有重复触发，都会直接说出来，不会当成功。

从托盘点「退出」主动关掉的话，它不会把你拉起来，直到你下次自己启动。

旧版本用的是 `QQ-Live-Digest` 这个名字，装 `NoticeHub` 时会自动删掉旧任务，免得开机起两个实例。

网页「设置」里也有个「开机自动启动群务台」的勾选框，那个只写当前用户的开机启动项，不需要管理员权限，和上面这套计划任务是两回事。

## 升级

下载新的 zip，退出后覆盖安装：

1. 下载新的 zip。
2. 先托盘 →「退出」，把 `QQ-Notice-Hub.exe` 关掉。不关会报「拒绝访问」，因为文件被占着。
3. 解压覆盖到原目录，保留 `.env`、`data\`、`logs\`。
4. 重新双击 `QQ-Notice-Hub.exe`。

当前版本没有网页里的「版本更新」入口，托盘里也只有「重启服务」，升级都走上面的覆盖安装。

覆盖时如果提示「拒绝访问」，多半是旧目录里某个文件被设成只读：右键 → 属性 → 取消「只读」→ 再覆盖一次。

> 只要 `.env` 里的令牌没变，手机网页和 iPhone 日历订阅的地址就没变，不用重新订阅。改过令牌就得重新加一次订阅。

## 日志在哪

| 文件 | 记什么 |
| --- | --- |
| `安装目录\logs\qq-live-digest.log` | 服务本身的运行日志 |
| `安装目录\logs\launcher.log` | 启动器与看门狗：服务退出了、重启了 |

托盘没了但进程还在（少见）：任务管理器结束 `QQ-Notice-Hub.exe`，再双击启动。

## 平台差异

| 能力 | Windows | Linux |
| --- | --- | --- |
| 安装方式 | 解压包双击 | 源码 + `install.sh` |
| 网页界面、推送 | ✅ | ✅ |
| QQ（NapCat）接入 | 内置一键接入 | 自己部署 NapCat |
| 托盘 | ✅ | ❌ |
| 应用内自动更新 | ✅ 检查+下载+安装 | ❌ |
| 读本机微信、钉钉数据库 | ✅ | ❌ |
| 学习通 Cookie 自动读取 | ✅ | 手动粘贴 |

❌ 那几项靠的是 Windows 的系统接口（DPAPI、进程内存、注册表），不是没做适配。macOS 暂未适配（安装脚本 `packaging/macos/` 保留但未验证）。

配置项见 [配置](config.md)，装完怎么用见 [日常使用](use.md)。


## 源码版 QQ 接入

从 GitHub 克隆后，直接双击仓库根目录的 `SuperDot.cmd`（Windows）或
`SuperDot.command`（macOS）。首次启动只会准备运行环境，系统若需要权限会弹出一次命令行授权。

打开「设置 → QQ 接入」，点击「查找本机 QQ」。SuperDot 会读取本机已经配置的 NapCat
Framework，自动探测端口和令牌，连接当前桌面 QQ，并把连接信息保存到本地配置。之后直接勾选要监听的群聊即可，**不需要先退出正在使用的 QQ，也不需要手填端口或令牌**。

Windows 源码启动器默认使用这条 Framework 路径。只有明确要让 SuperDot 管理独立的
NapCat Shell 运行时，才在项目配置中设置 `NOTICEHUB_WINDOWS_QQ_BACKEND=shell`。Shell
模式会接管独立 QQ 资料目录，可能需要退出当前 QQ，属于备用模式。

macOS 可从 `SuperDot.command` 启动。已部署本机修复程序的安装，可在 `~/Library/Application Support/SuperDot/tools/Restart-NapCat.command` 放置可执行的终端入口。SuperDot 只从本机设置页打开该入口，密码按系统提示在终端输入。当前仓库不附带修改桌面 QQ 应用包的安装器。
