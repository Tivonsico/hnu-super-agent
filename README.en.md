# SuperDot

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

## From group chat to delivery.

A message becomes a task. The finished work comes straight to your desktop.

![A course announcement becomes a term-paper ticket](docs/readme/chat-to-ticket.webp)

## Ticket workspace

Each ticket groups its source, execution history and files. Open the original request to inspect the message that triggered it.

![SuperDot](docs/readme/workbench.webp)

## How a message becomes a ticket

The message service packages a matching message with its context and attachment references. The Router reads the source and checks candidate tickets before creating or updating a ticket.

![How a message becomes a ticket](docs/readme/workflow.webp)

## Three actions in the workspace

### Choose what to listen for

Subscriptions select chats or courses. Keywords, sender filters and collection windows determine which messages trigger a package and how much context it carries.

![Choose what to listen for](docs/readme/subscriptions.webp)

### Add context and resume work

Follow-up messages return to the same Worker session. When new evidence resolves a blocker, the Worker appends a resolution record and preserves the original event.

![Add context and resume work](docs/readme/follow-up.webp)

### Review the deliverables

The Worker writes files to the ticket workspace’s artifacts directory. Users can download the current files, approve them or request changes.

<p align="center"><a href="docs/readme/delivery.webp"><img width="640" alt="Review the deliverables" src="docs/readme/delivery.webp"></a></p>


## Execution and storage

The message service stores packages and delivery state in SQLite. The host acknowledges a package after persisting its ID in a queue, then runs the Router in the background. Retries reuse the package ID for deduplication.

Ticket events are appended to JSONL. One Worker session processes inputs in order for each ticket. Separate tickets can run concurrently.

## Run from source

On macOS, install Git, Python 3.12, Node.js 24.9 or later, npm and the DeepSeek Harness Web CLI.

```sh
git clone https://github.com/Tivonsico/hnu-super-agent.git
cd hnu-super-agent/message-layer
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
test -e .env || cp .env.example .env
.venv/bin/python main.py run
```

Open the console URL printed at startup. The first run installs and builds the execution plugins. Configure a model in DSH, connect a channel, then select and save a chat or course in Settings.

### Verify the connection

Look for the matching package in the inbox, then its ticket in the workspace. To use an existing host, set NOTICEHUB_EXECUTION_URL in the message service’s .env file. NOTICEHUB_WEB_PORT sets the console port.

## Open-source projects we build on

SuperDot uses or draws on the projects below. Each belongs to its own authors and keeps its own license.

| Project | Where it is used |
| --- | --- |
| [NapCat](https://github.com/NapNeko/NapCatQQ) | QQ access. The message service receives group messages and reads group lists and history through its OneBot interface. Users install it into desktop QQ themselves, and this repository contains none of its code. The upstream project stopped publishing on 2026-11-12. |
| [notice-hub](https://github.com/ExpertKT/notice-hub) | The predecessor of the message service. `message-layer` grew out of it and keeps its PolyForm Noncommercial license. |
| [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) | Desktop pet. `message-layer/packaging/desktop-pet/` is an integration patch for version 0.4.9, and some of the whale-girl stickers in the interface come from it. Code under MIT, character art under CC BY-NC-SA 4.0; see [NOTICE.md](message-layer/noticehub/web/web_static/whale/NOTICE.md). |
| [dsh-superagent](https://github.com/deepseek-ai/dsh-superagent-prototype) | The prototype behind the execution layer. SuperDot's Router / Worker orchestration and ticket flow follow its design; `execution-layer/dsh-superagent-prototype/` is a copy of it and is installed with the execution plugins. MIT licensed. |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | Execution host. `execution-layer/deepseek-harness/` is a copy of it, under MIT and built on [Cordis](https://github.com/cordiverse/cordis). |

Other dependencies are listed in `message-layer/requirements.txt` and `execution-layer/deepseek-harness/THIRD_PARTY_NOTICES.md`.

## License

This repository is licensed under [PolyForm Noncommercial 1.0.0](LICENSE): free for personal and noncommercial use, while commercial use needs permission from the rights holders. Where a directory has its own LICENSE, that one applies.

SuperDot is for personal learning. Only read data from accounts you own. NapCat, which QQ access relies on, is installed by users themselves, and the risks that come with it are theirs. QQ, WeChat, DingTalk and Chaoxing are products of their respective companies and are not affiliated with this project.

[Cover sticker source · 鲸鲸计较](https://xn--pssy23gqgbz2d718b.com/works/deepseek202611200001.html)
