# FurinaNCM

> 轻量、高个性化的网易云音乐 Windows 桌面客户端（Tauri v2 + React 19 + Rust + libmpv），融入水与芙宁娜灵感的「浅澜 / 深海」双水深主题与时间 × 天气氛围。

## Overview

- **Project ID**: `furina-ncm`
- **Status**: `active` — **v0.1.0 Demo**（Phase 1–25 已完成：M1–M3 基线、扁平二次元主题、音频增强与实时频谱律动）
- **Architecture**: Tauri v2（关窗销毁 WebView 进托盘）+ 纯 Rust 常驻内核 + `libloading` 动态加载 `libmpv-2.dll`
- **Target Platform**: Windows Desktop（x64）

## Features (M1–M3)

### M1 — 播放与浅澜/深海基线

- 「浅澜 / 深海」双水深主题 + 620ms 水线潜水/上浮过渡、时间 × 天气氛围、三档动效（静谧 / 轻涟 / 灵动）、失焦 3 秒自动冻结、0.35x–0.5x 分辨率与 30fps 上限。
- 三栏外壳：顶栏（`FurinaNCM · 枫丹水光` + 浅澜/深海切换 + 可选性能浮标 + 登录入口）、按 `sidebar_modules` 裁剪的侧边栏、主内容区、逐字歌词侧栏、底部播放条（红心 / 播放模式 / 上一首·播放暂停·下一首 / rAF 进度条与 seek / 音量 / 音质徽标 / `libmpv` 状态）。
- 扫码登录浮层、每日推荐（播放全部 / 换一批 / 红心 / 不喜欢）、我喜欢与收藏歌单（虚拟列表、4 封面胶囊条、心动模式续播）、逐字 YRC / 行级 LRC 歌词解析与扫光、`cover://` 封面缓存协议、托盘保活、隐藏窗口 SMTC、全局热键。

### M2 — 主力替代功能

- 综合搜索：防抖联想（220ms / 300ms）、单曲 / 歌手 / 专辑 / 歌单 4 标签分页、外点收起联想、关注 / 下载 / 红心。
- 歌手主页（头图简介、关注、热门 50 / 全部单曲 / 专辑分页）、关注与收藏歌手（取消/关注、一键跳转歌手主页）。
- 离线曲库：单队列串行限速下载器（随机冷却防风控）、进度 / 取消 / 重试 / 移除、`lofty` 写入歌名/歌手/专辑/封面/内嵌歌词、本地优先播放路由。
- 音频与主题设置：主题、自定义主色（5 预设 + 取色器）、面板透明度、时间/天气、日落自动潜入深海、三档动效、失焦冻结、性能浮标、5 档音质、WASAPI 独占、侧边栏模块裁剪、下载目录、全局热键校验与保存、恢复默认。

### M3 — 音乐云盘（只读 + 上传）

- **云盘列表与容量**：`/weapi/v1/user/cloud` 分页（已用容量 / 总容量 / `has_more`），顶部容量仪表条（`role="meter"`）。
- **云盘曲目操作**：删除 `/weapi/user/cloud/del`；曲库匹配 `/weapi/cloud/match`（绑定官方曲目 ID 后经 `song_detail` 补全封面 / 标题 / 专辑 / 时长，支持输入 ID 或选择候选 / 官方搜索）；点击曲目即可作为云盘队列播放。
- **上传链路**：读取本地音频并用 `lofty` 提取默认元信息 → 计算文件 MD5 → `/weapi/cloud/upload/check` 秒传校验 → 未命中时 `/weapi/nos/token/alloc` + NOS 4 MiB 分片上传（`nosup-hz1.126.net`，`x-nos-token` 头）→ `/weapi/upload/cloud/info/v2` → `/weapi/cloud/pub/v2` 发布入库；串行 FIFO 队列、进度 / 状态 / 取消 / 重试、迟到进度忽略。
- **桌面端文件选择**：`cloud_pick_audio_files` 调用 Windows 原生多选对话框（`GetOpenFileNameW`）。
- **远程封面缓存**：`cover_cache_remote` 写入 `CoverCache`（公网 http→https、10s 超时、8 MiB 上限、JPG/PNG/GIF/WebP magic 嗅探、缓存命中直返）。
- **设置联动**：侧边栏「我的音乐」新增「音乐云盘」，侧边栏裁剪 8/8 开关；`sidebar_schema=2` 迁移让旧 7 项默认配置自动纳入 `cloud`，且升级后仍可自由裁剪；用户自定义子集不被强制改写。
- **浏览器演示模式**：无登录 / 无 Tauri 环境下 `useCloudStore` 提供完整可交互回退（8 首演示云盘曲目、60 GiB 容量、4 项初始上传队列、示例音频一键入队、MD5 秒传 / NOS 分片 / 发布入库 700ms 状态机、匹配弹窗、删除确认、播放）。

