# SuperDot

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md)

## 그룹 채팅에서 시작해 결과물까지.

그룹 메시지가 할 일로 등록되고, 완성된 결과물이 데스크톱에 도착합니다.

![수업 공지를 기말 과제 티켓으로 등록](docs/readme/chat-to-ticket.webp)

## 티켓 작업 공간

티켓마다 원래 요청과 실행 기록, 결과 파일을 모아 둡니다. 원래 요청을 열면 작업을 시작한 메시지를 확인할 수 있습니다.

![SuperDot](docs/readme/workbench.webp)

## 메시지가 작업 티켓이 되기까지

메시지 서비스가 조건에 맞는 메시지를 앞뒤 대화 및 첨부 파일 참조와 함께 묶습니다. Router는 원문과 기존 티켓 후보를 읽고 새로 만들거나 기존 티켓에 추가합니다.

![메시지가 작업 티켓이 되기까지](docs/readme/workflow.webp)

## 작업 공간의 세 가지 기능

### 수신 규칙 선택

구독 설정에서 채팅방이나 강좌를 선택합니다. 키워드, 보낸 사람, 수집 시간 설정에 따라 어떤 메시지를 선택하고 어디까지 대화를 포함할지가 정해집니다.

![수신 규칙 선택](docs/readme/subscriptions.webp)

### 정보 추가 및 작업 재개

추가 자료는 같은 Worker 세션으로 전달됩니다. 누락된 조건이 충족되면 해제 기록을 덧붙이며 원래 대기 사유도 남습니다.

![정보 추가 및 작업 재개](docs/readme/follow-up.webp)

### 결과물 확인

Worker는 티켓 작업 공간의 artifacts 디렉터리에 파일을 저장합니다. 사용자는 결과 파일을 내려받아 완료 처리하거나 수정을 요청할 수 있습니다.

<p align="center"><a href="docs/readme/delivery.webp"><img width="640" alt="결과물 확인" src="docs/readme/delivery.webp"></a></p>


## 실행 및 저장

메시지 서비스는 패키지와 전송 상태를 SQLite에 저장합니다. 실행 호스트는 ID를 영구 큐에 저장하고 수신을 확인한 뒤 Router를 호출합니다. 재전송은 같은 ID로 식별합니다.

티켓 이벤트는 JSONL에 추가합니다. 같은 티켓의 입력은 하나의 Worker 세션에서 순서대로 처리하며 다른 티켓은 동시에 실행할 수 있습니다.

## 소스에서 실행

macOS에서 Git, Python 3.12, Node.js 24.9 이상, npm, DeepSeek Harness Web CLI를 설치합니다.

```sh
git clone https://github.com/Tivonsico/hnu-super-agent.git
cd hnu-super-agent/message-layer
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
test -e .env || cp .env.example .env
.venv/bin/python main.py run
```

시작 로그의 콘솔 주소를 브라우저에서 엽니다. 처음 실행할 때 플러그인을 설치하고 빌드합니다. DSH에서 모델을 설정하고 채널을 연결한 뒤 설정에서 채팅방이나 강좌를 선택해 저장합니다.

### 연결 확인

수신함에서 패키지를 확인한 다음 작업 공간에서 해당 티켓을 엽니다. 기존 실행 호스트를 쓴다면 메시지 서비스의 .env에 NOTICEHUB_EXECUTION_URL을 지정하세요. 콘솔 포트는 NOTICEHUB_WEB_PORT로 바꿀 수 있습니다.

## 참고한 오픈 소스 프로젝트

SuperDot는 아래 프로젝트를 사용하거나 참고했습니다. 각 프로젝트의 권리는 저자에게 있으며 라이선스는 각 저장소를 따릅니다.

| 프로젝트 | 사용한 곳 |
| --- | --- |
| [NapCat](https://github.com/NapNeko/NapCatQQ) | QQ 연동. 메시지 서비스는 NapCat의 OneBot 인터페이스로 그룹 메시지를 받고 그룹 목록과 기록을 읽습니다. 사용자가 직접 데스크톱 QQ에 설치해야 하며, 이 저장소에는 NapCat 코드가 없습니다. 업스트림 프로젝트는 2026-11-12에 배포를 중단했습니다. |
| [notice-hub](https://github.com/ExpertKT/notice-hub) | 메시지 서비스의 전신. `message-layer`가 여기서 발전했으며 같은 PolyForm Noncommercial 라이선스를 따릅니다. |
| [dsh-pet](https://github.com/PC2005-cloud/dsh-pet) | 데스크톱 펫. `message-layer/packaging/desktop-pet/`은 0.4.9 버전용 연동 패치이고, 화면의 고래 스티커 일부도 여기서 가져왔습니다. 코드는 MIT, 캐릭터 이미지는 CC BY-NC-SA 4.0입니다. 출처는 [NOTICE.md](message-layer/noticehub/web/web_static/whale/NOTICE.md). |
| [dsh-superagent](https://github.com/deepseek-ai/dsh-superagent-prototype) | 실행 계층의 원형. SuperDot의 Router / Worker 오케스트레이션과 티켓 흐름은 이 프로젝트의 설계를 따르며, `execution-layer/dsh-superagent-prototype/`는 이 프로젝트의 사본으로 실행 플러그인과 함께 설치됩니다. MIT 라이선스. |
| [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) | 실행 호스트. `execution-layer/deepseek-harness/`는 이 프로젝트의 사본으로 MIT 라이선스이며 [Cordis](https://github.com/cordiverse/cordis)를 기반으로 합니다. |

그 밖의 의존성은 `message-layer/requirements.txt`와 `execution-layer/deepseek-harness/THIRD_PARTY_NOTICES.md`에 있습니다.

## 라이선스

이 저장소는 [PolyForm Noncommercial 1.0.0](LICENSE)입니다. 개인 및 비상업적 사용은 무료이며, 상업적 사용은 권리자의 허락이 필요합니다. 디렉터리에 별도의 LICENSE가 있으면 그것을 따릅니다.

SuperDot는 개인 학습용입니다. 자기 계정의 데이터만 읽어 주세요. QQ 연동이 의존하는 NapCat은 사용자가 직접 설치해야 하며, 이에 따른 위험은 사용자가 부담합니다. QQ, 위챗, 딩톡, 초성(학습통)은 각 회사의 제품이며 이 프로젝트와 관련이 없습니다.

[표지 스티커 출처 · 鲸鲸计较](https://xn--pssy23gqgbz2d718b.com/works/deepseek202611200001.html)
