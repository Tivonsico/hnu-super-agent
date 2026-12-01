# SuperDot

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

## グループの依頼を、自動で納品。

グループのメッセージがタスクになり、成果物がデスクトップに届きます。

![授業の連絡から期末レポートのチケットを作成](docs/readme/chat-to-ticket.webp)

## チケット一覧

チケットには元の依頼、実行履歴、成果物がまとまります。元の依頼を開くと、きっかけになった投稿を確認できます。

![SuperDot](docs/readme/workbench.webp)

## メッセージがチケットになるまで

メッセージサービスが対象の投稿を前後の会話や添付先の情報とまとめます。Router は原文と既存のチケット候補を確認し、新規作成か追記を選びます。

![メッセージがチケットになるまで](docs/readme/workflow.webp)

## ワークスペースでできる3つの操作

### 受信ルールを選ぶ

購読設定でチャットや授業を選びます。キーワード、送信者、収集時間の設定によって対象の投稿と前後の範囲が決まります。

![受信ルールを選ぶ](docs/readme/subscriptions.webp)

### 情報を追加して作業を再開する

追加情報は同じ Worker セッションに届きます。不足していた情報がそろうと解除の記録が追加され、元の保留理由も履歴に残ります。

![情報を追加して作業を再開する](docs/readme/follow-up.webp)

### 成果物を確認する

Worker はチケットの作業領域にある artifacts にファイルを保存します。利用者は成果物を確認して完了にするか、修正を依頼できます。

<p align="center"><a href="docs/readme/delivery.webp"><img width="640" alt="成果物を確認する" src="docs/readme/delivery.webp"></a></p>


## 実行と保存

メッセージサービスはパッケージと配送状態を SQLite に保存します。実行ホストは ID を永続キューに保存して受領を通知し、Router を呼び出します。再送は同じ ID で識別します。

チケットの履歴は JSONL に追記します。チケットごとに同じ Worker セッションで順に処理し、別のチケットは並行して実行できます。

## ソースから起動

macOS で Git、Python 3.12、Node.js 24.9 以降、npm、DeepSeek Harness Web CLI を用意します。

```sh
git clone https://github.com/Tivonsico/hnu-super-agent.git
cd hnu-super-agent/message-layer
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
test -e .env || cp .env.example .env
.venv/bin/python main.py run
```

起動ログの URL をブラウザーで開きます。初回は実行プラグインをインストールしてビルドします。DSH でモデルを設定し、チャネルを接続したら設定画面でチャットや授業を選んで保存します。

### 接続確認

受信箱で対象のパッケージを確認し、チケット一覧を開きます。既存のホストにはメッセージサービスの .env で NOTICEHUB_EXECUTION_URL を指定します。ポートは NOTICEHUB_WEB_PORT で変更できます。

[イラスト出典 · 鲸鲸计较](https://xn--pssy23gqgbz2d718b.com/works/deepseek202611200001.html)
