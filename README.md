# Reply Sound & iOS Keep-Alive（酒馆回复提示音扩展）

适用于 SillyTavern / 云酒馆（`funnycups/Luker`）的第三方扩展程序，同时支持 **PC 网页端** 与 **iOS Safari 网页端**。

## 核心功能
- **AI 回复完成提示音**：监听酒馆回复完成事件，自动过滤用户手动中止与切换聊天导致的误触，并内置去重防双响。
- **零依赖内置音效 + 自定义音频**：
  - 内置 4 款 Web Audio API 合成音：清脆风铃、柔和铃声、清亮水滴、双音和弦；
  - 支持上传本地音频文件（≤ 2MB）或填写外链 URL，支持音量滑块与一键试听。
- **切回前台自动补播**：后台或锁屏期间云端完成落盘的新回复，切回网页时自动补播一次。
- **独立「iOS 网页端持续音频保活」开关**：
  - 开启即持续循环播放一段极微弱非零振幅（约 -84 dB，人耳不可闻）的 `<audio>` 音频流以维持 iOS Safari 后台活跃；
  - 刷新页面后若被自动播放策略拦截，将在首次触碰屏幕时自动静默激活；
  - 若期间被视频/音乐等其他 App 抢占音频焦点，切回网页或再次触碰时自动续播；
  - 关闭开关即刻暂停并释放音频会话。

## 文件结构
- `manifest.json`：SillyTavern 扩展清单
- `index.js`：提示音引擎、事件监听、iOS 持续音频保活与设置面板逻辑
- `style.css`：扩展设置面板样式（适配 PC 与 iOS 触屏）

## 部署方式（验收确认后）
将本目录 `st-reply-sound` 复制到 SillyTavern 的第三方扩展目录并刷新网页即可：
- 全局安装：`<SillyTavern根目录>/public/scripts/extensions/third-party/st-reply-sound/`
- 单用户安装：`<SillyTavern根目录>/data/<用户名>/extensions/st-reply-sound/`

## iOS Safari 使用提醒
1. 机身侧边静音键开启时，iOS 会将网页音频静音。
2. 开启「持续音频保活」后，锁屏界面会显示 `SillyTavern 后台保活` 媒体卡片；若切去刷视频/听歌，保活音频会被系统暂停，切回酒馆页面即可自动恢复。
