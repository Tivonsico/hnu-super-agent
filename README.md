# SuperDot

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

SuperDot 是一个校园消息助手。它从订阅的 QQ、微信、钉钉会话和学习通课程中收集任务，按你的习惯自动处理，把原消息、后续补充和交付成果放进同一张工单。

![](docs/readme/chat-to-ticket.webp)

## 工单工作台

打开工作台，能一眼看到所有待确认、等补充和进行中的事项。点开任意工单，可以看到是谁提的要求、完整节点记录，也可以回到当时的原始消息上下文。

![](docs/readme/workbench.webp)

## 一条消息如何成为工单

消息服务将命中的消息、前后文和附件引用封成一个包。Router 读取原文并查询候选工单，决定新建工单或归入已有工单。

![](docs/readme/workflow.webp)

## 工作台里的三个操作

### 监听规则

订阅范围决定从哪些会话或课程取消息。关键词、发送者和收集时间决定何时触发、哪些上下文随包投递。

![](docs/readme/subscriptions.webp)

### 补充与接续

如果原消息缺少关键要求或材料，Worker 会在工单中标出等待补充的卡点。群里后来补发的公告可以归入这张工单，也可以点「补充工单」继续推进。

![](docs/readme/follow-up.webp)

### 成果交付

在「交付成果」里直接预览或下载生成好的文件。内容没问题就点「确认完成」；需要改动时，点「还有问题」在原工单里补充意见。

## 执行与存储

消息服务用 SQLite 保存消息包与投递状态。执行宿主将包号写入持久队列后确认接管，Router 在后台处理。同一包号重试时可识别重复投递。

工单节点以 JSONL 追加保存。同一工单复用一个 Worker 会话并顺序处理输入，不同工单可并行执行。

## 下载后启动

从 GitHub 下载或克隆仓库后，直接打开仓库根目录的启动文件即可。启动器会自动准备 Python、Node、DSH 和项目依赖。

- macOS 双击 `SuperDot.command`，也可以双击 `00_双击启动_SuperDot.command`。
- Windows 双击 `SuperDot.cmd`。

首次启动需要联网，可能需要几分钟。启动完成后浏览器会自动打开工作台。按照首次配置向导填写模型密钥，进入「设置 → QQ 接入」点击「查找本机 QQ」即可复用当前桌面 QQ，勾选要监听的会话或课程并保存。首次运行若系统要求权限，只需在弹出的命令行完成一次授权。

如果下载卡住，关闭启动器后在仓库根目录运行 `./SuperDot.command --mirror`，启动器会优先使用国内镜像。

### 联调检查

先在收件箱检查命中的原消息包，再到工作台查看对应工单。若已运行独立执行宿主，在消息服务的 .env 中设置 NOTICEHUB_EXECUTION_URL。更换 Web 端口可设置 NOTICEHUB_WEB_PORT。

## 借鉴的开源项目

SuperDot 用到或参考了下面这些项目。它们归各自的作者所有，许可证以各自的仓库为准。

| 项目 | 用在哪里 |
| --- | --- |
| [NapCat](https://github.com/NapNeko/NapCatQQ) | QQ 接入。消息服务通过它的 OneBot 接口收群消息、读群列表和群聊历史。Windows 未修改原版 `NapCat.Framework.zip`（v4.18.42）内置于 [message-layer/packaging/napcat/](message-layer/packaging/napcat/NOTICE.md)，遵循其原许可证（[LICENSE](message-layer/packaging/napcat/LICENSE)，Copyright © 2024 Mlikiowa，仅限非商业使用）。上游已在 2026-11-12 停止发布。 |
| [群务台 notice-hub](https://github.com/ExpertKT/notice-hub) | 消息服务的前身。`message-layer` 由它发展而来，沿用它的 PolyForm Noncommercial 许可。 |
| [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) | 桌面桌宠。`message-layer/packaging/desktop-pet/` 是针对它 0.4.9 版的接入补丁，界面里的部分鲸鱼娘贴图也取自它。代码采用 MIT，角色形象采用 CC BY-NC-SA 4.0，出处见 [NOTICE.md](message-layer/noticehub/web/web_static/whale/NOTICE.md)。 |
| [dsh-superagent](https://github.com/deepseek-ai/dsh-superagent-prototype) | 执行层的原型。SuperDot 的 Router / Worker 编排和工单流程沿用它的设计，`execution-layer/dsh-superagent-prototype/` 是它的副本，随执行插件一起安装，MIT 许可。 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | 执行宿主。`execution-layer/deepseek-harness/` 是它的副本，MIT 许可，基于 [Cordis](https://github.com/cordiverse/cordis)。 |

其余依赖列在 `message-layer/requirements.txt` 和 `execution-layer/deepseek-harness/THIRD_PARTY_NOTICES.md`。

## 许可

本仓库采用 [PolyForm Noncommercial 1.0.0](LICENSE)：个人和非商业使用免费，商业使用需要取得权利人授权。某个目录里另有 LICENSE 的，以那份为准。

SuperDot 供个人学习使用，请只读取本人账号的数据。QQ 接入依赖的 NapCat 要由使用者自己安装，相应风险由使用者承担。QQ、微信、钉钉、学习通是各自公司的产品，与本项目没有关联。

[首图表情包出处 · 鲸鲸计较](https://xn--pssy23gqgbz2d718b.com/works/deepseek202611200001.html)