## v0.1.0 Demo 发布说明

- **实时频谱**：3 种孤峰频谱算法（线性 / 峰值 / 平滑）+ 8 滑块实时热更新。
- **专辑封面律动**：正圆封面 + 1:30 小帽子 + 皇冠反转频谱。
- **播放页**：独占窗口播放页 + FLIP 非线性平移 + 底栏沉浸自动隐藏 + Tauri 真全屏。
- **底栏律动**：底栏波浪鼓点单次脉冲。
- **修复**：SignalPath / PlayerBar 弹层防穿模。
- **运行要求**：Windows 10/11 x64 + WebView2 Runtime；**需自备 `libmpv-2.dll`**（不随仓库与 Release 分发，缺失时降级为状态机模式）；本项目为**非官方**网易云音乐客户端，与网易云音乐官方无关。

## Quick Start

### 前置条件

- Windows 10/11 x64、WebView2 Runtime
- Node.js ≥ 20（开发环境验证于 v22）+ pnpm
- Rust 稳定版（开发环境验证于 1.99.1）+ MSVC 生成工具

### 安装与运行

```powershell
pnpm install
pnpm dev                 # 仅前端 Vite 开发预览（浏览器演示模式，http://localhost:1420）
pnpm tauri dev           # 启动完整桌面端（Tauri + Rust 内核）
```

### 测试与质量门禁

```powershell
pnpm test                                # Vitest：29 文件 234 项前端单测
pnpm build                               # tsc && vite build（0 TS 报错）
cd src-tauri
cargo test                               # Rust 单测：243 项（另有 3 项 ignored 为实机联网用例）
cargo clippy --all-targets               # 0 warning / 0 error
pnpm tauri build --no-bundle             # 产出内嵌 dist 的 Windows Release 可执行文件
```

Release 产物：`src-tauri\target\release\furina-ncm.exe`。前端资源已嵌入可执行文件，运行前请先执行 `pnpm build` 以刷新 `dist/` 嵌入内容；直接 `cargo build --release` 未启用 `tauri/custom-protocol`，会因缺少内嵌资源而回退连接 `localhost:1420`。

> 本仓库**不会自动 `git push`**；如需发布请手动确认后推送。

### 全量视觉验收

```powershell
pnpm dev --host 127.0.0.1 --port 1420     # 终端 A：保持开发服务器运行
node scripts/visual-check.mjs --phase=all # 终端 B：Phase 1 + Phase 2 + Phase 3 全量回归
# 也可单独执行：
node scripts/visual-check.mjs --phase=phase1
node scripts/visual-check.mjs --phase=phase2
node scripts/visual-check.mjs --phase=phase3
```

- 截图与诊断报告输出到 `visual-checks/phase1|phase2|phase3/`（每场景 PNG + `report.json`，含 `diagnostics / extra / consoleLogs / smoke`）。
- Phase 3 交付 5 张截图：`cloud_shallows.png`、`cloud_deep_match_modal.png`、`atmosphere_dawn_rain.png`、`settings_deep_custom_accent.png`（均 1280×800）与 `compact_1024_responsive.png`（1024×700），并附带云盘端到端交互冒烟（取消 / 重试、MD5 秒传、NOS 分片、匹配弹窗错误与成功、删除确认、播放、8/8 裁剪）。
- 脚本默认使用系统 Chrome/Edge（可用 `CHROME_PATH` 指定）与 `VISUAL_BASE_URL`（默认 `http://127.0.0.1:1420`）。

### `libmpv-2.dll` 放置方式

`libmpv-2.dll` **不随仓库分发**，程序通过 `libloading` 在运行时动态加载，按以下顺序查找同名文件：

