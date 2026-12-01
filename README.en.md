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

[Cover sticker source · 鲸鲸计较](https://xn--pssy23gqgbz2d718b.com/works/deepseek202611200001.html)
