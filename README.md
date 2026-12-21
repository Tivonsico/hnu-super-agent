<p align="center">
  <img src="message-layer/noticehub/web/web_static/whale/brand-still.png" width="76" alt="SuperDot 大肥鱼">
</p>

<h1 align="center">SuperDot</h1>

<p align="center">
  <strong>大事小事，一键清零。</strong><br>
  抓取 QQ、微信、钉钉、学习通的消息，无论是作业、实验、报告、签到，<br>
  SuperDot 都能按你的习惯自动处理好，把结果呈现给你。
</p>

<p align="center">
  免费开源 · 纯本地运行 · Agent 新手友好
</p>

<p align="center">
  <a href="README.md">简体中文</a> ·
  <a href="README.zh-TW.md">繁體中文</a> ·
  <a href="README.en.md">English</a> ·
  <a href="README.ja.md">日本語</a> ·
  <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  <a href="#穿针引线持续追踪">核心功能</a> ·
  <a href="#下载后启动">下载启动</a> ·
  <a href="#我可以做什么">参与共建</a> ·
  <a href="#借鉴的开源项目">开源致谢</a>
</p>

<p align="center">
  <img src="docs/readme/workbench.png" width="880" alt="SuperDot 工单工作台">
</p>

---

## 穿针引线，持续追踪

四个软件的消息，跨越多天、多群聊，SuperDot 会把同一件事的消息整理在一起，用同一张工单，整洁地交付成果。

- **自动归并**：消息服务把命中的原文、前后文和附件封包，Router 决定新建工单或归入已有工单，后续补充和换模板都会自动接续。
- **过程可查**：打开任意工单就能看到完整节点记录、卡点提示和交付成果；满意就点「确认完成」，要改直接在原工单里说。

<p align="center">
  <img src="docs/readme/workflow.webp" width="840" alt="从一条群消息到一份交付文件">
</p>

<p align="center">
  <img src="docs/readme/ticket-detail.png" width="880" alt="工单详情、节点过程与成果交付">
</p>

## 四种界面，随你切换

自带四套风格主题、字体与本地插画——**经典便签**、**手绘贴纸**、**像素物语**、**雅致静物**，在设置页随时切换。

<p align="center">
  <img src="docs/readme/themes.png" width="880" alt="四种界面风格预览">
</p>

## 桌角有只大肥鱼，随时叫你