1. 环境变量 `FURINA_MPV_DLL` 指定的完整 DLL 路径（优先级最高）；
2. 可执行文件同级目录：`<exe目录>\libmpv-2.dll`（未打包时即 `src-tauri\target\release\` 或 `src-tauri\target\debug\`）；
3. 可执行文件同级 `libs\` 子目录：`<exe目录>\libs\libmpv-2.dll`；
4. 工作目录下的 `libs\libmpv-2.dll`；
5. 开发便利路径：`src-tauri\libs\libmpv-2.dll`（`cargo run` / `pnpm tauri dev` 时直接生效）。

若 DLL 缺失或缺少所需 9 个导出符号，内核会自动降级为状态机模式（无真实音频输出，播放条显示「libmpv 降级」），不会崩溃；WASAPI 独占选项仅在 libmpv 就绪时可用。

## Project Structure

```
FurinaNCM/
├─ src/                         # React 19 前端（TypeScript + Vite + Zustand）
│  ├─ engine/OceanEngine.ts     # WebGL2 水光引擎
│  ├─ components/               # OceanBackdrop / PlayerBar / LyricPanel / LoginModal
│  ├─ lib/                      # models / demo / demoM2 / demoCloud / settings / lyric / visualParams
│  ├─ stores/                   # ui / player / library / settings / downloads / follow / cloud
│  └─ views/                    # DailyRec / Playlist / Search / Artist / Following / Downloads / Cloud / Settings
├─ src-tauri/                   # Rust 常驻内核（单 bin crate）
│  ├─ src/api/                  # crypto / client / auth / music / cloud / models
│  ├─ src/audio/                # mpv_ffi / engine / queue
│  ├─ src/commands/             # player / auth / library / discover / downloads / cloud / settings
│  ├─ src/download/             # manager / tagger（lofty）
│  ├─ src/lyric/                # YRC/LRC 解析
│  ├─ src/storage/              # db（SQLite）/ settings / cover_cache
│  ├─ src/system/               # tray / smtc / hotkeys
│  └─ libs/                     # 可放置 libmpv-2.dll（不入库）
├─ scripts/visual-check.mjs     # 无头 Chromium 视觉回归 + 交互冒烟
├─ visual-checks/               # 本地视觉验收截图（已 gitignore，不入库）
├─ public/assets/               # 封面与云层 / 焦散素材
├─ prototype/                   # 浅澜/深海 WebGL 光学原型
├─ AGENT_MAP.md                 # AI 快速检索与协作约束
├─ SPEC.md / DESIGN.md          # 技术规格与视觉设计规范
├─ DELIVERY.md                  # Phase 1–25 交付记录
├─ LICENSE                      # MIT License
└─ .project-log/                # 本地 SeedLine 演进时间线（含本机路径，已 gitignore）
```

## Documentation

- `SPEC.md` — 系统架构、模块目录规划、M1–M3 里程碑与网易云接口映射
- `DESIGN.md` — 「浅澜 / 深海」色板、CSS Design Tokens、水线与潜水动效、时间/天气与性能红线
- `AGENT_MAP.md` — AI 快速检索与协作约束地图
- `DELIVERY.md` — Phase 1–25 交付记录（变更文件、测试结果、截图清单与修复项）
- `LICENSE` — MIT License
- `.project-log/events.jsonl` — SeedLine 项目演进时间线（仅本地保留，不随仓库分发）

## Notes

- 未登录 / 浏览器环境自动使用内置演示曲库与演示状态机（云盘、下载、搜索、关注、设置均可在会话内交互；真实网易云接口仅在 Tauri 桌面端且已登录时启用）。
- 视觉截图基于无头 Chromium + SwiftShader 软件渲染，WebGL 帧率与 GPU 占用不代表真机性能。
- 登录态（`%APPDATA%\FurinaNCM\session.enc`）与本地曲库（`furina.db`）均只保存在用户本机，不随仓库分发。

## License & Credits

- **License**：本项目源码以 [MIT License](LICENSE) 发布。
- **非官方声明**：FurinaNCM 是个人维护的非官方第三方客户端，与网易云音乐及其关联公司无任何隶属或合作关系；网易云音乐相关商标与接口归其权利人所有。
- **素材版权**：`assets/`、`public/assets/` 中的芙宁娜（Furina）角色形象与二创素材版权归米哈游（miHoYo）/ 原神（Genshin Impact）所有，仅用于非商业爱好者项目；如权利人提出异议将及时移除。
- **第三方代码**：NCM 格式解析与解密、本地曲库去重、歌单备份等能力均独立重写，**未复用** AGPL-3.0-only 的 ECHO 项目源码（仅参考公开协议说明与交互思路）。
- **第三方组件**：`libmpv-2.dll` 不随仓库分发，请自行按其许可证获取；前端依赖与 Rust crate 的许可证见 `pnpm-lock.yaml` / `src-tauri/Cargo.lock`。