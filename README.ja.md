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

## 参考にしたオープンソースプロジェクト

SuperDot は以下のプロジェクトを利用、または参考にしています。各プロジェクトの権利は各作者に帰属し、ライセンスは各リポジトリの定めに従います。

| プロジェクト | 使いみち |
| --- | --- |
| [NapCat](https://github.com/NapNeko/NapCatQQ) | QQ 接続。メッセージサービスはその OneBot インターフェースでグループメッセージを受け取り、グループ一覧と履歴を読み取ります。利用者が自分でデスクトップ QQ に組み込むもので、このリポジトリにそのコードは含まれません。上流は 2026-11-12 に公開を終えました。 |
| [notice-hub](https://github.com/ExpertKT/notice-hub) | メッセージサービスの前身。`message-layer` はここから発展したもので、同じ PolyForm Noncommercial ライセンスを引き継いでいます。 |
| [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) | デスクトップマスコット。`message-layer/packaging/desktop-pet/` はバージョン 0.4.9 向けの接続パッチで、画面内のクジラのスタンプの一部もここから取っています。コードは MIT、キャラクター画像は CC BY-NC-SA 4.0 です。出典は [NOTICE.md](message-layer/noticehub/web/web_static/whale/NOTICE.md)。 |
| [dsh-superagent](https://github.com/deepseek-ai/dsh-superagent-prototype) | 実行層の原型。SuperDot の Router / Worker のオーケストレーションとチケットの流れはその設計に沿っています。`execution-layer/dsh-superagent-prototype/` はそのコピーで、実行プラグインと一緒にインストールされます。MIT ライセンス。 |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | 実行ホスト。`execution-layer/deepseek-harness/` はそのコピーで、MIT ライセンス、[Cordis](https://github.com/cordiverse/cordis) を基盤にしています。 |

その他の依存関係は `message-layer/requirements.txt` と `execution-layer/deepseek-harness/THIRD_PARTY_NOTICES.md` に記載しています。

## ライセンス

このリポジトリは [PolyForm Noncommercial 1.0.0](LICENSE) です。個人利用と非商用利用は無料で、商用利用には権利者の許諾が必要です。ディレクトリに独自の LICENSE がある場合は、そちらに従います。

SuperDot は個人の学習用です。自分のアカウントのデータだけを読み取ってください。QQ 接続が依存する NapCat は利用者が自分でインストールするもので、それに伴うリスクは利用者が負います。QQ、WeChat、DingTalk、学習通（Chaoxing）は各社の製品であり、本プロジェクトとは関係ありません。

[イラスト出典 · 鲸鲸计较](https://xn--pssy23gqgbz2d718b.com/works/deepseek202611200001.html)
