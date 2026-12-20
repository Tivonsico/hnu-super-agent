# web_static

网页静态资源由 `webapp.py` 直接读取，开发者和浏览器都使用这里的文件。

| 路径 | 作用 |
| --- | --- |
| `page.html` | 主页面的 HTML、CSS 和大量页面交互；它是单文件巨页。 |
| `js/ticket-art.js` | 工单图标分类和三套本地 SVG 插图，供工作台和外观设置预览共用。 |
| `fonts/` | 随工作台提供的 WOFF2 字体及对应的 SIL OFL 1.1 授权文件。 |
| `studio/studio.css` | 工单、收件箱、设置和弹窗的界面风格。 |
| `js/settings.js` | 设置表单、推送配置和来源选择。 |
| `js/guide.js` | QQ 接入引导、二维码刷新和群选择。 |
| `js/pair.js` | 手机配对和防火墙状态。 |
| `js/announce.js` | 顶栏铃铛与本机通知面板。 |
| `js/notice.js` | 本机通知卡片与详情弹窗。 |
| `js/lab-rules.js` | 实验室规则表单和关键词控件。 |
| `manifest.webmanifest` | PWA 名称、图标和启动属性。 |
| `icon.svg` | PWA 和网页图标。 |

没有前端构建步骤，改外置脚本后刷新即可看到新文件；`page.html` 由运行中的 Python 进程导入时读入，改它要重载自己的开发实例。HTTPS 下 service worker 可能返回缓存壳，遇到旧内容先强制刷新。改 `page.html` 或脚本后跑 `.\.venv\Scripts\python.exe -X utf8 -m unittest tests.test_web_static_assets tests.test_ui_browser`，浏览器用例需 `NH_REQUIRE_BROWSER=1`。

## 工作台字体

以下字体按 SIL Open Font License 1.1 分发，打包时保留各自的 `fonts/*-OFL.txt`。前端使用重新命名的 WOFF2 子集。黑体、文楷、宋体收录 GB 2312 和界面用字，缺字由系统字体补齐。像素字只收录品牌和五组问候语。

| 文件 | 原始字库 | 用途 |
| --- | --- | --- |
| Sans.woff2 | [Noto Sans SC 2.004](https://github.com/google/fonts/tree/main/ofl/notosanssc) | 日常阅读、经典便签和像素物语的工单 |
| Hand.woff2 | [霞鹜文楷 Medium 1.530](https://github.com/lxgw/LxgwWenKai/releases/tag/v1.530) | 手绘贴纸标题 |
| Pixel.woff2 | [方舟像素字体 12px 简中比例版](https://github.com/TakWolf/ark-pixel-font/releases/tag/2026.11.10) | 像素物语标识和问候语 |
| Serif.woff2 | [Noto Serif SC 2.003](https://github.com/google/fonts/tree/main/ofl/notoserifsc) | 雅致静物标题 |