SuperDot 接入开源桌宠系统 [dsh-pet](https://github.com/PC2005-cloud/dsh-pet)，动作丰富，萌趣可爱。不需要一直切回网页，成果生成、卡点审批、余额偏低都会在桌角及时提醒，也能直接在便签里交代新任务。

<p align="center">
  <img src="message-layer/noticehub/web/web_static/whale/guide-wave.png" height="92" alt="大肥鱼打招呼">
  &nbsp;&nbsp;&nbsp;
  <img src="message-layer/noticehub/web/web_static/whale/done.png" height="92" alt="大肥鱼完成提醒">
  &nbsp;&nbsp;&nbsp;
  <img src="message-layer/noticehub/web/web_static/whale/inbox.png" height="92" alt="大肥鱼收到新消息">
  &nbsp;&nbsp;&nbsp;
  <img src="message-layer/noticehub/web/web_static/whale/hello.png" height="92" alt="大肥鱼待审批提醒">
</p>

<p align="center">
  <img src="docs/readme/settings.png" width="880" alt="主题与大肥鱼桌宠设置">
</p>

## 四层记忆，越用越懂你

只记你亲口说过的习惯，滤掉群聊杂音，实时更新。

| 层级 | 这一步做什么 | 说明 |
| --- | --- | --- |
| **01 留住原话** | 只记你亲口说的话 | 群通知和这一次的临时修改留在原工单，不写进长期记忆 |
| **02 记成笔记** | 确认完成后再整理 | 去掉一次性课程名与日期，整理成干净的记忆笔记并保留出处 |
| **03 归纳习惯** | 分清平时和例外 | 攒够笔记先问你同意再整理，合并重复项、单独列出例外规则 |
| **04 自动复用** | 下次直接照着做 | 新工单到来时自动区分平时习惯与例外场景，直接按你的要求交付 |

## 收件箱与本地架构

收件箱保留原始消息包、来源、补采入口和日期筛选，所有数据均留在本机。

<p align="center">
  <img src="docs/readme/inbox.png" width="880" alt="收件箱与多渠道消息筛选">
</p>

- **本地存储**：消息服务使用 SQLite 保存消息包与投递状态，重试时可识别重复投递；工单节点以 JSONL 追加保存。
- **并发执行**：执行宿主将包号写入持久队列后由 Router 分派，同一工单复用一个 Worker 会话顺序处理，不同工单并行执行。

## 下载后启动

从 GitHub 下载或克隆仓库后，直接双击根目录的启动文件即可。启动器会自动准备 Python、Node、DSH 和项目依赖。

- **macOS**：双击 `SuperDot.command`（或 `00_双击启动_SuperDot.command`）
- **Windows**：双击 `SuperDot.cmd`

首次启动需要联网，可能需要几分钟；完成后浏览器会自动打开工作台，按向导填写模型密钥、连接消息渠道并勾选要监听的会话或课程即可使用。

如果下载依赖较慢或卡住，关闭启动器后在仓库根目录执行以下命令启用国内镜像：

```bash
./SuperDot.command --mirror
```

<details>
<summary>联调与高级配置</summary>

- 排查链路时，先在「收件箱」确认命中的原消息包，再到「工单」页查看对应工单与节点记录。
- 若运行独立执行宿主，在 `message-layer/.env` 中设置 `NOTICEHUB_EXECUTION_URL`。
- 如需更换 Web 端口，设置 `NOTICEHUB_WEB_PORT`。

</details>

## 我可以做什么？

SuperDot 开源免费，欢迎大家一起把它做得更好用：

- **上传校园插件**：把常用的校园工具做成插件传上来，其他同学一键安装。
- **整理资料与 Skill**：把散在群里的实验指南和复习笔记存进来，自己和 AI 都能查。
- **其他方式参与贡献**：写代码、提建议、画贴图、帮忙测试我们都欢迎。

## 借鉴的开源项目

SuperDot 用到或参考了以下开源项目，归各自作者所有，许可证以原仓库为准：

| 项目 | 用在哪里 |
| --- | --- |
| [NapCat](https://github.com/NapNeko/NapCatQQ) | QQ 接入。消息服务通过它的 OneBot 接口收群消息、读群列表和群聊历史。需由使用者自行装入桌面 QQ，本仓库不含其代码（上游已于 2026-11-12 停止发布）。 |
| [群务台 notice-hub](https://github.com/ExpertKT/notice-hub) | 消息服务的前身。`message-layer` 由它发展而来，沿用 PolyForm Noncommercial 许可。 |
| [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) | 桌面桌宠。`message-layer/packaging/desktop-pet/` 是针对 0.4.9 版的接入补丁，界面中的部分鲸鱼娘静态贴图也取自该项目。代码采用 MIT，角色形象采用 CC BY-NC-SA 4.0，出处见 [NOTICE.md](message-layer/noticehub/web/web_static/whale/NOTICE.md)。 |
| [dsh-superagent](https://github.com/deepseek-ai/dsh-superagent-prototype) | 执行层原型。SuperDot 的 Router / Worker 编排和工单流程沿用其设计，`execution-layer/dsh-superagent-prototype/` 为其副本（MIT 许可）。 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | 执行宿主。`execution-layer/deepseek-harness/` 为其副本（MIT 许可），基于 [Cordis](https://github.com/cordiverse/cordis)。 |

其余依赖列在 `message-layer/requirements.txt` 与 `execution-layer/deepseek-harness/THIRD_PARTY_NOTICES.md`。

## 许可

本仓库采用 [PolyForm Noncommercial 1.0.0](LICENSE)：个人与非商业使用免费，商业使用需另行取得授权。某个目录中另有 `LICENSE` 的，以该目录为准。

SuperDot 仅供个人学习使用，请仅读取本人账号的数据。QQ 接入依赖的 NapCat 需自行安装并承担相应风险。QQ、微信、钉钉、学习通均为各自所属公司的产品，与本项目无关联。
