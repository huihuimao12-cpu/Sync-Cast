# SyncCast · 原生高刷多人同步投屏软件

一款专为**高分辨率、高刷新率显示器**（如 2K 165Hz、4K 高刷）打造的轻量级局域网与异地同步投屏工具。  
**零外部 npm 依赖、零前端构建步骤、朋友端完全免安装**——打开浏览器输入链接即可观看原画画面并实时语音连麦。

> [!IMPORTANT]
> **🚀 跨网流畅使用必看（强烈推荐直接用下方永久网址）**
>
> 👉 **官方永久在线版：[https://huihuimao12-cpu.github.io/Sync-Cast/](https://huihuimao12-cpu.github.io/Sync-Cast/)**
>
> - **不用下载代码、不用装 Node.js、不用开任何公网穿透**，房主和朋友直接点开这个网址即可跨网高清直连，彻底告别海外免费穿透 `429` 限流、中途断线与卡顿！
> - **所有人共用这个网址安全吗？会不会卡？** 完全安全也不互抢网速——网页纯在各自浏览器本地运行，每个 6 位房间口令独立 **AES-256-GCM 端到端加密**，画面点对点直传，不经过任何第三方视频服务器。
> - **下载本机版（`SyncCast.bat`）的用户**：为了获得 Windows 真实 2K/4K 165Hz 物理分辨率探测而下载运行时，软件已**默认内置上述官方永久网址**作为邀请入口（无需自己部署）；如果你 Fork 了本项目并开启了自己的 GitHub Pages / 腾讯 EdgeOne Pages，也可以随时在界面里改成你自己的网址。

![SyncCast 系统架构与跨网音视频数据流](./docs/architecture.png)

---

## 核心特性

- **原生分辨率与高帧率采集**：Windows 端通过 Per-Monitor DPI API（`display_info.py`）直接读取物理像素与刷新率，绕过 125%～150% 系统缩放；前端采用 `resizeMode: 'none'` 与 SDP 高码率解锁直通（单人默认最高 60 Mbps，可调至 120 Mbps）。
- **单人原画 ↔ 6 人同房动态调度**：1 位观众时保持原生分辨率与满刷新率；2～6 位观众同时在线时自动分层平衡码率与帧率，2 人起优先协商 H.264 硬件编码（NVENC）并独立执行单连接拥塞降载，防止单个弱网观众拖垮全房。
- **实时语音连麦与防回声**：内置 `AudioWorklet` 实时回声门限（`echo-gate-worklet.js`），远端语音直挂 DOM `<audio>` 播放；支持说话自动压低共享伴音、单人独立音量微调与文字聊天。
- **全新去隧道架构 · 免穿透加密云信令（告别 429 与穿透断连）**：
  - 内置零依赖纯 JS **端到端加密云信令**（`public/cloud-signaling.js`，MQTT-over-WSS + 房间专属 `AES-256-GCM` 加密），默认直连 **EMQX 国内节点**并支持多节点自动热备——不再依赖脆弱的海外免费穿透工具（`pinggy` / `trycloudflare`），彻底告别校园网 `429` 限流与中途 `Connection reset`；
  - 支持 **纯静态网页零后端运行**：已附带 [pages.yml](./.github/workflows/pages.yml)，开启 GitHub Pages（或导入国内免费 CDN 如腾讯 EdgeOne Pages / Cloudflare Pages）即可获得永久 `https://` 网址，**房主和朋友双方均无需下载安装任何软件**，打开网页即可开房/观看（二维码 100% 浏览器本地绘制）；
  - **IPv6 + IPv4 双栈全能 P2P 直连 + 一键网络体检**：内置国内 IPv4 STUN（QQ / 小米 / B站）与支持 IPv6 / 443 端口的双栈 STUN（Cloudflare / Nextcloud / Hot-Chilli），充分利用中国移动/联通/电信 5G 与校园网/家庭宽带原生公网 IPv6 直连；内置「检测当前网络直连能力」按钮，2 秒识别公网 IPv6 与代理 TUN 冲突；
  - 同时完整保留 `SyncCast.bat` 本地增强伴侣（提供 Windows 2K/4K 165Hz 物理像素探测、局域网直连、传统公网穿透及可选 Cloudflare 免费 1TB/月 TURN 443 兜底）。
- **清爽观影体验**：浅色「Starry Mist」工作台配深星空低延迟视频画框，观众端支持适应屏幕 / 1:1 原画切换、原画 PNG 截图与禁用实时模糊的高刷全屏 HUD。

---

## 环境要求与平台支持

| 端 | 平台支持 | 环境要求 |
| :--- | :--- | :--- |
| **发起端（房主）** | **Windows 10/11（推荐）**；macOS / Linux 可运行（屏幕参数回退为浏览器推算） | **必需**：[Node.js](https://nodejs.org/) `>= 18.0`（推荐 20 LTS）<br>**可选**：Python 3（仅用于 Windows 物理 DPI 硬件读取，及 `--https` 局域网自签名证书） |
| **观看端（朋友）** | Windows / macOS / Linux / Android / iOS | **零安装**：现代浏览器（Chrome / Edge / Safari）直接打开邀请链接即可 |

---

## 快速开始

### 方式一：直接打开官方永久在线版（⭐ 最推荐 · 零安装、永不 429 / 不断线）

1. **直接打开**：**[https://huihuimao12-cpu.github.io/Sync-Cast/](https://huihuimao12-cpu.github.io/Sync-Cast/)**
2. 房主点「发起投屏」→ 选择屏幕与声音 → 复制链接或 6 位口令发给朋友；
3. 朋友用电脑/手机浏览器直接打开链接即可加入观看和语音连麦，全程走 **EMQX 国内端到端加密云信令 + IPv6/IPv4 双栈原画 P2P 直连**！

> **想部署一套属于你自己的永久网址？**  
> Fork 本仓库后进入 **Settings → Pages → Source** 选择 **`GitHub Actions`**（已附带 `.github/workflows/pages.yml`），30 秒即可生成你自己的永久网址；若希望国内无梯子手机加载更快，也可将仓库导入免费国内 CDN **腾讯 EdgeOne Pages / Cloudflare Pages**（发布目录填 `public`）。

### 方式二：本机启动增强版（Windows 物理 2K/4K 高刷探测 + 局域网直连）

1. 下载代码（`git clone https://github.com/huihuimao12-cpu/Sync-Cast.git` 或点击 **Code → Download ZIP** 解压）；
2. **Windows（推荐）**：直接双击项目根目录的 **`SyncCast.bat`**（零 `npm install`），自动识别 Windows 真实物理分辨率与 165Hz 刷新率；
   - 软件**默认已开启「免穿透加密云信令」并内置官方永久网址**，开箱即可跨网使用，也可在输入框随时改成你自己部署的 Pages 网址；
3. **macOS / Linux / 命令行**：`node launch.mjs`（局域网自签名 HTTPS：`pip install -r requirements.txt && node launch.mjs --https`）。

---

## 异地跨网观看指南（全部在应用内操作）

不同网络环境的推荐组合如下，你可以按自己的情况直接选择：

| 你的网络情况 | 入口方式（怎么发链接） | 画面与声音传输方式 | 说明 |
| :--- | :--- | :--- | :--- |
| **全新去隧道架构（最推荐·永不 429）** | 直接打开已部署的 **GitHub Pages / 腾讯 EdgeOne Pages 永久网址**（或本机选「免穿透加密云信令」） | **EMQX 国内端到端加密云信令** + **IPv6 / IPv4 双栈原画 P2P 直连** | **告别海外穿透工具与中途断线**，国内 5G 流量/校园网/家庭宽带免梯直连，画面不绕海外 |
| **极严苛防火墙兜底（进阶可选）** | 同上 | 展开「TURN 中继」填入 **Cloudflare 免费 1TB/月 TURN**（自动切 443 TLS 中继） | 适合双方既无 IPv6 又遇极严对称 NAT，或房主必须开着代理 TUN 时使用 |
| **本机免部署临时穿透（兼容保留）** | 双击 `SyncCast.bat` 选「传统本机信令 + 穿透」 | 优先 P2P 直连；受阻时自动切内置 WebSocket 隧道直通 | 无需部署任何静态页面，适合临时单次使用 |
| **局域网 / 虚拟局域网直连** | 直接用局域网 IP 或 Tailscale / ZeroTier / 蒲公英 IP | 走本地直连 WebRTC（最高 60–120 Mbps 原画满刷） | 延迟最低、画质最高 |

> **小提示**：
> - 开播前可先点界面上的 **「检测当前网络直连能力」**，2 秒即可查看是否拿到公网 IPv6；若电脑开着 Clash 等代理的 **TUN 虚拟网卡模式**，建议关闭 TUN（可保留普通系统代理）以防劫持直连通道。
> - 走 TURN 中继且多人同看时，建议将房主端「最大码率上限」设为 `15–25 Mbps`，既清晰流畅又节省中继额度。
> - 更多房主与朋友端操作细节（音量平衡、全屏快捷键、常见排障）请查阅 [使用说明书.md](./使用说明书.md)。

---

## 安全边界与隐私说明

- SyncCast 定位为**个人本机自启动的轻量投屏工具**（房间数据纯内存存储），不建议直接部署为公开多租户公网服务器。
- 公网穿透控制（`/api/tunnel/*`）与 Cloudflare 凭证换取（`/api/turn/cloudflare`）仅允许本机回环直连并携带当次启动生成的随机 `X-SyncCast-Token` 访问。
- 在界面填写的 Cloudflare TURN Key 与 cpolar Authtoken 仅保存在本机浏览器与项目目录下的 `.synccast-local.json`（已被 `.gitignore` 忽略），不会上传至任何第三方；在公用电脑使用后，请点击界面中的 **「清空本地凭证」**。

---

## 运行测试

```bash
node --test tests/server.test.mjs
```

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
