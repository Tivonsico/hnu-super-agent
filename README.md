# SuperDot

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

SuperDot 是一个校园消息助手。它从订阅的 QQ、微信、钉钉会话和学习通课程中收集任务，并且自动解决，把原消息、后续补充和交付成果放进同一张工单。

![课程群通知转为期末论文工单](docs/readme/chat-to-ticket.webp)

## 工单工作台

比如群里有人请你查图书馆周六几点开门。打开这张工单，可以看到是谁提的要求，也可以点「查看原始消息」回到当时的上下文。

![SuperDot](docs/readme/workbench.webp)

## 一条消息如何成为工单

消息服务将命中的消息、前后文和附件引用封成一个包。Router 读取原文并查询候选工单，决定新建工单或归入已有工单。

![一条消息如何成为工单](docs/readme/workflow.webp)

## 工作台里的三个操作

### 监听规则

订阅范围决定从哪些会话或课程取消息。关键词、发送者和收集时间决定何时触发、哪些上下文随包投递。

![监听规则](docs/readme/subscriptions.webp)

### 补充与接续

如果原消息没写开馆时间，Worker 会在工单中标出缺少的信息。群里后来补发的公告可以归入这张工单，Worker 便能接着完成提醒。

![补充与接续](docs/readme/follow-up.webp)

### 成果交付

在「交付成果」里下载写好的提醒。时间和内容都正确，就点「确认完成」；需要改动时，可以直接在原工单里补充意见。

<p align="center"><a href="docs/readme/delivery.webp"><img width="640" alt="成果交付" src="docs/readme/delivery.webp"></a></p>


## 执行与存储

消息服务用 SQLite 保存消息包与投递状态。执行宿主将包号写入持久队列后确认接管，Router 在后台处理。同一包号重试时可识别重复投递。

工单节点以 JSONL 追加保存。同一工单复用一个 Worker 会话并顺序处理输入，不同工单可并行执行。

## 从源码启动

以下为 macOS 源码启动方式。先安装 Git、Python 3.12、Node.js 24.9 或更高版本、npm 和 DeepSeek Harness Web CLI。

```sh
git clone https://github.com/Tivonsico/hnu-super-agent.git
cd hnu-super-agent/message-layer
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
test -e .env || cp .env.example .env
.venv/bin/python main.py run
```

在浏览器打开日志中的控制台地址。首次启动会安装并构建执行插件；在 DSH 中配置模型后，连接一个消息渠道，在设置中勾选会话或课程并保存。

### 联调检查

先在收件箱检查命中的原消息包，再到工作台查看对应工单。若已运行独立执行宿主，在消息服务的 .env 中设置 NOTICEHUB_EXECUTION_URL。更换 Web 端口可设置 NOTICEHUB_WEB_PORT。

## 借鉴的开源项目

SuperDot 用到或参考了下面这些项目。它们归各自的作者所有，许可证以各自的仓库为准。

| 项目 | 用在哪里 |
| --- | --- |
| [NapCat](https://github.com/NapNeko/NapCatQQ) | QQ 接入。消息服务通过它的 OneBot 接口收群消息、读群列表和群聊历史。它要由使用者自己装进桌面 QQ，本仓库不含它的代码。上游已在 2026-11-12 停止发布。 |
| [群务台 notice-hub](https://github.com/ExpertKT/notice-hub) | 消息服务的前身。`message-layer` 由它发展而来，沿用它的 PolyForm Noncommercial 许可。 |
| [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) | 桌面桌宠。`message-layer/packaging/desktop-pet/` 是针对它 0.4.9 版的接入补丁，界面里的部分鲸鱼娘贴图也取自它。代码采用 MIT，角色形象采用 CC BY-NC-SA 4.0，出处见 [NOTICE.md](message-layer/noticehub/web/web_static/whale/NOTICE.md)。 |
| [dsh-superagent](https://github.com/deepseek-ai/dsh-superagent-prototype) | 执行层的原型。SuperDot 的 Router / Worker 编排和工单流程沿用它的设计，`execution-layer/dsh-superagent-prototype/` 是它的副本，随执行插件一起安装，MIT 许可。 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | 执行宿主。`execution-layer/deepseek-harness/` 是它的副本，MIT 许可，基于 [Cordis](https://github.com/cordiverse/cordis)。 |

其余依赖列在 `message-layer/requirements.txt` 和 `execution-layer/deepseek-harness/THIRD_PARTY_NOTICES.md`。

## 许可

本仓库采用 [PolyForm Noncommercial 1.0.0](LICENSE)：个人和非商业使用免费，商业使用需要取得权利人授权。某个目录里另有 LICENSE 的，以那份为准。

SuperDot 供个人学习使用，请只读取本人账号的数据。QQ 接入依赖的 NapCat 要由使用者自己安装，相应风险由使用者承担。QQ、微信、钉钉、学习通是各自公司的产品，与本项目没有关联。

[首图表情包出处 · 鲸鲸计较](https://xn--pssy23gqgbz2d718b.com/works/deepseek202611200001.html)
