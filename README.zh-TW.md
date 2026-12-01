# SuperDot

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

## 群組裡的事，自動交付。

一則群組訊息進入任務清單，處理成果直接送到你的桌面。

![課程群組通知轉為期末論文工單](docs/readme/chat-to-ticket.webp)

## 工單工作台

工作台彙整每張工單的來源、執行紀錄與成果檔案。開啟原始要求即可查看觸發任務的訊息。

![SuperDot](docs/readme/workbench.webp)

## 一則訊息如何成為工單

訊息服務將符合規則的訊息、前後文與附件參照封裝。Router 讀取原文並查詢候選工單，決定建立或併入工單。

![一則訊息如何成為工單](docs/readme/workflow.webp)

## 工作台的三項操作

### 監聽規則

訂閱範圍決定要讀取哪些對話或課程。關鍵字、傳送者與收集時間決定觸發條件及隨包送出的內容。

![監聽規則](docs/readme/subscriptions.webp)

### 補充與接續

後續訊息會送進同一張工單的 Worker 工作階段。資料補齊後，Worker 新增解除紀錄，原先的卡點仍可查閱。

![補充與接續](docs/readme/follow-up.webp)

### 成果交付

Worker 將檔案寫入工單工作區的 artifacts 目錄。使用者可以下載成果、確認完成，或附上修改意見繼續處理。

<p align="center"><a href="docs/readme/delivery.webp"><img width="640" alt="成果交付" src="docs/readme/delivery.webp"></a></p>


## 執行與儲存

訊息服務以 SQLite 保存訊息包及投遞狀態。執行宿主將包號寫入持久佇列後確認接管，再由 Router 處理。重試沿用原包號以辨識重複投遞。

工單節點以 JSONL 依序追加。同一張工單共用一個 Worker 工作階段，各張工單可並行執行。

## 從原始碼啟動

以下為 macOS 步驟。請先安裝 Git、Python 3.12、Node.js 24.9 以上版本、npm 與 DeepSeek Harness Web CLI。

```sh
git clone https://github.com/Tivonsico/hnu-super-agent.git
cd hnu-super-agent/message-layer
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
test -e .env || cp .env.example .env
.venv/bin/python main.py run
```

在瀏覽器開啟記錄中的控制台網址。首次啟動會安裝並建置執行外掛。在 DSH 設定模型，連接訊息管道後選取對話或課程並儲存。

### 串接檢查

先在收件匣確認訊息包，再到工作台查看工單。已有執行宿主時，請在訊息服務的 .env 設定 NOTICEHUB_EXECUTION_URL。網頁連接埠可透過 NOTICEHUB_WEB_PORT 調整。

[首圖貼圖來源 · 鲸鲸计较](https://xn--pssy23gqgbz2d718b.com/works/deepseek202611200001.html)
