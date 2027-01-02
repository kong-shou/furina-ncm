# FurinaNCM — Delivery Log

## Phase 1 (M1 MVP)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0005` (`feat`, harness `Doubao`, session `FurinaNCM Phase 1 M1 MVP 开发与视觉自检闭环`)

### 变更文件摘要

#### Rust 常驻内核（`src-tauri/src/`）

| 模块 | 文件 | 摘要 |
| :--- | :--- | :--- |
| 网易云协议层 | `api/crypto.rs`, `api/client.rs`, `api/auth.rs`, `api/music.rs`, `api/models.rs`, `api/mod.rs` | 手写 `weapi` / `eapi` / `linuxapi` 加解密；`reqwest` 会话管理、拟真设备头、320ms 串行限流、AES 加密 Cookie 落盘与启动静默恢复；`/login/qr/key` `/login/qr/create` `/login/qr/check` `/user/account`；歌单列表、歌单详情（`trackIds` 200 首分批拉取）、曲目详情、喜欢/喜欢列表、日推、`/song/url/v1` 逐级降级（`jymaster→hires→lossless→exhigh→standard`）、`/lyric/new`、`/scrobble`；统一映射内部领域模型，不向前端透传原始 JSON |
| 歌词解析 | `lyric/parser.rs`, `lyric/mod.rs` | YRC 逐字歌词、LRC 逐行歌词、`tlyric` 翻译合并（≤350ms 对齐）；优先 YRC，缺失自动降级 LRC；提供 `active_line_index` |
| 本地存储 | `storage/db.rs`, `storage/cover_cache.rs`, `storage/mod.rs` | SQLite schema（歌单、曲目、歌单关系、按日期缓存的日推、离线下载表、用户配置）；本地磁盘 LRU 封面缓存与 `cover://` 协议安全处理器（拒绝路径穿越与非法字符） |
| 播放引擎与队列 | `audio/queue.rs`, `audio/engine.rs`, `audio/mod.rs` | `QueueKind::{Normal, Heart}` 普通/心动双队列结构隔离；`PlayerEngine` 状态机、约 15 秒预加载下一首（每曲去重）、切歌/播完自动 `/scrobble` 上报、单曲循环重播、质量切换重置预加载、`_at(now)` 确定性测试变体 |
| 应用状态与 IPC | `state.rs`, `commands/player.rs`, `commands/auth.rs`, `commands/library.rs`, `commands/mod.rs`, `main.rs` | `AppState`（API 客户端、SQLite、封面缓存、预加载流缓存）；25 个 M1 Tauri IPC 命令；`main.rs` 注册 `cover://` 自定义协议、500ms 后台 tick 线程、`CoreEvents`（预加载解析、scrobble 异步上报）；保持关窗真销毁 `WebviewWindow`、隐藏 Win32 HWND SMTC 宿主与托盘保活 |
| 依赖配置 | `src-tauri/Cargo.toml`, `Cargo.lock` | 新增 `reqwest`、`rusqlite`（bundled）、`aes`、`base64`、`md-5`、`rand`、`num-bigint`、`hex`、`tokio`、`chrono` |

#### React 19 前端（`src/`）与验证脚本

| 模块 | 文件 | 摘要 |
| :--- | :--- | :--- |
| 模型 / 工具 | `lib/models.ts`, `lib/demo.ts`, `lib/lyric.ts`, `lib/env.ts`, `lib/visualParams.ts` | 内部领域模型 TS 类型与无损级判定；40 首演示曲库 / 4 个演示歌单 / YRC+LRC 演示歌词；纯函数播放头插值、当前行定位、逐字/逐行扫光进度；URL 查询参数可视化调试钩子 |
| 状态管理 | `stores/player.ts`, `stores/library.ts` | 播放器队列、队列类型、模式、音质、音量、seek 与 IPC 同步；曲库登录态、日推、歌单、喜欢、歌词、扫码轮询、占位二维码与未登录演示曲库回退；修复 `performance.now()` 与 epoch 时间戳混用缺陷，统一使用 `Date.now()` 插值 |
| 视图 | `views/DailyRec.tsx` (+ CSS), `views/Playlist.tsx` (+ CSS) | 每日推荐 hero、一键播放全部、换一批预览、双列曲目卡片与红心；我喜欢/收藏歌单切换、`@tanstack/react-virtual` 虚拟列表、红心切换、心动队列播放、底部说明条 |
| 组件 | `components/PlayerBar.tsx` (+ CSS), `components/LyricPanel.tsx` (+ CSS), `components/LoginModal.tsx` (+ CSS) | PlayerBar 增加红心、播放模式切换、音质切换徽标（仅无损级饰金边）、音量滑块/静音、可点击与方向键 seek 进度条；LyricPanel 接入 `LyricData`，rAF 零 React 重渲染逐字扫光；扫码登录浮层（`qrcode` 二维码、2.2s 轮询、已登录资料/退出、Esc/遮罩关闭） |
| 外壳与样式 | `App.tsx`, `App.module.css`, `main.tsx`, `styles/tokens.css`, `index.html`, `src/engine/OceanEngine.ts` | 左侧导航 + 视图路由、顶部控制条新增用户入口；去除动态背景上所有实时 `backdrop-filter`；提升文字对比度并新增 `--bg-modal` 令牌；修正 GLSL 反向 `smoothstep` 以严格保证 20% 水线；`index.html` 增加 favicon 修复 404 |
| 测试与视觉脚本 | `vite.config.ts`, `package.json`, `src/lib/lyric.test.ts`, `src/stores/player.test.ts`, `src/stores/library.test.ts`, `scripts/visual-check.mjs` | 配置 Vitest（`pnpm test`）与 `pnpm visual`；新增 `qrcode` / `@types/qrcode` / `vitest` / `playwright-core` 依赖 |
| 文档与记录 | `AGENT_MAP.md`, `DELIVERY.md` | 增量更新 Quick Lookup Table；写入本交付记录 |

### 测试与构建结果

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| Rust 编译检查 | `cd src-tauri && cargo check` | 通过，0 error / 0 warning |
| Rust 单元测试 | `cd src-tauri && cargo test` | **46 passed / 0 failed**（crypto 7、client 4、auth 1、music 5、lyric parser 6、storage::db 5、cover_cache 4、queue 5、engine 10） |
| 前端类型检查 + 构建 | `pnpm build`（`tsc && vite build`） | 通过，0 TypeScript 报错；产物 `dist/`（JS 369.30 kB / CSS 39.82 kB） |
| 前端单元测试 | `pnpm test`（`vitest run`） | **24 passed / 0 failed**（3 个测试文件：`lyric.test.ts` 8、`player.test.ts` 9、`library.test.ts` 7） |
| 视觉与交互自检 | `pnpm visual`（`node scripts/visual-check.mjs`） | **4 场景全部 PASS + 交互冒烟 PASS**；无 Console Error、无 pageerror、无 4xx/5xx 资源；仅有 SwiftShader 驱动性能提示 warning（`GPU stall due to ReadPixels`，与页面代码无关） |

### 视觉测试截图清单（`visual-checks/phase1/`，1280×800）

| 文件 | 场景 | 结果 |
| :--- | :--- | :--- |
| `shallows_day_daily.png` | 浅澜 + 晴昼 + 每日推荐（`?theme=shallows&time=day&weather=clear&nav=daily&pos=1100`） | PASS：20% 水线清晰、卡片对齐、无溢出、控制台 0 error |
| `shallows_sunset_playlist.png` | 浅澜 + 落日 + 收藏歌单虚拟列表 + 歌词栏（`nav=playlists&pos=5700`） | PASS：虚拟列表 9+ 行渲染、落日渐变云层、歌词扫光中段可见 |
| `deep_night_lyric.png` | 深海 + 星夜 + 逐字歌词 + 播放条（`theme=deep&time=night&weather=starry&nav=liked&pos=11000`） | PASS：深海对比度良好、歌词逐字扫光、播放条进度/音质徽标可见 |
| `login_modal.png` | 扫码登录浮层（`login=1`） | PASS：二维码清晰、状态/按钮/页脚完整、无遮挡与溢出 |

- 诊断报告：`visual-checks/phase1/report.json`
- 交互冒烟结果：红心切换、播放/暂停、播放模式切换、音质徽标切换、进度条点击 seek、浅澜→深海 620ms 过渡、登录浮层打开/Esc 关闭、切换到收藏歌单渲染 14 个虚拟行 — 全部通过，0 控制台错误。

### 视觉自检发现与修复项

1. **favicon 404**：首屏截图控制台出现 `Failed to load resource: 404`；在 `index.html` 增加 `/assets/default_cover.webp` 图标后 0 error。
2. **歌词当前行换行孤字**：18.5px 当前行在 312px 侧栏折成 "l'e / au" 两行；歌词栏加宽至 320px、当前行字号调整为 17px（常规 15px），所有法语长句单行完整展示。
3. **侧边栏底部状态换行**：`Rust 内核常驻 · 关窗不退出 · 托盘保活` 折行出孤字 "活"；缩短为 `Rust 内核常驻 · 关窗不退出` 并将完整说明放入 `title`。
4. **歌单页底部元信息在水线上对比不足**：底部说明改为半透明胶囊条，提升浅澜落日场景可读性。
5. **登录浮层文案折行不均**：精简副标题与演示状态文案，并增加 `text-wrap: balance`，消除孤字折行。
6. **心动页描述折行孤字**：精简描述为单行展示。
7. **GLSL 反向 `smoothstep` 隐患**：修正 shader 中 20% 水线遮罩与太阳核心光晕的边界方向，保证跨 GPU 行为一致并降低太阳核心亮度。
8. **播放位置时间基准混用**：原 `performance.now() - hostTimestampMs` 与 epoch 毫秒不一致，统一抽离 `interpolatePositionMs` 并使用 `Date.now()`，新增单测覆盖。
9. **诊断脚本误报**：无头检查初版将滚动容器内虚拟列表 overscan 行误判为布局溢出，且页脚选择器命中歌词面板页脚；修正为跳过被滚动祖先裁剪的元素并精确选择顶栏/底栏，复验 offenders=0。

### 已知待办（后续 Phase / M2）

- 真实网易云登录态与在线接口尚未在桌面端实机联调（当前浏览器/无登录场景使用演示曲库回退与占位二维码；已登录态需在 Tauri 运行时验证扫码 803 流程、Cookie 加密落盘恢复与歌单/日推缓存）。
- `libmpv-2.dll` 未随仓库分发，需用户放入 `src-tauri/libs/` 或 exe 同级以启用真实播放；当前自动降级为状态机模式（播放条显示「libmpv 降级」）。
- 综合搜索、关注动态、离线下载、音频/主题设置持久化页为 M2 占位视图；`download/` 管理器、真实 SMTC 元数据/控制、全局热键待实现。
- `auth_qr_check` 二维码过期（code 800）后需用户手动刷新（已支持刷新按钮）；后续可增加自动重建二维码。
- 封面 LRU `cover://` 的远程拉取与写入链路尚未在 UI 中接入真实封面 URL（当前演示封面走 `public/assets/default_cover.webp`）。
- 视觉截图基于无头 Chromium + SwiftShader 软件渲染，WebGL 性能数据不代表真机 GPU；真机 GPU 占用与失焦冻结需在 Windows 桌面实测。

## Phase 2 (M2 Mainline)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0006` (`feat`, harness `Doubao`, session `FurinaNCM Phase 2 M2 主力替代全量开发与视觉自检闭环`, parent `ev_0005`)

### 新增素材

| 素材 | 路径 | 说明 |
| :--- | :--- | :--- |
| 枫丹庭院午后封面 | `assets/cover_garden.webp`, `public/assets/cover_garden.webp` | 以 `default_cover.webp` 为风格参考生图后居裁 512×512 WebP q88（晴空、白蓝欧式水景拱廊、云影；无文字无水印）；原图 `assets/raw/cover_garden_raw.png` |
| 深海星光夜曲封面 | `assets/cover_deep_night.webp`, `public/assets/cover_deep_night.webp` | 同规格 512×512 WebP q88（深海蔚蓝、顶部丁达尔光束、微光气泡）；原图 `assets/raw/cover_deep_night_raw.png` |
| 水线之上的微风封面 | `assets/cover_breeze.webp`, `public/assets/cover_breeze.webp` | 同规格 512×512 WebP q88（海天一线、澄澈浪花、淡金微光）；原图 `assets/raw/cover_breeze_raw.png` |
| 演示封面分配 | `src/lib/demo.ts`, `src/lib/demoM2.ts` | `ALBUM_COVER`：Fontaine OST / Furina Suite → `default`；Fontaine / Fontaine · Aquabus → `garden`；Thalassa → `deep_night`；Clair de Lune → `breeze`；4 个演示歌单 9001–9004 分别对应 4 张封面；40 首曲目四封面均有 ≥3 首命中；日推/演示下载队列混合封面展示 |

### 变更文件摘要

#### Rust 常驻内核（`src-tauri/src/`）

| 模块 | 文件 | 摘要 |
| :--- | :--- | :--- |
| 协议层扩展 | `api/models.rs`, `api/music.rs` | 新增 `ArtistSummary/ArtistDetail/AlbumSummary/AlbumPage/SearchResult/SuggestItem/ArtistSongsPage/FollowedUser/DownloadTask/DownloadState/AppSettings/HotkeySettings`；`AppSettings::sanitize()` 与 `normalize_hex_accent`；新增端点 `intelligence_list`（`/playmode/intelligence/list`，心动队列）、`cloud_search`（`/cloudsearch` 四类分页）、`search_suggest`、`artist_detail/top_songs/songs/albums`、`artist_sublist`、`user_follows`、`toggle_artist_follow`、`dislike_daily` |
| 下载与标签 | `download/mod.rs`, `download/manager.rs`, `download/tagger.rs`（新建） | 单队列串行限速下载器（随机冷却间隔防风控、任务进度/状态机、取消/重试/移除、落盘写 SQLite `downloads` 表）；`lofty 0.26` 写入歌名/歌手/专辑/封面图片/内嵌歌词（`ItemKey::UnsyncLyrics`） |
| 本地优先播放路由 | `state.rs`, `commands/player.rs` | `PlaySource` / `resolve_play_source()`：解析播放音源先查 SQLite `downloads` 有效离线文件→直接交 `libmpv`；未命中再请求 `/song/url/v1` |
| 存储 / 设置 | `storage/db.rs`, `storage/settings.rs`（新建）, `storage/mod.rs` | `settings` KV 表与 `downloads` 表列迁移；完整持久化浅澜/深海、`accent`、面板透明度、时间/天气预设与 `auto_dive`、三档动效、`freeze_on_blur`、`sidebar_modules` 裁剪、音质、`audio_exclusive`、`download_dir`、全局热键、`show_perf_overlay` |
| 系统集成 | `system/hotkeys.rs`（新建）, `system/smtc.rs`, `system/tray.rs`, `system/mod.rs` | 全局热键管理（播放/暂停、上一首、下一首、红心，可自定义与开关，另注册校验命令）；SMTC 与托盘菜单随切歌/播放态同步更新 |
| 音频 / 引擎 | `audio/engine.rs`, `commands/library.rs`, `main.rs`, `commands/mod.rs` | 新增 `audio_exclusive`（WASAPI 独占选项）；日推不喜欢 `daily_dislike`；`main.rs` 接线 48 个 IPC 命令、tick 线程与热键槽 |
| IPC 命令 | `commands/discover.rs`, `commands/downloads.rs`, `commands/settings.rs`（新建） | `intelligence_list`, `search_cloud`, `search_suggest`, `artist_detail/top_songs/songs/albums`, `artist_sublist`, `user_follows`, `toggle_follow`, `daily_dislike`；`download_enqueue/list/cancel/retry/remove`；`get_settings/save_settings/reset_settings/validate_hotkey_input/validate_hotkeys` |
| 依赖配置 | `src-tauri/Cargo.toml`, `Cargo.lock` | 新增 `lofty = "0.26"` 与 windows 特性（Threading / WinRT / KeyboardAndMouse / Media / Media_MediaProperties / Media_Playback） |

#### React 19 前端（`src/`）、测试与脚本

| 模块 | 文件 | 摘要 |
| :--- | :--- | :--- |
| 模型 / 演示数据 / 设置纯函数 | `lib/models.ts`, `lib/demo.ts`, `lib/demoM2.ts`（新）, `lib/settings.ts`（新）, `lib/visualParams.ts` | M2 TS 类型与 `DEFAULT_SETTINGS/DEFAULT_HOTKEYS/SIDEBAR_MODULE_IDS/QUALITY_CYCLE/formatBytes`；4 封面演示分配与 6 歌手演示目录；`demoSearch/demoSuggest/demoArtist*/createDemoDownloads/estimateTrackBytes`；`resolveAutoTime/effectiveTheme/normalizeAccent/clampPanelAlpha/normalizeHotkeyChord/validateHotkeys/sanitizeSettings/applyAppearanceToDocument`；URL 参数扩展 `nav=artist&artist=&name=`、`q=` 并同步 settings store |
| 状态管理 | `stores/settings.ts`（新）, `stores/downloads.ts`（新）, `stores/follow.ts`（新）, `stores/ui.ts`, `stores/library.ts`, `stores/player.ts` | 设置 store（Tauri `get_settings/save_settings` + 浏览器演示，`applySettingsRuntime` 同步 CSS 变量/ui/引擎，450ms 防抖自动保存）；下载队列 store（Tauri `download_*` 或演示 `advanceDemoTasks` 串行状态机，`tagging→done` 本地优先）；关注 store（`artist_sublist/user_follows/toggle_follow`，演示保留会话内切换）；`ui` 增 `freezeOnBlur/nav/artistId/searchSeed/openArtist/openSearch`；`library` 增 `dislikeDaily` |
| 视图 · 新建 | `views/Search.tsx` (+ CSS), `views/Artist.tsx` (+ CSS), `views/Following.tsx` (+ CSS), `views/Downloads.tsx` (+ CSS), `views/Settings.tsx` (+ CSS) | 综合搜索（搜索框、防抖联想下拉、外点收起、4 标签分页、热门搜索整行、关注/下载/红心/跳转歌手）；歌手主页（头图/简介/关注、热门 50 / 全部单曲 / 专辑）；关注与收藏歌手（两列、取消/关注切换、跳转歌手）；离线曲库（队列进度/取消/重试/移除 + 本地优先离线曲库/播放/删除）；音频与主题设置（实时预览主色/主题、透明度、时间天气/日落自动潜入深海、三档动效、失焦冻结、性能浮标、音质、WASAPI 独占、侧边栏裁剪、下载目录、热键校验、保存/恢复默认） |
| 视图 · 精修 | `views/DailyRec.tsx` (+ CSS), `views/Playlist.tsx` (+ CSS), `components/PlayerBar.tsx`, `components/OceanBackdrop.tsx`, `engine/OceanEngine.ts`, `styles/tokens.css` | 每日推荐卡片新增 `⊘ 不喜欢`；歌单页“心动模式 · 以当前曲目续播”与行内歌手点击，收藏歌单 4 封面等宽胶囊条；PlayerBar 使用曲目封面；`freeze_on_blur` 接入引擎；面板透明度 `--user-surface-alpha` 与 `--user-accent` 令牌接入（默认外观不变） |
| 外壳 | `App.tsx`（重写） | 顶栏纯品牌 `FurinaNCM · 枫丹水光`（去 M1 标签）、仅保留浅澜/深海切换 + 可选性能浮标（默认隐藏）+ 账号入口；侧边栏按 `sidebar_modules` 裁剪；路由 `daily/search/following/liked/playlists/offline/artist/settings`（移除 Placeholder）；启动 hydrate 链路；Tauri `furina://hotkey` 监听 |
| 单测 | `lib/settings.test.ts`（新）, `lib/demoM2.test.ts`（新）, `stores/downloads.test.ts`（新） | settings 时间/自动潜入深海/主色/透明度/热键解析/清洗 13 项；封面分配/搜索分页/联想/歌手主页/演示下载 13 项；下载队列串行状态机/取消重试移除/enqueue 去重 7 项 |
| 视觉脚本 | `scripts/visual-check.mjs`（扩展） | 支持 `--phase=phase1|phase2|all`：Phase 1 原 4 场景 + 冒烟保持不变；Phase 2 新增 6 场景截图、品牌去阶段标签/性能浮标默认隐藏/破图/断言检查与 35 项交互冒烟断言（另含联想数/标签数/本地优先徽标数计数断言与 0 error / 0 4xx 检查）；每阶段独立 `report.json` |

### 测试与构建结果

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| Rust 编译检查 | `cd src-tauri && cargo check` | 通过，0 error / 0 warning |
| Rust 单元测试 | `cd src-tauri && cargo test` | **89 passed / 0 failed**（M1 46 + M2 43：新模型/API、下载队列状态机、lofty 标签、本地优先路由、settings 持久化、热键解析、SMTC/托盘等） |
| 前端类型检查 + 构建 | `pnpm build`（`tsc && vite build`） | 通过，0 TypeScript 报错；130 modules，`dist/index-*.js` 445.90 kB（gzip 141.89 kB）/ CSS 91.85 kB（gzip 13.43 kB） |
| 前端单元测试 | `pnpm test`（`vitest run`） | **57 passed / 0 failed**（6 文件：settings 13、demoM2 13、downloads 7、player 9、library 7、lyric 8） |
| 视觉 · Phase 1 回归 | `node scripts/visual-check.mjs --phase=phase1` | 4 场景 PASS + 冒烟 PASS（heart/mode/quality/seek/theme/modal/virtualListRows 14，0 error） |
| 视觉 · Phase 2 | `node scripts/visual-check.mjs --phase=phase2` | **6 场景 PASS + 交互冒烟 35 项布尔断言与计数断言全 PASS**，0 Console Error、0 404、0 破图；仅 SwiftShader 驱动提示 warning（`GPU stall due to ReadPixels`，与页面代码无关） |

### 视觉测试截图清单（`<repo>\visual-checks\phase2\`，1280×800）

| 文件 | 场景 | 结果 |
| :--- | :--- | :--- |
| `search_shallows.png` | 浅澜 + 晴昼 + 综合搜索（输入「枫丹」触发联想下拉 7 项 + 单曲结果 + 计数） | PASS：联想实色不透明、热门搜索整行完整、搜索框 520px、页脚胶囊条可读、无溢出 |
| `artist_deep.png` | 深海 + 星夜 + HOYO-MiX 歌手主页（`nav=artist&artist=1001`） | PASS：圆形金边头像、简介/统计/关注按钮、热门 50 首 / 全部单曲 / 专辑三标签、列表 7 列对齐 |
| `following_shallows.png` | 浅澜 + 晴昼 + 关注与收藏歌手（`nav=following`） | PASS：左收藏歌手 4、右发现更多歌手 2 + 关注用户 4，取消/关注、主页按钮不溢出 |
| `downloads_deep.png` | 深海 + 星夜 + 下载队列与离线曲库（`nav=offline`） | PASS：队列 3（下载中 86% / 排队中 / 失败 + 错误条）、离线 4 条「本地优先」金边徽标、页脚胶囊条完整 |
| `settings_shallows.png` | 浅澜 + 晴昼 + 音频与主题设置（`nav=settings`） | PASS：两列 6 卡（外观/时间天气动效/音质、模块裁剪/下载目录/全局快捷键）+ 底部保存条完整落入 1280×800，无截断；5 个主色、7 个模块、5 档音质、4 组热键 |
| `playlist_multi_covers.png` | 浅澜 + 落日 + 收藏歌单四封面胶囊条与精简顶栏（`nav=playlists`） | PASS：4 张封面等宽完整展示（default / garden / deep_night / breeze），顶栏仅 `FurinaNCM · 枫丹水光` + 浅澜/深海 + 账号 |

- 诊断报告：`visual-checks/phase2/report.json`（含每场景 `diagnostics / extra / consoleLogs` 与 `smoke` 全部断言）；Phase 1 `visual-checks/phase1/report.json` 已同步复验通过。
- 交互冒烟（Phase 2）：品牌无阶段标签、性能浮标默认隐藏、日推不喜欢移除 1 张、搜索联想 7 项 / 4 标签 / 外点收起 / 切「歌手」标签 / 关注切换 / 跳转枫丹歌剧院合唱团主页、歌手页关注切换与专辑标签、关注页收藏歌手与关注用户、关注状态跨页保留、一键跳转 HOYO-MiX、取消/关注切换、离线页入队 / 取消 / 重试 / 删除 / 播放、本地优先徽标 3、我喜欢页心动模式按钮执行、设置页切深海（900ms 水线）、主色 `--user-accent=#1B9E8B`、动效静谧、性能浮标显示/再隐藏、透明度 `--user-surface-alpha` 写入与回退、热键非法阻止保存/合法恢复、保存成功、侧边栏模块裁剪与恢复、恢复默认 — 全部通过，0 控制台错误。

### 视觉与功能自检发现与修复项

1. **联想下拉遮挡标签页首点被拦截**：搜索联想打开时覆盖下方 4 个标签页，点击标签会命中联想项；在 `Search.tsx` 增加 `document` 捕获阶段 `pointerdown` 外部点击收起（早于 blur/click），冒烟新增 `suggestClosedOnOutsideClick` 验证；并把「热门搜索」移出下拉覆盖区、独立整行展示 6 个热词。
2. **关注状态跨页丢失**：在「搜索 / 歌手主页」关注后进入「关注动态」时，`Following` 挂载触发的 `hydrate()` 会把演示目录重置；修复 `stores/follow.ts` 演示分支保留会话内已切换状态，冒烟 `followPersistedIntoFollowing` 通过。
3. **搜索页脚在水线背景上对比不足**：`footNote` 由透明灰字改为玻璃胶囊条（`--bg-panel-glass` + 细边 + `--text-secondary`）并给左侧文案加 ellipsis，浅澜/深海均清晰可读。
4. **联想下拉半透导致底层文字透出**：`--bg-modal` 为 0.985 透明，下方列表亮字透出干扰阅读；改为双层叠加同色底实现视觉实色。
5. **收藏歌单第 4 张封面被横向裁切**：`playlistRail` 内容宽 708px > 容器 676px；`.playlistChip` 由固定 `flex: 0 0 164px` 改为 `flex: 1 1 0; min-width: 0`，四张封面等宽完整展示，副标题自动省略。
6. **设置页下载目录 placeholder 双反斜杠**：JSX 字面量 `\\` 渲染为双反斜杠；修正为单反斜杠 `%USERPROFILE%\Music\FurinaNCM`。
7. **下载页脚文案与可读性**：`footNote` 同步玻璃胶囊条；右注「降噪冷却」修正为「限速冷却 · 防风控」。
8. **下载队列同批重复曲目未去重（单测发现）**：`enqueue` 对同一次提交中的重复曲目仅按入队前快照过滤会重复入队；改为增量 `seen` 集合去重。
9. **演示下载队列并行推进（单测发现）**：`advanceDemoTasks` 在上一任务进入 `tagging` 的同一 tick 就提前启动下一首；改为仅当无 `running/tagging` 任务时才提升 `queued`，保证严格串行。
10. **`sanitizeSettings` 单一来源**：从 `stores/settings.ts` 迁至 `lib/settings.ts` 并清理未用导入，供页面与单测共用，`pnpm build` 0 error。

### 已知待办 / 备注

- Tauri 桌面端实机联调尚待在 Windows 桌面验证：真实扫码登录后的 `/cloudsearch`、歌手/关注、`lofty` 标签落盘、`libmpv` 本地优先真实播放、WASAPI 独占、全局热键系统注册、SMTC/托盘随切歌更新（本次视觉自检运行于浏览器演示模式）。
- `pnpm dev` 在部分 Node 版本下 Vite 仅绑定 `::1`，运行 `scripts/visual-check.mjs`（默认 `http://127.0.0.1:1420`）前请使用 `pnpm dev --host 127.0.0.1` 或设置 `VISUAL_BASE_URL=http://localhost:1420`。
- 截图基于无头 Chromium + SwiftShader 软件渲染；WebGL 性能不代表真机 GPU。

## Phase 3 (M3 Cloud & Release Verification)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0007` (`feat`, harness `Doubao`, session `FurinaNCM Phase 3 M3 音乐云盘与 Release 验收闭环`, parent `ev_0006`)

### 变更文件摘要

#### Rust 常驻内核（`src-tauri/src/`）

| 模块 | 文件 | 摘要 |
| :--- | :--- | :--- |
| 云盘 API 与上传内核 | `api/cloud.rs`（新）, `api/mod.rs` | 纯函数映射与协议辅助：`map_cloud_track` / `map_cloud_page`（`/weapi/v1/user/cloud`，兼容 `data/allSongs/cloudSongs/songs`、`size/maxSize` 容量、`hasMore` 推断、`addTime` 秒→毫秒、封面 http→https、音质标签推导）；`build_del_params` + `map_delete_response`（`/weapi/user/cloud/del`）；`build_match_params` + `map_match_response`（`/weapi/cloud/match`，成功后经 `music::song_detail` 补全官方曲目）；`build_upload_check_params` + `map_upload_check`（`UploadCheck::Instant` / `NeedsUpload`）；`build_nos_alloc_params` + `map_nos_alloc` + `nos_upload_url` + `nos_chunk_ranges`（4 MiB 分片）；`build_upload_info_params` + `map_upload_info`；`build_pub_v2_params` + `map_pub_v2`；`read_local_audio_meta`（`lofty` 读取 title/artist/album/duration/bitrate，回退到文件名）；`md5_file_hex` / `md5_bytes_hex`；纯状态机 `CloudUploadCore`（串行 FIFO、`take_next_queued`、`update_live` 忽略取消后的迟到进度、`cancel`、`retry`）；`CloudUploadManager` 异步串行 worker（登录校验→文件校验→hashing→checking→秒传则 `publishing`→`/weapi/cloud/pub/v2`，未命中则 NOS 分片→`/weapi/upload/cloud/info/v2`→`/weapi/cloud/pub/v2`；失败置 `failed` 并带 error；各 await 点检查 `is_live` 支持取消） |
| 云盘 IPC 命令 | `commands/cloud.rs`（新）, `commands/mod.rs`, `main.rs` | 注册 `cloud_list(limit?, offset?)`、`cloud_delete(song_id)`、`cloud_match(cloud_song_id, target_song_id)`、`cloud_upload_enqueue(paths)`、`cloud_upload_list()`、`cloud_upload_cancel(task_id)`、`cloud_upload_retry(task_id)`、`cloud_pick_audio_files()`（Windows 原生多选对话框 `GetOpenFileNameW`，含 `parse_open_file_buffer` 3 项单测；非 Windows 返回空 vec）；`main.rs` 在 `DownloadManager` 后创建 `CloudUploadManager` 并 `app.manage` + `tauri::async_runtime::spawn(run_worker())`；IPC 总数 48 → 57（另含 `cover_cache_remote`） |
| 数据模型 | `api/models.rs` | `default_sidebar_modules()` 增 `cloud`（8 项：`daily, search, following, liked, playlists, offline, cloud, settings`）；新增 `CloudTrack`、`CloudPage`、`CloudMatchResult`、`CloudUploadTask` |
| 设置迁移 | `storage/settings.rs` | `SETTING_KEYS` 增 `sidebar_schema`；`SIDEBAR_SCHEMA_VERSION = 2` + `LEGACY_SIDEBAR_MODULES_V1`（旧 7 项）+ `upgrade_legacy_sidebar()`；`settings_to_kv` 写入 marker；`load_settings` 仅在无 marker 且 `sidebar_modules` 恰为旧 7 项默认时自动补 `cloud`（用户自定义裁剪不强迫）；新增 3 项单测（默认 8 项顺序、旧默认升级一次且可裁剪、旧自定义子集不被强制加 cloud） |
| 远程封面缓存 | `storage/cover_cache.rs`, `commands/library.rs` | 新增 `MAX_REMOTE_COVER_BYTES`（8 MiB）、`sniff_image_ext`（jpg/png/gif/webp magic）、`is_cacheable_cover_url`、`resolve_remote_fetch_url`（公网 http→https，loopback 保留 http）、`fetch_remote_cover`（缓存命中直返，未命中带 10s 超时 + 8 MiB 上限 + Referer/UA 下载）、`CoverCache::store_remote_bytes`、`lookup_url` 探测 4 种扩展名、`content_type_for` 增 gif；`cover_cache_remote(state, url)` 命令返回 `cover://` URL；新增 3 项单测（嗅探/URL 校验、`store_remote_bytes` + 协议响应、本地 TCP server 验证下载一次后命中缓存 + 非法 URL 拒绝） |
| 依赖与清理 | `Cargo.toml`, `api/crypto.rs`, `api/music.rs`, `audio/queue.rs`, `download/manager.rs`, `api/client.rs`, `system/hotkeys.rs` | `windows` crate 增 `Win32_UI_Controls_Dialogs` 特性；修复既有 clippy 警告（去掉多余 clone、`unwrap_or`、`offset + (got as u32) < total`、`PlayMode` 派生 `Default`、下载 drain 改 `while let`、测试去 `&`/结构体字面量）使 `cargo clippy --all-targets` 0 warning |

#### React 19 前端（`src/`）、测试与脚本

| 模块 | 文件 | 摘要 |
| :--- | :--- | :--- |
| 模型与演示云盘 | `lib/models.ts`, `lib/demoCloud.ts`（新） | `SIDEBAR_MODULE_IDS` 增 `cloud`（8 项，位于 `offline` 后 `settings` 前）；新增 `CloudTrack` / `CloudPage` / `CloudMatchResult` / `CloudUploadState` / `CloudUploadTask`；`demoCloud.ts` 镜像 Rust 契约：60 GiB 配额（8 GiB 基础占用 + 曲目体积）、8 首演示云盘曲目（4 首已匹配 + 2 首未匹配已绑定 + 2 首未匹配）、音质标签推导、`cloudTrackToTrack`、`demoMatchCandidates`（数字查不到时回退默认 6 条）、`demoCloudMatch` / `applyCloudMatch`、`createDemoCloudUploads`（uploading / queued / failed / done 四态初始队列）、`advanceDemoUploads`（串行 FIFO 纯状态机：hashing → checking → instant 秒传或 NOS 4 MiB 分片 → publishing → done）、`demoMd5For`、`demoCloudTrackFromUpload`、`DEMO_UPLOAD_SAMPLES`（5.4 MB 秒传样本与 33.6 MB 分片样本等）、`cloudUploadStatusLine` |
| 云盘 store | `stores/cloud.ts`（新） | Tauri IPC 对接（`cloud_list` / `cloud_upload_list` / `cloud_pick_audio_files` / `cloud_upload_enqueue` / `cloud_upload_cancel` / `cloud_upload_retry` / `cloud_match` / `cloud_delete`，参数 camelCase）+ 800ms 上传轮询与完成后自动刷新；无登录 / 浏览器演示完整回退（容量统计、曲目列表、示例一键入队 2 个文件、700ms 状态机定时器、匹配、删除释放容量、`playCloudTrack` 以云盘队列替换全局队列、`resetDemo`） |
| 云盘视图 | `views/Cloud.tsx`, `views/Cloud.module.css`（新） | 顶部概览 + 「上传本地音频」/「刷新云盘」；容量仪表条（`role="meter"`，已用/总量/百分比/曲目数/已匹配数/活跃队列数）；上传队列（MD5 秒传 / NOS 分片 / 待校验 chip、状态 chip、进度条 + 字节/分片进度、取消 / 重试 / 已入库）；云盘曲目列表（序号/播放律动、封面金边、音质金边徽标、大小、已匹配/未匹配徽标、匹配曲库、删除、点击播放）；「匹配曲库」弹窗（`role="dialog"`，输入目标 ID + 实时目标预览 + 候选列表选择或桌面端官方搜索，错误提示、Esc/遮罩关闭）；删除确认弹窗；无实时 `backdrop-filter`，仅主题色 `浅澜`/`深海`，1px 香槟金克制用于徽标/封面/弹窗外框；≤1120px 隐藏大小列/卡片提示并压缩列宽 |
| 外壳与设置联动 | `App.tsx`, `App.module.css`, `views/Settings.tsx`, `stores/ui.ts`, `lib/visualParams.ts` | 「我的音乐」分组增「音乐云盘」（云上传图标），路由 `case "cloud"`；`Settings.tsx` `MODULE_LABEL` 增 `cloud: "音乐云盘"`，模块裁剪自动 8/8；`ui.ts` 将 `time`/`weather` 同步到 `documentElement.dataset` 供视觉断言；`visualParams.ts` 新增 `accent=RRGGBB`（校验并写入 `--user-accent`） |
| 前端单测 | `lib/demoCloud.test.ts`（新）, `stores/cloud.test.ts`（新） | demoCloud 14 项（容量/映射/音质标签、匹配候选与合并、分片与秒传判定、确定性 MD5、秒传链路状态序列、NOS 分片串行 FIFO 与分片进度、failed/cancelled 不动、初始队列四态、上传完成生成曲目）；cloud store 7 项（hydrate、示例入队、取消/重试全链路至 done 且曲目发布 + 容量增长、匹配/删除、播放替换队列、resetDemo） |
| 视觉脚本 | `scripts/visual-check.mjs`（扩展） | `--phase` 支持 `phase1|phase2|phase3|all`；`runScenes` 支持 per-scene `viewport`；Phase 2 设置断言 7 → 8 模块；新增 `PHASE3_SCENES`（5 场景）与 `runSmokePhase3`（38 项布尔断言 + 0 error / 0 4xx 检查）；Phase 3 报告输出至 `visual-checks/phase3/report.json` |

#### 文档与记录

- `AGENT_MAP.md` 增量更新（Timeline `ev_0007`、路由含 `cloud`、8 项 `SIDEBAR_MODULE_IDS`、M3 视图/store/测试/云盘 API 与上传器、57 IPC、Storage/封面缓存/sidebar_schema、Visual Checks、Current Phase 与门禁命令）。
- `README.md` 重写（M1–M3 完整特性、快速开始、测试/视觉/Release 构建命令、`libmpv-2.dll` 5 级查找路径与降级说明、项目结构）。
- `.project-log/events.jsonl` 由 SeedLine CLI 追加 `ev_0007`（未改动历史行）；**未执行 `git push`**。

### 测试与构建结果

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| Rust 单元测试 | `cd src-tauri && cargo test` | **110 passed / 0 failed**（含 M3 新增的云盘映射/删除/匹配/上传校验/NOS 分片/MD5/上传状态机/manager、多选对话框缓冲区解析、sidebar_schema 迁移、远程封面缓存等单测） |
| Rust 静态检查 | `cd src-tauri && cargo clippy --all-targets` | **0 error / 0 warning**（`--message-format=short` 无任何告警输出，Finished dev profile） |
| 前端单元测试 | `pnpm test`（`vitest run`） | **78 passed / 0 failed**（8 文件：demoCloud 14、cloud 7、settings 13、demoM2 13、player 9、library 7、lyric 8、downloads 7） |
| 前端类型检查 + 构建 | `pnpm build`（`tsc && vite build`） | 通过，0 TypeScript 报错；134 modules；`dist/index.html` 0.52 kB、CSS 113.95 kB（gzip 16.29 kB）、`dist/index-uhOVtm-K.js` 484.19 kB（gzip 153.21 kB）、`dist/event-BIW-m7yx.js` 1.13 kB |
| Windows Release 构建 | `cd src-tauri && cargo build --release` | 成功（`Finished release profile [optimized] target(s) in 3m 23s`）；产物 **`<repo>\src-tauri\target\release\furina-ncm.exe`**，大小 **7,208,448 字节（约 6.87 MB）**，LastWriteTime 2026-12-29 07:28:13；前端 `dist/` 已嵌入；`target/release` 根目录无附属 DLL（`libmpv-2.dll` 需自行放置，见 README） |
| 视觉 · Phase 3 | `node scripts/visual-check.mjs --phase=phase3` | **5 场景 PASS + 交互冒烟 38 项布尔断言全 PASS**（0 Console Error、0 badResponse、0 破图、0 offenders、0 header overflow）；仅 SwiftShader 驱动提示 warning（`GPU stall due to ReadPixels`，与页面代码无关） |
| 视觉 · 全量回归 | `node scripts/visual-check.mjs --phase=all` | **Phase 1（4 场景 + 冒烟）PASS + Phase 2（6 场景 + 35 项冒烟）PASS + Phase 3（5 场景 + 冒烟）PASS**，三阶段 `report.json` 全部刷新为通过状态 |

### 视觉测试截图清单（`<repo>\visual-checks\phase3\`）

| 文件 | 分辨率 | 场景 | 结果 |
| :--- | :--- | :--- | :--- |
| `cloud_shallows.png` | 1280×800 | 浅澜 + 晴昼 + 音乐云盘（点击「上传本地音频」入队示例并取消 1 项分片样本，滚动至队列下半区 + 曲目列表） | PASS：容量 `8.7 GB / 60.0 GB`（14.4% 仪表条）、队列可见 待校验排队中 / `NOS 分片` 失败重试 / `MD5 秒传` 已完成已入库、曲目列表 5 行（quality 标签 超清母带 / Hi-Res / 无损 FLAC / 极高、已匹配 #1–#3 / 未匹配、匹配曲库 / 删除按钮），无横向溢出 |
| `cloud_deep_match_modal.png` | 1280×800 | 深海 + 星夜 + 音乐云盘「匹配曲库」弹窗（对首条未匹配曲目打开并选中候选 `La Vaguelette`） | PASS：弹窗居中落入视口、1px 香槟金外框、输入框值 `1`、目标 `#1` 预览、6 条候选且仅 1 条选中（`#1`）、确认按钮可用、未匹配徽标保持不变 |
| `atmosphere_dawn_rain.png` | 1280×800 | 浅澜 + 晨曦 + 微雨 + 每日推荐（`time=dawn&weather=rain&nav=daily`） | PASS：`data-theme=shallows` / `data-time=dawn` / `data-weather=rain`、晨曦紫粉天色与雨丝渲染、日推 12 卡双列完整、无溢出 |
| `settings_deep_custom_accent.png` | 1280×800 | 深海 + 星夜 + 自定义主色设置页（`accent=E08A6A`，非内置预设） | PASS：`--user-accent=#E08A6A`、取色器与实时预览文本同步、无预设高亮；侧边栏裁剪 `已启用 8 / 8` 且 8 项含「音乐云盘」，两列卡片与底部保存条落入视口无截断 |
| `compact_1024_responsive.png` | 1024×700 | 浅澜 + 晴昼 + 收藏歌单（`nav=playlists`）窄桌面窗口 | PASS：三栏 + 播放条自适应（侧栏 ≥150px、歌词栏 ≥232px、进度滑块 ≥100px、播放条子区无重叠/按钮 ≥18px），主区无横向溢出、歌词当前行单行完整、虚拟列表行正常 |

- 诊断报告：`visual-checks/phase3/report.json`（含每场景 `diagnostics / extra / consoleLogs` 与 `smoke` 全部断言）；`visual-checks/phase1/report.json`、`visual-checks/phase2/report.json` 已在 `--phase=all` 中同步复验通过。
- Phase 3 交互冒烟（`runSmokePhase3`，浏览器演示模式 1280×800）：侧栏云盘入口激活、初始 8 曲 / 4 队列 / 60.0 GB 配额显示、仪表 >0、初始四态（uploading/queued/failed/done）、取消进行中与排队任务、上传按钮入队 6 项、取消再重试样本回队列、5.4 MB 样本经 `MD5 秒传` 完成并发布到曲目首位（8 → 9）、33.6 MB 样本出现 `NOS 分片` + `分片` 进度后完成发布（9 → 10）、匹配弹窗打开 / 未知 ID `999999` 报错且保留弹窗 / 点候选自动填入 `1` 且单选 / 确认匹配关闭并 `已匹配官方曲目 #1` 提示 + 已匹配 +1 / 未匹配 -1、删除确认弹窗 → 删除移除且 toast、点击曲目标题播放并替换播放条为暂停态 + 行高亮、设置页 8 个模块 8/8（含音乐云盘）→ 裁剪后侧栏隐藏且 7/8 → 恢复 8/8 — 38 项全部 `true`，`smokeErrors=[]`、`badResponses=[]`。

### 视觉与功能自检发现与修复项（Phase 3 闭环）

1. **TS1117 对象字面量重复键（`pnpm build` 发现）**：`demoCloud.ts` 的 `cloudTrack` / `makeTask` 工厂在 `...partial` 前后重复声明 `quality_label`、`total_chunks`、`file_type`；去重后 `tsc` 0 error。
2. **云盘首屏截图只露出 1 行半曲目**：`cloud_shallows.png` 初版只展示上传队列，曲目列表被滚动区折叠；场景 `act` 在状态推进后把 `main div[class*='body']` 滚动到 `scrollTop=196`，一屏同时呈现队列下半区（排队中 / 失败重试 / 秒传完成）与 5 行云盘曲目，并新增 `bodyScrollTop > 0`、`visibleTrackRows >= 3`、`visibleUploadRows >= 3` 断言。
3. **云盘场景断言误判滚动区离屏卡片**：原断言要求所有 `section` 底部 `<= viewport`，而可滚动曲目卡自然超出视口；改为校验横向不溢出（`right <= mainRight`、`scrollWidth <= clientWidth`）并保留离屏可见行断言，避免把正常滚动误报为布局缺陷。
4. **M3 侧边栏 8 项导致 Phase 2 回归断言过时**：`settings_shallows.png` 断言由 `modules === 7` 改为 `8`，实拍复核设置页 6 卡仍完整落入 1280×800、两行 8 个模块标签排列整齐，`--phase=all` 回归 PASS。
5. **自定义强调色场景误用内置预设**：初版 `?accent=C9587A` 命中预设「蔷薇红」，`activeSwatches === 1` 无法证明自定义色链路；改用非预设 `#E08A6A`，新增断言 `colorInputValue === "#E08A6A"`、实时预览文本 `#E08A6A`、`activeSwatches === 0`。
6. **匹配弹窗输入无效数字后候选列表清空（冒烟超时发现）**：`demoMatchCandidates` 对查无命中的纯数字查询返回空数组，导致用户输错 ID 后只能盲输；修复为纯数字无命中时回退默认 6 条候选；同时把候选查询词 `candQuery` 与选中 ID 解耦——点击候选会同步填入输入框 `1`、保留完整候选列表并高亮单选。
7. **`time` / `weather` 缺少可供视觉断言的 DOM 状态**：`ui` store 原仅把 `theme` / `motion` 写入 `documentElement.dataset`；补齐 `data-time` / `data-weather`（与现有主题属性同机制，无额外渲染），`atmosphere_dawn_rain.png` 可程序化断言 `dawn` + `rain`。
8. **深海自定义主色对比度复核**：`settings_deep_custom_accent.png` 实拍确认主色 `#E08A6A` 在深海面板上的激活分段、开关、主按钮（深色文字 `--pill-active-fg`）与滑块均清晰可读，侧栏日志/歌词无对比度回归。

### 已知待办 / 备注

- 真实网易云账号下的在线云盘链路（`/weapi/v1/user/cloud`、`/weapi/cloud/del`、`/weapi/cloud/match`、`/weapi/cloud/upload/check`、`/weapi/nos/token/alloc`、NOS 分片 `nosup-hz1.126.net`、`/weapi/upload/cloud/info/v2`、`/weapi/cloud/pub/v2`）与 Windows 原生多选对话框（`GetOpenFileNameW`）尚未在已登录 Tauri 桌面会话实机联调；当前由 110 项 Rust 单测（含本地 TCP 封面缓存测试）与浏览器演示模式端到端冒烟覆盖，正式使用前建议用真实账号跑一遍上传 / 秒传 / 删除 / 匹配冒烟。
- `cargo build --release` 仅产出独立可执行文件 `furina-ncm.exe`，未生成 MSI/NSIS 安装包（`tauri build` 打包未在本次范围内）；`libmpv-2.dll` 不在 `target/release` 根目录，需按 `README.md`「`libmpv-2.dll` 放置方式」放入。

## Phase 4 (QR Login Fix & Visual Redesign)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0008` (`feat`, harness `Gemini Web`, session `GB-3ADE-6ED6-9C0F`, parent `ev_0007`)

### 任务一：网易云扫码登录彻底修复与实机联网验证

#### 根因定位
1. **前端桌面端未登录被演示拦截**：`src/stores/library.ts` 中 `createQr` 误写为 `if (isTauri() && !get().demoMode)`，而未登录状态下 `demoMode` 恒为 `true`，导致桌面端打开扫码弹窗与点击「刷新二维码」始终生成 `demo-*` 假二维码，扫任何次都提示失效。
2. **后端扫码接口路径与参数不符官方协议**：`src-tauri/src/api/auth.rs` 原调用 `/weapi/login/qr/key`、`/weapi/login/qr/create`、`/weapi/login/qr/check`（第三方代理路由），且 `client.rs` 在 `weapi` payload 中注入非标准 `header` 字段与全零假 `NMTID` Cookie。

#### 修复内容
- **`src-tauri/src/api/auth.rs`**：切换为网易云官方 Web/PC 扫码接口 `/weapi/login/qrcode/unikey`（`type: 1`）获取 `unikey`，严格拼接 `https://music.163.com/login?codekey=<unikey>`，轮询 `/weapi/login/qrcode/client/login`（`key`, `type: 1`）；`code: 803` 保留 HTTP `Set-Cookie` 与 JSON `cookie` 双路径解析并过滤 `Path/Domain/HttpOnly` 等 Cookie 属性，确认 `MUSIC_U` / `__csrf` 加密落盘后调用 `/weapi/w/nuser/account/get` 拉取账号资料。新增 `qr_url_matches_official_codekey_format` 单测及 `live_qr_unikey_and_check_returns_801` 实机联网测试。
- **`src-tauri/src/api/client.rs`**：清理 `weapi_params` 中多余的 `header` 注入，改为 URL 查询串与表单同步携带 `csrf_token`，去除固定假 `NMTID` 并以 `BTreeMap` 合并会话 Cookie（保留 `os=pc; appver=8.10.40; __remember_me=true`）。
- **`src/stores/library.ts` & `src/components/LoginModal.tsx`**：`createQr` 在 `isTauri()` 桌面环境下无条件调用真实 `auth_qr_create`（不再受 `demoMode` 阻断，失败时如实展示错误信息而非静默伪造占位码）；`openLoginModal` 在 `800`/`-1` 状态自动刷新，`LoginModal` 补全过期/异常空态文案。

#### 实机联网验证结果
- 命令：`cd src-tauri && cargo test live_qr_unikey_and_check_returns_801 -- --ignored --nocapture`
- 实际返回：`LIVE QR CHECK: key=bd68d95b-c549-45e8-898f-5c9ce5d16626 url=https://music.163.com/login?codekey=bd68d95b-c549-45e8-898f-5c9ce5d16626 code=801 status=等待扫码 message=等待扫码`（**PASS，确认为 `code: 801`**）。

---

### 任务二：无边框通透主界面 1:1 视觉重构

| 区域 / 文件 | 重构内容 |
| :--- | :--- |
| 无边框自定义窗口（`src-tauri/tauri.conf.json`, `capabilities/default.json`, `system/tray.rs`） | `decorations: false`、默认尺寸 `1280×800`；补齐 `allow-start-dragging / allow-minimize / allow-toggle-maximize / allow-is-maximized / allow-close` 权限；托盘重建主窗同步无边框；主外壳 1px 香槟金外框，顶栏支持拖拽与双击最大化，右上角极简三键（关闭继续真销毁 `WebviewWindow` 退居托盘）。 |
| 令牌与水光着色器（`src/styles/tokens.css`, `src/engine/OceanEngine.ts`, `src/components/OceanBackdrop.module.css`） | 全面降低面板不透明度，去厚重白卡片；新增 `--bg-topbar` / `--bg-popover` / `--row-divider` / `--row-hover` / `--row-active`；调优浅澜三段晴空渐变 + 20% 微倾晶莹双层玻璃水线 + 细微气泡，优化深海蓝青丁达尔光束与焦散，保持动态 WebGL2 背景零实时 `backdrop-filter`。 |
| 左侧清爽导航 + 极简顶栏（`src/App.tsx`, `src/App.module.css`, `src/stores/ui.ts`） | 左侧 `204px` 轻透玻璃导航：顶水滴线性 Logo + `FurinaNCM`、单列 8 项菜单（选中左侧 3px 亮蓝竖条、去分组标题）、底部移除访客卡片并改为精致 `浅澜 \| 深海` 双水滴切换胶囊；顶栏 `52px`：左侧前进/后退历史栈按钮 + 圆角半透搜索框，右侧圆形头像（触发登录弹窗）+ 氛围快捷浮层（时间/天气/动效）+ 设置齿轮 + 窗口三键。 |
| 中间通透主内容区（`src/views/DailyRec.tsx`, `DailyRec.module.css`, `Playlist.module.css`） | 顶部 Banner 卡为 `每日歌曲推荐` + `根据你的音乐口味 · 每天 06:00 更新` + `播放全部` 实心蓝胶囊 + `心动模式` 描边胶囊，右侧自然淡入焦散水波纹；下方改为通透表格式列表（`# \| 歌曲 \| 歌手 \| 专辑 \| 时长 \| 红心/不喜欢 \| 音质细边徽标`），透明底仅保留极淡行分隔线，直接透出云海与底部 20% 水线；歌单虚拟列表同步通透化。 |
| 右侧「正在播放」栏（`src/components/LyricPanel.tsx`, `LyricPanel.module.css`） | `304px` 宽：顶部 `正在播放` + `210×210` 大方形 1px 香槟金饰边封面 + 居中歌名/可点歌手 + 居中 4–5 行逐字歌词（当前行带 `♪ ... ♪` 高亮、上下行渐隐、rAF 本地插值零高频 IPC）。 |
| 底部通透播放条（`src/components/PlayerBar.tsx`, `PlayerBar.module.css`） | `72px` 高：左小金边封面 + 歌名/歌手 + 迷你音质标 + 红心；中上排 6 键（随机/上一首/蓝圆播放暂停/下一首/循环/心动）+ 下排细长居中进度条；右音量 + 双行音质细边徽标（如 `Hi-Res 无损 / 24bit/96kHz`）+ 播放列表弹层按钮。 |

---

### 任务三：测试、视觉验收与 Release 出包

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| 扫码实机联网验证 | `cd src-tauri && cargo test live_qr_unikey_and_check_returns_801 -- --ignored --nocapture` | **1 passed / 0 failed**（真实 `unikey` + 轮询返回 `code=801`） |
| Rust 单元测试 | `cd src-tauri && cargo test` | **111 passed / 0 failed**（1 ignored 联网测试单独已过） |
| Rust 静态检查 | `cd src-tauri && cargo clippy --all-targets -- -D warnings` | **0 error / 0 warning** |
| 前端类型检查 + 构建 | `pnpm build`（`tsc && vite build`） | **0 error**（137 modules，`dist/assets/index-*.js` 501.81 kB / CSS 119.19 kB） |
| 前端单元测试 | `pnpm test`（`vitest run`） | **78 passed / 0 failed**（8 files） |
| 重构视觉截图与交互冒烟 | `node scripts/visual-redesign.mjs` | **3 场景全部 PASS + 7 项交互冒烟 PASS**（0 Console Error、0 4xx/5xx、0 破图、0 实时 `backdrop-filter`、0 布局溢出） |
| Release 独立可执行文件 | `pnpm tauri build --no-bundle` | 成功（`2m 50s`）；产出 **`<repo>\src-tauri\target\release\furina-ncm.exe`**，体积 **7,615,488 字节（约 7.26 MB）**，内嵌最新 `dist/`，LastWriteTime `2026-12-29 11:36:50` |

#### 视觉验收产物（`<repo>\visual-checks\redesign\`，1280×800）
- `shallows_main.png`：浅澜 + 晴昼主界面（`204px` 侧栏、`52px` 顶栏、`304px` 正在播放栏、`72px` 播放条、`210×210` 金边封面、通透透明行 `rgba(0, 0, 0, 0)`、12 首日推、零溢出）。
- `deep_main.png`：深海 + 星夜主界面（丁达尔光束通透背景、金边元素克制、高对比度文字与歌词扫光）。
- `login_modal.png`：扫码登录弹窗居中无遮挡、二维码清晰、无报错。
- 诊断报告：`visual-checks/redesign/report.json`（含布局几何、红线检测与左下浅澜/深海切换、顶栏搜索+后退历史、氛围弹层、队列弹层、头像登录弹窗 7 项交互冒烟全通过）。

## Phase 5 (Water & Optics 100% Fidelity)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0009` (`feat`, harness `Gemini Web`, session `GB-3ADE-6ED6-9C0F`, parent `ev_0008`)

### 任务一：水面与光学背景 100% 视觉还原重构

| 模块 / 文件 | 改动摘要 |
| :--- | :--- |
| 浅澜 1.0x 矢量双层玻璃水切面与洁白云海（`src/components/OceanBackdrop.tsx`, `OceanBackdrop.module.css`, `src/engine/OceanEngine.ts`, `src/styles/tokens.css`） | 彻底移除浅澜水下高频雪花/马赛克焦散噪点；WebGL2 晴空提亮至高饱和晴空蓝渐变（`#3B96EB → #6FC0F8 → #B8E5FF`），云层叠加阳光积云亮部与羽化遮罩；叠加 **1.0x 全分辨率矢量 SVG 水切面层**（左高右低微倾 ~4.5°，1.5 个舒缓大波峰）：顶部 1.8px 纯白高光脊线 + 柔光晕、16–22px 双层青白→亮青折射玻璃厚带（`#E8FAFF → #8CE2F5 → #38B6D8`）及内部镜面高光带、底部平滑青绿海蓝浅水（`#3BB9DA → #2193BF → #1574A3`）+ 低对比宽大柔和光带 + 极稀疏通透气泡；提升浅澜底栏与侧栏玻璃纯净度，保持零实时 `backdrop-filter`。 |
| 深海干净丁达尔光束（`src/engine/OceanEngine.ts`, `src/components/OceanBackdrop.tsx`） | 彻底删除全屏蛛网状焦散贴图采样；底色改为丝绒深海蓝纵向渐变（`#173D68 → #0F2A4C → #0B1F3A → #08162B`），仅在顶部 25%–32% 区域渲染柔和远水面微光与 5 道斜向右下角羽化消散的宽大丁达尔光束（中下曲目区完全平静），搭配 5 颗极稀疏缓升微气泡。 |
| 顶部 Banner 阳光泳池水波纹（`src/views/DailyRec.tsx`, `DailyRec.module.css`） | 替换细密渔网状贴图为 2.5x–3x 大尺度柔和发光矢量焦散水波纹（浅澜 `#8ED7F2 → #4AA8D8`、深海 `#1B537F → #103558`），经左侧平滑宽羽化融入标题区。 |
| 右侧歌词末尾 `♪` 防孤立折行（`src/components/LyricPanel.module.css`） | `::before` / `::after` 改用不间断空格 `\00A0` + `white-space: nowrap` 紧贴首末字，配合 `text-wrap: balance` 与当前行 `14.5px`，杜绝单个孤立音符换行。 |

---

### 任务二：彻底修通真实播放出声（`libmpv` WASAPI + HTML5 Audio 双引擎）

#### 根因定位
1. **点歌从未按需解析流直链**：`commands/player.rs` 原仅消费本地离线文件或 15 秒预加载缓存，直接点击任意曲目返回 `None`，从未调用 `/weapi/song/enhance/player/url/v1` 向 `libmpv` 喂流。
2. **`libmpv` 初始化顺序错误 + 缺少 seek 桥接**：`audio/mpv_ffi.rs` 在 `mpv_initialize()` 之后才设置 `ao/vid/cache` 等初始化期选项，且缺少 `referrer` / `user-agent` / `mute=no`；`audio/engine.rs` 的 `seek_at` 未同步调用 `mpv` 跳转。
3. **协议路径与缺失 DLL**：`api/music.rs` 补齐 `/weapi/song/enhance/player/url` 兜底，并将 `/weapi/scrobble`、`/weapi/user/follows`、`/weapi/v1/dislike` 修正为官方 `/weapi/feedback/weblog`、`/weapi/user/getfollows/{uid}`、`/weapi/v2/discovery/recommend/dislike`；部署 64 位 `libmpv-2.dll` 并为无 DLL 环境增加前端 HTML5 `<audio>` 兜底。

#### 修复与部署
- **64 位 `libmpv-2.dll` 部署**：从官方 `shinchiro/mpv-winbuild-cmake`（`20261210`）下载提取 x86_64（PE `0x8664`，`123,267,584` 字节）`libmpv-2.dll` 至 `src-tauri/libs/libmpv-2.dll` 与 `src-tauri/target/release/libmpv-2.dll`。
- **Rust 播放内核（`mpv_ffi.rs`, `engine.rs`, `state.rs`, `commands/player.rs`, `api/music.rs`, `main.rs`, `tray.rs`）**：修正 `mpv_set_option_string` 先于 `mpv_initialize`，配置 `ao=wasapi,`、`referrer=https://music.163.com/`、桌面 UA、`mute=no`、`volume=85` 与 `seek_seconds`；`consume_play_source` 支持本地优先 → 预加载 → 异步按需拉取 `/weapi/song/enhance/player/url/v1`（及 `/url` 兜底）并自动 `open_url`；切歌/托盘/SMTC 统一清理 `consumed` 标志。
- **前端 HTML5 `<audio>` 零依赖兜底（`src/lib/webAudio.ts`, `src/stores/player.ts`, `src/components/PlayerBar.tsx`）**：桌面端若无 `libmpv-2.dll`（`!mpvLoaded`），自动调 `get_song_url` 并用隐藏 `<audio>` 同步播放/暂停/seek/音量/ended 切歌；UI 明确展示当前音频引擎（`libmpv WASAPI` / `WebAudio 兜底`）。

---

### 任务三：全量验证、像素光学验收与 Release 出包

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| 实机 `libmpv` 加载 + 真实直链验证 | `cd src-tauri && cargo test live_mpv_load_and_song_url_resolve -- --ignored --nocapture` | **1 passed / 0 failed**（加载 `src-tauri\libs\libmpv-2.dll`，解析 `track_id=1901371647` `m702.music.126.net`，`mpv_load_rc=0`） |
| Rust 单元测试 | `cd src-tauri && cargo test` | **111 passed / 0 failed**（2 ignored 联网/音频测试均单独实测通过） |
| Rust 静态检查 | `cd src-tauri && cargo clippy --all-targets -- -D warnings` | **0 error / 0 warning** |
| 前端类型检查 + 构建 | `pnpm build`（`tsc && vite build`） | **0 error**（138 modules，`dist/assets/index-*.js` 508.93 kB / CSS 121.37 kB） |
| 前端单元测试 | `pnpm test`（`vitest run`） | **78 passed / 0 failed**（8 files） |
| 水面与光学像素自检 | `node scripts/visual-water-v2.mjs` | **2 场景全部 PASS**（0 Console Error、0 4xx/5xx、0 破图、0 实时 `backdrop-filter`、当前歌词单行 `22px`） |
| Release 独立可执行文件 | `pnpm tauri build --no-bundle` | 成功（`2m 41s`）；产出 **`<repo>\src-tauri\target\release\furina-ncm.exe`**（`7,628,288` 字节，约 `7.27 MB`，LastWriteTime `2026-12-29 11:57:14`），同目录附带 64 位 `libmpv-2.dll`（`123,267,584` 字节） |

#### 像素光学量化验收（`<repo>\visual-checks\water_v2\`，1280×800）
- `shallows_main.png`：水线高光脊线平滑左高右低倾斜（`x=240 → y=603 lum=251`、`x=580 → y=625 lum=247`、`x=920 → y=638 lum=245`），水下平均色 `RGB(46, 157, 200)`、高频方差仅 `1.68`（彻底消除雪花噪点）。
- `deep_main.png`：深海中下部高频方差仅 `0.041`（彻底消除全屏蛛网），顶部蓝通道均值 `153` 平滑衰减至底部 `47`。
- 诊断报告：`visual-checks/water_v2/report.json`。


## Phase 6 (100% Reference-Fidelity Optical Engine & Audio Hardening)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0010` (`feat`, harness `Antigravity`, session `FurinaNCM 100% Water Fidelity & Audio Polish`, parent `ev_0009`)

### 变更摘要
- **高清无字光学资产**：提取并无痕修复 4 张超清 WebP 资产至 `public/assets/` 与 `assets/`：`shallows_scene.webp`（1528×1022，晴空白云 + 底部 20% 摄影级 3D 玻璃海浪切面）、`deep_scene.webp`（1528×1188，顶部真实水波折射 + 丁达尔光束 + 静谧丝绒深海蓝）、`banner_water_shallows.webp` & `banner_water_deep.webp`（862×276，泳池阳光焦散）。
- **WebGL2 光学引擎重构（`src/engine/OceanEngine.ts`, `src/components/OceanBackdrop.tsx`, `OceanBackdrop.module.css`, `src/styles/tokens.css`）**：移除塑料 SVG 水线、脏云层与 `floor()` 像素大白块星星；按 `<main>` 视口矩形精准对齐采样浅澜/深海光学底图，外围侧栏/顶栏/右侧栏/底栏独立渲染原图同色清澈冰蓝/深海框架不串水线；实时施加微浪折射 UV 扭曲、浪脊流光、光束呼吸与亚像素圆点星光。
- **Banner 与子视图通透化（`src/views/DailyRec.tsx`, `DailyRec.module.css`, `Artist.module.css`, `Search.module.css`）**：Banner 右侧接入真实泳池焦散贴图 + 18s 柔和呼吸；歌手主页与综合搜索列表面板去灰盒通透化。
- **音频链路加固（`src-tauri/src/audio/engine.rs`, `src-tauri/src/commands/player.rs`）**：`tick()` 增加非阻塞 `wait_event(0.0)` drain 防止 libmpv 队列满塞；`player_toggle_play` 恢复播放时自动兜底调用 `consume_play_source`。

### 验证与产物
- `pnpm test`：**78 passed / 0 failed**；`pnpm build`：0 error
- `cd src-tauri && cargo test`：**111 passed / 0 failed**；`cargo clippy --all-targets -- -D warnings`：**0 error / 0 warning**
- 视觉截图验收（`visual-checks/water_100/`：`shallows_day.png`、`deep_main.png`、`shallows_night_starry.png`、`shallows_artist.png`）：4 场景 0 Console Error，与参考图高度一致。
- Release 产物：**`<repo>\src-tauri\target\release\furina-ncm.exe`**（`7,747,584` 字节，约 `7.39 MB`，LastWriteTime `2026-12-29 12:14:53`），同目录附带 64 位 `libmpv-2.dll`（`123,267,584` 字节）。未执行 `git push`。


## Phase 7 (100% Pure Procedural GLSL Live Water, Volumetric Clouds & Caustics)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0011` (`feat`, harness `Antigravity`, session `FurinaNCM 100% Pure GLSL Live Water & Caustics`, parent `ev_0010`)

### 变更摘要
- **彻底移除静态海景抠图**：删除 `shallows_scene.webp`、`deep_scene.webp`、`banner_water_shallows.webp`、`banner_water_deep.webp`，全部光学画面转为 100% 实时 GPU GLSL 程序化渲染。
- **纯 GLSL 海洋与云海引擎（`src/engine/OceanEngine.ts`）**：
  - 浅澜：6 八度 domain-warped FBM 菜花卷边体积积云 + 方向导数阳光亮脊/天蓝阴影 + 实时微风飘移；底部 20% 3D 透视玻璃海浪切面（多波 Gerstner 行进浪 + 6 方向波 3D 法线 + Schlick 菲涅尔反射 + GGX 水面高光 + 弯月面全内反射玻璃厚棱 + 波耦合水下阳光柱 + 低对比柔光焦散 + 14 颗立体镜面微泡 + 微雨动态同心涟漪）。
  - 深海：丝绒午夜深海蓝渐变 + 顶部 22% 3D 仰视 Snell's Window 海面波纹 + 6 道动态呼吸丁达尔光束 + 缓升深海微光粒子。
- **纯 WebGL2 泳池焦散 Banner（`src/components/BannerCaustics.tsx`, `src/views/DailyRec.tsx`, `DailyRec.module.css`）**：双层有机波浪 domain-warped Voronoi (`F2 - F1`) + 轻微棱镜色散，支持浅澜/深海、三档动效与失焦 3s 冻结。

### 验证与产物
- 动态两帧定量差分（`visual-checks/procedural_live/` `t=0s` vs `t=2.2s`）：浅澜水区 mean diff `18.18`（max `153`）、Banner `15.25`；深海光束区 mean diff `6.19`（max `163`）、Banner `19.69`；0 Console Error。
- `pnpm test`：**78 passed / 0 failed**；`pnpm build`：0 error；`cd src-tauri && cargo test`：**111 passed / 0 failed**。
- Release 产物：**`<repo>\src-tauri\target\release\furina-ncm.exe`**（`7,636,992` 字节，约 `7.28 MB`，LastWriteTime `2026-12-29 12:25:31`），同目录附带 64 位 `libmpv-2.dll`（`123,267,584` 字节）。未执行 `git push`。


## Phase 8 (OceanEngine V3 — 3D Raymarched Seascape, 4K Parallax Anime Clouds & Interactive Ripples)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0012` (`feat`, harness `Antigravity`, session `FurinaNCM V3 NextGen 3D Seascape, Parallax 4K Clouds & Interactive Ripples`, parent `ev_0011`)

### 核心升级
- **豆包 4K 原画 + 光学级精加工资产（`assets/hq/`, `public/assets/`）**：
  - `clouds_hero.webp`（1600×900 RGBA）与 `clouds_cirrus.webp`（1600×600 RGBA）：由线性天空颜色解混（Color Decontamination）精准抠出透明通道，零蓝边毛刺、零内部硬洞，用于 WebGL2 内双层视差飘移、分时重染色与海面实时倒影。
  - `water_caustics_1024.webp`（1024×1024 周期无缝丝绸焦散）与 `water_normal_1024.webp`（1024×1024 FFT Phillips 海洋光谱周期无缝切线法线贴图，边缘差值 `<2.6`）。
  - `default_cover.webp`（768×768 无水印枫丹宝石水滴音符全新默认封面）。
- **OceanEngine V3（`src/engine/OceanEngine.ts`）**：
  - 浅澜底部 20% 真 3D Raymarched *Seascape* 海洋高度场（8 步粗搜 + 4 步二分收敛 + 1024px 双层滚动法线微波 + Schlick Fresnel 实时反射新海诚云海 + 浪峰翡翠次表面散射 SSS + GGX 太阳星芒 + 弯月面玻璃棱镜色散 + 18 颗三层景深气泡）。
  - 深海真 3D 仰视 Snell's Window（`refract(rd, -N, 1.0/1.333)` 全内反射）+ 焦散耦合体积丁达尔光束。
  - 新增 6 槽 **鼠标物理交互水波涟漪**（划过水面/深海光束或点击切歌实时荡起折射涟漪）。
- **BannerCaustics V2（`src/components/BannerCaustics.tsx`）**：融合 Evan Wallace `dFdx/dFdy` 物理 Snell 折射雅可比焦散 + 1024px 双层滚动丝绸焦散 + RGB 色散 + 悬停涟漪交互。

### 验证与产物
- `pnpm test`：**78 passed / 0 failed**；`pnpm build`：0 error；`cd src-tauri && cargo test`：**111 passed / 0 failed**。
- 动态实拍验收（`visual-checks/v3_nextgen/`：`v3_shallows_t0.png`、`v3_shallows_t2.png`、`v3_deep_t0.png`、`v3_deep_t2.png`、`v3_sunset.png`）：0 Console Error，水区两帧动态差分 `mean=23.01 / max=193`。
- Release 产物：**`<repo>\src-tauri\target\release\furina-ncm.exe`**（`8,878,080` 字节，约 `8.47 MB`，LastWriteTime `2026-12-29 12:54:34`），同目录附带 64 位 `libmpv-2.dll`（`123,267,584` 字节）。未执行 `git push`。


## Phase 9 (HiDPI Zero-Aliasing & Beer-Lambert Crystal-Clear Water Polish)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0013` (`opt`, harness `Antigravity`, session `FurinaNCM HiDPI Anti-Aliased Crystal-Clear Water Polish`, parent `ev_0012`)

### 变更摘要
- **HiDPI 物理像素渲染与抗锯齿（`src/engine/OceanEngine.ts`, `src/components/BannerCaustics.tsx`）**：画布尺寸引入 `Math.min(window.devicePixelRatio || 1, 2.0)` 且默认 `scale = 1.0`；前切面浪脊与海平过渡全面改用 `fwidth()` 像素自适应抗锯齿；3D Raymarching 提升至 10 步粗搜 + 5 步二分收敛，远景法线与高光按距离柔和衰减，彻底消除高分屏斜线锯齿与远景摩尔纹。
- **水晶玻璃级透射水体**：浅澜水下与 3D 透视浪带按 Beer-Lambert 吸收定律让折射后的晴空与云光自然穿透浅水层（近切面透光率约 55%），水体轻盈晶莹且底部歌名对比度更佳。

### 验证与产物
- `pnpm test`：**78 passed / 0 failed**；`pnpm build`：0 error；`cd src-tauri && cargo test`：**111 passed / 0 failed**；1.5x HiDPI 视觉实拍（1920×1200）：0 Console Error。
- Release 产物：**`<repo>\src-tauri\target\release\furina-ncm.exe`**（`8,837,120` 字节，约 `8.43 MB`，LastWriteTime `2026-12-29 13:16:25`），同目录附带 64 位 `libmpv-2.dll`。未执行 `git push`。


## Phase 10 (Production-Grade Backend & Full-Stack Integration Upgrade)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0016` (`feat`, harness `Gemini Web`, session `GB-3ADE-6ED6-9C0F`, parent `ev_0015`)

### 一、Rust 后端生产级协议与播放内核升级

| 模块 / 文件 | 升级与修复内容 |
| :--- | :--- |
| 会话与 HTTP 协议层（`src-tauri/src/api/client.rs`, `commands/auth.rs`） | 移除硬编码假 `X-Real-IP: 118.88.88.88`，补齐标准 `Origin: https://music.163.com`；修复 Windows 环境变量大小写差异导致的 `session.enc` 解密失败与 `rename` 覆盖竞态；`auth_profile` 升级为异步在线会话校验（启动时调用 `/weapi/w/nuser/account/get` 刷新资料，明确失效/`code=301` 自动清理本地过期凭证，断网/瞬时异常保留离线缓存）。 |
| 网易云发现/搜索/歌词/交互协议（`src-tauri/src/api/music.rs`, `commands/discover.rs`, `main.rs`） | `cloud_search` 升级为官方多级容灾路由（`/weapi/cloudsearch/pc` → `/weapi/search/get/web` → `/eapi/cloudsearch/pc`），彻底解决匿名/高频触发 `code=50000005`；新增 `search_hot`（`/weapi/search/hot/detail` + `/weapi/search/hot` 兜底）并注册为 IPC 命令；`lyric_new` 补充 `/weapi/song/lyric` 官方兜底；修正 `like_track`（布尔 `like`）、`toggle_artist_follow`（数值 `artistId`）；放开公开搜索、热搜、联想与歌手详情/单曲/专辑免登录直接访问网易云官方接口。 |
| 音乐云盘官方协议对齐（`src-tauri/src/api/cloud.rs`） | 修正云盘删除接口与参数（`/weapi/cloud/del`，`songIds: [id]`）、曲库匹配接口与参数（`/weapi/cloud/user/song/match`，`userId / songId / adjustSongId`）、NOS 授权参数（`nos_product: 3, type: "audio"`）；NOS 分片上传链路补齐 `version=1.0` 与跨分片 `context` 透传，并在 `/weapi/upload/cloud/info/v2` 携带 `resourceId`。 |
| `libmpv` 实时时钟/EOF 同步与事件推送（`src-tauri/src/audio/mpv_ffi.rs`, `engine.rs`, `commands/player.rs`, `commands/settings.rs`, `system/tray.rs`, `download/manager.rs`, `main.rs`） | `mpv_ffi.rs` 新增 `get_property_flag`；`PlayerEngine::tick()` 实时读取 `libmpv` 的 `time-pos`、`duration`、`eof-reached`、`idle-active`，真实驱动播放进度、缓冲锚定、自动切歌与 scrobble；`PlayerSnapshot` 扩展 `stream_error` 与 `stream_level`；音源解析失败/版权受限时真实暂停并回传错误原因；所有切歌/播停/热键/托盘/SMTC/后台 tick 统一通过 `furina://player-state` 实时推送前端；移除预加载与按需拉流中的未登录/演示 ID 拦截；下载器同步使用标准桌面浏览器 UA。 |

---

### 二、前端联调层升级（彻底清除桌面端演示/预览假象）

| 模块 / 文件 | 升级内容 |
| :--- | :--- |
| 核心 Store 严格隔离（`src/stores/player.ts`, `library.ts`, `downloads.ts`, `follow.ts`, `cloud.ts`, `src/lib/models.ts`） | 桌面端（`isTauri()`）`demoMode` 恒为 `false`、新增 `authStatus: "logged_out"` 状态；未登录初始化为干净空态（`IDLE_TRACK` / 空队列 / 空歌单 / 空日推 / 空关注 / 空云盘），严禁注入任何 `DEMO_*` 假曲库或假状态机；`downloads.ts` 接入桌面端 1100ms 真实进度轮询；`library.ts` 扫码登录成功与退出登录联动刷新/清空关注、下载与云盘 Store；保留纯浏览器预览模式以兼容全部 78 项 Vitest 单测。 |
| 实时事件与真实视图态（`src/App.tsx`, `PlayerBar.tsx`, `LyricPanel.tsx`, `DailyRec.tsx`, `Playlist.tsx`, `Search.tsx`, `Artist.tsx`, `Following.tsx`, `Downloads.tsx`, `Cloud.tsx`） | `App.tsx` 订阅 `furina://player-state` 实时同步 Rust 内核时钟、切歌与 `stream_error`；`PlayerBar` 直接展示真实音源错误信息；`Search` 在桌面端直连 `search_hot`、`search_suggest`、`search_cloud`，失败如实报错不回退假曲库；`Artist` 直连真实歌手数据、失败提供「重新加载」；`DailyRec`（保留实时 WebGL2 `BannerCaustics`）、`Playlist`、`Following`、`Cloud` 在桌面未登录时展示引导扫码登录的真实空态；`Downloads` 仅按真实已下载曲目构建离线播放队列。 |

---

### 三、实机联网联调、全量测试与 Release 出包

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| 网易云 6 大公开/发现/歌词/音源实机联调 | `cd src-tauri && cargo test live_netease_production_endpoints -- --ignored --nocapture` | **1 passed / 0 failed**（实测返回 10 条热搜、搜索命中 `HOYO-MiX` 单曲 `3678924550`、联想 5 条、歌手 `12487174` 热门/专辑、YRC 逐字歌词 57 行、播放直链 `1901371647`） |
| 实机 `libmpv-2.dll` 加载 + 直链喂流 | `cd src-tauri && cargo test live_mpv_load_and_song_url_resolve -- --ignored --nocapture` | **1 passed / 0 failed**（加载 `src-tauri\libs\libmpv-2.dll`，解析 `m802.music.126.net`，`mpv_load_rc=0`） |
| Rust 单元测试 | `cd src-tauri && cargo test` | **111 passed / 0 failed**（3 ignored 实机联网测试均单独实测通过） |
| Rust 静态检查 | `cd src-tauri && cargo clippy --all-targets -- -D warnings` | **0 error / 0 warning** |
| 前端类型检查 + 构建 | `pnpm build`（`tsc && vite build`） | **0 error**（139 modules，`dist/assets/index-*.js` 545.79 kB / CSS 118.56 kB） |
| 前端单元测试 | `pnpm test`（`vitest run`） | **78 passed / 0 failed**（8 files） |
| Release 独立可执行文件 | `pnpm tauri build --no-bundle` | 成功（`4m 23s`）；产出 **`<repo>\src-tauri\target\release\furina-ncm.exe`**（`8,765,952` 字节，约 `8.36 MB`，LastWriteTime `2026-12-29 14:40:36`），同目录附带 64 位 `libmpv-2.dll`（`123,267,584` 字节）。未执行 `git push`。 |


## Phase 11 (Full Windows SMTC Lyrics & Timeline + Quality Popover + Topbar Drag Guide + DPAPI Session Fix)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0017` (`feat`, harness `Gemini Web`, session `GB-3ADE-6ED6-9C0F`, parent `ev_0016`)

### 一、彻底修复重编译 / 重启掉登录（DPAPI v2 + 无感迁移 + 防误清）

#### 根因定位
1. **环境变量缺失导致密钥失配**：旧版 `v1` 会话加密依赖 `USERNAME` / `USER` 派生 AES-128 密钥，在部分启动上下文中 `USERNAME` 为空字符串，导致跨次启动解密 `session.enc` 报 `invalid pkcs7 padding`。
2. **匿名 `Set-Cookie` 误覆写 / 误清 `MUSIC_U`**：未登录态或附带 `Max-Age=0` 的响应头可能触发 `session.enc` 写入或抹除活跃 `MUSIC_U`。
3. **在线校验误清会话**：`auth_profile` 在遇到非 `code=301` 的瞬时异常、风控或 `user_id=0` 响应时过早调用 `auth::logout`。

#### 修复内容（`src-tauri/Cargo.toml`, `src-tauri/src/api/client.rs`, `api/auth.rs`, `commands/auth.rs`, `state.rs`）
- **Windows DPAPI v2 强加密落盘**：引入 `CryptProtectData` / `CryptUnprotectData`（`Win32_Security_Cryptography`），以当前 Windows 用户身份绑定 `v2.<base64>` 信封，完全脱离易变环境变量，跨重启、跨重编译、跨启动器稳定解密。
- **旧版 `v1` 无感迁移**：解密旧版 `<iv>.<cipher>` 时枚举 `USERNAME` / `USER` / `USERPROFILE` / `APPDATA` 用户名及大小写变体和 `furina`，成功后自动原地升级为 DPAPI `v2`；解析失败时保留 `session.enc.bak` 不静默丢弃。
- **严格会话保护与 SQLite 资料兜底**：`merge_set_cookie` 禁止匿名响应覆写 `session.enc`，禁止附带 `Set-Cookie` 抹除 `MUSIC_U`；`auth_profile` 仅在明确 `code=301`（或明确匿名账号响应）时清理凭证，其余瞬时错误回退 `api.profile()` / SQLite `profile` 缓存，启动时若仅有 Cookie 亦自动从 SQLite 回填资料。

---

### 二、完整 Windows SMTC（实时歌词 + 进度时间轴 + 反向 Seek + 封面缩略图）

| 模块 / 文件 | 实现内容 |
| :--- | :--- |
| `src-tauri/src/system/smtc.rs`, `Cargo.toml` | 启用 WinRT `Foundation`、`Storage`、`Storage_Streams` 特性并在独立隐藏 HWND 线程显式 `RoInitialize(RO_INIT_SINGLETHREADED)`；`SmtcMetadata` 支持实时当前行歌词（播放时副标题显示 `♪ <当前句>`，同时在 `AlbumArtist` / `AlbumTitle` 保留真实歌手与专辑名）与封面缩略图（本地缓存经 `InMemoryRandomAccessStream` 加载，缓存未命中回退 HTTPS `Uri`，按封面键缓存避免切句重载）；新增 `SmtcTimeline` 与 `SmtcTimelineTracker` 推送 `UpdateTimelineProperties` 与 `PlaybackRate`，并监听 `PlaybackPositionChangeRequested` 支持系统媒体浮层反向拖拽进度。 |
| `src-tauri/src/state.rs`, `commands/library.rs`, `commands/player.rs`, `main.rs` | `AppState` 维护内核级 `active_lyric` 缓存（前端 `get_lyric` 与后台 250ms tick 自动拉取双路填充），即便主窗口销毁退居托盘，SMTC 依然持续同步实时歌词与进度；切歌自动异步缓存封面至 `CoverCache`；`player_seek` 与 SMTC 反向 Seek 双向同步时间轴并广播 `furina://player-state`。 |

---

### 三、底部音质自选弹层 + 无缝音质重载 + 顶栏蓝条拖拽引导

| 模块 / 文件 | 实现内容 |
| :--- | :--- |
| 音质自选弹层（`src/components/PlayerBar.tsx`, `PlayerBar.module.css`, `src-tauri/src/audio/engine.rs`, `commands/player.rs`） | 点击底部音质徽标弹出 5 档音质列表（超清母带 / Hi-Res 无损 / FLAC 无损 / 极高音质 / 标准音质），展示码率规格、说明、当前实际流状态（本地离线 / 实际音质）与香槟金无损标识，支持外部点击/Esc 关闭并同步持久化设置；Rust 端新增 `open_url_at` / `consume_play_source_at`，切换音质时对当前在线曲目按原播放进度无缝重载新音质流。 |
| 顶栏蓝条拖拽引导（`src/App.tsx`, `App.module.css`） | 顶栏中央新增枫丹水蓝拖拽引导胶囊与顶部边缘水蓝柔光条：平时极简克制，悬停展开微提示（同步监听窗口 `isMaximized()` 动态切换「按住拖动 · 双击最大化 / 还原」），拖动中拉宽提亮并切换 `grabbing` 手势，窄屏自动隐藏提示文案保持清爽。 |

---

### 四、全量验证与 Release 出包

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| Rust 静态检查 | `cd src-tauri && cargo clippy --all-targets -- -D warnings` | **0 error / 0 warning** |
| Rust 单元测试 | `cd src-tauri && cargo test` | **114 passed / 0 failed**（新增 DPAPI v2 往返、`v1→v2` 自动迁移、防 `Set-Cookie` 误清与 SMTC 实时歌词/时间轴节流单测；3 ignored 实机联网测试） |
| 前端类型检查 + 构建 | `pnpm build`（`tsc && vite build`） | **0 error / 0 warning**（139 modules，Rollup 分包后主包 `index-CE6Rq2T8.js` 降至 `249.57 kB`，`vendor-react` `267.32 kB`，`vendor-qrcode` `24.26 kB`，CSS `122.89 kB`） |
| 前端单元测试 | `pnpm test`（`vitest run`） | **80 passed / 0 failed**（8 files；新增 `applySnapshot` 流状态/错误与音质切换直选单测） |
| 无头交互冒烟 & 实机验收 | Playwright 无头冒烟 + Release 实机启动 | **全通过**（顶栏蓝条悬停 `48px → 78px` 展开提示、5 档音质弹层无溢出/选中即更标/与队列互斥/Esc 关闭、0 Console Error、0 实时 `backdrop-filter`；本机真实旧版 `v1` `session.enc` 无感迁移为 DPAPI `v2`，连续重启稳定恢复 `cookies=6 logged_in=true`，实机带会话直取 `exhigh` 320kbps 音源） |
| Release 独立可执行文件 | `pnpm tauri build --no-bundle` | 成功（`4m 26s`）；产出 **`<repo>\src-tauri\target\release\furina-ncm.exe`**（`8,802,816` 字节，约 `8.39 MB`，LastWriteTime `2026-12-29 15:33:26`），同目录附带 64 位 `libmpv-2.dll`（`123,267,584` 字节）。`.gitignore` 已补充忽略 `visual-checks/` 与 `assets/hq/*_raw.png`，可追踪工作区体积压缩至 `6.76 MB`（162 文件）；SeedLine 已追加收口优化节点 `ev_0018`。未执行 `git push`。 |


## Phase 12 (Flat Anime Furina Theme: 白昼剧场 / 星夜独舞 Production Integration)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0021` (`feat`, harness `Gemini Web`, session `GB-3ADE-6ED6-9C0F`, parent `ev_0020`)

### 一、扁平二次元芙宁娜双主题架构与色板系统

- **前后端持久化与双向风格切换（`src-tauri/src/api/models.rs`, `storage/settings.rs`, `src/lib/models.ts`, `lib/settings.ts`, `stores/settings.ts`, `stores/ui.ts`, `lib/visualParams.ts`）**：
  - `AppSettings` 扩展 `visual_style: "flat" | "ocean"`（默认 `"flat"` 扁平二次元，同时保留 `"ocean"` 实时水波光学引擎 `OceanEngine V3` 一键切换）与 `salon_member: "usher" | "chevalmarin" | "crabaletta" | "singer"`，前后端同步校验清洗并持久化至 SQLite `settings` KV 表。
  - `src/styles/tokens.css` 新增 `:root[data-style="flat"][data-theme="shallows"]`（**白昼剧场**）与 `:root[data-style="flat"][data-theme="deep"]`（**星夜独舞**）两套赛璐璐分层色板，保持 **0 实时 `backdrop-filter`** 与克制 1px 香槟金饰边，扁平模式下彻底卸载 WebGL2 `<canvas>` 实现零 GPU 后台开销。
  - `src/lib/themeTransition.ts` 与 `src/components/ArkheCurtain.tsx` 实现 520ms 始基力水刃扫幕转场，与 `OceanBackdrop` 的 620ms 水线转场共享统一 `requestThemeSwitch` 协议，并遵循 `calm` / `prefers-reduced-motion` 自动降级。

---

### 二、11 张豆包透明底素材全槽位实装与交互细节

| 模块 / 文件 | 实装内容与交互 |
| :--- | :--- |
| 壳层与侧边栏（`src/App.tsx`, `App.module.css`, `components/FurinaChibiDock.tsx`） | 侧边栏加入枫丹歌剧斜纹底纹、选中项菱形金饰（`◆`）、底部 **Q 版芙芙互动角**（播放时 `chibi_play.webp` 随节拍轻晃、暂停时 `chibi_pause.webp` 吃蛋糕、点击触发 `chibi_poke.webp` 跳跃 + 傲娇台词 + 星光粒子、点亮红心联动夸奖气泡）与「✦ 白昼剧场 / ☾ 星夜独舞」切换胶囊；顶栏右侧提供始基力快捷切换胶囊与「视觉风格」切换浮层；主区域背景叠加低透明度枫丹水纹徽章水印。 |
| 每日推荐破框立绘 Banner（`src/views/DailyRec.tsx`, `DailyRec.module.css`） | 顶部 Banner 在扁平模式下切换为白昼 `hero_day.webp` / 星夜 `hero_night.webp` 破框半身立绘 + 斜切歌剧丝带背景；点击立绘轮换舞台台词气泡并绽放水蓝星光粒子；下方曲目表包裹为清晰平层卡片。 |
| 右侧正在播放栏（`src/components/LyricPanel.tsx`, `LyricPanel.module.css`） | 顶部展示「白昼剧场 / 星夜独舞」歌剧印章；专辑封面叠加迷你枫丹礼帽装饰与播放时缓慢旋转的露边黑胶唱片；当前行歌词加淡蓝胶囊高亮；栏底挂载 `chibi_peek.webp` 扒边偷看 Q 版（点击触发音符星光）。 |
| 底部播放条沙龙孤品滑块（`src/components/PlayerBar.tsx`, `PlayerBar.module.css`, `lib/furinaFlat.ts`） | 进度条滑块升级为沙龙孤品 4 成员无框剪影骑手（`salon_usher / chevalmarin / crabaletta / singer.webp`），沿蓝金渐变进度轨实时滑行；工具区提供一键轮换伙伴胶囊并同步持久化至 `salon_member`。 |
| 个性化设置与全局空态（`src/views/Settings.tsx`, `Settings.module.css`, `components/FurinaEmptyState.tsx`, `views/Playlist.tsx`, `Downloads.tsx`, `Cloud.tsx`） | 设置页新增「视觉风格（扁平二次元 / 实时水波光学）」「剧场主题 / 水深主题」与 **2×2 带头像沙龙孤品伙伴选择卡** 持久化选项；每日推荐、歌单、离线下载与音乐云盘空态统一接入 `chibi_empty.webp` Q 版空盘贴纸组件。 |

---

### 三、全量验证、双主题视觉验收与 Release 出包

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| Rust 静态检查 | `cd src-tauri && cargo clippy --all-targets -- -D warnings` | **0 error / 0 warning** |
| Rust 单元测试 | `cd src-tauri && cargo test` | **114 passed / 0 failed**（含 `visual_style` / `salon_member` 默认值、SQLite KV 往返与非法枚举清洗单测；3 ignored 联网测试） |
| 前端类型检查 + 构建 | `pnpm build`（`tsc && vite build`） | **0 error / 0 warning**（147 modules，主包 `index-BjmKMsAS.js` `265.25 kB` / `vendor-react` `267.32 kB` / CSS `137.34 kB`） |
| 前端单元测试 | `pnpm test`（`vitest run`） | **83 passed / 0 failed**（9 files；新增 `src/lib/furinaFlat.test.ts` 与 `settings.test.ts` 扁平主题校验） |
| 无头双主题视觉、互动与几何验收 | `node scripts/visual-flat-theme.mjs` | **全通过**（白昼剧场 `hero_day.webp`、星夜独舞 `hero_night.webp`、`0` WebGL canvas、`0` 破图、`0` Console Error、`0` 实时 `backdrop-filter`、Q 版戳戳/立绘台词/沙龙伙伴切换正常、设置页切回「实时水波光学」立即恢复 WebGL2 canvas；几何打磨复验：标准 `1280×800` 与窄屏 `1080×700` 下歌词栏迷你礼帽零重叠、露边黑胶零裁切、底部播放条扁平右列零左溢、设置页 2×2 沙龙选择卡零右溢；截图落盘 `visual-checks/phase12_flat/`） |
| Release 独立可执行文件 | `pnpm tauri build --no-bundle` | 成功（`4m 44s`）；产出 **`<repo>\src-tauri\target\release\furina-ncm.exe`**（`9,458,176` 字节，约 `9.02 MB`，LastWriteTime `2026-12-29 17:33:59`，内嵌全部 11 张扁平二次元 WebP 素材与几何打磨优化），同目录附带 64 位 `libmpv-2.dll`。SeedLine 已追加几何打磨节点 `ev_0022`。未执行 `git push`。 |


## Phase 13 (UX Polish: Multi-Playlist Overhaul + Centered Topbar Drag Bar + Double-Click Play + Quick/Batch Downloads + Transparent App Icon + Heart Mode Provenance)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0023` (`feat`, harness `Gemini Web`, session `GB-3ADE-6ED6-9C0F`, parent `ev_0022`)

### 一、6 项用户实机体验精修内容

| 精修项 | 涉及文件 | 实现内容 |
| :--- | :--- | :--- |
| 1. 收藏夹多歌单重构 | `src/views/Playlist.tsx`, `Playlist.module.css`, `src/stores/ui.ts`, `src/lib/trackActions.ts` | 彻底解决多歌单横向 `flex: 1` 挤压变形问题：收藏夹默认展示**多歌单封面卡片网格总览**（`minmax(156px, 1fr)`，支持「全部 / 我创建的 / 我收藏的」分组筛选、关键词检索与悬停一键播放）；点进歌单详情后顶部提供「← 全部歌单」返回按钮 + 固定宽度防挤压快切栏（`184px` 最小宽 + 鼠标滚轮横向滚动）。 |
| 2. 顶栏小蓝条绝对居中 | `src/App.module.css` | 将 `.dragZone` 改为 `position: absolute; left: 50%; transform: translateX(-50%)` 绝对居中于顶栏中轴，与顶部边缘柔光条 `.topbarEdgeGlow` 完全同心对齐（实测误差 `0px`），不再受左侧搜索框与右侧控件不对称宽度影响。 |
| 3. 左上角与系统透明底软件图标 | `public/assets/app_icon.svg`, `src-tauri/icons/{32x32.png,128x128.png,icon.ico}`, `src/App.tsx`, `src/App.module.css` | 新增透明背景枫丹水滴音符 + 四角星辉矢量图标 `app_icon.svg`，移除 `.brandIcon` 的实色蓝底与外框，并同步渲染为四角 `alpha=0` 的透明底 Windows 图标（`32x32.png`、`128x128.png` 与 7 尺寸 `icon.ico`），使应用左上角、任务栏、Alt+Tab 与系统托盘图标完全统一。 |
| 4. 全视图双击播放 + 快捷 / 批量下载 | `src/views/DailyRec.tsx` (+ CSS), `Playlist.tsx` (+ CSS), `Search.tsx` (+ CSS), `Artist.tsx` (+ CSS), `Downloads.tsx`, `Cloud.tsx`, `src/lib/trackActions.ts` | 全曲目列表统一改为**双击播放**（兼容 `Enter` 键与行首悬停快捷 `▶` 播放钮）、**单击高亮选中**防误触切歌；每行配备实时三态快捷下载钮（`↓` 待下载 / `…` 下载中 / `✓` 已缓存离线）；每日推荐、我喜欢与歌单详情新增「下载全部」与「多选下载」工具栏，搜索结果与歌手主页同步配备「批量下载」按钮。 |
| 5. 心动模式来源说明 | `src/lib/heartMode.ts`, `src/stores/player.ts`, `src/components/PlayerBar.tsx` (+ CSS), `DailyRec.tsx`, `Playlist.tsx` | 抽离统一 `launchHeartMode()` 并记录 `heartSourceNote`：清晰告知用户心动队列来自网易云官方 `/playmode/intelligence/list`（「我喜欢的音乐」种子 + 相似风格推荐混排），离线或受限时自动回退至红心歌单；在每日推荐、「我喜欢」页增加「? 心动模式来源说明」展开说明，并在底部播放列表弹层的心动队列顶部展示来源横幅。 |

---

### 二、全量验证、无头验收与 Release 出包

| 检查项 | 命令 / 路径 | 结果 |
| :--- | :--- | :--- |
| 前端类型检查 + 构建 | `pnpm build`（`tsc && vite build`） | **0 error / 0 warning**（149 modules，主包 `index-3ZH2phyO.js` `284.38 kB` / `vendor-react` `267.32 kB` / CSS `152.09 kB`） |
| 前端单元测试 | `pnpm test`（`vitest run`） | **86 passed / 0 failed**（10 files；新增 `src/lib/trackActions.test.ts` 验证下载状态映射、批量过滤、多歌单分组筛选与心动来源文案） |
| Phase 13 无头 UX 与几何验收 | `node scripts/visual-phase13.mjs` | **全通过**：顶栏蓝条居中误差 `0px`、与顶部柔光条同心误差 `0px`、透明底 `app_icon.svg` 加载正常、单击仅选中不切歌、双击正常切歌、心动来源说明显隐正常、行内快捷下载切至 `active`、多选批量栏正常展开、多歌单网格卡片宽 `172px`、详情快切芯片宽 `184px`、0 Console Error（截图落盘 `visual-checks/phase13_ux/`） |
| Phase 12 双主题回归验收 | `node scripts/visual-flat-theme.mjs` | **全通过**（白昼剧场 / 星夜独舞 / 实时水波切换、标准与窄屏几何红线、0 破图、0 实时 `backdrop-filter`） |
| Release 独立可执行文件 & 仓库卫生 | `pnpm tauri build --no-bundle` | 成功（`3m 18s`）；产出 **`<repo>\src-tauri\target\release\furina-ncm.exe`**（`9,466,368` 字节，约 `9.03 MB`，LastWriteTime `2026-12-29 18:15:56`，内嵌透明底多尺寸 Windows 图标），同目录附带 64 位 `libmpv-2.dll`。全 8 场景（`1280×800` & `1080×700`）几何复验 `dragDelta=0` / `dragOverlap=0` / `heroOverflowX=0`；`.gitignore` 补充排除 `assets/furina_flat/{raw,refs,qa}/` 与 `assets/feedback_phase13/` 后可追踪工作区体积收敛至 `8.20 MB`（205 文件）；SeedLine 已追加收口优化节点 `ev_0024`。未执行 `git push`。 |

## Phase 14 (Native Tier 1 Direct Feed to LumenBar: Official YRC Word-Level Lyrics + Translation + Millisecond `libmpv` Clock Anchor)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0025` (`feat`, harness `Gemini Web`, session `GB-4148-1633-EC9F`, parent `ev_0024`)

### 一、双端原生直通协议与核心改动

- **传输协议**：纯本机 Windows Named Pipe `\\.\pipe\LumenBar.NativeLyricFeed.v1`（拒绝远端客户端，零额外 Cargo 依赖），采用单行 NDJSON v1 帧（`track` 全量歌词/元信息 + 锚点、`clock` 轻量心跳/Seek/播放状态锚点、`clear` 退出/空闲清理）。

| 仓库 / 文件 | 实现内容 |
| :--- | :--- |
| `FurinaNCM/src-tauri/src/system/lumen_feed.rs`（新增） | `LumenFeedHost` 后台非阻塞推送线程：空闲时 `Condvar` 完全挂起（0% CPU），未检测到 LumenBar 时 2s 节流探测，不阻塞播放引擎与 UI；切歌/歌词就绪/播放暂停/Seek（漂移 >120ms）即时推送，稳态 2.5s 心跳校时，进程退出发送 `clear`。 |
| `FurinaNCM/src-tauri/src/api/music.rs`, `state.rs`, `commands/library.rs`, `commands/player.rs`, `main.rs` | `lyric_new` 在存在 YRC 时优先选用官方逐字译文 `ytlrc` 并回退 `tlyric`；`AppState::active_lyric` 升级为 `(track_id, rev, Arc<LyricData>)` 零克隆缓存；播放命令、SMTC 控制、250ms 引擎心跳与后台歌词加载完成事件全部实时驱动 `LumenFeedHost`，关闭主窗驻留托盘期间持续直推。 |
| `lumen-bar/src/lyrics/native_feed.rs`（新增） | 本机 Named Pipe 服务端（`PIPE_REJECT_REMOTE_CLIENTS`），解析 NDJSON v1，按 `host_timestamp_ms` 自动补偿 IPC 传输延迟（上限 250ms），规范化逐字尾空白以对齐 UTF-16 扫光权重，断管立即按连接归属清理 `NativeAppLyricFeed`。 |
| `lumen-bar/src/lyrics/mod.rs`, `src/media/smtc.rs`, `src/main.rs`, `Cargo.toml` | `NativeAppLyricFeed` 扩展为完整 Tier 1 通道（`app_id`/`title`/`artist`/`lyric_format`/毫秒时钟锚点 60fps 外推、`FurinaNCM · YRC` 源名展示、多应用曲目严格隔离并兼容 `Microsoft.AutoGenerated` AUMID 兜底）；`smtc.rs` 识别 `FurinaNCM` 友好源名；`main.rs` 启用管道服务并用 Tier 1 毫秒锚点接管任务栏进度条与 60fps 逐字 KTV 扫光，跳过冗余外部拉词与 UIA 抓取。 |

### 二、全量验证、实机联调与双端 Release 出包

| 检查项 | 命令 / 路径 | 结果 |
| :--- | :--- | :--- |
| FurinaNCM Rust 单测 + Clippy | `cd src-tauri && cargo test && cargo clippy --all-targets` | **117 passed / 0 failed**（新增 3 项 `lumen_feed` 协议/决策/转换单测；3 ignored 联网测试），**0 warning** |
| FurinaNCM 前端单测 + 构建 | `pnpm test` + `pnpm build` | **86 passed / 0 failed**（10 files），**0 error / 0 warning** |
| FurinaNCM Release 出包 | `pnpm tauri build --no-bundle` | 成功（`3m 58s`）；产出 **`<repo>\src-tauri\target\release\furina-ncm.exe`**（`9,482,240` 字节，约 `9.04 MB`，同目录附带 64 位 `libmpv-2.dll`） |
| lumen-bar 单测（`--locked`） | `cargo test --locked` | **65 passed / 0 failed**（含完整 Wire 协议、多应用隔离、传输延迟补偿与真实本机 Named Pipe 端到端 YRC 投递/断线清理测试） |
| lumen-bar Release & 冒烟测试 | `cargo build --release --locked` + `--smoke-test` | **0 warning**；产出 `<lumen-bar repo>\target\release\lumen-bar.exe`（`2,426,368` 字节，约 `2.31 MB`）并同步至 `<LumenBar install dir>\lumen-bar.exe`；`--smoke-test` 15 帧 D3D11/D2D1 渲染 `OK` |
| 实机管道在线联调验证 | 双端启动核验 | 确认 `\\.\pipe\LumenBar.NativeLyricFeed.v1` 已在系统内核命名管道表在线，`lumen-bar.exe` 与 `furina-ncm.exe` 均已就绪运行。未执行 `git push`。 |

## Phase 15 (Playback Memory Persistence + Dual Windows Installers with Lossless Login Session Migration)

- **Date**: 2026-12-29
- **Status: done**
- **SeedLine**: `ev_0026` (`feat`, harness `Gemini Web`, session `GB-4148-1633-EC9F`, parent `ev_0025`)

### 一、音乐播放记忆功能

| 文件 | 实现内容 |
| :--- | :--- |
| `src-tauri/src/audio/queue.rs`, `engine.rs`, `storage/db.rs` | 新增 `PlaybackMemory` 结构与 `PlayQueue::export_bounded / restore_state`（双队列每队列上限 400 首围绕当前游标裁剪）、`PlayerEngine::export_memory / restore_memory / queue_snapshot` 及 SQLite `user_config["playback_memory"]` 读写；启动时自动以**暂停态**恢复上次播放曲目、进度、普通/心动双队列、播放模式与音量（距结尾 ≤2s 自动归零便于重播），避免启动突然出声。 |
| `src-tauri/src/commands/player.rs`, `src-tauri/src/main.rs` | 新增 `get_player_queue` IPC 命令并在 `PlayerSnapshot` 中补充 `mode` / `queue_kind`；切歌、播/停、Seek、模式/队列/音量调整、播放期间每 5 秒心跳、关闭窗口进托盘及进程退出时自动落盘；点击播放或触发 SMTC Play/Toggle 时调用 `consume_play_source_at(..., snap.position_ms)` 经 `libmpv` 从断点无缝续播。 |
| `src/lib/models.ts`, `src/stores/player.ts`, `player.test.ts` | 前端启动 `hydrateFromCore` 并行同步 `get_player_snapshot` 与 `get_player_queue`，恢复上次歌单队列、曲目、进度、播放模式与音量；WebAudio 兜底同步支持从 `positionMs` 断点起播。 |

### 二、双端 Windows 安装程序与登录状态无缝保留/迁移

| 产物 | 路径 | 体积 & SHA-256 | 关键特性 |
| :--- | :--- | :--- | :--- |
| **FurinaNCM 安装程序** | `<repo>\installer\out\FurinaNCM-Setup-0.1.0-x64.exe` | `40.79 MB` / `601da5fe5b5319e12df456b633707669625d408015e39533ecb33b11bc86cfd2` | 免 UAC（默认 `PrivilegesRequired=lowest`）、始终允许自定义安装目录（`DisableDirPage=no`）、内嵌 64 位 `libmpv-2.dll`、安装前优雅停止旧进程、**原样无损保留 `%APPDATA%\FurinaNCM`（DPAPI v2 登录态 `session.enc` + SQLite 曲库/播放记忆 `furina.db` + 封面缓存）**、支持便携 `.furina-ncm` 自动迁移、跨目录重装自动清理旧目录文件。 |
| **LumenBar 安装程序** | `<lumen-bar repo>\dist\LumenBar-Setup-0.3.0-x64.exe` | `3.05 MB` / `83e00934fd01a4e52fee73c661e68c93ca78a9cb74f9be17713d91d3f09bfd64` | 包含最新 Tier 1 `NativeAppLyricFeed` 命名管道直通特性，免 UAC、自定义目录、保留 `%APPDATA%\LumenBar` 配置与缓存并自动迁移开机自启路径。 |

### 三、测试与构建验收

- `FurinaNCM` Rust：`cargo test` **118 passed / 0 failed**（新增播放记忆导出/恢复/临近结尾归零单测），`cargo clippy --all-targets` **0 warning**。
- `FurinaNCM` 前端：`pnpm test` **87 passed / 0 failed**，`pnpm build` **0 error / 0 warning**。
- `FurinaNCM` Release & 安装包：`pnpm tauri build --no-bundle` + `.\scripts\build-installer.ps1 -SkipBuild` 均成功。
- `lumen-bar` 安装包：`.\scripts\build-installer.ps1 -SkipBuild` 成功。未执行 `git push`。

### 四、Phase 15 收口修复与交互精修（`ev_0027`）

- **修复重启断点续播退回 `00:00` 缺陷（`src-tauri/src/audio/engine.rs`, `storage/db.rs`, `commands/player.rs`, `main.rs`, `system/tray.rs`）**：
  - 根因：`open_url_at()` 在异步 `loadfile` 下一行立即调用 `set_property_string("start", "none")`，导致 `libmpv` 解析流时 `start` 已被清空而从 `00:00` 起播并覆盖进度。
  - 修复：引入 `pending_resume_ms` 状态机，保持 `start` 直到收到 `MPV_EVENT_FILE_LOADED` / `PLAYBACK_RESTART` 后再清零，若解复用器仍从 `0s` 起播则自动补发一次绝对 `seek_seconds` 并抑制瞬态 `0s` 覆盖；同步补齐托盘「播放/暂停」「退出」的断点续播与保存；SQLite `furina.db` 内仅用单键 `playback_position` 每 2 秒轻量更新进度（不为每首歌建独立文件），`export_memory()` 退出/暂停前直读 `libmpv` 实时 `time-pos`。
- **合并底部播放模式按钮（`src/components/PlayerBar.tsx`）**：
  - 将原左侧「随机播放」与右侧「循环模式」两个重复按钮合并为左侧单个模式按钮（点击按 `顺序播放 → 单曲循环 → 随机播放` 循环轮换，图标与高亮态实时联动），与右侧「心动模式」组成 5 键对称布局。
- **回归与重打产物**：
  - `cargo test` **119 passed / 0 failed**（新增断点恢复状态机与 SQLite 单键 `playback_position` 叠加单测），`cargo clippy --all-targets` **0 warning**，`pnpm test` **87 passed / 0 failed**，`pnpm build` **0 error / 0 warning**。
  - 重打 `<repo>\installer\out\FurinaNCM-Setup-0.1.0-x64.exe`（`40.79 MB`，SHA-256 `57633f66c90366c04438d3fba9c57413063ff0a1dcee716e5487ccab2610d78d`），并已同步更新 `<install dir>\furina-ncm.exe`。未执行 `git push`。

### 五、真·随机洗牌队列、打乱播放列表展示与歌单快速定位（`ev_0028`）

- **真·Fisher-Yates 随机洗牌与打乱列表展示（`src-tauri/src/audio/queue.rs`, `engine.rs`, `src/stores/player.ts`, `src/components/PlayerBar.tsx` + `.module.css`）**：
  - 根因：旧版 `queue.rs` 随机模式仅使用固定步长 `(cur + 1 + cur % 3)` 且未真正重排队列，前端切换模式或起播也未拉取洗牌后的列表。
  - 修复：`SubQueue` 新增 `shuffle_order` 与 `shuffle_cursor`，进入随机模式或随机模式下起播歌单时以 `rand::seq::SliceRandom` 执行真·Fisher-Yates 洗牌（当前曲目置顶，3 首以上避免退化为顺序回绕），下一首/上一首/预加载严格按洗牌序前进或回退，切回顺序模式无缝恢复原序并保持当前播放曲目；`engine.set_mode` 同步清除预加载缓存。
  - 前端 `usePlayerStore` 新增 `syncQueueFromCore()`，切换播放模式、起播队列及打开播放列表弹层时实时同步 Rust 内核的真实队列顺序；`PlayerBar` 播放列表弹层展示带序号的打乱后列表、「随机序」徽标与一键定位按钮，且点击列表曲目改用 `selectTrack` 切歌不再重置已打乱的队列。
- **歌单界面快速定位正在播放歌曲（`src/views/Playlist.tsx` + `.module.css`）**：
  - 在「我喜欢的音乐」操作区、收藏歌单详情顶栏以及底部状态栏「当前第 N 首」均新增带准星图标的定位入口，点击调用 `@tanstack/react-virtual` 的 `scrollToIndex(currentIndex, { align: "center", behavior: "smooth" })` 精准滚动居中，并触发 `1.4s` 水蓝金边高亮脉动（尊重 `calm` 静谧动效档位）。
- **回归与重打产物**：
  - `cargo test` **120 passed / 0 failed**（新增 Fisher-Yates 洗牌顺序/回退/选曲/切回原序单测），`cargo clippy --all-targets` **0 warning**，`pnpm test` **88 passed / 0 failed**（新增前端随机队列打乱与还原单测），`pnpm build` **0 error / 0 warning**。
  - 重打 `<repo>\installer\out\FurinaNCM-Setup-0.1.0-x64.exe`（`40.80 MB`，SHA-256 `10653689b20a07838375d75d9d955df79beb68811aa6465d783d7297373e824f`），并同步部署至 `<install dir>\furina-ncm.exe`。未执行 `git push`。

### 六、Q 版软萌芙宁娜透明底任务栏/托盘/快捷方式图标替换（`ev_0029`）

- **图标生成管线（`scripts/build-icon.py`, `src-tauri/icons/{icon.ico,32x32.png,128x128.png}`）**：
  - 以用户保存的 `2048×2048` 透明底 Q 版趴抱枕芙宁娜原图（无水印）为输入，清理 `alpha <= 8` 底噪并紧致裁剪（`1628×1879`）居中补正方（`1954×1954`，主体占比约 96%），使用预乘 Alpha LANCZOS 高精度缩放并在 `≤48px` 小尺寸施加轻度锐化，输出 7 尺寸 32-bit PNG-in-ICO（`16/24/32/48/64/128/256px`，`140,437` 字节）及 `32x32.png`、`128x128.png`（四角 `alpha=0`）。
- **编译、重打与图标缓存刷新**：
  - 清理 `src-tauri/target/release/build/furina-ncm-*` 强制重编 Windows 资源，产出最新 Release `furina-ncm.exe` 与 `<repo>\installer\out\FurinaNCM-Setup-0.1.0-x64.exe`（**40.99 MB**，SHA-256 `f65c3be4ce3939d876ac60140095647da3bc5bcbdd37d119946c165602d178e5`）。
  - 同步覆盖至 `<install dir>\furina-ncm.exe`，并通过 `SHChangeNotify(SHCNE_ASSOCCHANGED)` + `ie4uinit.exe -show` 无感刷新桌面/开始菜单快捷方式与任务栏图标缓存。未执行 `git push`。

## Phase 16 (P0 #1: Real-Time Audio Signal Path Visualization Popover)

- **Date**: 2026-12-30
- **Status: done**
- **SeedLine**: `ev_0030` (`feat`, harness `Gemini Web`, session `GB-C7F8-1B9F-9AB6`, parent `ev_0029`)

### 变更摘要

| 模块 / 文件 | 实现内容 |
| :--- | :--- |
| `src-tauri/src/audio/mpv_ffi.rs` | 扩展动态符号加载 `mpv_free`，新增 `get_property_i64`（`MPV_FORMAT_INT64`）与 `get_property_string`（`MPV_FORMAT_STRING`，拷贝后立即安全释放 C 字符串内存）。 |
| `src-tauri/src/audio/signal_path.rs`（新增）, `mod.rs`, `engine.rs` | 实现 5 段 Roon 风格音频信号链路快照模型（`AudioSignalPath` / `SignalNode` / `SignalTone` / `SignalRawMetrics`）与纯评估函数 `build_audio_signal_path`；`PlayerEngine::signal_path_snapshot()` 严格按需直读 `libmpv` 实时属性（`audio-codec-name`、`audio-bitrate`、`audio-params/*`、`audio-out-params/*`、`current-ao`、`audio-device`、`audio-device-list`、`af`、`mute`、`volume`），零常驻轮询；自动对比解码与输出采样率识别 Windows 共享混音重采样并给出通俗中文建议。 |
| `src-tauri/src/commands/player.rs`, `src-tauri/src/main.rs` | 注册第 60 个 IPC 命令 `get_audio_signal_path`。 |
| `src/lib/models.ts`, `src/lib/signalPath.ts`（新增）, `src/lib/signalPath.test.ts`（新增） | 新增前后端对齐的信号链路 TS 类型、采样率格式化与浏览器预览纯回退模型及 5 项单测。 |
| `src/components/SignalPathPopover.tsx` (+ `.module.css`, 新增), `src/components/PlayerBar.tsx` (+ `.module.css`) | 在底部播放条音质徽标旁新增四档分色信号链路指示灯（无损直通 / DSP 增强 / 共享重采样 / 降级异常）与纵向 5 段信号路径浮层（1px 香槟金细边、零实时 `backdrop-filter`、兼容 4 套主题与 `calm` 静谧档位、支持点击刷新与跳转音频设置，与音质/队列弹层互斥且支持 Esc 与外部点击关闭）。 |

### 验证基线
- Rust：`cargo test` **125 passed / 0 failed**（新增 5 项 `signal_path` 单测；3 ignored 联网测试）；`cargo clippy --all-targets -- -D warnings` **0 warning**。
- 前端：`pnpm test` **93 passed / 0 failed**（11 文件，新增 `signalPath.test.ts` 5 项）；`pnpm build` **0 error / 0 warning**（152 modules）。未执行 `git push`。

## Phase 19 (P1 #11 + P2 #12)

- **Status: done**
- **Date**: 2026-12-30

### 变更内容

| 模块 / 文件 | 实现内容 |
| :--- | :--- |
| `src/lib/searchNormalize.ts`（新增） | 零重型依赖的文本归一化纯函数：全角转半角、957 对紧凑高频繁→简字表（`simplifyChinese`）、片假名转平假名、平/片假名黑本式罗马音转写（`kanaToRomaji`，含促音、拗音、长音符与ヴ）；`normalizeSearchText` / `matchesNormalizedQuery` / `matchesAnyNormalizedField` 支持简繁互通、拉丁罗马音查询命中假名文本（长音与双元音放宽）以及假名查询命中罗马音文本。 |
| `src/lib/searchNormalize.test.ts`（新增） | 7 项单测：繁简互通、全角/大小写折叠、假名互转、罗马音命中（hoshi / kirakira / sakura / raamen 等）、多字段辅助匹配。 |
| `src/lib/trackActions.ts` (+ `trackActions.test.ts`) | `filterPlaylists` 接入归一化匹配；新增 `filterTracks` 与 `filterDownloadTasks`；+2 单测。 |
| `src/lib/history.ts` (+ `history.test.ts`) | `filterHistoryEntries`、`filterRankItems` 接入归一化匹配；+1 单测。 |
| `src/lib/demoM2.ts` (+ `demoM2.test.ts`) | `demoSearch` / `demoSuggest` 及曲目/歌单关键词匹配统一改为归一化匹配（含简繁、全角与罗马音）；+1 单测。 |
| `src/views/Playlist.tsx` + `Playlist.module.css` | 收藏夹网格筛选接入归一化；歌单 / 我喜欢的音乐详情页新增轻量歌单内筛选输入框（`.trackFilterBar` 对齐现有工具条，1px 香槟金细边，无动态 `backdrop-filter`），虚拟列表、播放、批量选择与计数均基于筛选结果，含空筛选态与清除按钮。 |
| `src/lib/models.ts` | 新增 `NcmFileOutcome` / `NcmBatchOutcome` 类型（字段与 Rust IPC 返回对齐）。 |
| `src/stores/downloads.ts` (+ `downloads.ncm.test.ts` 新增) | 新增 `.ncm` 转换状态 `ncmConverting` / `ncmResult` / `ncmNotice` 与 `convertNcm` / `clearNcmNotice`，演示模式返回清晰提示不报错；Tauri 下串联 `ncm_pick_files` → `ncm_convert_files` → 重新 `download_list` 刷新离线列表；提供 `formatNcmNotice` / `describeNcmIssues`；+4 单测。 |
| `src/views/Downloads.tsx` + `Downloads.module.css` | 离线曲库顶部新增「解密转换 .ncm」按钮（转换中禁用并显示进度文案）与结果提示条（成功/跳过/失败摘要 + 失败原因前 3 条 + 关闭）；离线曲库卡头新增筛选框（命中/总数徽标与空态）；4 套主题与 1px 金边样式兼容。 |
| `src-tauri/src/api/music.rs` | 新增 957 对繁→简映射表 `TRAD_TO_SIMP_PAIRS`、`simplify_traditional`、`search_query_variants`、`search_result_is_empty`；`cloud_search` / `search_suggest` 拆为 `*_once` + 包装：原词结果为空且简体形式不同时自动二次查询兜底，返回 `keyword` 保持为原输入（trim）；+3 单测。 |
| `src-tauri/src/download/ncm_decrypt.rs`（新增） | 独立重写的 NCM 解码内核：魔数校验、AES-128-ECB 解 RC4 密钥 / Meta（去 PKCS7、前缀、Base64）、JSON 元数据解析（musicName / artist / album / format / musicId / duration / bitrate，兼容 `mainMusic` 嵌套）、CRC 与封面帧（支持 `cover_frame_len > cover_len` 填充）、RC4-KSA + 无状态 PRGA 变体按绝对偏移 32KB 分块流式解密、解密头魔数嗅探格式、`.part` 写入后原子重命名、`target_file_path` 冲突避让、`tagger::write_tags` 写歌名/歌手/专辑/封面并登记 `furina.db` `downloads` 表（`state = "done"`），无 `musicId` 时生成稳定的专用本地正整数 ID；+8 单测（含合成合法 `.ncm` 端到端、冲突避让、无 Meta、嗅探与全套错误用例）。 |
| `src-tauri/src/download/mod.rs`、`download/manager.rs` | 导出 `ncm_decrypt`；`QueueCore::upsert_done_row` + `DownloadManager::register_completed` 使转换结果即时出现在离线队列；+1 单测。 |
| `src-tauri/src/commands/downloads.rs`、`src-tauri/src/main.rs` | 新增 `ncm_pick_files`（Win32 多选文件对话框，过滤 `*.ncm`，复用 `parse_open_file_buffer`）与 `ncm_convert_files`（后台线程执行批量转换并登记结果；空路径 / 非 `.ncm` / 重复路径跳过，缺失文件与解密错误归类失败并带原因），返回 `NcmBatchOutcome`；+1 批处理单测；`main.rs` 注册两个命令。 |
| `ROADMAP_TODO.md` | `#11`、`#12` 勾选为 `[x]`。 |

### 实测结果

- Rust：`cargo test` **180 passed / 0 failed / 3 ignored**（基线 167 → 新增 13 项：`api/music.rs` 3、`download/ncm_decrypt.rs` 8、`commands/downloads.rs` 1、`download/manager.rs` 1）；`cargo clippy --all-targets -- -D warnings` **0 warning**。
- 前端：`pnpm test` **128 passed / 0 failed**（18 个测试文件，基线 113 → 新增 15 项：`searchNormalize.test.ts` 7、`trackActions.test.ts` 2、`history.test.ts` 1、`demoM2.test.ts` 1、`downloads.ncm.test.ts` 4）；`pnpm build` **0 error / 0 warning**。
- 合规与架构：未复制 AGPL-3.0-only 的 ECHO 源码，NCM 格式解析与解密算法按公开协议说明独立重写；未新增 Cargo / npm 依赖；零动态 `backdrop-filter`、零后台空转轮询；NCM 转换结果全部登记在 `%APPDATA%\FurinaNCM\furina.db` 的 `downloads` 单库内，不生成每首歌的附加文件（封面直接内嵌音频标签），不读取/触碰 `session.enc`；新增 UI 文案未出现禁用字；兼容白昼剧场 / 星夜独舞 / 浅澜 / 深海四套主题与 1px 香槟金细边。未执行 Release 编译、热替换 exe、git commit / push。

### 边界校验说明

- NCM 解析全程边界检查：任意长度字段读取前先校验剩余字节与上限（`MAX_KEY_LEN` / `MAX_META_LEN` / `MAX_COVER_LEN` / `MAX_COVER_FRAME_LEN`）；非法魔数、`key_len` 为 0 / 越界 / 非 16 字节对齐、`meta_len` 越界、Base64 / 前缀 / PKCS7 填充损坏、`cover_len > cover_frame_len`、封面帧超出剩余文件均返回 `Err`；测试对多个字节前缀截断（含 CRC、封面帧与音频尾部）以 `catch_unwind` 验证不 panic，头部未完整时必为 `Err`；`meta_len = 0` 仍可成功，以文件名作标题、歌手回退「未知歌手」，并用 FNV-1a（小写规范化路径）映射到专用本地正整数 ID 段 `8_000_000_000_000..8_001_000_000_000`（同路径稳定、DB 冲突确定性线性探测、不同路径互不冲突）；`cover_frame_len > cover_len` 的填充字节被正确跳过；音频扩展名优先按解密头魔数嗅探（`fLaC` / `ID3` / MPEG 帧同步 / `RIFF…WAVE` / `ftyp` / `OggS`），再回退 `metadata.format` 与 `mp3`；输出先写 `.part` 再原子重命名，失败清理 `.part`，文件名冲突由 `target_file_path` 自动避让（不覆盖既有无关文件）；`lofty` 写标失败不阻断已还原音频的入库。
- 搜索兜底：仅当原词结果为空且简体形式与原词不同才触发第二次查询，兜底请求失败仅记录日志、不覆盖原结果；返回 `keyword` 回填为原输入（trim）以保持搜索页就绪判定；Rust 与 TS 简繁映射表均由校验脚本确认偶数、无重复繁键、全部为汉字；Rust 单测校验映射表结构与 `search_result_is_empty` 仅检查所请求的类别。

## Phase 20 (P2 #13)

- **Status: done**

### 变更摘要

| 文件 | 说明 |
| --- | --- |
| `src-tauri/src/download/local_library.rs`（新增） | 本地音乐目录增量扫描：递归 `.flac/.mp3/.wav/.m4a/.ogg/.opus`，跳过隐藏文件、`~$`/`~` 结尾、`.part/.tmp/.crdownload/.download` 与符号链接，规范化目录 visited set 防循环，深度 ≤ 24、单目录条目 ≤ 4096、单次 ≤ 20000 文件；`lofty` 读取歌名/歌手/专辑/时长/码率/格式/封面/歌词，缺失或损坏回退文件名与「未知歌手」；`origin = "local_scan"` + 本地专用 ID 段 `9_000_000_000_000`（span 1e9，独立于网易云与 NCM 段）；按规范化路径 + 文件大小/修改时间增量去重入库 `downloads`（`state = "done"`），质量标记如「无损 FLAC」「无损 WAV」「高码率」「标准」；索引与最近扫描目录持久化于 `user_config` 的 `local_scan_index` / `local_scan_dirs`（最多记忆 12 个目录），移除失效文件同步移出索引并回报 `removed_track_ids`；`register_single_file` 供备份导入登记本地曲目；+7 单测。 |
| `src-tauri/src/download/duplicates.rs`（新增） | 重复曲目检测与音质优选：歌名归一化（繁转简、去括号修饰、去 feat/ft 尾巴、保留字母数字汉字）+ 主歌手归一化（未知歌手归一为空）；按归一化歌名分桶并以并查集按「同已知歌手」或「时长差 ≤ 3000ms」合并；音质分层（3 无损 FLAC/WAV > 2 高码率/极高/m4a/ogg/opus > 1 常规）加文件大小作为同层次序，标出每组「推荐保留」项与原因（「同名同歌手」/「同名且时长相近」/「同名曲目」）；+7 单测。 |
| `src-tauri/src/download/tagger.rs` | 扩展 `read_tags(path)` 与 `update_tags(path, title, artist, album, cover_path)`：写入前读取现有标签合并，保留内嵌歌词、音轨号、原封面（未选新封面时）及 `album_artist`（为空或等于旧歌手时随新歌手更新）；歌名为空报错，歌手为空回落「未知歌手」；封面仅接受魔数校验通过的 JPEG/PNG/WebP 且 ≤ 8 MiB；写后回读校验；+1 单测。 |
| `src-tauri/src/storage/playlist_backup.rs`（新增） | 歌单备份：`PlaylistBackupFile { version, playlist_name, exported_at, tracks }` 结构化 JSON 与 `#EXTM3U`（`#PLAYLIST:`、`#FURINA-EXPORTED-AT:`、`#EXTINF:`、本地路径或 `furina://track/<id>`）序列化；JSON / M3U8 解析（版本校验、BOM/CRLF、字段裁剪、无效项与孤立 EXTINF 计入 skipped、上限 4 MiB / 5000 首、空内容或无可导入曲目报错）；扩展名优先 + 内容嗅探的格式判定与安全文件名生成；+6 单测。 |
| `src-tauri/src/storage/db.rs`、`src-tauri/src/api/models.rs` | `downloads` 表与 `DownloadRow` 新增 `origin TEXT NOT NULL DEFAULT ''`（含 M1 旧表迁移、列清单与 upsert 同步）；`DownloadTask` 新增 `origin`。 |
| `src-tauri/src/download/manager.rs`、`download/ncm_decrypt.rs` | 入队/恢复/落盘全链路透传 `origin`；`remove(track_id)` 对 `local_scan` 曲目仅删 DB 行与索引（`local_library::forget_index_by_track_ids`），绝不删除用户本地原文件；新增 `sync_memory_row` / `register_completed` / `forget_task`；`ncm_decrypt::fnv1a64` 调整为 `pub(crate)`。 |
| `src-tauri/src/commands/downloads.rs`、`src-tauri/src/main.rs`、`src-tauri/Cargo.toml` | 新增 9 个 IPC 并注册：`local_pick_folder`（COM `IFileOpenDialog` + `FOS_PICKFOLDERS`）、`local_scan_folder`（后台线程扫描并同步内存队列）、`local_list_scan_dirs`、`offline_pick_cover_image`（`*.jpg;*.jpeg;*.png;*.webp`，返回路径/MIME/大小/data URL）、`offline_read_tags`、`offline_edit_tags`（写回文件后更新 DB 行并刷新内存队列）、`offline_find_duplicates`、`playlist_export_backup`（原生保存框，从 DB 匹配可用本地路径）、`playlist_import_backup_pick`（原生打开框，4 MiB/UTF-8 校验，解析并 resolve：已有或自动登记的本地路径 → local_library，已有 ID 行 → offline/local_library，其余 ID → netease，失效本地扫描段 ID 或缺文件 → missing 并写 warnings）；+4 命令层单测；`windows` crate 仅增加 feature `Win32_System_Com`、`Win32_UI_Shell`、`Win32_UI_Shell_Common`（无新增 crate）。 |
| `src-tauri/src/download/mod.rs`、`src-tauri/src/storage/mod.rs` | 导出 `local_library`、`duplicates`、`playlist_backup`。 |
| `src/lib/models.ts`、`src/lib/localLibrary.ts`（新增）、`src/lib/playlistBackup.ts`（新增） | 补齐 Phase 20 TS 类型；TS 侧归一化/查重/音质优选/移出计划/扫描提示/标签校验与 Rust 保持一致的纯函数；TS 侧 JSON/M3U8 序列化与解析、演示模式导入预览与可播放转换（与 Rust 格式一致）。 |
| `src/stores/localLibrary.ts`（新增） | 本地曲库 store：记忆扫描目录、选择并扫描（演示模式提示不报错）、查重开关与刷新、按曲目逐条移出并区分本地索引/下载缓存统计、读取标签/选封面/保存标签（演示模式本地更新）；Tauri 路径均重新 `download_list` 刷新列表。 |
| `src/components/OfflineTagEditModal.tsx` + `.module.css`、`src/components/OfflineDuplicatesModal.tsx` + `.module.css`、`src/components/PlaylistBackupModal.tsx` + `.module.css`（均新增） | 标签编辑弹窗（歌名/歌手/专辑、可选更换封面实时预览与恢复原封面、字段校验、Esc/遮罩关闭）；查重弹窗（重复组与推荐保留、默认勾选非推荐项、本地扫描/下载缓存徽标、移出规则明确告知、结果提示）；歌单备份恢复弹窗（导出 JSON/M3U8、本地备份预览清单与警告、替换队列并播放 / 追加到队尾）。均为静态样式、零 `backdrop-filter`、主题 token + 1px 香槟金细边。 |
| `src/views/Downloads.tsx` + `Downloads.module.css`、`src/views/Playlist.tsx` | 离线曲库新增「扫描本地音乐」、已记忆目录重扫 chips、扫描提示条与问题明细、离线卡头「查重」、行内「本地目录」标记与「编辑标签」按钮、本地扫描行按钮显示「移出」并提示不删原文件；收藏歌单/我喜欢的音乐详情页工具栏新增克制的「备份 / 恢复」按钮并挂载备份弹窗。 |
| `src/lib/localLibrary.test.ts`、`src/lib/playlistBackup.test.ts`、`src/stores/localLibrary.test.ts`（均新增） | +39 项 Vitest 单测：扫描提示与问题明细、曲名/歌手归一化、音质分层与打分、重复分组与推荐保留、移出计划与摘要、标签校验；JSON/M3U8 导出与回读、BOM/CRLF、版本与异常用例、演示预览与可播放转换；store 的演示模式与 Tauri mock 流程（选择取消无副作用、扫描刷新、并发防抖、查重与部分失败、标签读写与封面取消、reset）。 |
| `ROADMAP_TODO.md`、`AGENT_MAP.md` | `#13` 勾选为 `[x]`；AGENT_MAP 增量补充 Phase 20 模块与 IPC。 |

### 实测结果

- Rust：`cargo test` **205 passed / 0 failed / 3 ignored**（基线 180 → 新增 25 项：`local_library.rs` 7、`duplicates.rs` 7、`playlist_backup.rs` 6、`tagger.rs` 1、`commands/downloads.rs` 4）；`cargo clippy --all-targets -- -D warnings` **0 warning**。
- 前端：`pnpm test` **167 passed / 0 failed**（21 个测试文件，基线 128 → 新增 39 项）；`pnpm build` **0 error / 0 warning**。
- 合规与架构：未复制 AGPL-3.0-only 的 ECHO 源码，数据结构、去重分组与备份格式思路全部独立重写；仅给现有 `windows` crate 增加 feature，未新增 Cargo / npm 依赖；零动态 `backdrop-filter`、零后台空转轮询；持久化全部收口在 `%APPDATA%\FurinaNCM\furina.db` 单库（扫描索引与目录列表在 `user_config`，不为每首歌生成独立小文件），严禁触碰/读取 `session.enc`；新增 UI 文案未出现禁用字；兼容白昼剧场 / 星夜独舞 / 浅澜 / 深海四套主题与 1px 香槟金细边。未执行 Release 编译、热替换 exe、git commit / push。

### 安全保护机制与边界校验

- **本地原文件保护**：扫描入库曲目均标记 `origin = "local_scan"`；离线曲库单条移除与查重批量移出在 Rust 侧对 `local_scan` 行只删除 `downloads` 行与 `local_scan_index` 索引（`forget_index_by_track_ids`），绝不调用删除文件；仅非 `local_scan` 的应用下载目录缓存文件会被删除；前端查重弹窗与行内按钮均明确提示「仅移出索引，不删除本地原音乐文件」；`downloads` 新列通过 `CREATE TABLE` 与旧表迁移 `wanted` 数组兼容补齐。
- **目录扫描边界**：仅接受支持的 6 类音频扩展名；跳过隐藏条目、`~$`/`~` 结尾、`.part`/`.tmp`/`.crdownload`/`.download` 临时文件；不跟随符号链接并以规范化路径 visited set 防止目录循环；深度 24、单目录条目 4096、单次文件 20000 上限；规范化路径剥离 Windows `\\?\` 前缀后再入库与计算稳定 ID；单文件标签读取失败或损坏时捕获错误并回退文件名 + 「未知歌手」，不中断整个扫描；移出缺失文件时清理 DB 行与索引并返回 `removed_track_ids` 交给内存队列移除。
- **标签回写边界**：歌名空白直接拒绝；歌手空白回落「未知歌手」；仅合并已知字段，原有内嵌歌词/音轨号/未更换的原封面不丢失；新封面严格按魔数识别 JPEG/PNG/WebP（不信任扩展名）且 ≤ 8 MiB；写后回读校验确认生效；失败时返回错误不更新 DB 与内存。
- **重复检测边界**：归一化避免括号修饰、简繁与歌手分隔符造成漏检；未知歌手归一为空，不把不同歌手的同名曲误合并（仅同时长相近时合并）；推荐项得分严格按音质层级优先、层级相同按文件大小、再按 ID 稳定排序；默认只勾选非推荐项且推荐项禁用勾选。
- **歌单备份边界**：单文件 ≤ 4 MiB、曲目数 ≤ 5000；JSON 校验 `version == 1`，根节点必须为对象；M3U8 兼容 BOM/CRLF，忽略无法识别的注释与普通文本行，孤立 `#EXTINF`、断裂 `furina://track/` 与无效项计入 skipped；导入时本地扫描段已失效的 ID 或缺文件的本地路径标记为 `missing` 不可播放并写入 warnings；导出文件名经非法字符替换与长度裁剪；导入仅登记/解析元数据，不移动、修改或删除任何本地文件；演示模式不调用 Tauri 且不报错。


## Phase 21 (4-Theme Visual Polish & Motion Craft)

- **Status: done**

### 视觉看图发现的问题清单（`visual-checks/phase21_before/` 四主题 1280×800 × 25 场景 + 1024×720 抽检 × 5 场景逐张审阅）

1. **浅澜（ocean/shallows）活水与白云穿透过强**：主内容卡、设置卡、离线卡、行底与面板过于透明，白云边缘穿透卡片导致表头、路径、字节数、说明小字、已记忆目录 chips、底部提示条发虚；右侧歌词栏几乎无承托，未激活的日文/注音/译文在波光上极难辨认；全屏工作区缺少稳定的玻璃承托层。
2. **深海（ocean/deep）层次不足**：卡片边界 `--glass-border` 仅 0.16 近乎不可见，行底 `--bg-row-glass` 与分隔线 `--row-divider` 太淡，未激活歌词与译文在丁达尔光柱上对比不稳。
3. **白昼剧场 / 星夜独舞歌词栏未激活行偏淡**：注音（`opacity .72`）与译文（`.78`）及远/中临近行（`.28/.48/.70`）在浅底/深底上都偏灰，副歌词层次不够清晰。
4. **「我喜欢」详情 Hero 按钮行高不齐**：第一行主按钮 30 / 31px、第二行 27 / 29px 混用，垂直中线差 0.5–2px；描述第三行出现孤字「离线。」。
5. **1024×720 窄屏「我喜欢」Hero 挤爆**：标题折成两行、描述挤成 6 行、徽标竖排、按钮区挤压变形。
6. **播放条右侧工具列高度混乱**：信号 26×28、睡眠 28、倍速 28、音量 26×26、音质徽标 31.4（两行）、沙龙开关 24、队列 30，中线不齐、观感参差。
7. **离线曲库工具条与头部按钮不齐**：头部主按钮 29 vs 副按钮 27；「查重」胶囊 24 vs 筛选框 26；1280 下右侧 `.cardNote` 紧贴边缘，1024 下工具条互相挤压。
8. **设置页两列严重失衡**：左列高约 1641px（外观 337 / 时间 237 / 音质与播放 552 / 参数均衡器 489），右列仅 472px（侧边栏 151 / 下载目录 103 / 快捷键 201），底部大片留白与滚动错位。
9. **EQ 预设 chips 换行孤儿**：6+1 布局把「通透高音」孤零零甩到第二行。
10. **其它细节**：综合搜索截图场景未真正提交关键词（只填词未点搜索）；按钮普遍缺少按压回弹手感；弹窗（标签编辑 / 查重 / 歌单备份 / 无声排查 / 云盘匹配）无入场动画，登录弹窗仍用旧的固定 180/220ms 与 `--ease-water`；歌词激活行带动画 `transition: font-size`（非 GPU 属性）；全局滚动条为系统默认宽条。

### 具体微调落点

| 文件 | 微调内容 |
| --- | --- |
| `src/styles/tokens.css` | **ocean/shallows**：侧栏/顶栏/歌词栏/播放条/主面/面板玻璃改为随面板透明度滑杆联动的 `calc(base + var(--user-surface-alpha) * factor)`（默认 0.78 时侧栏 0.80、顶栏 0.68、歌词栏 0.94、播放条 0.94、卡片面 0.84、玻璃面板 0.70、行底 0.48），`--lyric-upcoming` 提到 rgba(13,36,64,.84)，`--text-muted #33587F`，`--gold-border` 0.82、`--border-subtle` 0.17、`--glass-border` 0.30，补齐卡片内高光。**ocean/deep**：同样改造为基底加法（默认：侧栏 0.81 / 顶栏 0.58 / 歌词栏 0.92 / 播放条 0.92 / 卡片 0.78 / 面板玻璃 0.69 / 行底 0.33），`--text-secondary #B4D0EC`、`--text-muted #86A9CC`、`--lyric-upcoming` rgba(232,244,255,.74)、`--glass-border` 0.26、`--row-divider` 0.13、`--badge-lossless-bg` 0.20。**flat** 不动色板，仅把两套主题 `--lyric-upcoming` 0.66→0.74 / 0.62→0.72。新增微动效 token（见下）。 |
| `src/styles/base.css` | 全局 7px 细滚动条（thumb 取 `color-mix(--text-muted 32%)`、hover 为主色 50%、透明 track/corner）；全局 `@media (prefers-reduced-motion: reduce)` 兜底：`--dur-*` 全归零、`--motion-*` 归零，所有 animation/transition 时长压到 0.01ms 且 `iteration-count:1`。 |
| `src/components/LyricPanel.module.css` | 删除 `.main` 的 `transition: font-size`（非 GPU 动画）；`.line` 过渡改用 `--dur-ui` + `--ease-water-spring`；`.phonetic` 0.84、`.tr` 0.88、`data-prox` far/2/1 改为 0.50/0.70/0.86；激活行改 `lyricActiveIn`（opacity + translateY(6px) + scale 0.975→1.015）；封面 `.coverStage:hover .coverFrame` 轻抬 + 投影；`.phoneticChip` 与 `.peekingChibi` 按压缩放；calm 与 reduced-motion 下关闭动画/旋转。 |
| `src/views/Playlist.tsx` / `Playlist.module.css` | Hero 描述文案精简为两行（消除孤字「离线。」，35 字）；统一按钮高度：`.ghostActionBtn/.playAllBtn` 30、`.secondaryBtn/.locateBtn/.headPlayBtn` 28 且 inline-flex 垂直居中；`≤1120px` Hero 换行布局（封面 + 标题/描述占主行，动作区整行下移并允许折行）；播放列表卡片 hover 抬升 + 遮罩 + 按压回弹、封面 240ms 弹簧微放大；`.dlBtn/.heartBtn/.trackFilterClear/.filterPill` 统一按压/心形回弹。 |
| `src/views/Downloads.module.css` | `.primaryBtn/.ghostBtn` 统一 28px inline-flex；`.toolBtn`（查重）与筛选框统一 26px；`≤1180px` 隐藏 `.cardNote`、收紧 `.cardTools` margin/gap 与 `.offlineSearch` 宽度；`.rowPrimary/.rowGhost/.scanDirChip` 补按压反馈。 |
| `src/views/Settings.tsx` | 栏目重排为左右平衡：左列 = 外观·主题与主色 → 时间·天气·动效 → 参数均衡器·AutoEQ；右列 = 音质与播放 → 侧边栏模块裁剪 → 下载目录 → 全局快捷键（约 1087 vs 1043）。 |
| `src/views/Settings.module.css`、`src/components/EqEditor.module.css` | `.segBtn/.qualityBtn/.moduleTag/.miniGhost/.salonCard/.ghostBtn/.primaryBtn/.actionBtn` 统一 tokens + 按压反馈；`.switchKnob` 用弹性曲线；`.presetRow` 改 4 列等宽 grid（4+3 两行，`.apoBadge` 跨列），`.presetChip` 单行省略居中；`.bandRow` hover 主色细边。 |
| `src/components/PlayerBar.module.css`、`SignalPathPopover.module.css` | 右侧工具列全部统一为 28px（`.signalBtn` 28 高、`.sleepBtn` 28、`.speedBadge` 28、`.volumeBtn` 28×28、`.qualityBadge` 固定 28 + 两行字号 10.5/8.5、line-height 1.08/1.05、gap 0、`.salonSwitchBtn` 28、`.queueBtn` 28×28）；播放/暂停键弹性放大 1.06 / 按压 0.9；红心 hover 1.1、按压 0.84、liked 触发 `heartBeat`；睡眠/倍速/音质/队列与信号链路浮层统一 `translateY(8px) scale(0.97)` → 1 的 `playerPopIn` / `signalPopIn`（origin bottom right）。 |
| Dialog 样式（`OfflineTagEditModal` / `OfflineDuplicatesModal` / `PlaylistBackupModal` / `AudioDiagnosticsModal` / `Cloud.module.css` / `LoginModal.module.css`） | 遮罩统一淡入 `--dur-ui`；`dialog`/`modal`/`panel` 统一 `translate3d(0,8px,0) scale(0.975)` → 1，时长 `--dur-modal`、曲线 `--ease-water-spring`，登录弹窗由旧固定值切到同一套 token；reduced-motion 下全部 `animation:none`。 |
| `src/views/DailyRec/History/Search/Following/Artist.module.css` | 主按钮/选项卡/小图标按钮/专辑卡补统一 tokens 与 hover 抬升、`:active` 压缩反馈（仅 transform/opacity，克制不闪烁）。 |
| `src/lib/visualParams.ts`、`src/stores/localLibrary.ts`、`src/stores/downloads.ts` | 新增仅由 URL 参数触发的 headless 审阅夹具：`?demoLyric=jp|instrumental`（注入日语注音/纯音乐示例歌词）、`?demoLocal=1`（记忆目录 chips + 本地扫描行 + 查重分组），默认行为完全不变。 |
| `scripts/visual-phase21.mjs`（新增，gitignored 输出） | 四主题 before/after 截图与指标 harness：1280×800 25 场景 + 1024×720 5 场景，输出 `report.json`（console/page error、横向溢出、异常高按钮）；本次修复搜索场景为填词后点击搜索按钮真正出结果。 |

### 微动效设计及 `calm` / `prefers-reduced-motion` 降级机制

- **全局 token（`tokens.css` `:root`）**：`--ease-water-spring: cubic-bezier(0.22, 1, 0.36, 1)`（柔和入水减速，默认曲线）、`--ease-water-press: cubic-bezier(0.34, 1.56, 0.64, 1)`（轻弹性回弹）、`--dur-micro: 130ms`、`--dur-ui: 200ms`、`--dur-view: 180ms`、`--dur-modal: 220ms`、`--motion-view-shift: 6px`、`--motion-pop-shift: 8px`、`--motion-lift: -2px`、`--motion-press: 0.97`。
- **视图切换**：`App.tsx` 以 `viewKey`（`artist:<id|seed>` 或 nav）包裹 `<main>` 内容为 `.viewStage`，切页触发 `viewStageIn`（`opacity 0→1` + `translate3d(0, var(--motion-view-shift), 0) → 0`，`--dur-view` × `--ease-water-spring`，`both`），旧页卸载即时，无布局位移。
- **卡片与按钮微反馈**：播放列表卡片 hover 抬升 `--motion-lift` + 投影 + 封面 `scale(1.04)`（240ms 弹簧）；主按钮 hover 抬升、按下 `scale(var(--motion-press))`；曲目行操作按钮（下载/红心/定位/清空筛选）与离线行内按钮按压 0.86–0.94；播放中曲目行左侧 `.eq` 音律条仅在 playing 且非 calm 时跳动（沿用 `calm` 下 `animation-play-state: paused`）。
- **播放条与弹层**：播放/暂停键 `--ease-water-press` 弹性缩放（hover 1.06 / active 0.9）；红心 liked 触发 `heartBeat`（0.82 → 1.16 → 1，`--dur-modal`）；睡眠定时 / 倍速 / 音质 / 队列 / 信号链路五个浮层统一 `playerPopIn` / `signalPopIn` 上浮淡入（`translateY(8px) scale(0.97)` → 1，`transform-origin: bottom right`），各选项按压 0.94–0.985。
- **弹窗入场**：登录、编辑标签、查重、歌单备份、无声排查、云盘匹配六个 Modal 统一遮罩淡入 + 面板缩放淡入（`translate3d(0,8px,0) scale(0.975)` → 1）。
- **右侧歌词栏**：激活行切换 `lyricActiveIn`（opacity + translateY(6px) + scale 0.975→1.015，`--dur-ui`）；注音 0.84 / 译文 0.88 / 激活行 0.94–0.95 层次拉开；封面 hover 轻抬与投影过渡；注音开关 chip 与偷看芙芙按压微缩。
- **降级机制**：`[data-motion="calm"]` 下把 `--dur-*` 压到 110–170ms、`--motion-view-shift / --motion-pop-shift / --motion-lift` 归 0、`--motion-press: 1`，视图/弹窗/浮层只保留极短透明度淡入，无位移无缩放；歌词激活行、封面 hover、偷看芙芙 hover 在 calm 下显式 `animation:none` / `transform:none`，音律条暂停。`@media (prefers-reduced-motion: reduce)` 再兜底：全局 `--dur-*` 与 `--motion-*` 归零、所有动画与过渡时长 ≤ 0.01ms 且只播 1 次、`vinylPeek` 停转、各组件动画 `none`。
- **红线遵守**：全部新增动画只动 `transform` 与 `opacity`；零 `backdrop-filter`；零后台轮询；新改文案无禁用字；未触碰 `session.enc`；未新增依赖；未执行 Release 编译或 git push。

### `phase21_after` 复审截图与检验结果

- 截图目录：`visual-checks/phase21_after/`（gitignored），共 **120 张 PNG**（4 主题 × (25 主场景 + 5 窄屏抽检)），另有 `report.json` 与 2×2 拼版 `_sheets/sheet-*.png`、裁剪图 `crop-liked-heros.png` / `crop-pb-right.png` / `crop-pb-left.png`；对照目录 `visual-checks/phase21_before/` 同样 120 张。
- 场景文件命名：`{theme}--01-daily.png`、`02-playlists`、`03-liked-detail`、`04-liked-backup-modal`、`05-playlist-detail`、`06-history-cloud`、`07-history-rank`、`08-history-local`、`09-search`、`10-cloud`、`11-cloud-match-modal`、`12-offline`、`13-offline-dupes-modal`、`14-offline-tagedit-modal`、`15-settings-top`、`16-settings-eq`、`17-settings-bottom`、`18-popover-sleep`、`19-popover-speed`、`20-popover-quality`、`21-popover-signal`、`22-popover-queue`、`23-lyric-jp`、`24-lyric-instrumental`、`25-login-modal`、`n1-daily-1024`、`n2-liked-1024`、`n3-offline-1024`、`n4-settings-1024`、`n5-queue-1024`；`{theme}` ∈ `flat-shallows`（白昼剧场）/ `flat-deep`（星夜独舞）/ `ocean-shallows`（浅澜）/ `ocean-deep`（深海）。
- 复审确认：ocean 浅澜卡片/歌词栏/设置卡/离线卡均获得稳定的磨砂承托，未激活日文歌词、注音与译文清晰可辨，同时保留波光与云层透出；ocean 深海卡片细边、行底、选中行与歌词层次分明；平涂两套主题色板未变，仅歌词次级行更清晰；「我喜欢」Hero 四主题描述均为两行且按钮行高整齐（30/30、28/28/28/28），1024 窄屏 Hero 两行式布局不挤压；播放条右侧工具列全部 28px 齐平；离线曲库头部 28px 按钮与 26px「查重」/筛选框齐平，1024 下不折行；设置页两列平衡（约 1087 vs 1043）、EQ 预设 4+3 两行、底部保存栏位置正常；四主题弹窗/弹层/歌词栏/纯音乐卡与登录弹窗均经复审截图为正常态。
- `node scripts/visual-phase21.mjs --out=phase21_after`：`report.json` 页面 `errors: 0`；`playlistChip` 高度 44px 为歌单卡片（合法卡片）而非按钮误折行，`bandRange` 为设置页 range 滑杆原生轨道宽度差而非文字截断。
- `node scripts/visual-flat-theme.mjs`：**exit 0**，`errors: []`，`hasBackdropFilter: false`，`dayGeo: { hatOverlapHead: -3, vinylClipRight: -19, toolsLeftSpill: 0, salonOverflowRight: 0 }`，`settingsGeo: { hatOverlapHead: -3, vinylClipRight: -17, toolsLeftSpill: 0, salonOverflowRight: 0 }`，夜景/海洋切换、Q版互动与沙龙轮换全部通过。
- `pnpm test`：**21 个测试文件 / 167 passed / 0 failed**；`pnpm build`：**0 error**。本次未改 Rust，未运行 cargo 测试/clippy；未执行 Release 编译与 git push。

---

## 深度性能分析报告（只读审计）

- **审计日期**：2026-12-30
- **审计范围**：`<repo>`（`src/`、`src-tauri/src/`、构建配置、`dist/` 与静态资源）
- **审计方式**：只读静态代码审查 + 现有构建产物/资源体积测量；**未运行 `pnpm build` / `pnpm test` / `cargo test` / 应用二进制，未修改任何源码或配置**，仅将本报告追加到 `DELIVERY.md`。
- **基线规模**：Rust 47 文件 / 28,067 行 / 1.10 MB；TS/TSX 78 文件 / 23,767 行 / 0.92 MB；CSS 25 文件 / 12,370 行 / 270 KB。`dist/` 2.8 MB：JS 755 KB 原始 / 241 KB gzip（主 app 441.9 KB / 143.5 KB gzip，React 267.3 KB / 81.7 KB gzip，qrcode 24.3 KB / 9.4 KB gzip，vendor 21.9 KB / 6.5 KB gzip），CSS 237.8 KB 原始 / 35.3 KB gzip。Release `furina-ncm.exe` 9.96 MB（时间戳早于当前源码）；`libmpv-2.dll` 123.3 MB。
- **重要前提**：本报告是静态分析，未在真机上采集 GPU/CPU/ETW/Profiler 数据；文中的“阻塞”“卡顿”“O(N²)”指由代码路径和输入规模决定的结构性成本，具体毫秒数需按第 5 节验证清单复测。当前默认视觉风格 `flat` 不实例化 WebGL，GPU 问题仅在用户选择“实时水波光学”时触发。

### 0. 结论摘要（按优先级）

| 编号 | 严重度 | 结论 | 核心位置 |
| :--- | :--- | :--- | :--- |
| P0-1 | 严重 | 本地音乐扫描每入库一首歌都全表读取 `downloads` 并把任务插入 Vec 头部，新增 20k 文件退化为 O(N²) 数据库行读取 + O(N²) 内存搬移 | `local_library.rs:610-658`、`manager.rs:528-535,333-358` |
| P0-2 | 严重 | 下载/离线列表每次快照都对全部 done 任务做 `fs::metadata`，启动共 4×N 次 stat，下载期间每 1.1s 一次 N×stat + 全量任务 JSON IPC，且同步命令阻塞主线程 | `manager.rs:472-525`、`commands/downloads.rs:44-71`、`stores/downloads.ts:181-198`、`commands/settings.rs:46` |
| P0-3 | 严重 | 离线曲库页把全部任务直接 DOM 渲染（不虚拟化、无图片懒加载），20k 本地库会创建 20k 行与大量 `<img>`；启动时还把全部任务水合进 JS | `Downloads.tsx:439-528`、`App.tsx:303-305`、`local_library.rs:42` |
| P0-4 | 严重 | 批量移出逐条 IPC，每条都重扫全部任务、整份重写扫描索引；查重同步逐文件用 lofty 打开探测；备份导入最坏 O(T×N) 数据库读 + 逐文件重写索引 | `localLibrary.ts:197-238`、`commands/downloads.rs:494-516,682-693,899-937`、`local_library.rs:334-344` |
| P0-5 | 严重 | 音量滑杆每个 `input` 事件同步执行一次 `player_set_volume`，每次把最多 800 首 Track 的 `PlaybackMemory` 序列化并写 SQLite 两次；任意设置自动保存都会重建全局热键、N 次 stat、查询音频设备 | `PlayerBar.tsx:746-755`、`commands/player.rs:369-378`、`db.rs:381-416`、`commands/settings.rs:18-121` |
| P0-6 | 严重 | 250ms tick 在托盘常驻（含暂停）时每 tick 查封面缓存；缓存命中触发 `touch` 并把整份 LRU 索引 `.lru.json` 写盘，形成 4 次/秒永久磁盘写；同时存在两个指向同目录的 `CoverCache` 实例 | `main.rs:312-315,424-558`、`state.rs:64-67`、`cover_cache.rs:209-280` |
| P1-1 | 高 | OceanEngine 实际以最高 DPR 2 × 1.0x 分辨率跑重 raymarch 着色器，违背 README/DESIGN 的 0.35–0.5x、1–3% GPU 预算；两个 WebGL 上下文都开 `preserveDrawingBuffer: true` 且未完整释放 GPU 资源 | `OceanEngine.ts:125-131,193-201,466-571,941-954`、`BannerCaustics.tsx:146-153,232-243`、`DESIGN.md:128-135` |
| P1-2 | 高 | 歌词栏 rAF 在暂停/空曲目/无歌词时仍 60fps 常驻，每帧线性扫描行并分配 `computeCharFills` 数组；播放进度条改 `width/left` 触发布局而非合成层动画 | `LyricPanel.tsx:35-98`、`lyric.ts:31-39,57-93`、`PlayerBar.module.css:283-340` |
| P1-3 | 高 | 1.1s/0.8s 轮询无条件替换整个数组，所有订阅 `downloads.tasks` 的视图（日推/歌单/搜索/歌手/离线）反复重渲染、重建状态 Map；轮询期间 20k 任务场景雪上加霜 | `stores/downloads.ts:181-198`、`stores/cloud.ts:91-118`、`DailyRec.tsx:49-50`、`Playlist.tsx:64-65` 等 |
| P1-4 | 高 | 顶栏每敲一个字就写导航历史并触发 Search 挂载/请求；搜索防抖会同时发联想与搜索请求，显式提交还会重复搜索；本地筛选每键对全部曲目逐字段做 NFKC/繁简/假名归一化且无缓存 | `App.tsx:635-649`、`ui.ts:67-85,148-156`、`Search.tsx:234-302`、`searchNormalize.ts:298-362`、`trackActions.ts:64-80` |
| P1-5 | 高 | 启动/托盘恢复严重串行：`auth_profile` 先做网络校验（离线最长等 15s 超时）→ `liked_ids` → 歌单列表 → 首个歌单全部曲目（200 首/批、320ms 间隔）→ 才加载每日推荐，最后才 hydrate 下载列表 | `App.tsx:296-307`、`library.ts:153-181,229-268`、`commands/auth.rs:49-76`、`commands/library.rs:23-37` |
| P1-6 | 高 | 全局 320ms 请求起始间隔 + 逐级质量/多端点回退链：不可播曲目最坏 8 次顺序请求（≥2.5s 闸门占用）；搜索最多 6 次；封面下载每次新建 `reqwest::Client`，无连接复用 | `client.rs:86,199-207`、`music.rs:206-243,345-477,1220-1320`、`cover_cache.rs:128-168` |
| P1-7 | 中高 | 异步任务里混入阻塞式文件/CPU 操作（下载后的标签写回、云盘 MD5/lofty/分片读取、扫描与封面磁盘操作）；下载音频 HTTP client 未设置超时，卡死会永久堵住串行下载队列 | `manager.rs:484-487,827`、`cloud.rs:1016-1017,1102`、`cover_cache.rs:128-168` |
| P2-1 | 中 | Release 使用 `opt-level = "s"`；前端所有视图与 OceanEngine 静态打入主包、无路由懒加载；`qrcode` 静态导入导致启动即加载；默认封面 768×768 用于 28px 头像/列表回退图 | `Cargo.toml:52-57`、`App.tsx:2-16`、`library.ts:3`、`vite.config.ts:10-23` |
| P2-2 | 低中 | 队列弹层不虚拟化且队列快照整表 clone；tick 中大量字符串 clone/格式化和线性行查找；`CoverCache` 淘汰每次扫全目录；CSS `drop-shadow` 等零散成本 | `PlayerBar.tsx:1144-1167`、`audio/queue.rs:104-113,398-439`、`main.rs:527-550`、`cover_cache.rs:283-325` |

### 1. P0 级问题证据、影响与建议

#### P0-1 本地扫描 O(N²) 与逐行持久化

**证据**

- `local_library::scan_folder` 在每个“非 unchanged”候选文件循环内调用 `db.list_downloads()` 后再 `.find()` 匹配路径（`local_library.rs:586-617`）。初始扫描全部是新增文件，因此第 i 个文件会读取前 i-1 行，总计约 N²/2 行 SQLite 结果；每行还要构造 13 个字段的 `DownloadRow`。
- 同一循环对每首曲目独立 `upsert_download`（`:647`，自动提交事务）和 `on_row(&row)`（`:658`）；回调 `manager.sync_memory_row`（`manager.rs:528-535`）每次再做一次 `fs::metadata`，并调用 `QueueCore::upsert_done_row`（`manager.rs:333-358`）。
- `upsert_done_row` 每次执行 `tasks.iter().position()`、`Vec::remove`、`Vec::insert(0, task)`，在 20k 首次扫描时是约 2 亿次元素搬移；`QueueCore` 的线性查找还让 `next_job`/`get` 等操作随任务数线性增长。
- `walk_audio_files` 允许单次最多 20,000 个文件（`local_library.rs:42`）；扫描结束后整份 `LocalScanOutcome.items`（每新增/更新文件一项，含路径、标题、原因）一次性返回并存入前端状态（`local_library.rs:658-686`，`localLibrary.ts:144-151`）。随后前端又调用 `download_list` 触发全量刷新。

**影响**

20k 文件首次扫描的 SQLite 行读取规模约 2 亿行级别，加上逐行事务与 Vec 搬移，扫描时间会从“受限于读标签 I/O”退化为“受限于 O(N²) 数据库与内存操作”；即使 2,000 首也会产生约 200 万次行读取与搬移。返回的 20k 条 `items` 还会带来数十 MB 级 IPC/JS 对象和长时主线程反序列化。

**建议**

1. 扫描开始前把 `downloads` 一次读入 `HashMap<normalized_path, (track_id,size,mtime)>`（以及 `index` 一次性加载），后续不再逐文件 `list_downloads()`。
2. 将新增/更新行收集为 Vec，在一个 SQLite 事务中批量 upsert；扫描完成后再一次性重建/合并 `DownloadManager` 队列（或使用 `HashMap<u64, usize>` 索引），删除逐行 O(N) 插入。
3. `on_row` 仅更新内存 Map/收集结果，不逐条回写 DB 与刷新大量状态。
4. `LocalScanOutcome.items` 只返回前 N 条问题项与汇总计数，其余通过分页查询或进度事件提供；扫描期间可发少量进度事件而非最终巨量 payload。
5. 增量重扫的 unchanged 快路径目前也会每文件调用 `db.get_download`（`:591`），可改为内存预加载表。

#### P0-2 下载/离线列表的 metadata 风暴、全量 IPC 与同步主线程阻塞

**证据**

- `DownloadManager::new` 先用 `core.restore(rows, |p| fs::metadata(p))` 对全部 done 行做一次 stat（`manager.rs:472-477`），紧接着 `this.refresh_local()` 再做一次 stat（`:490`、`:508-519`）。
- 启动流程 `setup` 中调用 `commands::settings::apply_effects`，其中 `manager.refresh_local()` 做第三次全量 stat（`main.rs:395-404`、`commands/settings.rs:44-46`）。
- WebView 的 `App` 启动后再调用 `downloads.hydrate()` → `invoke("download_list")` → `manager.snapshot()` → `refresh_local()` 做第四次全量 stat，并把全部任务 clone 成 Vec（`App.tsx:303-305`、`commands/downloads.rs:44-47`、`manager.rs:522-525`）。**启动即 4×N 次 `fs::metadata`**。
- 更糟的是 `refresh_local` 在持有 `core: Mutex<QueueCore>` 的整个期间逐任务 stat，阻塞下载 worker 的进度更新、取消与其它命令。
- 只要存在任意活跃下载任务，`useDownloadsStore` 每 1100ms 调用一次 `download_list`（`stores/downloads.ts:181-198`）；每次返回全量 `Vec<DownloadTask>` 并 `setState({ tasks: next })`。`download_enqueue/cancel/retry/remove` 内部也都会 `snapshot()`（`manager.rs:554-639`），触发同样的 N×stat + 全量 clone。
- 这些都是同步 Tauri 命令（`#[tauri::command] pub fn`，未声明 `async`）。按 Tauri 默认调度，同步命令内联执行，不做异步任务切换；在 20k 曲库下每次轮询/入队/取消都会让主事件循环做数万次文件 stat 和大量 JSON 序列化。

**影响**

- 20k 本地曲库 + 任意下载 = 每 1.1s 约 20k 次 stat（还在 core 锁内）+ 20k 任务 clone + 数 MB JSON IPC。UI 周期性卡顿、下载进度/取消延迟、其它 IPC（音量、播放切歌）排队。
- 启动阶段多出 60k 次 stat（叠加前端 hydrate），20k 规模下可观测为秒级启动延迟；即使仅 2k 曲库也是 8k 次 stat/启动 + 2k 次 stat/1.1s。
- 任何离线列表操作（入队/取消/重试/移除）都会放大成一次全量扫描。

**建议**

1. `snapshot()` 不应做任何文件 I/O；把 `refresh_local` 从 `snapshot`、`enqueue/cancel/retry` 中移除，改为显式刷新或低频后台校验（如 30–60s 或播放路由按需验证）。
2. 校验文件有效性时按批次/后台线程做，并使用 `(path, mtime, len)` 缓存；不要持有 core 锁做 stat。
3. 列表接口返回轻量字段（或分页/增量版本号），前端只在版本变化时更新；移除活跃任务时由后台事件推送单个任务变化，而不是全量替换。
4. 将 `download_list`、`download_enqueue`、`download_remove` 等命令改为 `async fn` 或用 `#[tauri::command(async)]` + `spawn_blocking`，避免阻塞主线程。
5. 为 20k 任务场景增加 Rust 单测/基准，断言 `download_list` 不产生文件系统调用。

#### P0-3 离线曲库页零虚拟化、全量图片与启动全量水合

**证据**

- 收藏歌单/我喜欢页使用了 `@tanstack/react-virtual`（`Playlist.tsx:181-187`，`overscan: 6`），但 `Downloads.tsx` 将 `visibleDoneTasks` 直接 `.map()` 渲染全部离线行（`Downloads.tsx:439-528`）；每行包含封面 `<img>`、路径、质量、大小、状态、三个按钮等约 10+ 个 DOM 节点。
- 封面 `<img>` 未设置 `loading="lazy"`、`width/height` 或缩略图变体（`Downloads.tsx:451-456`）；20k 本地扫描曲目的 `cover_url` 都为空（`local_library.rs:639`），因此每行都会请求并解码同一张 768×768 `default_cover.webp` 或触发浏览器图片缓存/解码压力；20k 行 DOM 本身就足以造成持续布局/内存压力。
- 搜索筛选输入 `onChange` 直接更新 `offlineQuery`（无防抖），`filterDownloadTasks` 对全部 done 任务逐字段做归一化匹配（`:389-395`，`Downloads.tsx:107-110`，`trackActions.ts:75-80`）。
- `App` 启动时在库水合完成后调用 `downloads.hydrate()`，把全部任务（最多 20k 条、含 path/title 等完整字段）经 IPC 拉入 JS 并保存在全局 store（`App.tsx:303-305`、`stores/downloads.ts:208-268`）；即使用户从不打开离线页也要付这份内存/反序列化成本。

**影响**

- 打开离线页或任意下载任务轮询触发重渲染时，20k 行会导致明显主线程冻结、DOM 节点数量爆炸、内存飙升；图片解码与布局成本进一步放大。
- 输入筛选关键字时每键全量归一化 20k 任务（见 P1-4）并重建整页 DOM，交互不可用。
- 启动即承担大库 IPC 与 JS 堆压力。

**建议**

1. 直接复用 `useVirtualizer`（固定行高）虚拟化离线列表；只渲染可视区 + overscan（例如 8–12 行）。
2. 图片使用 `loading="lazy"`、`decoding="async"`、固定宽高与小型占位图（如 64×64 的默认封面缩略图）；本地无封面时统一用 CSS 占位/单一静态缩略图，避免每行请求。
3. 启动不水合全部任务：只在用户进入离线相关视图或需要下载状态映射时按页加载；全局仅保留轻量状态集合（id/state/progress），或由 Rust 提供摘要接口。
4. 筛选输入 150–200ms 防抖，并预计算归一化检索键（见 P1-4）；大库场景可把筛选/分页放到 Rust 侧，按需返回一页。

#### P0-4 批量删除、查重与备份导入的组合放大

**证据**

- 前端 `removeTracks` 对每个待移除 ID 串行 `await invoke("download_remove", { trackId })`，每次收到完整任务数组并覆盖 store；全部完成后再 `refreshDownloadsTasks()` 再拉一次全量（`localLibrary.ts:197-238`）。
- 后端 `DownloadManager::remove` 对 local_scan 曲目调用 `forget_index_by_track_ids`（`manager.rs:603-639`），该函数每次读取整个 `local_scan_index` JSON（最多 50,000 条，`local_library.rs:45`），线性 retain，再整份序列化写回 `user_config`（`local_library.rs:334-344`）。
- 每次 `remove` 末尾还会 `snapshot()` → `refresh_local()` → 对剩余全部 done 任务重新 stat 并 clone 全体任务（`manager.rs:508-525`、`:639`）。因此批量移出 K 首的复杂度是 O(K×N) 次 stat/任务序列化 + K 次整份索引 JSON 读写，且每一步都是同步 IPC。
- `offline_find_duplicates` 是同步命令（`commands/downloads.rs:494-516`）：读取 `downloads` 后对每个 done 文件调用 `local_library::probe_duration_ms`（`local_library.rs:292-300` 用 lofty 重新打开解析音频）；扫描阶段 `probe_audio_file` 明明已读过期时长但未持久化（`local_library.rs:225-288`，`DownloadRow` 无 duration 字段）。20k 文件查重 = 同步打开 20k 个音频文件；同标题桶内两两比较（`duplicates.rs:233-244`）最坏 O(k²)。
- `playlist_import_backup_pick` 是同步命令（`commands/downloads.rs:899-937`）。对每个带本地路径且文件存在的曲目，`resolve_imported_track` 都调用 `db.list_downloads()` 并逐行 `Path::is_file()` 匹配（`commands/downloads.rs:682-693`）；未命中时 `register_single_file` 又调用一次 `list_downloads`（`local_library.rs:751-755`），随后单独 `save_scan_index`（`:793`）。导入允许最多 5,000 首（`playlist_backup::MAX_BACKUP_TRACKS`）。**最坏为 5,000 × N 行数据库读取 + 每行 stat + 最多 5,000 次整份索引 JSON 重写**，且全部在同步命令里完成。

**影响**

- 用户批量清理几十首重复曲目时，在大曲库下会出现数十秒级无响应（主线程被同步命令和 N×stat 堵住）。
- 点击“查重”会冻结界面直到所有文件被 lofty 打开；磁盘慢或文件多时尤其明显。
- 导入一个本地路径备份可能让应用几乎假死；这直接抵消了 Phase 20 功能价值。

**建议**

1. 新增批量命令 `download_remove_many(ids)`：一次加锁、一次修改内存、一次批量 DB 删除、一次 `forget_index_by_track_ids(ids)` 并从内存一次性重建任务列表；索引更新使用 `HashSet` 和单次批量写回；移除后只返回一次列表或仅返回变化摘要。
2. `offline_find_duplicates` 改为 `async` + `spawn_blocking`，支持进度与取消；在 `downloads` 表/扫描结果中持久化 `duration_ms`（或单独列），查重直接读取，不再逐文件 open；同标题桶非常多时用时长排序 + 滑动窗口或按歌手分桶，避免纯 O(k²)。
3. 导入前一次性加载 `downloads` 为 HashMap（path key → row），复用同一份扫描索引，全部新登记项批量入库、索引最后一次性写回；把解析/登记放到后台线程并返回进度。
4. `save_scan_index` 支持批量更新，禁止逐文件序列化；对 `forget_index_by_track_ids` 用 `HashSet` 查询替代 `Vec::contains`。

#### P0-5 音量滑杆与设置自动保存的同步写放大

**证据**

- 音量 `<input type="range">` 的 `onChange` 每个输入事件调用 `setVolume`（`PlayerBar.tsx:746-755`）；store 每次 `invoke("player_set_volume")`（`stores/player.ts:581-594`）。
- `player_set_volume` 是同步命令，调用 `engine.set_volume` 后无条件 `save_player_memory`（`commands/player.rs:369-378`）。`save_player_memory` → `export_memory()` 对**普通队列 + 心动队列各最多 400 首 Track**（`engine.rs:28`、`audio/queue.rs:398-439`）做 clone/序列化，写 `playback_memory` 后还会再写 `playback_position`（`db.rs:381-416`），即每次滑杆事件两次 SQLite 写入和约 0.1–0.2MB 级 JSON 序列化。
- 若信号链路浮层打开，`PlayerBar` 中依赖 `volume` 的 effect 每次音量变化还会调用 `fetchSignalPath()`（读取约 15 个 mpv 属性）和 `refreshAudioDevices()`（读取/解析 `audio-device-list` JSON）（`PlayerBar.tsx:354-358`、`engine.rs:774-839,374-447`）。
- 设置自动保存：`useSettingsStore.update` 每次改动都重置 450ms 防抖计时（`stores/settings.ts:154-164,212-219`）；到点后 `save_settings`（同步命令）→ 持久化 26 个 key → `apply_effects`（`commands/settings.rs:98-121,18-88`）。`apply_effects` **无条件**重新执行：设置音质、独占模式、`set_audio_device`（即使设备未变也会 `list_audio_devices()` 读 mpv 设备表）、EQ、ReplayGain、倍速、`manager.refresh_local()`（对 N 个离线任务 stat）、销毁旧全局热键线程并重建新热键线程（`HotkeyManager` Drop 会 `PostThreadMessage(WM_QUIT)` + `join`，`start` 再等新线程 id 最多 2s，`hotkeys.rs:296-387`）。
- 例如在歌词栏点击一次注音模式切换（`LyricPanel.tsx:130-135` 调用 `updateSettings(..., { skipRuntime: true })`）就会触发上述整套热键重建 + 离线曲库 N 次 stat + 音频设备枚举。
- EQ 滑杆：`updateEq` 90ms 防抖后调用 `set_eq_config`（`stores/settings.ts:358-391`），后端先 `state.settings()` 读取全部 settings 行，再 `persist_settings` 写回全部 26 行（`commands/settings.rs:145-156`、`storage/settings.rs:266-288`）；拖动 EQ 时约 11 次/秒的全量读写。

**影响**

- 音量从 0 拖到 100 可产生上百次同步 IPC、上百次全队列 JSON 序列化与数百次 SQLite 写，阻塞主线程并造成 UI/音频状态抖动；打开信号浮层时还叠加设备枚举。
- 任意主题/透明度/侧栏/歌词注音/显示性能浮标等设置改动，只要停顿超过 450ms 就触发一次热键线程重启 + N 次 stat + 音频设备查询。20k 曲库下每次设置保存可达数百毫秒到秒级冻结，并频繁创建/销毁线程。

**建议**

1. 音量：前端用本地状态即时更新，拖动期间只以 50–80ms 节流调用轻量命令设置 mpv 音量（不写 DB）；在 `onPointerUp/onBlur/onChange` 结束时保存一次音量；把音量从 `PlaybackMemory` 热路径中拆出或仅在值变化时持久化。
2. `player_set_volume` 不再调用 `save_player_memory`；如需持久化，写入单个 `user_config` 音量 key 或并入 2s checkpoint。
3. 设置自动保存时做 diff：仅当对应字段改变才调用 `manager.set_dir/refresh_local`、热键重建、音频设备/独占/EQ/ReplayGain；热键未变时不销毁线程。
4. `refresh_local()` 不放在 `apply_effects` 中；下载目录未变就不应触碰所有离线文件。
5. 设置/EQ 写入改为异步命令；EQ 滑杆改为 `onChange` 90–150ms 节流 + `onPointerUp` 立即提交，并只 upsert 改动的 key（或只更新 EQ 单条），避免每次读写 26 行。
6. 信号浮层打开时，音量变化只需更新 UI 中的音量数字，不必重新读取 mpv 全量信号链路与音频设备列表；可由 `setVol` 乐观更新。

#### P0-6 250ms tick 中的 CoverCache 4Hz 写盘与后台常驻开销

**证据**

- 后台线程每 250ms 运行一次 `monitor_engine.tick()`（`main.rs:413-560`），无论窗口是否销毁（托盘常驻）、无论是否暂停；只要存在当前曲目，就每 tick 构造 `SmtcMetadata`：调用 `state.active_lyric_line(t.id, position_ms)`、`state.covers.lookup_url(&t.cover_url)`（`main.rs:527-550`）。
- `CoverCache::lookup_url` 对命中文件调用 `touch()`（`cover_cache.rs:262-280`）；`touch()` 在持有索引 `Mutex` 的情况下把完整 `LruIndex`（HashMap<filename, clock>）JSON 序列化并 `std::fs::write` 到 `.lru.json`（`:203-216`）。命中前还会逐个 `is_file()` 探测最多 5 个候选扩展名（`:262-278`）。
- 因此一首带封面且已缓存的曲目，在播放中甚至暂停/托盘状态下会以 **4 次/秒** 重写整个 LRU 索引文件（若 URL 无扩展名，还伴随每次最多 5 次文件探测）。索引会随缓存文件数增长（64MB 预算下可能数百至数千项）。
- 主循环每 tick 还无条件执行：`SmtcMetadata::for_track(...).with_lyric(...).with_cover(...)`（多次 String 分配/克隆，`smtc.rs:38-62`）、`smtc.sync(meta.clone())`（先 clone 再在 `SmtcTracker` 内比较，`smtc.rs:546-560`）、`sync_timeline`（每 2s 才真正下发但每 tick 判断）、`tray.sync(&meta)`（每 tick 分配 `format!` 行，`tray.rs:39-76`）、`lumen_for_tick.sync_snapshot(...)`（每 tick 构造新 `DesiredTrack` 并克隆 title/artist/album，`lumen_feed.rs:367-433`）、`active_lyric_line`（线性扫描歌词行 + 分配新 String，`state.rs:133-149`、`parser.rs:97-110`）。
- **双 CoverCache 实例**：`main.rs:311-315` 为 `cover://` 协议创建了一个 `CoverCache`，`AppState::new` 又在同一 `covers` 目录创建第二个（`state.rs:64-67`）。两者各自持有独立 LRU 索引并写同一个 `.lru.json`，存在相互覆盖/陈旧索引/重复启动读取问题。
- 前端源码中检索不到 `cover://`、`cached_cover_path`、`cover_cache_remote` 的实际调用（仅在 `Cloud.tsx` 的说明文案中出现）；封面缓存实际上只被后台 SMTC/缩略图链路和 tick 使用，前端图片仍直接加载远程 URL/本地资源。即这部分后台下载与磁盘索引维护对 UI 封面加载没有收益。
- `fetch_remote_cover` 每次调用新建 `reqwest::Client`（`cover_cache.rs:137-141`）；`evict_if_needed` 每次写入都遍历整个缓存目录并逐文件 `metadata`、克隆整个索引（`:283-325`）。

**影响**

- 托盘常驻时即使暂停，仍持续产生 4 次/秒封面索引写盘 + 4 次/秒 mpv 属性读取 + 多次字符串分配/加锁；违背 DESIGN “后台零开销 / 0% GPU/CPU 近零”的目标，并增加 SSD 小文件写入。
- 双实例可能造成缓存命中率/淘汰顺序不一致；每次新封面还伴随全目录扫描与新建 TLS 连接。

**建议**

1. `CoverCache::lookup_url` 改为纯内存 map 查询（key → 缓存路径 + 元数据），读路径绝不写盘；`touch` 只更新内存 clock，索引持久化改为加载/淘汰/退出时防抖批量写回（或使用 SQLite 表并延迟写）。
2. `CoverCache` 在启动时只创建一次，用 `Arc<CoverCache>` 同时交给 `cover://` 协议处理器与 `AppState`；禁止两个索引实例。
3. 主循环只在“轨道变化 / 歌词行变化 / 封面路径变化 / 播放状态变化”时构造并下发元数据；缓存当前活动歌词索引与行文本，避免每 tick 线性扫描和重复分配；`smtc.sync` 先做借用比较再 clone。
4. 暂停/无变化时把 tick 降频（或由 mpv 事件/定时器唤醒），位置持久化可改为 5s 或仅在暂停/退出时写。
5. 若短期不让前端使用 `cover://`，考虑将后台远程封面下载限定为 SMTC 缩略图实际需要时再取；复用全局 HTTP `Client`，不要每个封面新建；淘汰统计改为增量 size 维护，避免每次 store 扫全目录。

### 2. P1 级问题

#### P1-1 OceanEngine / BannerCaustics 的 GPU 预算偏离

**证据**

- `OceanEngine.getScale()` 对 `calm` 返回 0.9，其余返回 1.0（`src/engine/OceanEngine.ts:125-128`）；`resize()` 使用 `dpr = min(devicePixelRatio, 2.0)`，画布为 `window.innerWidth * scale * dpr` × `window.innerHeight * scale * dpr`（`:941-954`）。即默认“轻涟”实际是 1.0x 原生分辨率，HiDPI 屏为 2.0x 物理像素，而非 README/DESIGN 承诺的 0.35–0.5x（`README.md:16`、`DESIGN.md:128-135`）。
- 1280×800 窗口在 DPR=2 时，单帧片元数 2560×1600 = 4,096,000；默认 30fps 约 1.23 亿片元/秒，灵动 60fps 约 2.46 亿片元/秒。对照文档 0.42x（DPR=1）约 18 万片元/帧，当前像素量约为其 22.7 倍。
- 片元着色器本身很重：`seaHeight` 4 个八度，每个八度调用 2 次 `seaOctave`，每次含 `vnoise`（4 个 `hash21`）（`OceanEngine.ts:271-289`）；浅澜 `render3DOceanBand` 固定 10 步 raymarch + 5 步二分，求交后再做 3 次 `seaHeight` 求法线、2 次 `sampleSkyDome` 调用（反射与地平线雾化，各含 2 层云纹理采样）、18 个气泡循环（`:466-595`）；深海有 16 个光点循环 + 3 次 `seaHeight` + Snell（`:726-810`）；交互涟漪 6 个 + 雨滴 4 个循环（`:303-336`）。
- `BannerCaustics` 在浅澜/深海主题的每日推荐页与 OceanEngine 同时挂载（`DailyRec.tsx:175-181`）：每个片元 3 次 `poolHeight`（每次循环 4 个涟漪）+ 8 次焦散纹理采样（`BannerCaustics.tsx:54-91`），同样按 DPR 最高 2、30/60fps 渲染（`:232-275`）。
- 两个上下文均设置 `preserveDrawingBuffer: true`（`OceanEngine.ts:193-201`、`BannerCaustics.tsx:146-153`），会阻止浏览器/驱动做部分 backbuffer 优化并增加拷贝开销；两者还设置 `powerPreference: "low-power"`（重 raymarch 可能被调度到核显）。
- 释放不完整：`OceanEngine.destroy` 只删纹理和 program，未删 shader、buffer，也未 `loseContext`；`BannerCaustics` 卸载时只删纹理/program，未删 buffer/shader（`OceanEngine.ts:1050-1069`、`BannerCaustics.tsx:341-353`）。反复在扁平/水波风格间切换会不断新建 WebGL 上下文与着色器，直到 GC 才回收，可能累积上下文/驱动内存。着色器编译/链接也未检查状态。
- 正面：默认 `flat` 风格完全不挂载 WebGL；`calm` 停止 rAF 循环；`freezeOnBlur` 默认开启，失焦 3 秒后停止循环（`OceanEngine.ts:909-926`、`BannerCaustics.tsx:302-318`）；Ocean 关闭 rAF 时只静态绘制。

**建议**

- 增加自适应分辨率/画质：基于帧时间或 `EXT_disjoint_timer_query_webgl2` 动态把内部渲染比例降到 0.5–0.75x 再上采样；重着色器模式下 `dpr` 上限设 1.0–1.25；保留文档承诺的三档分辨率策略并同步更新 README/DESIGN 或实现回文档值。
- 轻涟档降低 raymarch 步数/八度数（例如 6+3 步、3 octave），或把天空/云/静态背景预渲染成缓存纹理，只实时更新水面/光束；两个画布均去掉 `preserveDrawingBuffer`（除非有截图 API 需求）。
- 默认 `high-performance` 或提供“省电/画质”开关；在 `visibilitychange`/最小化事件也暂停循环（不只依赖 `window.blur`）。
- 保存 shader/buffer 引用并在 destroy 时 `deleteShader/deleteBuffer`；资源释放后调用 `WEBGL_lose_context.loseContext()`；显示编译/链接错误。
- 给 BannerCaustics 单独限制画布分辨率/按需绘制（例如 hover 或 low fps 时降频），减少每片元 8 次纹理采样；每日推荐页同时跑两个重着色器是最高风险组合。
- 在验证阶段用帧时间与 GPU 计时器分别在 DPR=1/2、轻涟/灵动、每日推荐/其它页测量，目标回到文档的 GPU 预算或明确新预算。

#### P1-2 歌词栏常驻 rAF 与布局属性动画

**证据**

- `LyricPanel` 的 `useEffect` 无条件启动 `requestAnimationFrame(tick)` 并自循环，清理前永不停止（`LyricPanel.tsx:35-98`）。它不依赖 `playing` 或 `document.hidden`：暂停、空闲、无歌词、甚至托盘最小化（若 WebView 还存活）仍每帧运行。
- 每帧执行 `interpolatePositionMs` → `findActiveLineIndex`（从第一行线性扫描，`lyric.ts:31-39`）→ `computeCharFills`（`Array.from(line.text)`、`line.words.map(...).join("")`、`new Array(...).fill(0)` 每帧分配，`lyric.ts:57-93`）→ 遍历字符 span 比较 `lastFill` 后写 `--p` 自定义属性。
- 播放条进度 rAF 只在 `playing` 时运行（`PlayerBar.tsx:428-462`，这点合理），但每帧写 `fillRef.style.width` 和 `knobRef.style.left`，CSS 也把 `will-change` 设为 `width/left`（`PlayerBar.module.css:283-340`）。`width`/`left` 属于布局属性，`will-change` 并非合法合成提示，无法像 `transform` 那样走 GPU 合成；`.salonRider` 还带 `filter: drop-shadow`（`:316-322`），每帧布局/绘制成本更高。

**建议**

- 歌词栏 rAF 以 `playing && hasTrack && lines.length > 0` 为启动条件，并监听 `visibilitychange` 暂停；暂停态只需在切歌/seek/恢复播放时单次绘制。
- 将 rAF 降为 30fps（或按字符时间点调度下一次更新）；`findActiveLineIndex` 改为二分查找并从上次 active 索引附近增量查找；预计算每行/每字的起止时间，复用 fills 数组，避免每帧 `Array.from`/字符串拼接。
- 进度条改用 `transform: translate3d(x,0,0)`（滑块）与 `transform: scaleX(p)`（填充，`transform-origin:left`）；去掉无意义的 `will-change: width/left`，把 `will-change: transform` 放在真正会动的元素上。

#### P1-3 轮询驱动全树重渲染

**证据**

- `useDownloadsStore` 在任意活跃任务期间每 1100ms 全量拉取 `download_list`，无条件 `setState({ tasks: next })`（`stores/downloads.ts:181-198`），即使内容完全相同也产生新数组引用。
- 至少 5 个视图订阅 `downloads.tasks` 并用它派生数据：`DailyRec.tsx:49-50,85-92`、`Playlist.tsx:64-65,168-175`、`Search.tsx:94,369-376`、`Artist.tsx:78-79,256-260`、`Downloads.tsx:61,105-119`。每次轮询都会让当前视图重跑 `buildDownloadStatusMap`（O(N)）、`filterDownloadableTracks`（O(N)）等并重渲染；若当前是 `Downloads`，则叠加 P0-3 的整页 20k 行重建。
- `useCloudStore` 每 800ms 轮询 `cloud_upload_list` 并无条件 `setState({ uploads })`（`stores/cloud.ts:91-118`）；有上传任务时 Cloud 视图每 800ms 重渲染，且 `newlyDone` 判断对每次结果做 `some` + `find`（O(U²) 最坏）。
- 轮询定时器为模块级 `setInterval`，不检查页面可见性/窗口状态；在隐藏 WebView 或后台时仍触发 IPC。
- 正面：只有当存在活跃下载/上传任务时才启动轮询，完成即停止；这是正确的大方向。

**建议**

- 改为事件推送（Rust 任务状态变化 emit 增量事件）或版本号轮询：`download_list_since(version)` 仅返回变化；前端比较版本/浅比较数组后再 setState，避免无变化重渲染。
- 轮询间隔可放宽到 1.5–2s（当前进度来自实时事件或节流）；在 `document.hidden` 时降频/暂停。
- `Downloads` 视图用选择器只订阅所需摘要（或使用 `useShallow`）；`buildDownloadStatusMap` 可基于 `(task id,state)` 签名做缓存，避免全量重算。
- Cloud 上传队列只在 Cloud 视图挂载时轮询，或用 Rust 事件推送；`newlyDone` 用 `Map<id,state>` 一次遍历完成。

#### P1-4 搜索、顶栏与本地筛选的重复请求/重复计算

**证据**

- 顶栏搜索框 `onChange` 每输入一个字符就调用 `openSearch(val)`（`App.tsx:641-649`）；`openSearch` 每次 `pushHistory` 复制/截断历史数组（`stores/ui.ts:67-85,148-156`）。因此打字会逐字符污染后退历史，并在首个字符就把当前页卸载、挂载 `Search`；App 级 `topQuery` 状态变化还会让当前整棵树重渲染。
- `Search` 同时注册了 220ms 联想防抖（`:234-258`）与 300ms 搜索防抖（`:260-274`）：停止输入约 220ms 后发 `search_suggest`，约 300ms 后再发 `search_cloud`，两次请求都受 320ms 全局起始闸门约束，后一个会被前一个推迟。联想 effect 不检查 `suggestOpen`，即使下拉未打开/已提交搜索仍会在 query 变化时发请求。
- 显式提交 `submitSearch`/点击热词立即调用 `runSearch`（`:297-302`），同时 `setQuery` 触发 300ms 搜索 effect，若 query 变化就会**重复发起同一搜索**。`search_hot` 每次 `Search` 挂载都重新请求（`:122-139`）；切换标签页/返回搜索没有结果缓存与请求去重（`searchSeqRef` 只忽略过期响应，不取消已占用闸门的请求）。
- 本地筛选的归一化成本很高：`matchPrepared` 对每个字段调用 `normalizeSearchText`（NFKC、全角转半角、片假名转平假名、繁转简、逐字符拼接，`searchNormalize.ts:298-301,327-362`）；`filterTracks` 对每首歌的 title/artist/album + 每个 artist.name 都调用匹配（`trackActions.ts:64-71`）；`filterDownloadTasks` 同理（`:75-80`）。日文假名路径中 `matchPrepared` 可能重复执行 `kanaToRomaji`/`relaxRomaji`（`:351-360`）。
- 这些筛选在 `Playlist`（`visibleTracks = filterTracks(...)`，`Playlist.tsx:167`）与 `Downloads`（`visibleDoneTasks`，`Downloads.tsx:107-110`）中随每个输入字符同步执行；20k 离线曲库时单键可触发数万次 NFKC/Char 遍历与字符串分配，同时重建非虚拟化 DOM。
- 正面：`searchSeqRef` 能防止旧响应覆盖新结果；Playslist 列表虚拟化减少了渲染节点；Rust 侧对简繁兜底只在结果为空时二次请求。

**建议**

- 顶栏输入改为本地状态 + 200–300ms 防抖/回车提交后才 `openSearch`，不要逐字符写导航历史；或仅在 `Search` 页面内按键更新，不重复挂载。
- 合并为一个搜索调度器：输入时仅在有焦点且下拉打开时发 suggest；搜索防抖到 300ms 后单次发起；显式提交/热词点击时取消待执行 timer，并在 query/kind 未变且已有结果/进行中请求时跳过重复；按 `(keyword, kind, offset)` 做短 TTL 缓存；热词列表在 store 缓存。
- 在数据进入前端时预计算 `searchBlob`（归一化后的 title/artist/album/artists 合并串）并随 Track/DownloadTask 缓存；筛选直接用 `includes`，避免每键逐字段 NFKC/罗马音转换；对 Downloads 这类大列表做防抖 + 虚拟化 + 服务端分页筛选。
- 修复 `matchPrepared` 重复 kana→romaji，减少日文查询开销；查询只 `prepareQuery` 一次并传给匹配函数（现在 `filterTracks` 对每首曲目都调用一次 `matchesAnyNormalizedField`，导致查询归一化与罗马音转写按曲目数重复执行）。

#### P1-5 启动/恢复水合链与主线程网络阻塞

**证据**

- `App` 启动 effect 严格串行：`await settings.hydrate()` → `await hydrateFromCore()` → `await library.hydrate()` → `downloads.hydrate()`（`App.tsx:296-307`）。
- `library.hydrate` 先 `await invoke("auth_profile")`；`auth_profile` 若本地有 `MUSIC_U` 就强制网络请求 `/weapi/w/nuser/account/get`（`commands/auth.rs:49-76`、`api/auth.rs:145-156`）；请求使用 `ApiClient` 的 15s 总超时/8s 连接超时（`client.rs:74-79`）。离线/弱网时界面要等最长超时才回退到本地缓存 profile。
- 登录成功后 `hydrate` 再 `await liked_ids`，随后 `loadRemoteLibrary` 中先 `await library_playlists`，再 `await loadPlaylist(第一个歌单)`，**完成后才** `invoke("daily_recommend")`（`library.ts:153-181,246-268`）。`library_playlist_detail` 未命中缓存时用 `/playlist/detail` + `song_detail` 每 200 首一批顺序请求（`music.rs:206-243,246-283`）；每批以及 playlist 请求都受 320ms 起始闸门（`client.rs:199-207`）。一个 1000 首的“我喜欢的音乐”至少 6 个顺序请求 × 320ms = ≥1.6s 的闸门延迟后，才轮到每日推荐；2000 首则 ≥3.2s。
- 缓存命中的 `cached_playlist_detail` 也用 `get_tracks_by_ids` 逐 id 执行一条 SQL（`commands/library.rs:23-37`、`db.rs:283-300`），没有单次 `IN` 查询。
- 关闭窗口进托盘会销毁 WebView2；从托盘重建窗口时 `App` 重新执行整套水合（`tray.rs:208-233`），所有网络校验/歌单/日推都会再次发生。
- 正面：日推按日期缓存 SQLite、歌单/曲目有本地缓存、歌词单飞与缓存完善；离线可回退，但缓存读取被放在网络等待之后或被网络请求覆盖。

**建议**

- Stale-while-revalidate：`auth_profile` 立即返回本地 DPAPI/SQLite 中的 cached profile 并设置 `logged_in`，后台再异步校验并只在失效时登出；不要阻塞 Library 水合。
- 启动时并行启动互不依赖的任务：`downloads.hydrate`（轻量版）、`auth_profile`/本地 profile、`daily_recommend(force=false)`（先读 SQLite 缓存）等；日推优先于完整“我喜欢的音乐”全量曲目。
- 打开歌单时使用已有缓存立即渲染，再后台刷新；首屏只取歌单概要，不强制拉完所有曲目才加载日推；按需懒加载或分页加载；给 `loadRemoteLibrary` 的首个歌单请求加 `loadPlaylist` 非阻塞策略。
- `get_tracks_by_ids` 改为分块 `SELECT payload FROM tracks WHERE id IN (...)`（保持顺序）或 JOIN `playlist_tracks` 一次查询。
- 利用 Rust `AppState` 持有最近歌单快照或做内存缓存，托盘重建窗口时避免重复网络拉取；若网络刷新失败直接回退缓存。

#### P1-6 网络闸门与回退链的延迟放大

**证据**

- `ApiClient` 全局 `min_interval = 320ms`，`wait_rate_gate` 串行化每个请求的“开始时刻”（`client.rs:86,199-207`）。所有业务（登录校验、歌单、搜索、歌词、播放 URL、下载、云盘、历史）共享同一把闸门。虽然它防止并发请求，但也把任何多请求链的最低延迟线性拉长。
- `song_url_v1` 对无版权/无 URL 的歌曲会顺序尝试 `jymaster→hires→lossless→exhigh→standard` 5 次 `/song/url/v1`，再尝试 `/song/url` 999k/320k/128k 3 个旧接口（`music.rs:345-477`）。最坏 8 次顺序请求，仅闸门间隔就 2.24s（不含网络 RTT）；如果它由预加载触发，会长时间占住闸门，拖慢用户同时发起的搜索/切歌请求并让错误反馈变慢。
- `search_cloud`：简体兜底最多 2 个关键词变体；每个 `cloud_search_once` 顺序尝试 `/cloudsearch/pc`、`/search/get/web`、`/eapi/cloudsearch/pc`（`music.rs:1220-1320`），最坏 6 个请求；搜索联想同理最多 2 个。叠加 P1-4 的重复搜索，请求数进一步放大。
- `lyric_new_bundle` 先 `/song/lyric/v1` 再旧 `/song/lyric`（`music.rs:536-575`）；`resolve_track_lyric` 再顺序走 AMLL（多镜像并行）→ LRCLIB（最多 3 个顺序请求，`fallback.rs:685-805,900-974`）。虽然歌词在后台执行，但极端无歌词情况下总超时可达十余秒，且占网络连接/线程。
- `fetch_remote_cover` 每次创建新的 `reqwest::Client`（`cover_cache.rs:137-141`），没有 TLS session/连接池复用；每个新封面都要重新 TLS 握手。下载器 `fetch_cover`（`manager.rs:847-862`）还会在已由封面缓存下载后再次请求同一封面（未复用缓存）。

**建议**

- 为预加载/交互场景限制质量回退级数（预加载可只试首选 1–2 档；失败在真正播放时再完整回退）；对无版权曲目记录短 TTL 的负缓存，避免重复 8 连请求；回退链中根据 HTTP/业务错误码提前中止（如明确版权受限无需再降级）。
- 搜索：端点健康标记 + 熔断（某端点连续失败后跳过）；简体兜底结果缓存；先只发一个主力端点，失败再顺序回退，避免每次可能 6 连；搜索/联想去重见 P1-4。
- 将全局 `rate_gate` 拆成按类别/按端点令牌桶（如搜索 2 req/s、歌词/封面独立预算），或减少读接口间隔（当前 320ms 偏保守）；至少不要让预加载不可播曲目的回退占住交互请求的额度。
- 封面下载复用全局 `Client`；下载内嵌封面优先复用 `CoverCache` 已缓存字节，避免双下载。

#### P1-7 异步任务中的阻塞 I/O 与缺失超时

**证据**

- 下载执行 `DownloadManager::execute` 在 Tokio 异步任务中调用同步 `std::fs::create_dir_all/remove_file/rename`、`tagger::write_tags`（lofty 整文件读写/重写标签），`execute` 是异步函数但标签写入为同步 CPU+磁盘工作（`manager.rs:708-845`，尤其 `:827`）。
- 云盘上传 `run_task` 在异步 worker 中同步执行 `read_local_audio_meta`（lofty 读文件）、`md5_file_hex`（整文件 64KB 块循环，大文件可能数百 MB/秒级）、每个 4MiB 分片 `read_file_range` 同步 open+seek+read+close（`api/cloud.rs:1001-1104`）；同一 Tokio 运行时也承载 Tauri 的其它异步命令。
- 封面缓存 `lookup_url`、`store_remote_bytes`、`evict_if_needed` 在 async 函数/协议处理器中做同步 `fs` 调用（`cover_cache.rs:128-168,223-325`）。
- 下载器的 `http: reqwest::Client` 构建时未设置 connect/overall timeout（`manager.rs:484-487`），`execute` 的音频请求与 `fetch_cover` 均可能无限等待；下载队列是单并发串行，一个卡住的请求会堵住后续全部任务。
- `local_scan_folder` 与 `ncm_convert_files` 正确使用独立 `std::thread::spawn`，但前者每行回到主 store 的闭包会锁 `DownloadManager`（见 P0-1）。

**建议**

- 把 `write_tags`、`md5_file_hex`、lofty 读元数据、分片文件读取、封面磁盘操作放入 `tokio::task::spawn_blocking`，或把下载/上传 worker 改为专用 OS 线程 + channel；避免占用共享 Tokio worker。
- 云盘分片上传复用一个已打开的 `File` + `seek`，避免每片重复 open；MD5 可边读边算并与标签读取合并为单次顺序读（注意错误语义）。
- 给下载 HTTP client 配置 `connect_timeout` 与总超时/读超时；给 `fetch_cover` 单独限时，卡住时失败并继续下一任务。
- 封面异步函数内的同步文件操作同样移到 `spawn_blocking`，或缓存足够小到接受但避免在 async 线程上扫目录。

### 3. P2 级优化与微调

#### P2-1 构建配置、包体与启动解析

- `[profile.release]` 使用 `opt-level = "s"`（`Cargo.toml:52-57`）。项目热路径包含 AES/MD5/NCM 逐字节解密、lofty 标签解析、TTML/歌词解析与下载 IO 循环，`opt-level = "s"` 可能牺牲 5–20% CPU 吞吐。建议改为 `opt-level = 3`（或对 `aes`/`md-5`/`lofty` 单独 `opt-level = 3`）并对比 exe 体积与 NCM/上传/标签吞吐；保留 LTO、codegen-units=1。Release exe 9.96MB 与 README 的 6.87MB 已不一致，建议更新文档或核对构建特征。
- 前端所有视图、`OceanEngine`、`QRCode` 都在主入口静态导入（`App.tsx:2-16`、`library.ts:3`）；虽 `qrcode` 被拆为 vendor-qrcode，但因静态依赖仍随启动加载。主 JS 441.9KB（gzip 143.5KB）+ React 267.3KB（gzip 81.7KB）+ CSS 237.8KB（gzip 35.3KB）。桌面本地加载下影响有限，但可用 `React.lazy` 拆分非默认视图、`import("qrcode")` 懒加载二维码、仅在用户切到 Ocean 时 `import("./engine/OceanEngine")`，降低冷启动解析/编译与初始内存。
- 默认封面 `default_cover.webp` 为 768×768 / 231KB，却用于 28px 头像、离线行回退图、小封面等；可提供 64×64/192×192 缩略变体，并对所有列表 `<img>` 加 `loading="lazy"`、`decoding="async"`、明确尺寸。
- OceanEngine 做 4 张纹理加载：1600×900 + 1600×600 RGBA + 两张 1024²（带 mipmap），GPU 显存约 20MB 量级（不含 backbuffer）；可考虑压缩格式/降低云层纹理到实际显示尺寸。
- 视觉基线已做的正面优化：全局无真实 `backdrop-filter`（仅注释与过渡 `filter: blur`）、动画基本限定 `transform/opacity`、`prefers-reduced-motion` 与 `calm` 降级完整、Playlist 虚拟化、CSS 体积 gzip 35KB 合理。

#### P2-2 其它可落地微优化

- **队列弹层非虚拟化**：`PlayerBar.tsx:1144-1167` 打开队列时把所有 `queue.map` 成按钮 DOM；队列无上限，1000+ 首会卡顿。改用 `@tanstack/react-virtual` 或限制渲染窗口；同时 `get_player_queue` 每次返回全队列 clone（`audio/queue.rs:353-355,104-113`），大播放列表/心动队列传输和序列化成本高，可返回分页/索引差量。
- **`QueueCore` 查找/入队**：`get/get_mut/enqueue/next_job` 线性搜索 tasks（`manager.rs:89-163`），且 `append_dedup` 对每条 incoming 线性查重（`audio/queue.rs:212-234`）；任务/队列规模大时建 `HashMap<u64, usize>` 或 `HashSet<u64>`。`snapshot` 每次 clone 全部任务字符串字段，返回借用/摘要视图可降分配。
- **tick 字符串与锁**：`SmtcMetadata`、`tray.sync` 的 `format!`、`LumenFeedHost` 的 `DesiredTrack` 每 250ms 分配克隆（`main.rs:527-555`、`tray.rs:39-52`、`lumen_feed.rs:367-433`）；改为借用/Arc/`CompactString` 或只在变化时构建；`active_lyric_line` 缓存当前行索引，只在行变化时返回文本。
- **封面缓存淘汰**：`evict_if_needed` 每次 store 读整个目录 + 每文件 `metadata` + clone index（`cover_cache.rs:283-325`）；维护当前总字节数并只在超预算时淘汰，淘汰时再扫描，且避免持锁做大量磁盘操作。`fetch_remote_cover` 也应复用 client。
- **SMTC 重复克隆**：`sync(meta)` 先 `meta.clone()` 再比较（`smtc.rs:546-560`），改为借用比较、变化后再 move/clone；`SmtcTracker` 可保存散列/字段级比较。
- **前端小选择器**：`Playlist.tsx` 的 `followedIds = artists.filter(...).map(...).join(",")`、`Search.tsx:109,112-115` 每次 store 变更都重新计算字符串并 `split/map` 成 Set；这类派生值可 `useMemo` 或直接存 Set/数组。`PlayerBar` 多个独立 `usePlayerStore` 选择器因此每次 `applySnapshot`（每 4s）会重渲染整个组件；可拆分浮层子组件或使用浅比较选择器。
- **无谓 UI 重渲染**：`App.tsx` 的 `isDragging`、`atmosOpen`、`topQuery` 状态变化会导致 App 整棵树重渲染（包括当前大列表视图与 LyricPanel/PlayerBar）；可把顶栏/浮层状态拆成独立组件，或对重型视图 `React.memo`。
- **`offline_pick_cover_image`**：把最大 8MiB 图片转为 base64 data URL 通过 IPC 传输（>10MiB 字符串，`commands/downloads.rs:405-427`），仅用于预览；考虑只传文件路径 + `convertFileSrc`/临时协议 URL，避免大字符串序列化和内存翻倍。
- **`local_library` 小分配**：`walk_audio_files` 对每个目录项循环 6 个扩展名执行 `format!(".{e}")` 两次（`local_library.rs:497-500`），可替换为静态后缀数组/一次匹配；目录项 4096、上万文件时可省掉大量小分配。
- **热键自动保存**：见 P0-5；另外 `HotkeyManager::start` 的 `tid_rx.recv_timeout(2s)` 是在主线程等待线程启动（`hotkeys.rs:355`），启动/保存设置期间可显著阻塞，建议异步化或改用事件/完成通知。
- **响应式/音量控件**：`setVolume` 每次同时更新 Zustand 导致 PlayerBar 重渲染；本地拖动状态可在 `onPointerUp` 时提交，减少 60Hz 渲染。
- **资源清理**：`OceanBackdrop` 卸载时销毁引擎、`BannerCaustics` 清理不完整，见 P1-1；`CoverCache` 双实例见 P0-6。

### 4. 已确认做得好的地方（避免过度优化）

- SQLite 已启用 `WAL` + `synchronous = NORMAL`（`storage/db.rs:61-64`），并为 `play_history`、`playlist_tracks`、`lyric_cache` 建了合适索引；`play_history` 限制 2000 条、`lyric_cache` 限制 500 条，避免无界增长。
- `Playlist` 使用了 `@tanstack/react-virtual`（`overscan: 6`），长收藏/我喜欢列表的 DOM 规模受控；这是 `Downloads` 应复用的模式。
- 播放进度与歌词扫光主要走 rAF + DOM ref，没有每帧触发 React state 更新；歌词切换只在行变化时 O(lines) 更新 dataset，字符填充有 0.6% 阈值避免无意义 DOM 写；暂停时播放条 rAF 会停止。
- 歌词解析有单飞（`acquire_lyric_flight`）+ SQLite `lyric_cache`，AMLL 镜像用 `JoinSet` 并行并 abort，重复 `get_lyric`/tick 不会并发重复请求同一曲。
- 默认 `flat` 风格完全不创建 WebGL 上下文；Ocean 失焦 3s 冻结、`calm` 停循环、30fps 默认限帧、零真实 `backdrop-filter`、`prefers-reduced-motion` 降级都符合性能方向。
- 播放器心跳默认只每 4s 推一次前端快照（停止时按变化推），`save_player_position` 每 2s 一次而非每 250ms 写整队列；SMTC 时间线更新做了 2s 节流与 seek 漂移检测（`smtc.rs:139-160`）。
- LumenBar 管道在无曲目时完全停在 Condvar，LumenBar 未运行时重连限 2s，稳态只 2.5s 心跳（`lumen_feed.rs:491-590`）；这是很好的空闲设计，可借鉴到封面索引/轮询。
- Tauri 关窗销毁 WebView2 释放渲染内存、托盘/SMTC 常驻内核的架构方向正确；`ncm_convert_files`、`local_scan_folder` 已用独立线程避免直接阻塞命令线程。

### 5. 建议修复顺序与验证清单

**建议顺序**

1. **先止血 I/O 与主线程**：P0-2（移除 snapshot 内 stat、异步命令、增量列表）→ P0-5（音量/设置/EQ 写放大）→ P0-6（封面索引 4Hz 写 + 单实例 + tick 元数据缓存）。
2. **再修本地库 O(N²) 与批量操作**：P0-1（扫描预加载/批量事务/批量合并队列）→ P0-4（批量删除、异步查重、导入预加载）。
3. **再修前端大列表与轮询**：P0-3（Downloads 虚拟化/懒图/懒水合）→ P1-3（事件/增量版本替代全量轮询）→ P1-4（搜索/顶栏/筛选归一化缓存）。
4. **最后处理 GPU/渲染与启动体验**：P1-1（自适应分辨率、去 preserveDrawingBuffer、资源释放）→ P1-2（歌词 rAF 门控、transform 进度条）→ P1-5/P1-6（并行水合/缓存优先、网络回退与闸门）。
5. **收尾**：P1-7 阻塞调用异步化 → P2 构建/包体/微优化。

**验证清单（后续可执行，不改变本次只读结论）**

| 项目 | 场景 / 指标 | 目标 |
| :--- | :--- | :--- |
| 本地扫描基准 | 用测试构造 2k/5k/20k 文件（或模拟 `downloads` 行）运行 `scan_folder`，记录耗时、SQLite 查询次数、stat 次数 | 消除 O(N²)，扫描耗时随 N 近似线性；无逐文件 `list_downloads` |
| 下载列表基准 | 20k done 行 + 1 个活跃任务，测启动到可交互时间、`download_list` 单次耗时与 stat 数、主线程阻塞 | 启动 stat 次数从 4×N 降到 O(1)/按需；轮询无 stat、无全量 IPC（或 <10ms） |
| 离线页性能 | Playwright/React Profiler 打开 5k/20k 离线库，测 DOM 节点数、首屏时间、输入筛选延迟、堆内存 | DOM 节点数稳定在可视区量级；筛选输入无明显掉帧；内存不随库规模线性爆炸 |
| 闲置托盘 I/O | 播放一首有封面的歌后暂停并关闭到托盘 60s，用 ETW/ProcMon 统计 `.lru.json` 与 `furina.db` 写次数、CPU | 除低频进度 checkpoint 外无周期写；封面索引写 0 次/分钟级 |
| 音量/设置交互 | 拖动音量 100 次、切换注音/主题、拖 EQ，统计 IPC、DB 写、热键线程创建、掉帧 | 音量拖动无逐事件 DB 写；设置只应用变更字段，不重建热键/不 stat 全库 |
| GPU 基准 | 在目标机 DPR=1/2，轻涟/灵动，单独 Ocean 与每日推荐（Ocean+Banner）测帧时间/GPU 占用/显存；用 `EXT_disjoint_timer_query_webgl2` 或 PresentMon | 达到文档预算或按新设计明确目标；切换风格无上下文/内存累积 |
| 搜索与启动 | 统计输入关键词的 suggest/search 请求数、重复请求、首屏日推可见时间（在线/离线/托盘恢复） | 单次搜索请求去重；离线/托盘恢复不被网络超时阻塞；日推不等待完整歌单 |
| 回归基线 | 每次优化后跑 `pnpm test`、`pnpm build`、`cargo test`、`cargo clippy --all-targets` 与全量视觉冒烟 | 行为/视觉不回退，性能计数有前后对比 |

### 6. 审计声明

本次仅进行只读检查与静态分析，未修改任何源码、配置、资源或测试文件；除本报告追加至 `DELIVERY.md` 外，未向仓库写入其它内容。文中所有文件路径与行号以审计时工作区内容为准。

---

## Phase 22B (Performance Optimization)

- **Status: done**

### 总览与实测对比

| 指标 | 优化前（基线） | 优化后 | 变化 |
| :--- | :--- | :--- | :--- |
| 首屏主包 `dist/assets/index-*.js` | 441,885 B / 142.60 KB gzip | 251,936 B / 89.50 KB gzip | **-43.0% raw / -37.2% gzip** |
| 首屏主样式 `dist/assets/index-*.css` | 237,789 B / 35.30 KB gzip | 72,344 B / 13.29 KB gzip | -69.6% raw / -62.4% gzip |
| `vendor-react` | 267,323 B / 81.70 KB gzip | 267,323 B / 81.70 KB gzip | 不变 |
| 首屏 JS 合计（index + vendor-react + vendor） | 731,145 B | 541,196 B | -26.0% raw |
| Rust 单测 | 205 passed / 0 failed / 3 ignored | **213 passed / 0 failed / 3 ignored** | +8 项回归测试 |
| Rust clippy（`--all-targets -- -D warnings`） | — | **0 warning** | 通过 |
| 前端单测（Vitest） | 167 passed / 21 files | **172 passed / 22 files** | +5 项回归测试 |
| 前端构建（`pnpm build`） | — | **0 error / 0 warning**（173 modules，按视图/弹窗拆分 chunk） | 通过 |
| 扁平视觉检查 `node scripts/visual-flat-theme.mjs` | — | **exit 0**：`errors: []`、`hasBackdropFilter: false`、`dayGeo.toolsLeftSpill: 0`、`settingsGeo.toolsLeftSpill: 0`、`hatOverlapHead: -3`、`vinylClipRight: -20` | 0 error |
| Ocean 截图核验 `visual-phase21.mjs` | — | `ocean-shallows` / `ocean-deep` 的 daily / offline 场景 **0 error、0 overflowX、0 wrapped**，截图（537,910 B / 799,358 B 等）人工检查水波/云层/丁达尔光束正常、**不黑屏** | 通过 |

> 环境说明：本机 PowerShell 下 `cargo test` 写系统 `%TEMP%`（`%TEMP%`）报 `PermissionDenied (code 5)`（非代码问题）；运行时将 `TEMP/TMP` 重定向到仓库内可写目录 `.test-tmp` 后执行，`cargo test` 与 `cargo clippy --all-targets -- -D warnings` 均全量通过。验证完成后已清理该临时目录。
>
> 红线遵守：未使用 Rust 1.82+ API，保持 MSRV `1.77.2`；零动态 CSS `backdrop-filter`；未新增后台空转轮询；关窗销毁 `WebviewWindow` 逻辑未动；持久化仍在 `furina.db`；未触碰/读取 `%APPDATA%\FurinaNCM\session.enc`；未执行 Release 编译、未热替换 exe、未 git push。

### 按审计编号逐项落地方案

#### P0-6 消除 4Hz 永久写盘 & 共享单例 `CoverCache` & 托盘空闲零多余开销

- **`src-tauri/src/storage/cover_cache.rs`**
  - 引入 `IndexState { lru, last_persist, dirty }` 与 `INDEX_PERSIST_INTERVAL = 30s` 节流：`lookup_url` 命中只更新内存 LRU 顺序，**不再每次同步重写 `.lru.json`**；仅在新增/淘汰或距上次落盘超过 30s 且 dirty 时写盘，并暴露 `flush_index()` 在退出/显式刷新时落盘。
  - 增加 `persist_writes: AtomicU64` 计数与 `persist_writes()` 访问器用于回归断言；新增单测 `cache_hits_do_not_rewrite_lru_index_every_time`（命中 N 次后落盘计数保持不变，`flush_index()` 才 +1）。
- **`src-tauri/src/main.rs` + `src-tauri/src/state.rs`**
  - 启动时只构造一个 `shared_covers = Arc::new(CoverCache::new(&data_dir.join("covers"), 64MB))`，clone 给 `covers_for_protocol` 与 `AppState::new(data_dir, shared_covers.clone())`，消除 `main.rs` 与 `AppState` 双实例竞争同一 `.lru.json`；`RunEvent::Exit` 调用 `state.covers.flush_index()`。
  - `AppState::new(data_dir, covers)` 签名改为接收共享 `Arc<CoverCache>`；新增 `state.rs::tests::app_state_shares_the_singleton_cover_cache` 验证内存 LRU 与落盘索引指向同一实例。
- **`src-tauri/src/main.rs` 250ms tick**
  - 缓存当前曲目封面路径：`cover_track_id / cover_url / cover_path / cover_probe_tick`，仅在切歌或 URL 变化时调用 `lookup_url`，miss 时每 8 个 tick（约 2s）低频重探一次；暂停且曲目未变时不再反复 `lookup_url`、不再每 tick 构造/克隆 `SmtcMetadata`。
  - 元数据变更检测（`meta_initialized / last_meta_track_id / last_meta_playing / last_meta_lyric / last_meta_cover`）：只有曲目、播放态、歌词或封面真正变化时才构造 `SmtcMetadata` 并调用 `smtc.sync` + `tray.sync`；切歌 / 播 / 停 / 换封面 / 歌词更新仍即时反映到 SMTC、托盘与 LumenBar。
- **`src-tauri/src/lyric/parser.rs`**
  - `active_line_index` 由线性扫描改为 `partition_point` 二分，保持原语义（首行之前 `Some(0)`、行间保持上一行、重复时间戳取最后一行、空歌词 `None`）；新增 `active_line_index_matches_linear_scan_including_boundaries` 随机/边界等价测试。

#### P0-5 音量滑杆防抖落盘 & 设置保存 diff 不乱重建热键

- **`src-tauri/src/commands/player.rs`**
  - 新增 `VOLUME_SAVE_THROTTLE = 700ms`、`VolumeSaveGate { last_saved, scheduled }`、`VolumeSaveDecision { SaveNow, Skip, ScheduleAfter(Duration) }` 与纯函数 `decide_volume_save`。
  - `player_set_volume` 仍**立即** `engine.set_volume`（听感实时丝滑），`playback_memory` 落盘改为 leading + trailing 节流：首次/超窗立即保存，拖拽中的后续事件只记一个 trailing 定时器（`tauri::async_runtime::spawn_blocking` 等待后置回并保存），避免每个 `input` 事件序列化 ~800 首曲目写 SQLite；新增 `volume_gate_tests::volume_save_gate_throttles_drag_bursts_with_trailing_save`。
  - `AppState` 增加 `volume_save_gate: Mutex<VolumeSaveGate>`。
- **`src-tauri/src/commands/settings.rs`**
  - 新增 `SettingsEffectDiff { audio, download_dir, hotkeys }` 与 `diff_settings(prev: Option<&AppSettings>, next)`：
    - `audio`：比较 `quality / audio_exclusive / audio_device / eq / replaygain_mode / replaygain_preamp_db.to_bits() / replaygain_prevent_clip / playback_speed.to_bits() / keep_speed_on_track_change / continuous_play`；
    - `download_dir`：比较 `resolve_download_dir(...)`；
    - `hotkeys`：比较 `HotkeySettings`；
    - `prev == None`（启动首调）返回全 true，保证热键/音频/目录完成初始应用。
  - `apply_effects` 读取 `AppState.applied_settings`：仅在 `audio` 变化时下发引擎、仅 `download_dir` 变化时 `manager.set_dir`、仅 `hotkeys` 变化时重建 `HotkeyManager`，并移除通用保存路径里的 `manager.refresh_local()`（改主题/注音/透明度/浮标等视觉项不再触发热键重建与全库 stat）；成功后写回 `applied_settings`。
  - 新增 `AppState.applied_settings: Mutex<Option<AppSettings>>` 与回归测试 `settings_diff_skips_hotkeys_audio_and_dir_for_visual_only_edits`（纯视觉修改三项 diff 全 false；修改 EQ/热键/下载目录分别只置位对应项）。

#### P0-1 消除本地目录扫描 O(N²)

- **`src-tauri/src/storage/db.rs`**：新增 `upsert_downloads_batch(&[DownloadRow])`（单事务批量 upsert）与 `delete_downloads_batch(&[u64]) -> Result<usize, String>`。
- **`src-tauri/src/download/local_library.rs`**
  - 扫描前一次性 `db.list_downloads()` 预加载为内存 Map（`existing_by_id`、`scan_track_by_path`、`occupied_ids`），ID 分配使用 `allocate_local_scan_id_occupied` / `allocate_local_scan_id_with`，循环内不再逐条查库/全量 listing。
  - 收集 `pending_rows` 后单事务 `upsert_downloads_batch` 写入，并**一次性**回调 `on_rows(&pending_rows)` 批量同步内存队列；缺失文件通过 `delete_downloads_batch` 一次删除；`forget_index_by_track_ids` 改用 `HashSet` 去重；stub 行复用 `row.clone()`。
  - `scan_folder` 回调签名改为 `&mut dyn FnMut(&[DownloadRow])`；`LocalScanOutcome.items` 明细截断至 `MAX_SCAN_ITEMS = 500`（完整计数仍保留全量），避免大目录结果 IPC/内存爆炸；既有测试已适配批量回调断言（`callback_batches == 1`）。

#### P0-2 消除 `DownloadManager::snapshot` 文件 stat 风暴、异步化命令与 HTTP 超时

- **`src-tauri/src/download/manager.rs`**
  - `snapshot()` 不再逐个 `fs::metadata` 全部 done 任务：仅执行 30s 节流的 `maybe_refresh_local()`（`LOCAL_REFRESH_INTERVAL = 30s`，`last_local_refresh: Mutex<Option<Instant>>`）后 clone 返回；`enqueue / cancel / retry` 同样不触发全量 stat。
  - `refresh_local` 改为「锁内收集 done `(id, path)` → 锁外 stat → 再次加锁更新」，并用 `probe_file_available` 统计探测次数（`local_stat_probes()` 测试钩子）；`new()` 在 restore 已探测一次后不再二次 `refresh_local`，避免启动 4×N 次 stat；按需刷新仍能检测到离线文件被删并降级。
  - 新增 `sync_memory_rows(&[DownloadRow])` 供目录扫描回调直接按 `row.bytes` 同步内存任务，不做 stat。
  - 下载 HTTP 客户端增加 `.connect_timeout(15s)` 与 `.timeout(600s)`，下载流每块读取额外 `tokio::time::timeout(30s, resp.chunk())`，单曲卡死会超时失败重试而不会永久堵塞串行下载队列。
  - `QueueCore::upsert_done_rows(&[(DownloadRow, u64)])` 实现 O(N+K) 批量合并（顺序与原逐条 `insert(0)` 完全一致：后处理行在前）；`QueueCore::remove_many(&HashSet<u64>)` 批量移除。
  - 新增 `DownloadManager::remove_many(&[u64])`（`remove(id)` 委托之）：一次 `list_downloads` 预载 map、置 cancel flag、锁内批量取消与移除、非 `local_scan` 仅删应用下载文件、`local_scan` 索引 ID 一次性 `forget_index_by_track_ids`、一次 `delete_downloads_batch`、返回最新 snapshot；整批语义 all-or-nothing。
  - 新增 3 项回归测试：`snapshot_and_queue_ops_do_not_stat_done_files`（快照/入队/取消/重试期间 `local_stat_probes()` 不增长）、`remove_many_batches_db_index_and_preserves_local_scan_files`、`queue_batch_upsert_matches_sequential_semantics`（批合并后顺序与逐条一致 `[1, 11, 10]`）。
- **`src-tauri/src/commands/downloads.rs`**
  - `download_enqueue / list / cancel / retry / remove / remove_many` 全部改为 `#[tauri::command(async)]`，重量级操作移出主线程；`local_scan_folder` 回调改为 `&mut |rows| manager.sync_memory_rows(rows)`；`offline_find_duplicates` 改为 `async fn` + `tauri::async_runtime::spawn_blocking`；`playlist_import_backup_pick` 异步化（内部逐条 resolve/import 保持原逻辑，未进一步改为 HashMap 预加载/批量索引重写）。
  - 新增 `download_remove_many(track_ids: Vec<u64>) -> Result<Vec<DownloadTask>, String>` 并在 `main.rs::generate_handler!` 注册（位于 `download_remove` 之后）。

#### P0-3 & P0-4 离线曲库虚拟化 + 图片懒加载 + 批量移出优化

- **前端 `src/views/Downloads.tsx` / `Downloads.module.css`**
  - 离线曲库列表（`visibleDoneTasks`）接入已安装的 `@tanstack/react-virtual`：`useVirtualizer({ count, getScrollElement: () => offlineScrollRef.current, estimateSize: () => 53, overscan: 8, getItemKey: track_id })`，仅挂载可视区 + overscan 行，长离线库不再创建上万 DOM 行/图片节点。
  - 新增 `.offlineViewport`（`max-height: min(60vh, 620px); overflow-y: auto; overscroll-behavior: contain` + 细滚动条）、`.offlineCanvas`、`.offlineVirtualRow`（绝对定位 + `translateY`）；原有 `.offlineRow` 网格列宽、玻璃行底、`data-active`、筛选输入、查重、编辑标签、播放/移出按钮与双击播放行为均保持不变。
  - 离线列表封面与下载队列缩略图 `<img>` 增加 `loading="lazy" decoding="async"`（并补充 `width/height` 防布局抖动）。
- **批量移出（前端 + 后端闭环）`src/stores/localLibrary.ts`**
  - `removeTracks` 在 Tauri 模式下改为单次 `invoke<DownloadTask[]>("download_remove_many", { trackIds: unique })` 并 `useDownloadsStore.setState({ tasks, hydrated: true })`，不再逐条调用 `download_remove` 后额外 `refreshDownloadsTasks()`，消除逐条 O(N²) 重写；失败时统一回报 `failed = unique.length`；demo 模式保留原循环。
  - `src/stores/localLibrary.test.ts` 改写 2 个批量移出测试：断言 `download_remove_many` 仅调用 1 次、`download_remove` 未被调用、`args={trackIds:[1]}`；批量失败时返回 `{ localScanRemoved: 0, cacheRemoved: 0, failed: 2 }`、提示包含「失败 2 首」且任务列表保持不变。

#### P1-2 `LyricPanel` 暂停/无歌词 rAF 门控 + 二分找行

- **`src/components/LyricPanel.tsx`**
  - 重写 rAF 调度：`tick()` 仅在 `s.playing && lines.length > 0` 时继续 `requestAnimationFrame`；暂停或空歌词/纯音乐（`lines.length === 0`）只对齐渲染当前进度一帧后彻底停止循环。
  - 通过 `usePlayerStore.subscribe` 精确监听 `playing / positionMs / hostTimestampMs / durationMs / playbackRate / currentTrack.id`，任意变化才 `schedule()` 单帧（`rafId === 0` 去重）；歌词 `lines` 变化时 effect 重建并对齐渲染一次后按播放态恢复动画；暂停时拖动进度条、切歌、恢复播放都会即时刷新。
- **`src/lib/lyric.ts`**
  - `findActiveLineIndex` 由每帧线性查找改为二分查找（upper bound 语义）：空数组 `-1`、首行之前返回 `0`、重复时间戳取最后一个匹配项，与原线性扫描完全一致；`src/lib/lyric.test.ts` 新增 1500 行大歌词 + 重复时间戳 + 边界探针与线性参考实现逐点对比测试。

#### P1-4 本地筛选归一化缓存 + 消除顶栏/搜索重复请求

- **`src/lib/searchNormalize.ts`**
  - 受控上限缓存：`normalizeCache`（`normalizeSearchText`，上限 10,000，满后清空重建）、`haystackCache`（`prepareHaystack` 缓存 `h / hCompact / hasKana`，上限 12,000）、`preparedQueryCache`（`prepareQuery` 上限 64，LRU 淘汰最旧）。`normalizeSearchText` / `matchesNormalizedQuery` / `matchesAnyNormalizedField` 行为保持逐字一致，但每敲一个字时不再对全库每首曲目重复执行 NFKC / 繁简 / 假名 / 罗马音转换，同一 query 的全库扫描也复用已准备的 query 与 haystack。
  - 导出 `clearSearchNormalizeCaches()` 与 `searchNormalizeCacheSizes()` 供测试；`src/lib/searchNormalize.test.ts` 新增 2 项测试：缓存命中等价性（含空串不缓存、跨字段复用 prepared query、混合假名/繁体行为一致）与 query 缓存上限（200 次不同 query 后 ≤64 且淘汰后结果仍正确）。
- **`src/stores/ui.ts` + `src/App.tsx`**
  - `UiStore` 新增 `openSearchLive(keyword)`：当前历史项已是 `search` 时就地替换 `searchSeed`（不再 `pushHistory`），否则只 push 一条 search 历史项；`App.tsx` 顶栏 `onChange` 改用 `openSearchLive`，输入 N 个字符只产生 1 条导航历史（原先每字一条）；表单提交时若正在编辑当前 live query 则就地提交 trim 后的值，否则走原 `openSearch` 新压一条历史，后退/前进语义保持不变。
  - 新增 `src/stores/ui.test.ts`（2 项）：连续输入只 push 一条并可一步退回 `daily`；`openSearch` 显式搜索仍逐次压入独立历史项。
- **`src/views/Search.tsx`**
  - `submitSearch`（Enter / 搜索按钮 / 联想点击）立即请求并记录 `submittedRef = { key: keyword\0kind, at }`；300ms 防抖 effect 发现同一 key 且在 1200ms 内刚被显式提交时直接跳过，消除「显式提交 + 防抖回调」的重复 `search_cloud` / demo 搜索请求；输入防抖、标签切换与加载更多逻辑保持不变。

#### 前端路由与重型弹窗 `React.lazy` 代码分割

- **`src/App.tsx`**：`DailyRec`、`PlayerBar`、`LyricPanel`、`OceanBackdrop`、`ArkheCurtain`、`FurinaChibiDock` 保持首屏同步导入（零闪动）；对低频视图 `Playlist`（liked/playlists）、`History`、`Search`、`Artist`、`Following`、`Downloads`、`Cloud`、`Settings` 使用 `React.lazy(() => import(...).then(m => ({ default: m.X })))`，外包干净 `Suspense fallback={null}`；`LoginModal` 同样 lazy 且仅在 `loginOpen` 时挂载（启动不再加载登录弹窗 chunk）。
- **重型弹窗/浮层按需加载**：`PlayerBar.tsx` 的 `AudioDiagnosticsModal`（仅 `diagOpen` 时挂载）与 `SignalPathPopover`（仅 `signalOpen` 时挂载）；`Settings.tsx` 的 `AudioDiagnosticsModal`（仅 `diagOpen`）；`Downloads.tsx` 的 `OfflineTagEditModal` / `OfflineDuplicatesModal`；`Playlist.tsx` 的 `PlaylistBackupModal`。各自包 `Suspense fallback={null}`。
- **产物变化**：Vite 生成独立视图/弹窗 JS + CSS chunk（Playlist / History / Search / Artist / Following / Downloads / Cloud / Settings / LoginModal / 各弹窗 / SignalPathPopover），首屏主包 `index-*.js` 从 441,885 B（142.60 KB gzip）降至 **251,936 B（89.50 KB gzip）**，主样式从 237,789 B 降至 **72,344 B**；首屏同步 JS 合计（index + vendor-react + vendor）由 731,145 B 降至 541,196 B（-26.0%）。

#### P1-1 `OceanEngine` / `BannerCaustics` 资源释放与失焦/隐藏冻结

- **`src/engine/OceanEngine.ts`**
  - 保存 `shaders: WebGLShader[]` 与 `buffer: WebGLBuffer` 引用；`destroy()` 完整释放：`useProgram(null)`、解绑 buffer/texture、`deleteTexture` × 4、`deleteShader` × 2、`deleteBuffer`、`deleteProgram`，最后调用 `WEBGL_lose_context.loseContext()` 立即归还 GPU 上下文；移除全部窗口与 `document` 监听。
  - 新增 `visibilitychange` 冻结：`frozenByVisibility` 在 `document.visibilityState === "hidden"` 时停止 rAF 循环、`emitStats().frozen` 标记为 true；页面恢复可见时先 `renderSingleFrame()` 再恢复循环；与原有 `blur → 3s 自动冻结 / focus 恢复`、`calm` 停帧并存。
  - 将 `preserveDrawingBuffer` 由 `true` 改为 **`false`**（减少每帧后备缓冲保留开销）。
- **`src/components/BannerCaustics.tsx`**
  - 保存 vertex/fragment shader 与 buffer 引用；effect 清理时完整 `deleteTexture / deleteBuffer / deleteShader × 2 / deleteProgram` + `WEBGL_lose_context.loseContext()`，移除 `visibilitychange` 监听。
  - 补齐 `visibilitychange` 冻结（隐藏时 cancel rAF，恢复时 `ensureLoop()`），与 `freezeOnBlur`、`calm` 停帧、ResizeObserver 断开、`furina-sync` 监听清理并存；`preserveDrawingBuffer` 同样改为 **`false`**。
- **Playwright 实测**：执行 `node scripts/visual-phase21.mjs --out=phase22b_ocean --themes=ocean-shallows,ocean-deep --scenes=daily,offline`，在 `preserveDrawingBuffer: false` 下捕获 `ocean-shallows` / `ocean-deep` 共 8 张截图，报告 `errors: []`、`overflowX: []`、`wrapped: []`；人工检查 daily/offline 截图：浅澜云层/水面折射、深海光束/波面与 UI 全部正常渲染、**无黑屏**，因此保留 `preserveDrawingBuffer: false`，无需回退。

### 验证记录与保留说明

- **Rust**：`cargo test` → `213 passed; 0 failed; 3 ignored`；`cargo clippy --all-targets -- -D warnings` → 0 warning（记录于 `TEMP/TMP=<repo>\.test-tmp` 可写临时目录环境）。
- **前端**：`pnpm test` → 22 files / **172 passed**；`pnpm build`（`tsc && vite build`）→ 0 error / 0 warning。
- **视觉**：`node scripts/visual-flat-theme.mjs` → exit 0、`errors: []`、`hasBackdropFilter: false`、`toolsLeftSpill: 0`、交互（Q版戳一戳 / 立绘互动 / 沙龙伙伴切换 / 星夜独舞切换 / 设置页切回实时水波光学）全部通过；`ocean-shallows` / `ocean-deep` 截图核验不黑屏。
- **如实保留项**：
  - `playlist_import_backup_pick` 仅改为 `#[tauri::command(async)]` 不阻塞主线程，内部逐条 resolve/import 流程未重写为 HashMap 预加载/批量索引重写；
  - `refresh_local` 仍保留 30s 低频节流校验（在 `snapshot()` 的 `maybe_refresh_local` 中触发，锁外 stat），窗口内 `snapshot / enqueue / cancel / retry` 不产生逐任务 stat 风暴；
  - `local_scan_folder` 与 `ncm_convert_files` 仍使用独立 `std::thread`（保持既有行为）；
  - `download_remove_many` 为整批 all-or-nothing 语义（失败不部分删除，前端提示失败数量并保留原任务列表）。

## Phase 23 (Full Bug Hunt & Hardening)

- **Status: done**
- **范围与红线**：在 `<repo>` 完成 Phase 23 全面捉虫、已安装带真实登录态版本真机实测与加固；未执行 Release 编译、未覆盖 `<install dir>\furina-ncm.exe`、未 `git push`；全程未读取/打印/复制/泄露 `%APPDATA%\FurinaNCM\session.enc`，所有写库/改文件验证均在独立临时目录或演示夹具中完成，测试后已恢复真实 AppData 非敏感文件并清理 `src-tauri\target\test-tmp`。

### 发现并修复的 Bug

- **BUG-01 歌词栏西文词内断行 & 尾音符 `♪` 孤立折行**
  - 根因：`LyricPanel` 把每个字符拆成独立 `<span class="ch">`，浏览器可在西文单词内部换行；`.main::after` 伪元素尾音符不参与词绑定，1280×800 下 `♪` 被折到第二行，1024×720 下 `dans` 被拆成 `dan` / `s`。
  - 改法：`src/lib/lyric.ts` 新增 `splitLyricLineTokens`（`word` / `cjk` / `space` token，码点索引）；`LyricPanel.tsx` 用 `tokenizedLines` 渲染，非空白 token 包在 `white-space: nowrap` 的 `.word` 内并保留逐字 `.ch` 扫光；首音符 `♪\u00A0` 绑入首词、尾音符 `\u00A0♪` 绑入末词由 `.note` 渲染；`LyricPanel.module.css` 改 `word-break: normal` 并删除 `::before` / `::after`，CJK 单字仍可自然换行。
  - 回归：`src/lib/lyric.test.ts` 新增 3 项 token 化测试；`scripts/visual-phase23.mjs` 对四主题×1280×800/1024×720 实测 `wordsSplit=0`、法语激活行 `♪ Ah, si je pouvais vivre dans l'eau ♪` 首尾音符 `insideWord=true / sameTop=true / withinBottom=true`，flat 主题 2 行、ocean 1280 1 行 / ocean 1024 2 行，无词内断行；日文假名行 `wordsSplit=0` 且注音正常，纯音乐卡片正常；截图存于 `visual-checks/phase23/bug01_fr_*.png` 等。

- **BUG-02 设置「恢复默认」diff 快照陈旧 + 前端重置异步竞态**
  - 根因：`reset_settings` 仅对 `applied_settings` 与默认值做 diff，而 `set_audio_device` / `set_eq_config` / AutoEQ 导入 / 诊断修复 / `player_set_speed` 等部分修改未刷新快照，导致某些字段被误判为“未变化”而不还原；前端未完成的 save/设备刷新/EQ 响应或节流定时器可能在 reset 后回写旧值。
  - 改法：`src-tauri/src/state.rs` 新增 `AppState::try_settings() -> Result<AppSettings,String>`；`commands/settings.rs` 新增 `remember_applied_settings` / `clear_applied_settings`，各局部修改命令与 `commands/player.rs::player_set_speed` 写入后同步快照，`reset_settings` 持久化后先 `clear_applied_settings` 再 `apply_effects` 强制全量应用；`src/stores/settings.ts` 新增 `settingsEpoch` 与 `clearPendingSettingsTimers`，save/refreshAudioDevices/selectAudioDevice/updateEq/importEq* 丢弃过期响应，reset 先清定时器、递增 epoch 并清理 busy/error。
  - 回归：Rust 单测 `partial_mutations_refresh_applied_snapshot_and_reset_always_reapplies`；新增 `src/stores/settings.test.ts` 3 项；Playwright 在 8 组合中先切到 `ocean + deep` 再点击「恢复默认」，全部还原为 `flat + shallows`。

- **BUG-03 离线标签编辑后列表反馈/封面同步/主线程写盘问题**
  - 根因：离线标签写回后仅做普通刷新/重排且同步命令在主线程执行文件 IO 与 SQLite 写入；内嵌封面更新后 `cover_url` 仍可能指向空值或旧远端地址。
  - 改法：`storage/cover_cache.rs` 新增 `LOCAL_COVER_URL_PREFIX = "http://cover.localhost/cache/"`、`store_local_cover(track_id, bytes)`（内容 MD5 前 16 位命名）与 `lookup_url` 本地 URL 解析；`download/manager.rs` 新增 `update_done_row` / `update_completed_in_place` 原地更新保留队列顺序并同步真实文件大小及持久化；`commands/downloads.rs::offline_edit_tags` 改为 `#[tauri::command(async)]`，新封面写入封面缓存并更新 `cover_url`，最终原地更新 manager 与 DB。
  - 回归：Rust 单测 `store_local_cover_roundtrips_protocol_url_and_lookup`、`update_completed_in_place_preserves_list_order_and_syncs_size_cover`；Playwright 在 120 首虚拟列表中滚动到 `scrollTop=420` 后对可见行保存标签，8/8 组合断言 `scroll 420→420`、行高 `53→53`、行文本更新、提示出现且行仍在列表中；另单测覆盖 `http://cover.localhost` 映射（Tauri 2 Windows 自定义协议文档确认 `http://<scheme>.localhost`）。

- **BUG-04 Windows 文件锁占用时标签写回错误不清晰**
  - 根因：`lofty` 写文件失败时错误 Display 不含底层 OS 错误上下文，正在播放/被其他程序占用的文件仅返回晦涩底层错误，且需确认原文件不被破坏。
  - 改法：`download/tagger.rs` 新增 `friendly_write_error_message` / `friendly_write_error`，遍历 `std::error::Error::source()` 链识别 Windows os error 32/33（共享冲突/锁定）并映射为可操作中文提示；`write_tags` 使用之。
  - 回归：单测 `friendly_write_error_maps_windows_sharing_violation_to_actionable_message` 与 `#[cfg(windows)] update_tags_on_locked_file_returns_clear_error_and_keeps_original_intact`（对独占锁定文件返回清晰错误且原文件内容保持不变）。

- **BUG-05 PlayerBar 音量变化误触发音频设备重复枚举**
  - 根因：`PlayerBar` 的信号弹层 effect 同时监听 `volume` 并调用 `refreshAudioDevices`，拖动音量/播放进度刷新会反复触发设备枚举 IPC。
  - 改法：拆分为 `[signalOpen, refreshAudioDevices]` 仅负责设备枚举、`[signalOpen, volume, fetchSignalPath]` 仅负责信号链路刷新。
  - 回归：Playwright 全量交互 + 构建回归覆盖（无独立组件单测）。

- **BUG-06 History Store 筛选/排行响应乱序竞态**
  - 根因：`loadLocalHistory` / `loadPlayRecord` 无请求序号守卫，快速切换日期/关键字/排行周期时旧响应可能覆盖新结果；`rankLoading && rankPeriod===period` 去重还会在旧周期加载时错误阻止新周期请求。
  - 改法：`src/stores/history.ts` 新增 `localHistoryRequestId`、`rankRequestId`、`rankInflightPeriod`，仅最新请求可写状态；移除错误去重；清空本地历史作废在途请求。
  - 回归：新增 `src/stores/history.race.test.ts`（3 项：周/全周期切换乱序、本地历史关键字乱序、账号重置作废在途云端请求）。

- **BUG-07 Library `loadPlaylist` 切歌单/登出响应竞态**
  - 根因：连续切换歌单时旧请求晚到会覆盖当前歌单；登出或未登录 hydrate 未作废旧请求。
  - 改法：`src/stores/library.ts` 新增 `playlistRequestId`，响应与异常仅最新请求生效；hydrate `logged_out` 与 logout 递增作废。
  - 回归：新增 `src/stores/library.race.test.ts` 2 项。

- **BUG-08 Search 提交防重标记跨 Tab 误抑制搜索**
  - 根因：`submittedRef` 1.2s 一次性标记在提交后切到其它 Tab 再立即切回时命中旧 key，导致跳过防抖搜索并显示旧/空结果。
  - 改法：`src/views/Search.tsx` 切 Tab 且 `tab.kind !== activeKind` 时清空 `submittedRef.current`。
  - 回归：Playwright 在 8 组合中提交「枫丹」→切歌手 Tab→立即切回单曲 Tab，均渲染 12 行单曲结果。

- **BUG-09 全局热键冲突静默、`active_count` 失真、设置页无提示 + 启动超时线程自清理**
  - 根因：真机日志显示 `RegisterHotKey` 失败仅打印英文日志且部分注册；`HotkeyManager::active_count()` 固定返回绑定总数；设置页无任何冲突提示；启动握手超时分支可能遗留未终止的热键消息循环线程。
  - 改法：`system/hotkeys.rs` 记录 `requested`、真实 `registered` 与 `conflicts`，中文冲突日志「全局快捷键冲突：… 已被其他程序占用，已跳过该快捷键」，新增 `requested_count()` / `conflicts()`；超时分支设置取消标志使晚启动线程立即释放已注册热键并退出；`commands/settings.rs` 新增 `HotkeyRuntimeStatus` 与 `get_hotkey_status` 命令并在 `main.rs` 注册；`src/views/Settings.tsx` 在打开/保存/重置后拉取实时状态，显示「`N/M 组生效 · 有冲突`」并在列表下方展示被占用组合提示。
  - 回归：扩展热键单测 `conflict_with_existing_chord_is_skipped_and_active_count_is_accurate` 断言 `active_count()==1`、`requested_count()==1`、`conflicts().len()==1` 且包含组合与「占用」；Playwright 确认设置页无报错/布局回归。真实安装旧构建日志也证实本机 `Ctrl+Alt+L` 被其他程序占用（`0x80070581`）。

- **BUG-10 Playlist 行/卡片 Enter 冒泡误播放 & 批量模式 Enter 误触发播放**
  - 根因：行/卡片 `onKeyDown` 未限定 `event.target === event.currentTarget`，内部按钮/复选框 Enter 冒泡触发播放；批量模式下 Enter 行仍调用播放而非勾选。
  - 改法：`src/views/Playlist.tsx` 行/卡片增加 target 守卫；批量模式 Enter 改为 `toggleIdInSet` 勾选。
  - 回归：Playwright 实测批量模式 Enter 勾选不改变当前播放（`batchCheckbox=true` / `batchTitleUnchanged=true`），切换模式/歌单筛选与勾选态正确重置。

- **BUG-11 History 云端最近播放 / 账号重置在途响应竞态**
  - 根因：`loadCloudRecent` 无请求序号，`resetAccountData` 只清数据不作废在途请求，登出/切账号瞬间旧账户云端历史晚到可能回填 `cloudEntries` 并置 `cloudLoaded=true`。
  - 改法：`src/stores/history.ts` 新增 `cloudRequestId` 并在成功/失败写状态前校验；`resetAccountData` 递增 cloud/local/rank 请求序号、清空 `rankInflightPeriod` 与 loading/error 状态。
  - 回归：`src/stores/history.race.test.ts` 新增 `account reset/logout invalidates an in-flight cloud history response`，断言重置后旧响应不写入且 `cloudLoaded=false`。

- **额外审计与测试补齐**
  - `download/local_library.rs` 新增 `scan_handles_cjk_japanese_and_space_paths`（中文/日文/空格嵌套路径扫描、二次增量不变、修改标签原地更新）。
  - Rust 修改过的生产文件（`commands/downloads.rs`、`download/manager.rs`、`download/tagger.rs`、`storage/cover_cache.rs`、`download/local_library.rs`、`system/hotkeys.rs`、`commands/settings.rs`、`commands/player.rs`、`state.rs`）生产段 `unwrap()/expect()/panic!()/unreachable!()` 计数均为 0；抽查 `crypto/eq/phonetics/cover_cache/tagger/ncm` 字节切片与 UTF-8 边界均有长度/ASCII 守卫；`player_set_volume` 节流保存 + `RunEvent::Exit` 强制落盘链路、暂停态异步封面完成触发 SMTC/tray 同步链路、`OceanEngine.destroy` 释放 WebGL 上下文与 rAF 取消均已代码审计并纳入 Playwright 验证。
  - 测试脚本 `scripts/visual-phase23.mjs` 新增 `?demoOffline=N` 演示夹具与 `?lateLyric=jp|instrumental` 钩子；补齐离线虚拟列表标签保存、云盘匹配弹窗 Esc/遮罩、登录弹窗遮罩、快速连续切换侧边栏模块、暂停态 Seek/延迟注音、播放中 1.5x 倍速扫光推进、纯音乐↔人声互切、Ocean↔flat 4 轮切换等场景。

### 已安装带真实登录态版本真机实测（`<install dir>\furina-ncm.exe`）

- **被测版本与保护**：已安装 exe 为 Phase 19–22B 构建（编译于 `2026-12-30 07:17:02`，大小 `10,276,352` 字节，SHA-256 `4CF937644945E2E8705988852C7170998D91371F22607AD01939F61BE23C5DC4`），本次未覆盖、未 Release 重编译；真机测试期间仅以只读日志/窗口/管道观察为主，未对真实 `furina.db` 执行写库操作。测试前后对 `%APPDATA%\FurinaNCM` 中除 `session.enc` 外的非敏感文件（`furina.db`、`-wal`、`-shm`、`covers\.lru.json`）做备份校验，测试结束已恢复且 4 项 SHA-256 全部与备份一致；`session.enc` 全程未读取/复制/打印/修改，仅应用自身启动更新其 mtime（长度 `2083` 不变）。
- **启动与真实数据链路**：重定向 stdout/stderr 启动后进程稳定无 panic；日志确认 `[api] restored session: ... logged_in=true`（真实登录态恢复成功）、`[smtc] SystemMediaTransportControls attached to hidden host`、`[engine] init: mpv_loaded=true dll=<install dir>\libmpv-2.dll`、`[boot] mpv_loaded=true`、`[boot] restored playback memory: ... pos_ms=... vol=0.93`（真实播放记忆与曲库恢复）、`[boot] tray ready`；现有真实 `furina.db` 启动加载/无损迁移无报错日志，最小化窗口后主界面正常渲染真实曲库。
- **热键冲突真实证据**：启动日志出现 `[hotkeys] RegisterHotKey like (Ctrl+Alt+L) failed: 热键已注册。 (0x80070581)` 与 `[hotkeys] registered 3/4 global chords`；旧构建未崩溃但静默降级，已在源码 BUG-09 中补齐中文冲突日志与设置页实时提示（待指挥官统一编译后生效）。
- **空闲暂停 30 秒资源**：窗口最小化暂停态采样 30.03s，`TotalProcessorTime` 增量 `0.0s` → CPU `0.0%`（按 16 逻辑核归一亦 `0.0%`）；WorkingSet `53.81 MB`（Δ `-56 KB`）、Private `28.11 MB`（Δ `-100 KB`）、线程 `44`、句柄 `468`；`.lru.json` mtime 测试前后完全一致（`2026-12-29T23:17:19.362...Z` 不变），确认 Phase 22B 后不再 4Hz 写盘。
- **LumenBar 管道通信**：本地起命名管道服务端 `LumenBar.NativeLyricFeed.v1` 成功接收首条 NDJSON：连接成功、`type="track"`、`lyric_format="yrc"`、`lines_count=38`、`playing=false`，含 `track_id/title/artist/album/duration_ms/position_ms/host_timestamp_ms/playback_rate/has_lyrics/instrumental/lines/ttl_ms` 等完整字段，真实曲名不在此披露。
- **关窗进托盘与 WebView2 销毁重建**：`CloseMainWindow()` 后进程存活且日志输出 `[win] main WebviewWindow destroyed (close-to-tray)`；原有 6 个 `msedgewebview2` 子进程全部退出（存活数 0）；枚举到隐藏托盘宿主窗口 `tray_icon_app`，投递 `WM_USER_TRAYICON` 左键事件后日志输出 `[tray] main window rebuilt`，新主窗标题 `FurinaNCM`、WorkingSet `55.07 MB`、重建 6 个 WebView2 子进程；`PrintWindow(PW_RENDERFULLCONTENT)` 截图确认重建后直接恢复真实已登录每日推荐界面（登录态/曲库无损），随后结束测试进程并确认无 `furina-ncm` 残留。
- **说明与如实保留项**：未在真实已登录实例上执行 `.ncm` 解密/本地扫描/标签回写/查重移出/历史删除等写操作（避免污染主人真实 `furina.db`，这些路径由隔离临时目录 Rust 单测与 Playwright 演示夹具覆盖）；真实托盘菜单「退出」菜单项与真实音量 700ms 节流窗内退出落盘仅做代码审计 + 隔离单测；已安装旧 exe 不含 BUG-09 新日志/UI 与 BUG-01 视觉修复，最终行为以指挥官统一编译后的新 Release 为准。

### 全量验收结果

- **Rust**：`cargo test`（`TEMP/TMP=<repo>\src-tauri\target\test-tmp`）→ **220 passed; 0 failed; 3 ignored**；`cargo clippy --all-targets -- -D warnings` → **0 warning / exit 0**。
- **前端**：`pnpm test` → **25 test files / 183 tests passed**；`pnpm build` → **exit 0 / 0 error**（Vite 3.87s，主入口 `index-*.js` 255.23 kB / gzip 90.71 kB，主样式 72.27 kB / gzip 13.27 kB）；`node scripts/visual-flat-theme.mjs` → **exit 0**。
- **Playwright 全路径**：`node scripts/visual-phase23.mjs` → **exit 0**，四主题（flat-shallows / flat-deep / ocean-shallows / ocean-deep）× 双分辨率（1280×800 / 1024×720）共 8 组合 + 8 组交互全部通过；`errors=[]`（0 console error、0 pageerror）、8 组合均 `brokenImages=0 / backdrop=0 / rootOverflow=0 / wraps=0 / wordsSplit=0`；歌单过滤双击播放正确曲目、批量 Enter 不误播且切换重置、离线 120 首虚拟列表滚动后过滤双击 073 正确、空态提示、标签保存 `scroll 420→420 / height 53→53`、标签/查重/歌单备份/登录/云盘匹配/音频诊断/信号链路/睡眠定时弹窗 Esc 与遮罩关闭全部为真、Settings 恢复默认 `ocean+deep → flat+shallows`、搜索跨 Tab 切换恢复 12 行、Ocean↔flat 4 轮切换 canvas 数量 `1,0,1,0,1,0,1,0`、暂停态 Seek 与延迟日语注音、暂停态切歌、播放中 1.5x 扫光推进（`2490.6 → 2939.3`）、纯音乐↔人声互切均通过；报告与截图位于 `visual-checks/phase23/`。
- **清理**：`src-tauri\target\test-tmp` 临时备份/日志/探针/截图已删除，无测试进程残留。

---

## Phase 24 (Global Motion System & Bug Hardening)

- **Date**: 2026-12-30
- **Status: done**
- **Specification**: `PHASE24_MOTION_SPEC.md`

### 核心变更总览

1. **统一动效 Tokens 与三档分级体系（`src/styles/tokens.css`, `src/styles/base.css`）**：
   - 建立「清泉微澜 · 流体阻尼」物理曲线族：`--ease-water-flow`（临界阻尼减速）、`--ease-water-glide`（平滑滑移）、`--ease-water-spring`（`@supports` 原生 CSS `linear()` 微欠阻尼弹簧，带 `cubic-bezier` 兜底）、`--ease-water-tactile`（触觉回弹）与 `--ease-water-exit`（干脆退场）。
   - 完整拉开 `calm` / `ripple` / `vivid` 三档时长与位移/缩放幅度（`--dur-instant` / `--dur-micro` / `--dur-ui` / `--dur-view` / `--dur-modal` / `--dur-exit` / `--dur-indicator` / `--motion-view-shift` / `--motion-nav-shift` / `--motion-pop-shift` / `--motion-pop-scale` / `--motion-cover-scale` / `--motion-press` / `--motion-stagger-step`）；严守零动态 `backdrop-filter`（`calm` 档同步归零 `--user-backdrop-blur: 0px`）。
   - `base.css` 新增 `:root[data-paused="true"]` 全局后台循环动画暂停规则，并在 `@media (prefers-reduced-motion: reduce)` 中覆写全部属性选择器优先级，确保 OS 减弱动效彻底归零。
2. **零依赖动效原语与共享组件（`src/lib/motion.ts`, `src/hooks/useAnimatedPresence.ts`, `src/hooks/useSlidingIndicator.ts`, `src/components/PlayingBars.tsx/.module.css`, `src/components/CrossfadeCover.tsx/.module.css`）**：
   - `useAnimatedPresence`：为弹层与弹窗提供可中断的 `entering -> open -> closing -> unmounted` 生命周期、防泄漏定时器清理、`instantExit` 互切防重叠及 `prefers-reduced-motion` 短路。
   - `useSlidingIndicator`：基于容器相对坐标与 `ResizeObserver` 驱动共享 GPU 滑块，具备首帧防跳变（`data-ready`）与零尺寸/隐藏容器守卫。
   - `PlayingBars`：纯 `transform: scaleY` 三柱克制音柱，在暂停、`calm` 档、减弱动效与窗口隐藏态自动静默。
   - `CrossfadeCover`：至多双层 `<img>` 柔和交叉淡入组件，固定容器尺寸防塌陷并严格回收旧层杜绝幽灵叠图。
3. **外壳导航、方向路由与共享滑块（`src/App.tsx`, `src/App.module.css`, `src/stores/ui.ts`, `src/views/History.tsx/.module.css`, `src/views/Search.tsx/.module.css`, `src/views/Playlist.tsx/.module.css`, `src/views/Settings.tsx/.module.css`）**：
   - `useUiStore` 新增 `navDirection`（`up` / `down` / `forward` / `back` / `fade`），驱动 `App` 主画布方向感知视图切换并兼容 `React.lazy` 无双闪。
   - 侧边栏主导航、底部双主题胶囊、`History` 三源标签与日期/周期筛选、`Search` 4 分类标签、`Playlist` 歌单分组筛选、`Settings` 全部 `Seg` 分段控件统一接入共享物理滑块。
   - 修复顶栏 `.topbarEdgeGlow` 与 `.dragBar` 的 `width`/`height` 布局动画为纯 GPU `scaleX`/`scaleY`；在 `App.tsx` 挂载 `document.visibilitychange` 同步 `data-paused`；`Settings` 开关拨片补充弹性微拉伸与 GPU 位移。
4. **全量弹层与弹窗进退场编排（5 播放条弹层 + 顶栏氛围弹层 + 6 业务弹窗 + 搜索联想下拉）**：
   - `PlayerBar` 5 大弹层（睡眠定时、播放倍速、音频信号链路、音质选择、播放列表）、顶栏氛围弹层、`Search` 联想下拉及全部 6 个弹窗（`LoginModal`, `AudioDiagnosticsModal`, `OfflineTagEditModal`, `OfflineDuplicatesModal`, `PlaylistBackupModal`, `Cloud` 匹配与删除弹窗）均接入 `useAnimatedPresence`，退场态强制 `pointer-events: none` 防遮挡，播放条弹层互切启用 `instantExit` 消除双弹层叠压。
5. **PlayerBar & LyricPanel 生命力细节与零空闲开销（`src/components/PlayerBar.tsx/.module.css`, `src/components/LyricPanel.tsx/.module.css`, `src/views/DailyRec.tsx`, `src/views/Downloads.tsx`）**：
   - `PlayerBar`：进度条升级为纯 GPU `scaleX` + `translate3d`（`ResizeObserver` 缓存轨道宽度、整秒节流写入时间文本与 ARIA、悬停/拖拽轨粗与沙龙伙伴微反馈及切换弹入动效）；播放/暂停键双图标微旋切变；封面升级为 `CrossfadeCover`；红心 `vivid` 档新增纯 CSS 伪元素微光环；队列及 `DailyRec`/`Downloads` 激活行统一接入 `PlayingBars`。
   - `LyricPanel`：封面升级为 `CrossfadeCover`；扁平主题黑胶露边播放滑出/暂停平滑收回并保持旋转角度（`animation-play-state`）；扁平模式预留统一歌词行内边距彻底消除切行高度抖动；切歌截断 `lineRefs`/`charRefs` 防止 detached DOM 残留；监听 `visibilitychange` 严格保证暂停态/空歌词/隐藏态 **0 rAF 回调**，完整保留 Phase 23 `BUG-01` 拉丁整词不拆行与 `♪` 绑定。

### 测试期间捕获并修复的 Bug

1. **P24-BUG-01 · OS `prefers-reduced-motion: reduce` 被 `:root[data-motion="vivid"]` CSS 特异性覆盖**：
   - **发现**：首轮 `visual-phase24.mjs` 的 `os-reduced` 用例在 `motion=vivid` + `reducedMotion: "reduce"` 条件下测得 `--dur-view` 为 `.23s` 而非 `0ms`。
   - **根因**：`tokens.css` 中的 `:root[data-motion="vivid"]` 特异性 `(0, 2, 0)` 高于 `base.css` 中 `@media (prefers-reduced-motion: reduce)` 里的 `:root` `(0, 1, 0)`。
   - **修复**：在 `src/styles/base.css` 的 `@media (prefers-reduced-motion: reduce)` 中显式匹配 `:root, :root[data-motion="calm"], :root[data-motion="ripple"], :root[data-motion="vivid"]`。复测 `os-reduced` 下 `--dur-view=0ms / --dur-exit=0ms / --dur-indicator=0ms / --motion-view-shift=0px / --motion-press=1` 全部达标。
2. **P24-BUG-02 · 退场时序与快速互切/关窗断言对齐**：
   - **发现**：初始 150–170ms 退场 + 25ms 缓冲在快速互切弹层或 160ms 内连续操作弹窗时易滞留收尾节点。
   - **修复**：将 `MOTION_DURATIONS` 收敛为更干脆的 `popoverExitMs=110` / `modalExitMs=125` / `dropdownExitMs=100`（+10ms 缓冲），并在 `useAnimatedPresence` 增加 `instantExit` 供 `PlayerBar` 兄弟弹层互切瞬间交接，彻底杜绝双弹层叠压与退场阻断点击。
3. **P24-BUG-03 · `Settings.tsx` 补丁导入路径引号转义异常**：
   - **发现**：批量补丁写入时 `Settings.tsx` 第 5–6 行出现多余反斜杠转义引号。
   - **修复**：立即修正并在 `tsc --noEmit` + `vite build` 验证 0 报错通过。
4. **P24-BUG-04 · `visual-phase24.mjs` 海洋主题暂停态 URL 参数重复导致 WebGL 引擎仍处于 `ripple` 档**：
   - **发现**：`baseQuery(t, "style=flat&...")` 在 `ocean-deep` 组产生双 `style` 参数且 `URLSearchParams.get("style")` 读取首个 `ocean`，使 WebGL 海洋引擎 30fps 循环计入 `window.requestAnimationFrame`；同时 `pos=2200` 临近行尾导致 1.5x 扫光增量饱和。
   - **修复**：`ocean` 组暂停态改用 `motion=calm` 验证零 rAF、`flat` 组保持 `motion=ripple` 验证零 rAF，1.5x 扫光起点调整至 `pos=600`；双主题均达成 `pausedRafCount=0` 且 `1.5x` 推进显著（`2494.7 -> 2699.2` / `1858.9 -> 2304.1`）。

### 构建包体积对比（`pnpm build` / `vite v6.4.6`）

| 产物 | Phase 23 基线 | Phase 24 完成后 | 增量 |
| :--- | :--- | :--- | :--- |
| `dist/assets/index-*.js` | `255.23 kB`（gzip `90.71 kB`） | `265.87 kB`（gzip `94.30 kB`） | `+10.64 kB`（gzip **`+3.59 kB`**） |
| `dist/assets/index-*.css` | `72.27 kB`（gzip `13.27 kB`） | `82.34 kB`（gzip `14.89 kB`） | `+10.07 kB`（gzip **`+1.62 kB`**） |
| `dist/assets/vendor-react-*.js` | `267.32 kB`（gzip `81.70 kB`） | `267.32 kB`（gzip `81.70 kB`） | `0 kB`（零第三方动画库） |

### 全量验证与回归门禁结果

- **Vitest 单元测试（`pnpm test`）**：**26 test files / 199 tests passed**（新增 `src/lib/motion.test.ts` 15 项 + `src/stores/ui.test.ts` 方向路由 1 项，全部 100% 通过）。
- **TypeScript & Vite 构建（`tsc --noEmit` + `vite build`）**：**exit 0 / 0 error / 0 warning**。
- **`node scripts/visual-flat-theme.mjs`**：**exit 0**，`errors: []`，四项几何/互动/破图/`hasBackdropFilter: false` 全过。
- **`node scripts/visual-phase23.mjs`**：**exit 0**，`errors: []`，4 主题 × 2 分辨率共 8 组合 + 8 组全路径交互（`BUG-01`–`BUG-11`：拉丁整词不拆行、120 行虚拟滚动标签编辑 `scroll 420->420 / height 53->53`、搜索跨 Tab、批量 Enter、全部弹层/弹窗 Esc 与遮罩关闭、暂停 Seek/延迟注音、1.5x 倍速扫光、Ocean↔flat 4 轮切换）全部通过。
- **`node scripts/visual-phase24.mjs`**：**exit 0**，`errors: []`，报告与截图位于 `visual-checks/phase24/`：
  - **4 主题 × 2 分辨率矩阵（8/8）**：`rootOverflow=0`, `hasBackdropFilter=false`, `brokenImages=0`, `forbiddenHits=0`, 侧边栏共享滑块 `deltaY=0` 像素级精准对齐；
  - **压力测试（`flat-shallows` & `ocean-deep`）**：12 次快速连续切侧边栏 `stageCount=1 / deltaY=0`；播放条 5 弹层 2 轮快速互切 `maxConcurrentOpenPopovers=1 / closingPointerBlocked=false / popoversAfterEsc=0 / popoversAfterOutside=0`；登录弹窗退场中途重开再 Esc 关闭无死锁（`loginReopenedAlive=1 / loginAfterFinalEsc=0`）；5 次快速切歌封面交叉淡入无残留叠图与高度塌陷（`pbImgs=1 / lpImgs=1 / heightStable=true`）；120 项离线虚拟滚动标签编辑 `scroll 480->480` 严格保位；`LyricPanel` 暂停态 500ms 内 `pausedRafCount=0`、1.5x 倍速扫光稳定推进、`BUG-01 wordsSplit=0`；
  - **三档动效 & OS 减弱动效**：`calm` / `ripple` / `vivid` / `os-reduced` 令牌矩阵全部精准命中。
- **边界遵守**：未执行 `cargo build --release`，未覆盖 `<install dir>\furina-ncm.exe`，未触碰 `%APPDATA%\FurinaNCM\session.enc`，未执行 `git commit` / `git push`。
---

## Phase 25 (Album Circular Spectrum Ring & PlayerBar Real-Time Audio Spectrum)

- **Date**: 2026-12-30
- **Status: done**
- **Specification**: `PHASE25_SPECTRUM_BRIEF.md`
- **Reference Images**: `visual-checks/phase25_ref/ref_album_ring.png`, `visual-checks/phase25_ref/ref_playerbar_spectrum.jpg`

### Architecture Summary

1. **Rust Real-Time Capture (`src-tauri/src/audio/spectrum.rs`, `src-tauri/Cargo.toml`)**:
   - Added a dependency-minimal `audio::spectrum` module (`AudioSpectrumHost` + pure-Rust radix-2 FFT with Hann window, 48 log bands 35 Hz–16 kHz with adaptive gain / noise-floor gate and attack/release smoothing, 40–150 Hz beat detector with `beat` / `bass` / `mid`, zero `unwrap/expect/panic` in production paths).
   - Single worker thread `furina-spectrum` parked on a `Condvar` unless `playing && visible && mode != "off" && !shutdown`; only state transitions bump revision. It drops the `IAudioClient` immediately on pause / hide / close-to-tray / mode-off, parks the thread (0 % idle CPU, 0 IPC), and emits one zeroed rest frame only when the window is still visible (`app.emit_to("main", "furina://audio-spectrum", ...)`), otherwise silent. Active streaming is throttled to ~30 Hz.
   - Preferred path: Windows 11 `ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK)` with `AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK` + `PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE` for `GetCurrentProcessId()` (only FurinaNCM audio drives the visuals). Fallback 1: default render endpoint `AUDCLNT_STREAMFLAGS_LOOPBACK` with mix-format detection (`Float32` / `Pcm16`) and `AUDCLNT_E_DEVICE_INVALIDATED` retry (max 3) before fallback. Fallback 2: `source: "fallback"` / zero frame without log spam (exclusive mode / headless / browser preview).
   - `windows` features `Win32_Media_Audio` + `implement` plus `windows-core = "0.58"` (Windows target only). MSRV 1.77.2 compatible; no new heavyweight crates.
2. **Lifecycle Wiring & Settings Persistence (`src-tauri/src/api/models.rs`, `commands/settings.rs`, `commands/player.rs`, `storage/settings.rs`, `main.rs`)**:
   - `AppSettings.spectrum_mode: "both" | "cover" | "bar" | "off"` (default `"both"`, sanitized), persisted through `furina.db`.
   - `SettingsEffectDiff.spectrum` isolates `spectrum_mode` edits so they only call `host.set_mode(...)` without rebuilding hotkeys / audio engine; `set_spectrum_visible(visible)` IPC parks/resumes capture; `emit_player_state` mirrors `playing`; `CloseRequested` marks window hidden (not stopped) for tray; `RunEvent::Exit` shuts the worker down cleanly.
3. **Zero-Re-Render Frontend Bus (`src/lib/spectrumBus.ts`, `spectrumBridge.ts`, `spectrumCanvas.ts`)**:
   - Pure TS imperative bus (no Zustand per-frame state): live frames normalized to 0..1, deterministic musical 116 BPM beat-aware demo spectrum only while `playing` and no live frames for 420 ms, shared attack/release smoothing, pause decay to `settled` in ~220 ms, listener set for tests.
   - `attachSpectrumBridge()` listens to `furina://audio-spectrum` and reports `document.visibilitychange` via `set_spectrum_visible`; `?spectrum=both|cover|bar|off` and `?spectrumPaused=1` added to `visualParams.ts` for deterministic visual checks.
   - New palette tokens `--spectrum-a/-b/-c` in `src/styles/tokens.css` (dark: `#5CD8FF → #5B9BFF → #A97BFF`; light: `#2E9BFF → #3EC8F5 → #DFBA6A`).
4. **Album Cover Circular Spectrum Ring + Beat Pulse (`src/components/CoverSpectrumRing.tsx/.module.css`, `LyricPanel.tsx/.module.css`)**:
   - `.coverStage` is now a square halo stage (`--halo-size` 260 / 266px, ≤1120px 214 / 222px; `--halo-pad` 29 / 23px, 26 / 25px) with `overflow: visible`; `.coverPulse` wraps `.coverFrame`; `.vinylWrap` stays below the ring canvas (`z-index: 0`), canvas `z-index: 1`, cover pulse `z-index: 2`, mini hat `z-index: 4` (hat & vinyl geometry re-anchored to `--halo-pad`).
   - Canvas (DPR ≤ 2): 72 rounded radial bars around a soft rounded-square outline, 4-fold mirrored band mapping (bass at side centers, highs wrap corners), two-pass glow + radial bloom + 12 deterministic drifting soft stardust dots; palette read from active theme tokens and cached.
   - Cover beat bounce writes `style.transform = scale(1 + beat × factor)` directly on `.coverPulse` (ripple `0.030`, vivid `0.044`, calm / `prefers-reduced-motion` `0` and empty transform) — no transition lag, zero React re-renders, reset on pause / unmount / mode switch.
   - Pause/hidden: decays ~220 ms, clears canvas, resets transform and cancels rAF completely; `ResizeObserver` re-measures on layout/theme changes.
5. **PlayerBar Real-Time Spectrum, Beat Ripple & Wave Ribbons (`src/components/PlayerBarSpectrum.tsx/.module.css`, `PlayerBar.tsx/.module.css`)**:
   - `PlayerBarSpectrum`: 56 slender rounded bars (44 on narrow tracks) in a 16px canvas sitting exactly on top of the progress line via `.progressTrackWrap { --spectrum-bar-bottom }` (13px flat / 8.5px ocean); mirrored center-bass → edge-high mapping; bars left of the interpolated playhead glow bright, right side softly translucent (`0.36` alpha).
   - `BeatRipple`: two concentric DOM rings inside the play button driven by beat kick envelopes via transform/opacity only; silent on pause / calm / reduced motion.
   - `PlayerBarWave`: footer-level full-size canvas painted behind all controls (`isolation: isolate`, `z-index: -1`) with dual low-alpha sine ribbons (alpha 0.12–0.20) gliding along left & right lower edges; calm / reduced motion renders a static frame with zero continuous rAF.
   - All new canvases carry `data-spectrum-canvas` (`ring` / `playerbar` / `bar-wave`); footer carries `data-spectrum={mode}` for test hooks.
6. **Settings UI (`src/views/Settings.tsx/.module.css`)**:
   - New row 「音频频谱动效」 with shared sliding `Seg` control: 全部开启 / 仅专辑圆环 / 仅播放条 / 关闭, hint 「专辑圆环与播放条实时律动」, saved immediately when changed (Rust side persists to `furina.db`).

### Visual Self-Review Notes

- Captured and visually inspected 4 themes × 2 viewports (1280×800 / 1024×720) in active playing state and paused state via `scripts/visual-phase25.mjs` → `visual-checks/phase25/` (`matrix_*.png`, `paused_*.png`, `gate_cover.png`, `gate_bar.png`, `settings_row_flat_shallows.png`, plus zoom crops of the ring and player bar compared side-by-side with both reference images).
- Ring: 72 rounded bars hug the cover with generous clearance (`paddingLeft/Top` measured 22–29px across themes and viewports), bloom and stardust read clearly on dark themes (icy cyan → azure → lavender corners close to `ref_album_ring.png`) and remain crisp on light themes (crystal blue → aqua → champagne gold). Flat-theme mini top hat stays on the cover corner; vinyl peeks from behind the ring without visual clash. Paused state clears the ring, spectrum, wave ribbons and ripple to a spotless resting UI.
- PlayerBar: bars sit directly above the progress line between elapsed/duration times, do not collide with the 5 upper controls or the flat salon rider, bright/dim split follows the playhead; wave ribbons stay very subtle at the lower edge behind all controls.
- Iterations: increased ring corner radius factor (0.64 → 0.70), reduced corner damping (0.68 → 0.46), shaped band response (`pow 0.84`), longer bars/stardust and stronger bloom; shaped player-bar bars (`pow 0.8`), taller peaks, denser 56-bar layout and brighter unplayed alpha; raised beat ripple visibility (opacity 0.72/0.46, 1.8px ring, 12px glow) — final pass kept 72 ring bars and 56/44 player bars per brief ranges.

### Bugs Caught & Fixed

1. **Windows 0.58 process-loopback activation plumbing**: `windows` requires feature `implement` for `IActivateAudioInterfaceCompletionHandler_Impl` and the impl must target the macro-generated `ActivationHandler_Impl`; VT_BLOB PROPVARIANT must be hand-built in a zeroed `windows_core::imp::PROPVARIANT` on the stack (wrapping in `windows_core::PROPVARIANT` would Drop → `PropVariantClear` → free stack memory); packed `WAVEFORMATEXTENSIBLE.SubFormat` read via `addr_of!().read_unaligned()` to avoid E0793.
2. **Beat detector first-frame contamination**: initial `agc_peak = 0.02` clamped the first relative low-band energy to 2.5 and polluted `short_avg`; now `agc_peak` starts at `frame_peak.max(0.006)` and `short_avg` at 0.08 (beat attack/decay test passes).
3. **Ocean player-bar spectrum baseline off by 4.5px**: unified `bottom: 13px` assumed the flat 22px track; ocean uses a 14px track with line top at 5.5px. Added `--spectrum-bar-bottom` (flat 13px / ocean 8.5px) so the canvas bottom edge aligns to the progress line top in both styles.
4. **Settings row wrapping / clipped in the narrow two-column layout**: 4-option Seg + long hint wrapped and pushed the row below the card fold at 1280×800. Shortened hint to 「专辑圆环与播放条实时律动」 and set flex-basis 0 / min-width 84px on the label — single-line row, full visibility, zero overflow.
5. **First visual pass too restrained**: ring bars short, corners nearly empty, stardust/bloom barely visible in flat themes, ripple rings faint; iterated per above until all four themes looked balanced and legible without clipping.
6. **Clippy `type_complexity`**: extracted `type ActivationSlot = Arc<(Mutex<Option<(HRESULT, Option<usize>)>>, Condvar)>` in `spectrum.rs`; `cargo clippy --all-targets -- -D warnings` clean.
7. **Legacy flat-theme canvas assertion口径**: `scripts/visual-flat-theme.mjs` previously asserted `document.querySelectorAll("canvas").length === 0` on flat day mode. Since Phase 25 intentionally renders 2D spectrum canvases in flat themes, the count now excludes `[data-spectrum-canvas]` (still asserts 0 WebGL/ocean canvases); `oceanCheck.canvases` remains `>= 1` (4: ocean WebGL + 3 spectrum canvases). Transparently recorded here; no other assertion changed.

### Verification & Regression Gates

- **Rust (`TEMP/TMP=<repo>\src-tauri\target\test-tmp`)**: `cargo test` → **228 passed; 0 failed; 3 ignored** (incl. 8 `audio::spectrum` tests: mode parsing, FFT accuracy/non-power-of-two guard, log-band mapping, beat detector, payload contract, host park/active state machine, zero rest frame; plus `SettingsEffectDiff` spectrum isolation and `spectrum_mode` sanitize tests). `cargo clippy --all-targets -- -D warnings` → **exit 0 / 0 warnings**.
- **Frontend**: `pnpm test` → **27 test files / 207 tests passed** (new `src/lib/spectrumBus.test.ts` 8 tests + `settings.test.ts` spectrum_mode sanitize assertions). `pnpm build` → **exit 0 / 0 error / 0 warning**; `dist/assets/index-*.js` 284.52 kB (gzip 101.74 kB, +18.65 kB / +7.44 kB gzip vs Phase 24), `dist/assets/index-*.css` 84.33 kB (gzip 15.25 kB, +1.99 kB / +0.36 kB gzip), `vendor-react` unchanged.
- **`node scripts/visual-flat-theme.mjs`**: **exit 0**, `errors: []`; `dayCheck.canvases=0` (non-spectrum), `hasBackdropFilter=false`, geometry & interactions all pass.
- **`node scripts/visual-phase23.mjs`**: **exit 0**, `errors: []`; 4 themes × 2 resolutions + 8 interaction suites intact (BUG-01–BUG-11, `wordsSplit=0`, `rootOverflow=0`, zero backdrop).
- **`node scripts/visual-phase24.mjs`**: **exit 0**, `errors: []`; 8-combo matrix, stress suites and motion tiers all pass; `pausedRafCount=0` on flat-shallows and ocean-deep; `os-reduced` tokens zeroed.
- **`node scripts/visual-phase25.mjs`**: **exit 0**, `errors: []`; report & screenshots in `visual-checks/phase25/`:
  - Active matrix 4×2 (8/8): ring canvas drawn (17.9k–20.3k visible pixels, 2.8k–4.7k strong), bar canvas drawn (1.0k–1.5k visible), wave canvas drawn (2.5k–3.2k), 2 ripple rings, cover pulse transforms varying (97–112 distinct values, max scale ~1.020), ring padding 22–29px, canvas inside panel/stage, clear of title, bar canvas spans track width and sits exactly on progress line, `rootOverflow=0`, `hasBackdropFilter=false`, `brokenImages=0`, no forbidden copy, 0 console/page errors.
  - Paused matrix 4×2 (8/8): all three canvases cleared (0 visible pixels), cover pulse `""`, ripple opacity 0.
  - Pause / resume: real button click → after settle zeroed canvases, reset pulse, `pausedRafCount=0` over 500 ms for flat-shallows (ripple) and ocean-deep (calm); resume re-draws ring and restores pulse.
  - Mode gating (`both` / `cover` / `bar` / `off`): correct canvases/ripple mount/unmount, footer & coverStage `data-spectrum`, pulse reset when ring disabled.
  - Settings row: 4 labels 「全部开启 / 仅专辑圆环 / 仅播放条 / 关闭」, row overflow 0, seg right inside card; switching cover/bar/off/both updates canvases & survives navigation.
  - Motion tiers: `calm` and OS `prefers-reduced-motion: reduce` suppress cover bounce (`transform=""`) and ripple (`opacity=0`) while bars still render; wave renders static frame.
  - `BUG-01` across all 4 themes at `pos=600&playing=1`: active line found, `wordsSplit=0`.
- **Cleanup & boundaries**: `src-tauri\target\test-tmp` removed after tests; no `cargo build --release`, no install-dir exe overwrite, no `session.enc` access, no `git commit` / `git push`.

---

## PlayerBar 进度条拖动实时预览优化

- **Date**: 2026-12-31
- **状态**: done
- **摘要**:
  - 改造底部播放条进度条（`src/components/PlayerBar.tsx` / `PlayerBar.module.css`）为 Pointer Events（`onPointerDown` / `onPointerMove` / `onPointerUp` / `onPointerCancel` / `onLostPointerCapture`），支持鼠标左键与触摸拖动，并通过 `setPointerCapture` 在指针移出轨道范围时继续实时跟随。
  - 新增本地预览状态与 ref（`dragPositionMs`、`dragPosMsRef`、`dragPointerIdRef`），拖动期间实时更新填充条（`scaleX`）、滑块/沙龙伙伴位置（`translate3d`）、当前时间文本及 `aria-valuenow`，并在 `paint()`、store 订阅回调和 `visibilitychange` 中忽略播放器 `timeupdate` / 快照回写，避免拖动抖动。
  - 拖动结束（`pointerup`）时释放指针捕获并仅触发一次 `seekTo(finalPos)`；同时通过 `suppressSeekClickRef` 抑制松开后伴随的合成 `click` 防止二次 seek；`pointercancel` / `lostpointercapture` / 切歌（`trackId` 变化）时安全释放捕获并回退到当前 store 状态。
  - 在 `PlayerBar.module.css` 为 `.progressTrack` 增加 `touch-action: none`、`user-select: none` 及 `cursor: grabbing`，并在 `data-dragging="true"` 时关闭 `::before`、`.progressFill`、`.knobAnchor`、`.progressKnob`、`.salonRider` 的 `transition`，确保零延迟跟手。
  - 在 `src/lib/immersive.ts` 抽离纯函数 `computeSeekPositionMs(clientX, trackLeft, trackWidth, durationMs)` 并处理非有限值/零宽度边界，在 `src/lib/immersive.test.ts` 补充对应单元测试。
  - **全屏/沉浸播放器覆盖确认**: 全项目仅在 `src/App.tsx:1096` 渲染单一 `<PlayerBar />` 实例；沉浸播放页与全屏模式共用该组件（通过 `.bar[data-immersive="true"] .progressRow` 切换布局），`src/components/LyricPanel.tsx` 无独立进度条或 `seekTo` / `role="slider"` 实现，已全部覆盖。
- **验证**:
  - `npx tsc --noEmit`: **exit 0 / 0 errors**（复跑通过，全仓类型检查清零）。注：此前首轮检查时出现的 `src/stores/library.race.test.ts(256,11): error TS2339: Property 'reject' does not exist on type 'Deferred<boolean>'.` 归属并发修改 `library.ts` / `player.ts` 的任务（`git diff` 显示其在 `2027-01-01 03:28:10` 修改该文件并补齐 `Deferred<T>.reject` 与 `deferred<T>()` 中的 `rej` 赋值，本任务未改动该测试文件）。
  - `npm test`（`vitest run`）: **exit 0**，**31 test files passed (31) / 264 tests passed (264)**（耗时 1.77s；含 `src/lib/immersive.test.ts` 11 tests、`src/stores/library.race.test.ts` 7 tests 全部通过）。
- **改动文件**:
  - `src/components/PlayerBar.tsx`
  - `src/components/PlayerBar.module.css`
  - `src/lib/immersive.ts`
  - `src/lib/immersive.test.ts`
  - `DELIVERY.md`
- **边界遵守**: 未修改 `src/stores/library.ts`、`src/stores/player.ts` 与 `src/stores/library.race.test.ts`（`git status` 中三者的改动均来自并发任务）。

---

## 2027-01-01 打包覆盖安装（likedIds 爱心修复 + 进度条拖动实时预览）

- **质量门**: `pnpm exec tsc --noEmit` exit 0；`pnpm test` 31 test files / 264 tests passed；`pnpm tauri build --no-bundle` exit 0（前端 199 modules，Rust release 编译 4m 05s）；`scripts/build-installer.ps1 -SkipBuild` 生成 `installer\out\FurinaNCM-Setup-0.1.0-x64.exe`。
- **Release 产物**: `src-tauri\target\release\furina-ncm.exe`，10,407,936 B，SHA-256 `a003de4bbd8ebee418557e0a5f95463a89f6153db2e1b8207e5b8c1da86089a2`。
- **覆盖安装**: 结束旧 `furina-ncm.exe` 进程（仅 FurinaNCM）后，以 `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /DIR="D:\Program Files\FurinaNCM"` 覆盖安装到 `D:\Program Files\FurinaNCM`，退出码 0；安装后 `furina-ncm.exe` 的 SHA-256 与 release 产物一致，`libmpv-2.dll`、`README.md`、`DELIVERY.md` 与仓库源文件 SHA-256 一致。
- **数据无损**: 停旧进程后与安装完成后两次快照 `%APPDATA%\FurinaNCM`，逐文件（路径/大小/SHA-256/修改时间）零差异；`session.enc` 不读取内容，仅比对元数据。
- **启动**: 静默安装后手动启动新版本，单进程存活、窗口 `FurinaNCM`、Responding=True。
- **边界**: 未执行 git commit / push，未发布 GitHub。

---

## 2027-01-01 主分支前端 6 项 UI/UX 精细修复（LyricPanel / ImmersiveBackdrop / PlayerBar）

- **状态**: done
- **范围边界**: 仅改动主仓库 `D:\Gemini work\FurinaNCM\src\components\` 下 5 个前端文件及 `DELIVERY.md`；未改 `src-tauri/`、未 `git commit`/`push`、未打安装包、未触碰 `flutter_desktop_rewrite`。
- **改动明细**:
  1. **移除沉浸播放页左上角主题名胶囊**（`src/components/LyricPanel.tsx`）：移除 `immersiveTopLeft` 中的 `.operaSeal` 主题名徽标（核查四套主题均不再在沉浸页左上角输出主题名），仅保留歌词来源徽标（如「逐字」/「纯音乐」）。
  2. **纯音乐与歌词行全面去框 + 精致纯音乐图标**（`src/components/LyricPanel.tsx`、`src/components/LyricPanel.module.css`）：移除 `.instrumentalCard` 的背景色、金边描边与圆角卡片外框，替换为无框通透悬浮排版及自定义线性音符星芒 SVG `IconInstrumental`；同步移除四套主题下歌词行及当前活跃高亮行的背景填充、边框与阴影，保留纯文字 + 强调色扫光 + 轻柔光晕与字号层级。
  3. **当前高亮歌词恒定垂直居中**（`src/components/LyricPanel.tsx`、`src/components/LyricPanel.module.css`）：在歌词列表首尾加入对称 `.lyricSpacer`（高度由 `--lyric-center-pad` 动态同步为 `Math.ceil(clientHeight / 2)`），统一通过 `centerLineInViewport` 计算精确居中 `scrollTop`，并结合 `useLayoutEffect` + `ResizeObserver` 监听首载、换曲、首行/中间行/末行切换、窗口缩放、全屏切换及侧栏↔沉浸页切换，确保高亮行始终稳居容器上下正中。
  4. **沉浸页开合封面 FLIP 飞行层级置顶于底栏之上**（`src/components/LyricPanel.tsx`、`src/components/LyricPanel.module.css`、`src/components/ImmersiveBackdrop.module.css`）：解除 `.panel[data-immersive="true"]` 与 `.stageBody` 的独立层叠上下文（`z-index: auto; overflow: visible`），将背景层 `ImmersiveBackdrop` 设为 `z-index: 70`、歌词与曲目信息设为 `72`、顶栏设为 `75`（均低于底栏 `PlayerBar` 的 `z-index: 80`），同时在 `entering`/`exiting` 飞行阶段将 `.coverStage` 抬升至 `z-index: 92`，确保开合全过程专辑封面始终浮在底栏上方不被裁切或遮挡（`calm` 淡入淡出降级模式保持 `panelEl.style.zIndex = "70"`）。
  5. **播放队列打开自动居中定位当前曲目**（`src/components/PlayerBar.tsx`、`src/components/PlayerBar.module.css`）：为 `.queueList` 增加 `position: relative` 与 `queueListRef`，按 `activeQueueIndex` 唯一绑定当前活跃行 ref，在 `useLayoutEffect` 中监听打开/挂载/切歌/模式与队列变化并借助精确 `offsetTop` 计算与双帧 `requestAnimationFrame` 居中定位，解决首开动画缩放及异步同步队列后未自动定位到当前播放歌曲的问题；定位按钮同步复用 `centerQueueActiveRow`。
  6. **底栏沙龙成员切换按钮纯图标化**（`src/components/PlayerBar.tsx`、`src/components/PlayerBar.module.css`）：移除 `.salonSwitchBtn` 内成员名称文本，改为 `28×28` 圆形纯图标按钮展示 `22×22` 成员立绘小头像（`.salonSwitchIcon`），完整保留 `title`、`aria-label` 与悬停缩放光环交互，并移除窄屏隐藏规则以适配四套主题底栏。
- **验证结果**:
  - `npx tsc --noEmit`：**exit 0**（0 errors）
  - `npm test`（`vitest run`）：**exit 0**，**31 test files passed (31) / 264 tests passed (264)**（耗时 3.14s）
- **改动文件**:
  - `src/components/LyricPanel.tsx`
  - `src/components/LyricPanel.module.css`
  - `src/components/ImmersiveBackdrop.module.css`
  - `src/components/PlayerBar.tsx`
  - `src/components/PlayerBar.module.css`
  - `DELIVERY.md`

---

## 2027-01-01 主分支前端 3 项 UI 收口（封面月牙弧影 / 侧栏主题名 / 顶栏深浅色切换统一）

- **状态**: done
- **范围边界**: 仅改动主仓库 `D:\Gemini work\FurinaNCM\src\` 下 4 个前端文件及 `DELIVERY.md`；未改 `src-tauri/`、`docs/`，未 `git commit`/`push`，未打安装包，未触碰 `flutter_desktop_rewrite`。
- **改动明细**:
  1. **消除白昼剧场沉浸页大封面右上缘深色月牙弧影**（`src/components/LyricPanel.tsx`、`src/components/LyricPanel.module.css`）：移除扁平主题下探出圆形大封面右上/右缘的深蓝黑胶圆盘 `.vinylWrap` / `.vinylPeek` 及其 18fps 旋转 rAF 任务与无用状态，同步微调扁平沉浸页封面投影，确保四套主题（白昼剧场 / 星夜独舞 / 浅澜 / 深海）下大封面与频谱环均干净对称、无黑边弧影。
  2. **移除右侧栏右上角主题名小胶囊**（`src/components/LyricPanel.tsx`、`src/components/LyricPanel.module.css`）：移除 `LyricPanel` 非沉浸侧栏头部的 `.operaSeal` 徽标与对应 CSS，仅保留「正在播放」、歌词来源徽标（如「逐字」/「纯音乐」）及日文歌词时的注音芯片。
  3. **移除侧边栏左下角深浅色开关并统一收口至顶栏主题胶囊**（`src/App.tsx`、`src/App.module.css`）：移除侧边栏底部 `.sidebarFooter` / `.themeCapsule` 双按钮及相关滑块 ref/CSS，释放侧边栏底部空间并与 `FurinaChibiDock` 底部留白自然协调；扩展顶栏右上角 `.arkheChip` 主题胶囊至全四套主题（扁平主题显示 `✦ 白昼剧场` / `☾ 星夜独舞`，水波主题显示 `<MiniDroplet /> 浅澜` / `深海`，含清晰 tooltip、`aria-pressed` 与点击按压反馈），一键直接切换深浅色。
- **验证结果**:
  - `npx tsc --noEmit`：**exit 0**（0 errors）
  - `npm test`（`vitest run`）：**exit 0**，**31 test files passed (31) / 264 tests passed (264)**（耗时 2.34s）
- **改动文件**:
  - `src/components/LyricPanel.tsx`
  - `src/components/LyricPanel.module.css`
  - `src/App.tsx`
  - `src/App.module.css`
  - `DELIVERY.md`

---

## 2027-01-01 只读评论 MVP 后端与状态层 + 云盘稳定拉取与 P0 如实反馈修复

- **状态**: done（未 git commit / 未 push / 未打安装包）
- **范围边界（已按验收打回修正）**: 本任务自身只写 `src-tauri/**`、`src/lib/**`、`src/stores/**`、`docs/comments-cloud-contract.md` 与 `DELIVERY.md`，未改动 `src/views/**`。任务开始时工作树已存在 `src/App.tsx`、`src/App.module.css`、`src/components/LyricPanel.{tsx,module.css}`、`ImmersiveBackdrop.module.css`、`PlayerBar.{tsx,module.css}` 的未提交改动（非本任务产生，原始补丁已备份到仓库外临时目录）；第 1 次验收打回后已按指令用 `git checkout HEAD -- <这些路径>` 全部还原，最终 `git status` 与 `git diff --stat` 不再包含任何 UI 文件。
- **A. 只读评论 MVP（不做点赞/发评/删评等写操作）**:
  - Rust 新增 `src-tauri/src/api/comment.rs` 与 `src-tauri/src/commands/comment.rs`，在 `main.rs` 注册 `comment_list`、`comment_floor`，`models.rs` 追加 camelCase 评论 DTO（`CommentPage{totalCount,hasMore,cursor,comments}`、`CommentItem{commentId,content,time,timeStr,likedCount,replyCount,ipLocation,user{userId,nickname,avatarUrl,vipType},beReplied}`）。
  - `comment_list` 支持 `song/playlist/album` 与 `recommend/hot/latest`，游标/页码分页，统一返回结构；eapi 主路径 `/eapi/v2/resource/comments`（`interfacepc.music.163.com`，新增 `ApiClient::post_eapi_app` 带 App UA 与设备 `header`），仅传输/404/结构异常时降级一次旧 weapi；`comment_floor` 走 weapi `/weapi/resource/comment/floor/get`（首屏 time=-1，后续取游标）。301/250/-460/460/405/503/400/404 返回可读中文错误且全程不自动重试。宽松兼容多版本字段；纯文本保留 `[表情名]`，不解析图片；游标不透明（`p{page}|{upstream}`）。
  - 前端 `src/lib/comments.ts`（类型、invoke 封装、时间格式化）、`src/lib/demoComments.ts`（每资源 23 条、10/10/3 分页、三排序、楼层 0/1/3/12/5 条完整演示数据）、`src/stores/comments.ts`（`useCommentsStore`：抽屉开关、资源与排序、列表/分页/loading/error、楼层展开与分页、requestSeq 防切歌竞态；非 Tauri 自动走 demo）。
- **B. 云盘稳定拉取与 P0 修复**:
  - `src-tauri/src/api/cloud.rs`：严格业务码（number/string，缺失即报错），301/250/-460/405/503 可读错误不重试；删除/匹配/发布/秒传校验只接受明确成功标记；列表主路径 `/weapi/v1/cloud/get`，仅 404 或 200 无曲目数组时降级旧 `/weapi/v1/user/cloud`，旧路径也必须有曲目数组；兼容 data 数组/对象与多字段容量、count、hasMore（bool/数字/字符串），缺失 count 时按 offset+已取条数回显并满页推断 hasMore；字段缺失/异常类型不 panic、不空白，曲目音质标签仅由云盘文件码率/格式得出。`commands/cloud.rs` 无需改动（保持 require_uid + 透传错误；认证由 ApiClient Cookie 负责）。
  - `src/stores/cloud.ts`：新增 `requestSeq/loadingMore/refreshing/nextOffset/uploadError/loadMoreError`；hydrate/refresh/loadMore/匹配写入均带代次守卫（登出/重置后旧响应丢弃）；`refresh` 按页顺序拉取覆盖已加载数量，不再截断 >100 首；`loadMore` 使用 `nextOffset` 且单飞、去重、失败保留游标并暴露 `loadMoreError`；上传轮询失败暴露 `uploadError` 并停止定时器（不静默吞错）。
  - `src/lib/demoCloud.ts` / `models.ts`：`applyCloudMatch` 保留云盘文件原始 `quality_label`，官方标签另存 `catalog_quality_label?: string`；`track=null` 的匹配结果仍绑定 `matched_song_id/simple_song_id` 并触发刷新。
- **C. 契约与文档**: 新增 `docs/comments-cloud-contract.md`（useCommentsStore / useCloudStore 精确 state/actions 签名、类型路径、Rust 命令参数与返回、demo 说明与 UI 对接规则）。
- **验证结果**:
  - `cargo test --manifest-path src-tauri/Cargo.toml`（`TEMP/TMP` 指向 `src-tauri\target\test-tmp`，规避环境对 %TEMP% 的拒绝写）→ **286 passed; 0 failed; 3 ignored**（含评论解析/风控/游标 20 个新测、云盘严格校验/列表兼容/降级选择新测、client truncate/eapi header 新测）。
  - `npx tsc --noEmit` → **exit 0**。
  - `npm test` → **35 test files passed / 347 tests passed**（含 comments 3 文件 70 测、cloud.race 11 测、cloud/demoCloud 更新测）。
  - **第 1 次验收打回后独立复核（UI 已还原为 HEAD）**: `git status --short` 仅列出 `src-tauri/**`、`src/lib/**`、`src/stores/**`、`docs/`、`DELIVERY.md` 变更，无 `src/App.tsx`、`src/components/**`、`src/views/**`；`cargo test --manifest-path src-tauri/Cargo.toml`（TEMP/TMP 指向工作区临时目录，测后清理）→ **286 passed; 0 failed; 3 ignored**；`npx tsc --noEmit` → **exit 0**；`npm test` → **35 files / 347 tests passed**。
  - 未执行真实账号联网联调（评论/云盘线上字段与风控以测试账号实测为准）。
- **改动文件**:
  - 新建 `src-tauri/src/api/comment.rs`、`src-tauri/src/commands/comment.rs`
  - 修改 `src-tauri/src/api/models.rs`、`src-tauri/src/api/client.rs`、`src-tauri/src/api/cloud.rs`、`src-tauri/src/api/mod.rs`、`src-tauri/src/commands/mod.rs`、`src-tauri/src/main.rs`
  - 新建 `src/lib/comments.ts`、`src/lib/demoComments.ts`、`src/lib/comments.test.ts`、`src/lib/demoComments.test.ts`、`src/stores/comments.ts`、`src/stores/comments.test.ts`、`src/stores/cloud.race.test.ts`
  - 修改 `src/lib/models.ts`、`src/lib/demoCloud.ts`、`src/lib/demoCloud.test.ts`、`src/stores/cloud.ts`、`src/stores/cloud.test.ts`
  - 新增 `docs/comments-cloud-contract.md`；追加 `DELIVERY.md`

---

## 2027-01-01 主分支只读评论 MVP UI + 音乐云盘稳定拉取与 P0 如实反馈对接

- **状态**: done（未 git commit / 未 push / 未打安装包）
- **范围边界**: 仅新增/修改 `src/components/CommentsDrawer.{tsx,module.css}`、`src/components/PlayerBar.{tsx,module.css}`、`src/components/LyricPanel.tsx`、`src/views/Cloud.{tsx,module.css}`、`src/App.tsx` 与 `DELIVERY.md`；严禁触碰的 `src-tauri/**`、`src/stores/**`、`src/lib/**` 零修改。
- **A. 只读评论 MVP UI（零写操作）**:
  - 新建 `src/components/CommentsDrawer.tsx` + `CommentsDrawer.module.css`：右侧滑出抽屉（`z-index: 120`，高于底栏 `PlayerBar` 的 `80`），支持 Esc 与点击遮罩关闭；零 `backdrop-filter` + 1px 香槟金细边，完整适配四套主题（白昼剧场 / 星夜独舞 / 浅澜 / 深海）与三档动效（`calm` / `ripple` / `vivid`）及 `useAnimatedPresence` 退场防误触；内置 `useSlidingIndicator` 排序分段滑块（推荐 / 热门 / 最新）。
  - 完整对接 `useCommentsStore`：顶栏展示资源类型/标题/副标题/评论总数/只读标记与刷新按钮；评论列表纯文本安全渲染（原样保留 `[表情名]` 占位符，含头像/昵称/VIP 徽标/时间/IP 属地/只读点赞数/引用被回复片段 `beReplied` 含已删除态）；`replyCount > 0` 支持点击「查看 N 条回复」懒加载展开楼层（含楼层骨架、首屏错误重试、楼层「加载更多回复」与分页错误重试）；支持列表底部「加载更多评论」、分页行内重试与 `FurinaEmptyState` 空态；打开期间切歌自动同步更新歌曲评论。
  - 入口与挂载：在 `PlayerBar` 右侧工具区与沉浸播放页 `LyricPanel` 顶栏分别新增「评论」按钮（含 tooltip / `aria-label` / 激活态）；在 `src/App.tsx` 挂载 `<CommentsDrawer />`，并在 Esc 优先层叠判断及登录态切换时同步 `useCommentsStore.getState().reset()`。
- **B. 音乐云盘稳定拉取与 P0 如实反馈对接（`src/views/Cloud.tsx` + `Cloud.module.css`）**:
  - 对照 `docs/comments-cloud-contract.md` 接入 `useCloudStore` 新增字段：`refreshing`（刷新时保留旧列表并显示顶部刷新提示与按钮禁用）、`loadingMore`（底部「加载更多」加载态与禁用）、`loadMoreError`（行内错误条与「重试加载」，失败保留已加载曲目）、`uploadError`（上传队列区显式报错与「重新同步」）、`nextOffset` 与 `catalog_quality_label`（列表优先展示云盘文件原始 `quality_label`，tooltip 补充关联曲库参考音质）。
  - 修复 P0 反馈缺陷：成功提示 `toast` 自动 3s 清除不再常驻；删除与匹配失败时均不误关弹窗，在弹窗内如实展示错误信息；将云盘弹窗遮罩 `z-index` 提至 `125` 避免层级冲突。
- **验证结果**:
  - `npx tsc --noEmit`：**exit 0**（0 errors）
  - `npm test`（`vitest run`）：**exit 0**，**35 test files passed (35) / 347 tests passed (347)**（2.53s）
- **改动文件**:
  - 新建 `src/components/CommentsDrawer.tsx`、`src/components/CommentsDrawer.module.css`
  - 修改 `src/components/PlayerBar.tsx`、`src/components/PlayerBar.module.css`、`src/components/LyricPanel.tsx`、`src/views/Cloud.tsx`、`src/views/Cloud.module.css`、`src/App.tsx`、`DELIVERY.md`

---

## 2027-01-01 打包与无损覆盖安装（当前 main 工作树）

- **质量门**: `pnpm exec tsc --noEmit` exit 0（0 error，8.2s）；`pnpm test` → **35 test files / 347 tests passed**（3.7s）；`cargo test`（在 `src-tauri` 下，`TEMP/TMP` 指向 `src-tauri\target\test-tmp`，测后已清理）→ **286 passed; 0 failed; 3 ignored**（6.02s）。
- **Release 构建**: `pnpm tauri build --no-bundle` exit 0，总耗时 **285.23s**（前端 Vite 4.12s，Rust release 编译 4m 29s）；产物 `src-tauri\target\release\furina-ncm.exe`，10,478,592 B，SHA-256 `6bef1e10a06a5649c63bd8c12e20a46d0793e5eb966b6d57dd7b59918fba0d5b`。
- **安装包**: `scripts/build-installer.ps1 -SkipBuild` exit 0，耗时 25.96s；生成 `installer\out\FurinaNCM-Setup-0.1.0-x64.exe`，43,447,070 B（41.43 MB），SHA-256 `8173dcac518c4bf3ab0e0d8b72c36449970815184b79a7558b3f2f1e87defece`，并生成 `.sha256` 校验文件。
- **安装前数据快照**: 仅结束旧 `furina-ncm.exe`（PID 40132）后，对 `%APPDATA%\FurinaNCM` 共 82 个文件、75,406,041 B 记录路径/大小/SHA-256/修改时间（UTC）；`session.enc` 仅记录元数据（大小 2083 B、mtime `2027-01-01T04:58:32.7489198Z`），不读取内容也不计算内容哈希。
- **静默覆盖安装**: 以 `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /DIR="D:\Program Files\FurinaNCM"` 运行新安装包（使用与仓库产物 SHA-256 完全一致的临时副本），退出码 **0**（5.79s）；安装后 `D:\Program Files\FurinaNCM\furina-ncm.exe` 10,478,592 B、SHA-256 `6bef1e10a06a5649c63bd8c12e20a46d0793e5eb966b6d57dd7b59918fba0d5b`，与 release 产物一致。
- **数据无损结论**: 安装完成后再次快照 82 个文件，逐文件比对路径/大小/SHA-256/修改时间，**DIFF_COUNT=0（零差异）**；`session.enc` 元数据不变，全程未读取其内容。
- **启动验证**: 手动启动 `D:\Program Files\FurinaNCM\furina-ncm.exe` 后单进程存活（PID 50476）、窗口标题 `FurinaNCM`、`Responding=True`。
- **如实说明**: 直接以仓库内安装包路径启动时进程立即返回 exit 1（未写入文件）；改用字节一致（SHA-256 校验相同）的临时副本并携带全部指定参数执行后 exit 0，安装结果与哈希校验通过，临时副本已清理。
- **边界**: 未修改任何源码，未执行 git commit / push，未发布 GitHub。

---

## 2027-01-01 主分支实机 UI 精准修复（Portal 顶层封面飞行 / 纯文字歌词与纯音乐 / 侧栏开关收口）

- **状态**: done（未 git commit / 未 push / 未打安装包）
- **范围边界**: 仅修改 `src/components/LyricPanel.tsx`、`src/components/LyricPanel.module.css`、`src/App.tsx`、`src/App.module.css` 与 `DELIVERY.md`；严格未改动 `src-tauri/**`、`src/stores/**`、`src/lib/**`。
- **改动明细**:
  1. **根治沉浸播放页开合封面被底栏 PlayerBar 压住**（`src/components/LyricPanel.tsx`、`src/components/LyricPanel.module.css`）：在 `entering` / `exiting` 非静谧动效飞行期间改用 `createPortal(..., document.body)` 渲染独立顶层飞行封面 `.flyingCoverPortal`（`position: fixed; z-index: 9999; pointer-events: none`，完全脱离 `.shell` / `.panel` 祖先层叠上下文），同步隐藏原位 `.coverPulse`（`visibility: hidden`）与频谱环画布并在动画结束帧无缝交接，确保打开和关闭两个方向专辑封面全程 100% 浮在底栏 `PlayerBar`（`z-index: 80`）最上层、无截断无压暗。
  2. **四套主题歌词与纯音乐彻底纯文字化 + 居中与杂项清理**（`src/components/LyricPanel.tsx`、`src/components/LyricPanel.module.css`）：
     - 彻底移除 `.instrumentalCard` 的背景色、边框、圆角卡片框、阴影与音符图标，仅保留无框纯文字提示（空态同步移除 `♪` 图标）；
     - 彻底移除全部 4 套主题（白昼剧场 / 星夜独舞 / 浅澜 / 深海）侧栏与沉浸页歌词行及当前活跃行的任何背景框、边框、圆角胶囊、阴影光晕及前后 `♪` 装饰符，仅靠字号、字重、强调色逐字扫光与透明度表现当前播放行；
     - 补齐上下对称 `.lyricSpacer`（`--lyric-center-pad` 动态同步 `Math.ceil(clientHeight / 2)` + `ResizeObserver`）使高亮歌词行恒定上下正中，并同步清理 `.operaSeal` 与 `.vinylWrap`/`.vinylPeek` 残留。
  3. **侧边栏深浅色开关收口至顶栏主题胶囊**（`src/App.tsx`、`src/App.module.css`）：移除侧边栏左下角 `.sidebarFooter` / `.themeCapsule` 双按钮开关及相关 ref/样式，将顶栏右上角 `.arkheChip` 扩展至四套主题通用（`flat` 切换白昼剧场 / 星夜独舞，`ocean` 切换浅澜 / 深海，保留图标、名称、tooltip 与 `aria-pressed`）。
- **验证结果**:
  - `npx tsc --noEmit`：**exit 0**（0 errors）
  - `npm test`（`vitest run`）：**exit 0** — **35 test files passed (35) / 347 tests passed (347)**（耗时 3.02s）
- **本轮改动文件**:
  - `src/components/LyricPanel.tsx`
  - `src/components/LyricPanel.module.css`
  - `src/App.tsx`
  - `src/App.module.css`
  - `DELIVERY.md`

---

## 2027-01-01 后端与状态层：冷启动恢复起播 / 显式 loading / 单曲真实音质（供 gemini-web 对接待办）

- **状态**: done（未 git commit / 未 push / 未打安装包）
- **范围边界**: 仅修改 `src-tauri/**`、`src/lib/**`、`src/stores/**` 与 `DELIVERY.md`；未触碰 `src/components/**`、`src/views/**`、`src/App.tsx`、`src/App.module.css`；未执行任何 git checkout / restore / reset。

### 一、Bug 1：冷启动恢复上次歌曲后点播放长时间不播、切下一首立刻播

- **根因**:
  1. `restore_memory` 只恢复内核状态（`Paused`、保留进度、`mpv_media_active=false`、无 preload），真正把音源交给 mpv 只有各入口手写的 `consume_play_source_at`。全局热键 `TogglePlay`（`commands/settings.rs`）完全没调用取源；IPC / 托盘 / SMTC 三处各自复制判断且以 `is_consumed` 为唯一守卫；暂停且 mpv 无媒体时 `toggle_play_at` 只对空 mpv 执行 `pause(false)`。
  2. 断点续播依赖 mpv `start` 属性 + `pending_resume` 状态机：`tick` 在 `time-pos` 刚可读（可能仍是旧值/文件尚未消费 start）就清 `start=none`；显式 seek 只发一次不重试；6s deadline 从 `open_url_at` 起算，冷启动 DNS/TLS/缓冲超过即清 pending 并解除位置抑制 → 进度跳回 0/数秒；首帧前 END_FILE/失败因 `mpv_seen_pos` 永不为真而卡在 `Playing` 无声无错；过期 preload（`start>0` 分支被 `start_pos_ms==0` 条件丢弃并强制重新解析）与 `song_url_v1` 逐档串行请求（jymaster→hires→lossless→exhigh→standard 再 3 次 legacy，单档 `?` 传输错误还会中断整个降级链）叠加成十几秒等待。
  3. `AppState.consumed` 在 spawn 后立刻写入、`mark_consumed` 顺手清 `resolving`，加载中重复点播放/暂停再播/切音质会重复 spawn，旧任务完成后再次 `open_url_at` 造成回跳重缓冲。
- **修复**:
  - 所有入口（IPC `player_toggle_play`、托盘 toggle、SMTC Play/Toggle、全局热键 TogglePlay）统一走 `ensure_playback_started(app, state, engine)` + 纯判断 `needs_source_start(is_consumed, has_active_media, loading)`（`commands/player.rs`）；同一曲正在解析中不重复 spawn；暂停/seek/切歌/改音质会作废在飞解析（`AppState.play_seq` 世代 token）；`consumed` 只在 `open_url_at` 成功（rc>=0）后写入，失败立即 `fail_stream` 并可重试。
  - `open_url_at` 一律 `start=none`；需要断点续播时由 `tick()` 在本次 load 的 file-loaded/有效 time-pos 后发一次显式绝对 `seek`，落点前把上报位置钉在 target（容差 800ms），落点后取 `max(mpv_pos, target)` 防回跳；早期 END_FILE/EOF/超时统一视为加载失败（`Paused` + `stream_error="音源加载失败，请重试"` + `loading=false`），**不会**自动切下一首；恢复位置在 `duration-1500ms` 以内时归零重播。
  - `start_pos_ms>0` 时允许复用本次进程内的 preload URL（冷启动本就没有 preload，会 fresh 解析）；`song_url_v1` 单档传输层错误只记录并继续降级。

### 二、Bug 2：显式加载态 `loading` 字段契约

- **字段名**: Rust `PlayerSnapshot.loading: bool`（`src-tauri/src/audio/engine.rs`，`#[serde(default)]`）；TS `PlayerSnapshot.loading?: boolean`（`src/lib/models.ts`）；Zustand `usePlayerStore` 状态 `loading: boolean`（初始 `false`）。
- **Rust 侧行为契约**:
  - `loading=true`：`activate_locked`（选曲/播放队列/心动队列/下一首/上一首/自动切歌）、`toggle_play` 从 `Paused→Playing` 且 `!mpv_media_active`（冷启动/恢复后起播）、`open_url_at` loadfile 成功（rc>=0）、异步解析 URL 期间；**已加载后再次 `paused-for-cache`（网络缓存卡顿）也会重新置 true**。
  - `loading=false`：mpv 真正开始出声（本次 load 收到 file-loaded/playback-restart、time-pos 可用、非 `paused-for-cache`、非 idle/EOF）、播放中暂停、`fail_stream`、加载失败/超时、`restore_memory`（恢复态始终 false）、切歌取消（旧曲 loading 被新曲取代）。
  - `loading=true` 期间：`tick_locked` 不推进墙钟，`snapshot_from` 不做时间外推，`position_ms` 恒为真实位置（冷启动=恢复进度；缓存卡顿=最后一次真实位置）；`snapshot_from` 输出 `stream_*` 元数据。
  - `main.rs` 心跳循环把 `snap.loading` 与 `stream_level/stream_br/stream_encode_type/stream_sample_rate/stream_codec` 变化纳入 `state_changed`，状态翻转立即 `emit("furina://player-state")`。
- **前端 store 行为契约（`src/stores/player.ts`）**:
  - `applySnapshot`：`backendLoading = Boolean(snap.loading) && snap.mpv_loaded`（仅 libmpv 后端生效，WebAudio 兜底/演示模式忽略）；`loading = backendLoading`；**`loading=true` 时对外的 `playing` 强制为 `false`**（现有 PlayerBar 的 rAF 只认 `playing`，因此即使尚未接入 loading 图标，进度条也会立刻冻结、不再假前进/回跳）；`positionMs = snap.position_ms`，`hostTimestampMs = 收到时间`；`loading=false` 时 `playing = snap.playing`。
  - 乐观态：Tauri 桌面端点播放且需要起播/恢复时先 `{ loading: true, playing: false }`，**保持 `positionMs` 不变**（冷启动不跳 0）；`selectTrack` / `playQueue` 乐观 `positionMs: 0, loading: true, playing: false` 并清空上一首实际音质；`loading=true` 期间再次点击播放走“取消/暂停”分支（只 invoke 后端，不再乐观置 playing=true）；invoke 失败统一 `loading=false, playing=false, streamError`。
  - `src/lib/lyric.ts` 的 `PlaybackClock` 新增可选 `loading?: boolean`：`loading===true` 时 `interpolatePositionMs` 不做墙钟外推，直接返回 clamp 后的 `positionMs`（store 内部 `setPlaybackRate` 已传入 `loading`）。
- **给 gemini-web 的对接点（PlayerBar）**:
  - 加载动态图标：读取 `usePlayerStore((s) => s.loading)`；加载期间 `playing` 为 `false`，播放/暂停按钮应以 `loading` 优先显示加载态，不要用 `playing` 推断“正在准备播放”。
  - 冻结进度条 rAF：现有实现因 `playing=false` 已冻结；接入后建议在 `paint()` 里传 `loading: s.loading` 给 `interpolatePositionMs` 作为双重保险，并在 `subscribe` 比较条件与 `wakeProgressRef` 判断里加入 `loading`（`loading=true` 时不唤醒 rAF）。
  - 加载期间 `positionMs` 已是后端冻结的真实位置/恢复进度，UI 无需归零或做偏移；切歌加载中 `streamLevel/streamBr/...` 会被清空，不要回退显示上一首。

### 三、Bug 3：单曲真实音质（不再虚标 / 默认最高档 + 单曲自动回落）

- **Rust `Track` 新增字段**（`src-tauri/src/api/models.rs`，均 `#[serde(default)]`，旧 SQLite / 播放记忆 JSON 可兼容反序列化）:
  - `playable_qualities: Vec<String>` — **该单曲**在当前账号下真实可播放的档位（降序，如 `["exhigh","standard"]`；未知/无 privilege 时保守为 `["standard"]`）。
  - `max_playable_quality: Option<String>` — `playable_qualities` 首项。
  - `quality_label: String`（已有字段，语义修正）— 列表展示标签，改为 `quality_label(max_playable_quality)` 的真实值（仅有 standard/exhigh 的歌不再出现“无损 FLAC / Hi-Res / 超清母带”）。
- **TS `Track`**（`src/lib/models.ts`）新增可选字段：`playable_qualities?: string[]`、`max_playable_quality?: string | null`；`quality_label` 保持必填并展示真实最高可播标签。
- **真实播放音质字段**（切歌/加载未完成时清空，绝不用上一首或期望档位充数）:
  - Rust `PlayerSnapshot`: `stream_level: Option<String>`（已有，真实取流返回的 level，如 `"exhigh"`/`"standard"`/`"local"`；`open_url_at` 成功时由 `mark_stream_ready(track_id, level, br, encode_type)` 写入）；`stream_br: u32`（实际 br，bps，本地为 0）；`stream_encode_type: Option<String>`（实际 `type`/`encodeType`，如 `"flac"`/`"mp3"`）；`stream_sample_rate: Option<u32>`（mpv 实测 `audio-params/samplerate`）；`stream_codec: Option<String>`（mpv 实测 `audio-codec-name`）。
  - TS `PlayerSnapshot` / store：`stream_level` → `streamLevel`（已有）、`stream_br` → `streamBr`、`stream_encode_type` → `streamEncodeType`、`stream_sample_rate` → `streamSampleRate`、`stream_codec` → `streamCodec`（初始 `0/null/null/null/null`）。`applySnapshot` 在 `backendLoading && 曲目切换` 时强制清空这五项；`mark_stream_ready`（元数据到达）不清 `loading`，`loading` 只在 mpv 真正出声/暂停/出错时翻转。
  - **全局偏好与实际音质分离**：`usePlayerStore.quality` / Rust `engine.quality()` 是全局偏好（默认 `"jymaster"`，`AppSettings::default`、`src/lib/models.ts` `DEFAULT_SETTINGS.quality`、player store 初始值、`src/lib/settings.ts` 非法值兜底均已改为 `jymaster`）；播放某首只有 320k 的歌只回落该曲 `resolve_request_level(preferred, track)`（实际请求档与 `stream_level`），**不会修改全局偏好**；切到有母带的歌自动恢复请求/显示母带。
- **解析规则**（`api/models.rs` + `api/music.rs`）:
  - `canonical_quality_level` 识别 `jymaster/sky/jyeffect→jymaster`、`hires/hr→hires`、`lossless/sq→lossless`、`exhigh/h/higher→exhigh`、`standard/m/l→standard` 及中文标签；码率兜底 `>=4_000_000 jymaster / >=1_500_000 hires / >=900_000 lossless / >=300_000 exhigh / else standard`（纠正 999_000 误标 Hi-Res、1_999_000 误标母带）。
  - `MembershipTier::{Free,Vip,Svip}`（`from_vip(vip_type, red_vip_level)`：`vip_type<=0→Free`、`red_vip_level>=1→Svip`、否则 `Vip`；上限 `Free→exhigh / Vip→hires / Svip→jymaster`）；全局账号档位由 `ApiClient::set_profile` / `clear_session` 同步（`set_account_membership` / `account_membership`）。
  - `playable_qualities_for(privilege, song_fee, tier)` 逐曲取 `maxBrLevel` / `playMaxBrLevel` / `plLevel` / `maxbr`/`playMaxbr`/`pl`/`dl`/`fl` 与 `h/m/l/sq/hr` 证据，`play_cap = min(曲目最高, 账号 playMax, plLevel, 会员上限)`；`st<0` 或免费账号遇 `fee∈{1,4}` 且 `pl==0` 且无 play 证据时保守回落到 `["standard"]`；`dl/fl` 只作存在证据不作播放上限。
  - `resolve_request_level(preferred, track)`：在 `playable_qualities` 中选“质量 ≤ 偏好”的最高档（偏好本身偏低时尊重偏好，如偏好 `standard` 时母带曲也只请求 `standard`）；列表为空（老数据/无 privilege）回落 `canonical(preferred)`。`song_url_v1` 从该档开始逐档降级，`parse_url_item` 以服务端返回的 `level`/`br`/`type|encodeType` 为准（服务端静默降档时如实报告低档）；`song_url_v1_for_track` 为便捷入口。
  - 云盘：`api/cloud.rs` 未调用 `map_track`，`CloudTrack` 仍按自有文件原档码率/`quality_label_for_bitrate` 计算，不被官方音质字段覆盖（未改动云盘逻辑）。
- **给 gemini-web 的对接点（PlayerBar 音质弹窗与列表徽标）**:
  - 列表/当前曲徽标：用 `currentTrack.quality_label`（真实最高可播标签）或 `currentTrack.max_playable_quality` 映射 `QUALITY_LABEL`（`standard/exhigh/lossless/hires/jymaster`）。
  - 音质弹窗可选项：按 `currentTrack.playable_qualities` 逐项渲染并置灰/隐藏不可播档位（为空时回退 `QUALITY_CYCLE`）；选中项高亮用全局偏好 `quality`，同时可标注“当前实际 `streamLevel`”；不要用 `state.quality` 当实际播放音质。
  - 实际播放音质（Hi-Res/母带徽标、弹窗“正在播放”）：读取 `streamLevel / streamBr / streamEncodeType / streamSampleRate / streamCodec`；`loading===true` 或切歌瞬间这些字段为 `null/0`，此时显示加载中而不是上一首音质。

### 四、验证结果

- `cargo test`（`src-tauri/`）：**307 passed / 0 failed / 3 ignored**（新增 engine 状态机测试：`cold_start_restored_then_toggle_play_holds_position_until_audio_starts`、`track_switch_enters_loading_and_freezes_until_audio_started`、`paused_for_cache_reenters_loading_and_freezes`、`pause_error_and_restore_clear_loading`、`stream_quality_snapshot_reflects_provider_result_and_clears_on_track_switch`、`per_track_request_level_falls_back_without_polluting_global_preference`；`api::music` 37 项含会员分级/虚标/降级/解析；`player.rs::needs_source_start_matrix`）。运行后已确认无遗留 `test-tmp`。
- `npx tsc --noEmit`：**exit 0**。
- `npm test`（`vitest run`）：**36 files / 362 tests passed**（含新增 `src/stores/player.loading.test.ts` 与 `player.test.ts` 的 loading 冻结、真实音质与偏好分离、连续跨档切歌 `playable_qualities` 互不串扰用例，`lyric.test.ts` 的 loading 不外推用例）。
- **遗留说明**: 未在真实 Windows 桌面 + 在线音源上做人工长听验证（本轮仅单测/状态机与静态校验）；`ACCOUNT_TIER` 为进程级全局原子量，运行时单账号无影响；旧库中缺 `playable_qualities` 的历史 Track 反序列化后为空，播放时回落到全局偏好并由服务端实际返回决定 `stream_level`；`AppSettings` 中已保存的旧用户偏好值（如显式保存过 `hires`）不会被强制覆盖，仅默认值与非法值兜底改为 `jymaster`。
- **本轮改动文件**:
  - `src-tauri/src/audio/engine.rs`
  - `src-tauri/src/commands/player.rs`
  - `src-tauri/src/commands/settings.rs`
  - `src-tauri/src/main.rs`
  - `src-tauri/src/state.rs`
  - `src-tauri/src/system/tray.rs`
  - `src-tauri/src/api/models.rs`
  - `src-tauri/src/api/music.rs`
  - `src-tauri/src/api/auth.rs`
  - `src-tauri/src/api/client.rs`
  - `src-tauri/src/storage/settings.rs`（仅测试期望随默认音质更新）
  - `src-tauri/src/audio/queue.rs`、`src-tauri/src/commands/downloads.rs`、`src-tauri/src/storage/db.rs`、`src-tauri/src/commands/library.rs`（仅补齐新字段字面量）
  - `src/lib/models.ts`
  - `src/lib/lyric.ts`、`src/lib/lyric.test.ts`
  - `src/lib/settings.ts`、`src/lib/settings.test.ts`
  - `src/stores/player.ts`、`src/stores/player.test.ts`、`src/stores/player.loading.test.ts`（新增）
  - `src/stores/settings.test.ts`
  - `DELIVERY.md`

---

## 2027-01-01 主分支最终前端接线（队列居中 / 沙龙纯图标 / loading 加载态与进度冻结 / 单曲与正在播放真实音质）

- **状态**: done（未 git commit / 未 push / 未打安装包）
- **范围边界**: 仅修改 `src/components/PlayerBar.tsx`、`src/components/PlayerBar.module.css`、`src/components/LyricPanel.tsx` 与 `DELIVERY.md`；未改动或回滚 `src-tauri/**`、`src/stores/**`、`src/lib/**`、`src/App.*`、`CommentsDrawer.*`、`Cloud.*` 以及 `LyricPanel` 纯文字歌词与 `flyingCoverPortal`。
- **改动明细**:
  1. **恢复播放队列打开自动居中定位**（`src/components/PlayerBar.tsx`、`PlayerBar.module.css`）：恢复 `queueListRef` / `.queueList { position: relative }`、按唯一 `activeQueueIndex` 绑定活跃行 ref、`centerQueueActiveRow`（`offsetTop` 居中计算）及 `useLayoutEffect` + 双帧 `requestAnimationFrame`，打开队列/切歌/切播放模式/队列变化与点击定位按钮均自动居中定位到当前播放曲目。
  2. **恢复底栏沙龙成员切换按钮纯图标化**（`src/components/PlayerBar.tsx`、`PlayerBar.module.css`）：移除成员名字文字，改用 `28×28` 圆形按钮呈现 `22×22` 成员头像（`.salonSwitchIcon`），保留 `title`、`aria-label` 与悬停金边光环动效，并移除窄屏隐藏规则。
  3. **接入 `loading` 歌曲加载态与进度条 rAF 严格冻结**（`src/components/PlayerBar.tsx`、`PlayerBar.module.css`）：
     - 订阅 `usePlayerStore((s) => s.loading)`，当 `loading === true` 时主播控按钮显示旋转加载环 `IconLoading`（`data-loading="true"`、`aria-busy`、`aria-label="正在加载音源，点击取消"`，且隐藏 `BeatRipple`），适配四套主题并在 `data-motion="calm"` 降级为温和呼吸脉冲、`prefers-reduced-motion: reduce` 静止。
     - 进度条 `paint()` 向 `interpolatePositionMs` 传入 `loading: s.loading`，且在 `paint()` 返回值、`wakeProgressRef`、初始唤醒、`usePlayerStore.subscribe` 与 `visibilitychange` 全路径门控 `!loading`，确保加载期间进度条 rAF 严格冻结不前进不回跳。
  4. **接入单曲真实可播音质与正在播放真实音质**（`src/components/PlayerBar.tsx`、`PlayerBar.module.css`、`src/components/LyricPanel.tsx`）：
     - 音质选择弹窗仅按 `currentTrack.playable_qualities` 列出当前曲目在当前账号下真实可播的档位（缺失时回退 `QUALITY_ORDER`），顶部概要条清晰区分「全局偏好」与本曲上限自动回落提示，各选项分别用「播放中」/「偏好」徽标区分当前实际档位与全局偏好。
     - 底栏左侧小标（`.miniQuality`）、底栏右侧双行音质徽标（`.qualityBadge`）及沉浸播放页 `LyricPanel` 音质徽标均展示 `streamLevel / streamBr / streamSampleRate / streamEncodeType` 真实正在播放音质（如 `FLAC 96kHz` / `MP3 320kbps` / `本地离线`）；`loading === true` 时显示「加载中」，绝不沿用上一首旧音质。
- **验证结果**:
  - `npx tsc --noEmit`：**exit 0**（0 errors）
  - `npm test`（`vitest run`）：**exit 0** — **36 test files passed (36) / 362 tests passed (362)**（耗时 2.49s）
- **本轮改动文件**:
  - `src/components/PlayerBar.tsx`
  - `src/components/PlayerBar.module.css`
  - `src/components/LyricPanel.tsx`
  - `DELIVERY.md`

---

## 2027-01-01 终版打包与无损覆盖安装

- **状态**: done（未修改任何源码、未 commit / push、未发布 GitHub）
- **分支**: `main`
- **边界确认**: 未执行 `git checkout` / `git restore` / `git reset`；未读取 `session.enc` 内容；仅按流程更新本 `DELIVERY.md`，其余既有工作区改动保持原样。

### 质量门复核

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| TypeScript 类型检查 | `pnpm exec tsc --noEmit` | **exit 0，0 errors** |
| 前端测试 | `pnpm test` | **exit 0，36 test files / 362 tests passed** |
| Rust 单元测试 | `src-tauri` 下 `cargo test`（`TEMP` / `TMP` 指向 `src-tauri\target\test-tmp`） | **exit 0，307 passed / 0 failed / 3 ignored**；测试后 `test-tmp` 内无残留并已删除该目录 |

### Release 构建与安装包

- `pnpm tauri build --no-bundle`：**exit 0**，生成 `src-tauri\target\release\furina-ncm.exe`（`10,501,120` bytes，版本 `0.1.0`）。Cargo 仅报告 1 条 `src/api/music.rs` 未使用 import 警告；未为消除警告修改源码。
- `scripts\build-installer.ps1 -SkipBuild`：通过 `powershell.exe -NoProfile -ExecutionPolicy Bypass -File` 调起成功（当前会话 ExecutionPolicy 拦截直接执行），生成 `installer\out\FurinaNCM-Setup-0.1.0-x64.exe`（`43,453,441` bytes）。
- 安装包 SHA-256：`b7b620c462ddf7026abd6f301cbafc3a0a86edbcfeda19ac898534ef1cb2fcf9`（与 `.sha256` 文件一致）。
- Release 可执行文件 SHA-256：`d4a8c92cb7e72479d490ed577b2763c95c6a8ef7387998c5e8dfb1d6ea4d536a`。

### 安装前 APPDATA 元数据快照

- 仅结束旧 `furina-ncm.exe` 进程：停止前 1 个（PID `50476`，`D:\Program Files\FurinaNCM\furina-ncm.exe`），停止后 0 个。
- 快照时间（UTC）：`2027-01-01T07:03:12.8758924Z`；根目录：`C:\Users\34982\AppData\Roaming\FurinaNCM`。
- 快照规模：**76 个文件 + 1 个目录（`covers`）= 77 项**；记录路径、大小、SHA-256、UTC 修改时间（含 ticks）。`session.enc`（`2,083` bytes，mtime `2027-01-01T06:11:00.7279651Z`）仅记录路径/大小/修改时间，**SHA-256 标记为未计算，未读取其内容**；其余 75 个文件均计算 SHA-256。

### 静默覆盖安装

- 复制安装包到无空格临时路径：`C:\Users\34982\AppData\Local\Temp\FurinaNCM-final-install-20270101\FurinaNCM-Setup-0.1.0-x64.exe`。
- 复制校验：源文件与副本均为 `43,453,441` bytes，SHA-256 均为 `b7b620c462ddf7026abd6f301cbafc3a0a86edbcfeda19ac898534ef1cb2fcf9`，`fc.exe /b` 字节比对 exit 0。
- 安装参数：`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /DIR="D:\Program Files\FurinaNCM"`。
- 安装器退出码：**0**；临时安装包副本已清理并确认不存在。
- 安装后校验：`D:\Program Files\FurinaNCM\furina-ncm.exe` 大小 `10,501,120` bytes、版本 `0.1.0`，SHA-256 `d4a8c92cb7e72479d490ed577b2763c95c6a8ef7387998c5e8dfb1d6ea4d536a`，与 release 产物**一致**。

### 安装后 APPDATA 零差异确认

- 快照时间（UTC）：`2027-01-01T07:03:57.5895786Z`（启动新版应用之前）。
- 规模仍为 **76 个文件 + 1 个目录（77 项）**。
- 逐项比对路径、类型、大小、SHA-256、SHA-256 备注、修改时间字符串与 UTC ticks：**0 项差异（0 missing / 0 changed）**。
- 安装后、启动前 `furina-ncm` 进程数为 0。

### 新版启动验证

- 启动 `D:\Program Files\FurinaNCM\furina-ncm.exe`；复核时进程数 **1**（PID `41620`），路径为新安装目录，窗口标题 **`FurinaNCM`**，`Responding=True`。
- 全程未修改源码、未读取 `session.enc` 内容、未执行 commit / push / GitHub 发布。

---

## 2027-01-01 歌单/「我喜欢的音乐」下行同步、1000 首截断与红心缓存修复

- **状态**: done（未 git commit / push，未打安装包）
- **范围边界**: 仅修改 `src-tauri/src/api/models.rs`、`src-tauri/src/api/music.rs`、`src-tauri/src/storage/db.rs`、`src-tauri/src/commands/library.rs`、`src/stores/library.ts`、新增 `src/stores/library.sync.test.ts` 与 `DELIVERY.md`；未触碰 `src/components/**`、`src/views/Cloud.*`、`src/App.*`，未执行 `git checkout/restore/reset`。

### 根因确认（按主人最终澄清）

1. **5 首红心其实已成功写入网易云官方服务端**（官方客户端为 1005 首、顶部正是 nightfall / Lost Aria / ソラの議事録 / Infinity Heaven / 曇り空の向こうは晴れている）；FurinaNCM 仍显示旧的 1000 首，是**下行读取 + 本地缓存**问题，不是上行丢收藏。
2. **1000 首截断/陈旧缓存的来源**：
   - `library_playlist_detail`（`commands/library.rs`）在 `force=false` 时只要 SQLite 有 `playlist_tracks` 命中就直接返回，没有任何 TTL / 完整性校验；前端 `loadPlaylist` 又永远传 `force:false`，且从不后台强刷。于是旧的 1000 首快照被永久锁死，云端后续新增的 5 首永远看不到。
   - 旧 `playlist_detail` 在 `trackIds` 缺失/为空时会回退到服务端截断的 `playlist.tracks`，没有任何防护；同时 `tracks` 详情缺失时缓存映射与歌单 `track_count` 可能不一致。
   - `cached_playlist_detail` 只比较 `tracks.len()` 与缓存映射自身 `ids.len()`，不比较歌单真实 `track_count`；旧的截断快照始终被判定为“完整命中”。
   - `save_playlists(&[detail.playlist])` 会把该歌单 `sort_order` 重置为 0；歌单元数据、曲目载荷、映射关系分三个事务写入，失败被 `let _ =` 吞掉，可能留下半更新。
3. **红心链路**：
   - 旧 `like_track` 走 `/weapi/radio/like`（私人 FM 通道），只做宽松 `ensure_ok`——响应缺少整数 `code` 时被默认当 200，且不校验 `data=false`，可能把服务端未确认的写入当成功；
   - `toggle_like` 成功后只更新 `tracks.payload.liked` 和播放器镜像，**不更新**「我喜欢的音乐」在 SQLite 的 `playlist_tracks` 成员关系、顺序与 `playlists.track_count`，也不触发前端红心歌单刷新。

### 修复内容

**Rust 下行（`api/music.rs`、`api/models.rs`）**
- `Playlist` 新增 `update_time`（映射 `playlist.updateTime`）；`PlaylistDetail` 新增 `from_cache: bool`（前端据此判断是否需要后台强刷）。
- `extract_playlist_track_ids` 严格以完整有序的 `playlist.trackIds` 为准；无 `trackIds` 且内联 `tracks` 少于 `trackCount` 时直接报错，不再把截断的 `tracks` 当全量。
- `/weapi/v3/song/detail` 每批 **500** 个 ID（`SONG_DETAIL_BATCH_SIZE`，≤500），串行读完所有批次；每批按请求 ID 顺序严格重组，`songs`/`privileges` 优先按 `privilege.id` 配对、否则按位置配对，保证单曲真实音质档位跟着正确曲目。
- `playlist_detail` 最终把 `playlist.track_count` 设为完整 `trackIds.len()`（如 1005），绝不保留服务端截断的 1000。
- 抽出 `playlist_detail_with` / `like_track_with` 传输泛型，便于离线单测。

**Rust 缓存与红心（`storage/db.rs`、`commands/library.rs`）**
- 新增 `Db::save_playlist_snapshot`：单个 SQLite 事务内 upsert 歌单（保留原 `sort_order`）、upsert 曲目载荷、`DELETE playlist_tracks` 后按最新 `trackIds` 顺序重写 `sort_order`；比较歌单元数据（含 `update_time`）与完整 ID 顺序，只有变化才写并返回 `true`。
- `cached_playlist_detail` 在 `ids.len() < playlist.track_count` 时视为不完整缓存（返回 `None` 走云端）；缓存命中统一标记 `from_cache=true`。
- `library_playlist_detail`：`force=false` 时缓存仅作为**秒开占位**返回；`force=true` 时强制拉取云端并用 `save_playlist_snapshot` 原子更新缓存，网络失败回退旧缓存；未登录/无缓存报真实错误。
- `like_track` 改走现代网页红心接口 `/weapi/song/like`，参数按网页端发送（`trackId`/`like` 字符串、`time:"3"`，CSRF 由 `post_weapi` 同时注入 body 与 query）；`validate_like_response` **严格要求响应包含整数 `code == 200`**，缺 `code`、`code` 非整数、非 200（301/250/-460/405/502 等）或 `data === false` 全部返回真实错误；仅当 `/weapi/song/like` 返回 `code=404`（接口缺失）时才 fallback 到 `/weapi/radio/like`，并严格校验 + 双错误合并上报。
- `toggle_like` 仅在 `like_track` 成功后写库：`set_track_liked` + `sync_liked_playlist_toggle`（喜欢时把曲目前插到位置 0，取消时移除，同步刷新 `playlist_tracks` 与 `playlists.track_count`；空缓存不伪造单曲快照）；失败时命令直接返回 Err，不写库、不改播放器镜像。

**前端（`src/stores/library.ts`）**
- `loadPlaylist(id, force?)` 改为 **stale-while-revalidate**：先取 `force:false` 的 SQLite 占位立即渲染；若返回 `from_cache === true` 且已登录，再自动调用 `force:true` 后台拉取云端 1005+ 首并覆盖。`force:true` 直接走云端。新增 `refreshPlaylist(id?)` 供后续 UI 刷新入口调用。
- 云端权威详情（`from_cache === false`）不再合并旧 `likedTracks` extras，完全以云端顺序/数量/成员为准；同时把详情中的红心曲目并入 `likedIds` 并同步播放器镜像，修复 `likelist` 滞后时「我喜欢」视图过滤掉新红心的问题。缓存占位仍保留 extras 合并，避免旧详情吞掉刚确认的红心。
- `toggleLike` 失败回滚除 `likedIds`、`likedTracks`、红心歌单、`track_count`、播放器镜像外，还恢复该曲目在 `likedTracks`/`playlistTracks` 中的原始位置；成功保持前插最新红心并同步计数。

### 新增测试

- Rust `api::music::tests`：
  - `extract_playlist_track_ids_keeps_all_1005_and_ignores_truncated_tracks`
  - `playlist_detail_fetches_1005_tracks_in_batches_and_preserves_track_ids_order`（3 批 500/500/5、逆序响应仍还原严格 `trackIds` 顺序、`track_count=1005`、`privileges` 跟随正确曲目）
  - `parse_song_detail_batch_keeps_requested_order_and_pairs_privileges`
  - `like_uses_web_song_like_string_params_and_strict_code_200`
  - `like_rejects_non_200_missing_code_and_data_false_without_fake_success`
  - `like_falls_back_to_radio_like_only_when_song_like_is_missing_and_reports_both_failures`
- Rust `storage::db::tests`：
  - `playlist_snapshot_rewrites_all_1005_in_order_and_reports_changes`（旧 1000 快照 → 新 1005 顺序写入、幂等、仅换序也判定变化）
  - `liked_playlist_toggle_prepends_new_heart_and_removes_unlike`
- Vitest `src/stores/library.sync.test.ts`（6 项）：1000 首缓存占位 → 自动 `force:true` 覆盖为 1005 首严格顺序；直接强制刷新；后台刷新失败保留占位；点赞失败回滚 likedIds/likedTracks/红心歌单/计数/播放器；取消喜欢失败按原位置回滚；确认成功后新红心前插并同步计数。

### 验证结果

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| Rust 全量单测 | `src-tauri` 下 `cargo test` | **exit 0：315 passed / 0 failed / 3 ignored** |
| TypeScript 类型检查 | `npx tsc --noEmit` | **exit 0** |
| 前端全量测试 | `npm test`（Vitest） | **exit 0：37 test files / 368 tests passed** |
| 临时目录 | 检查仓库内 `test-tmp` | 无残留（不存在该目录） |

- 未在真实登录账号 + 网易云在线接口上做人工端到端复核（本轮仅离线单测/类型检查；红心接口 payload 依据网页端实现与社区实测证据调整）。

## 打包与无损覆盖安装（Release 0.1.0）

- **Date**: 2027-01-01
- **Status: done**
- **边界**: 未修改任何源码；未执行 `git checkout/restore/reset`、`git commit/push`；未发布 GitHub；未读取 `session.enc` 内容（仅目录元数据快照）。工作区原有的源码改动保持原样。

### 1. 质量门复核

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| TypeScript 类型检查 | `pnpm exec tsc --noEmit` | **exit 0，0 error** |
| 前端单元测试 | `pnpm test`（Vitest） | **exit 0：37 test files / 368 passed / 0 failed** |
| Rust 全量单测 | `src-tauri` 下 `cargo test` | **exit 0：315 passed / 0 failed / 3 ignored** |
| 临时目录清理 | `src-tauri\target\test-tmp` | 测试后不存在，无需删除，复核仍不存在 |

### 2. Release 构建与安装包

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| Release 构建 | `pnpm tauri build --no-bundle` | **exit 0**（`Finished release profile in 3m 38s`）；产物 `src-tauri\target\release\furina-ncm.exe`，**10,513,920 字节**，LastWriteTime `2027-01-01 15:32:44`；编译期有 1 条既有 `unused_imports` warning（`src-tauri/src/api/music.rs:12`），未改源码 |
| 安装包构建 | `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\build-installer.ps1 -SkipBuild` | **exit 0**（`Successful compile`）；产物 `installer\out\FurinaNCM-Setup-0.1.0-x64.exe`，**43,460,134 字节**，LastWriteTime `2027-01-01 15:33:24`（直接调用 `.ps1` 被执行策略拦截，改用 `-ExecutionPolicy Bypass` 子进程完成） |

- Release 产物 SHA-256：`ad76b13251204ee09296a5d81c2b8a0fde2ff57f77df9f77db77bd485365424f`
- 安装包 SHA-256：`64a6bdfc95fa24f0b9bc48a204afc909dc7f6cfe94311f213a92db33375d3007`（与 `installer\out\FurinaNCM-Setup-0.1.0-x64.exe.sha256` 一致）

### 3. 安装前进程与 APPDATA 只读元数据快照

- 仅结束旧 `furina-ncm.exe` 进程：PID `41620`（路径 `D:\Program Files\FurinaNCM\furina-ncm.exe`）；结束后同名进程计数 `0`。
- 对 `%APPDATA%\FurinaNCM` 做递归**只读元数据**快照（相对路径、是否目录、长度、CreationTimeUtc、LastWriteTimeUtc、Attributes），共 **78 条**（`covers\` 目录 + 73 个封面文件 + `.lru.json` + `flutter_store.json.tmp` + `furina.db` + `furina.db-shm` + `furina.db-wal` + `session.enc`）。
- `session.enc` 仅记录名称/长度 2103 字节/时间戳，**未打开、未读取、未哈希其内容**；其余文件同样未读取内容。
- 快照落盘于 `%TEMP%\furina-install-audit\appdata-pre.json`（位于 APPDATA 之外，不污染被观测目录）。

### 4. 临时副本校验与静默覆盖安装

- 复制目标：`C:\Users\34982\AppData\Local\Temp\furina-install-audit\FurinaNCM-Setup-0.1.0-x64.exe`（无空格路径，43,460,134 字节）。
- 复制后 SHA-256 与源文件及 `.sha256` 清单三方一致（`64a6bdfc…3007`）。
- 安装参数：`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /DIR="D:\Program Files\FurinaNCM"`。
- **安装器退出码 0**，耗时约 6.2 秒；安装目录 `furina-ncm.exe` 为 10,513,920 字节 / LastWriteTime `2027-01-01 15:32:44`。
- 安装目录 `furina-ncm.exe` SHA-256：`ad76b13251204ee09296a5d81c2b8a0fde2ff57f77df9f77db77bd485365424f`，与 Release 产物**一致**。
- 临时安装包副本已删除并复核不存在；快照 JSON 保留在 `%TEMP%\furina-install-audit\` 供审计。

### 5. APPDATA 零差异与启动验证

- 安装完成后（启动新版之前）重新采集同样的 78 条元数据并逐字段比对：**diff count = 0**（无新增、无删除、长度/时间戳/属性均无变化）。
- 启动 `D:\Program Files\FurinaNCM\furina-ncm.exe`：PID `41144`；同名进程数 **1**；`MainWindowTitle = FurinaNCM`；`Responding = True`；主窗口句柄 `13567882`；启动时间 `2027-01-01 15:34:21`。
- 说明：安装包内嵌的 `DELIVERY.md` 是打包时刻的版本，其后的安装记录只追加在仓库本文件中。

---

## 2027-01-01 移除沉浸播放页右上角评论入口（仅保留底栏评论入口）

- **状态**: done（未 git commit / 未 push / 未打安装包）
- **改动**: 仅修改 `src/components/LyricPanel.tsx`（移除沉浸页右上角「评论」按钮、无用的 `IconComment` 组件及 `useCommentsStore` 导入/订阅，`LyricPanel.module.css` 确认无评论专用残留样式）；未触碰纯文字歌词、`flyingCoverPortal`、`PlayerBar` 及其他源码。
- **验证**: `npx tsc --noEmit` → **exit 0**；`npm test` → **37 test files / 368 tests passed**。

---

## 2027-01-01 控件开合动画全面完善（Batch 1 → 2 → 3 全量落地）

- **状态**: done（未 git commit / 未 push / 未打安装包）
- **依据方案**: `docs/motion-polish-plan.md`
- **红线核查**: 未触碰 `src-tauri/**`；未执行 `git checkout/restore/reset/commit/push`；全仓 `src/**` 实时 `backdrop-filter` 声明数为 **0**；10 项既有成果零回滚（`sidebarFooter=0`、`themeCapsule=0`、`operaSeal=0`、`vinylPeek=0`、`LyricPanel` 无评论按钮、`flyingCoverPortal` 与 `lyricSpacer` 纯文字歌词、`centerQueueActiveRow`、`salonSwitchIcon`、`IconLoading`、`playable_qualities` 均已逐项核实完好）。
- **Batch 1 — 底座共性升级**:
  - `src/styles/tokens.css` & `src/styles/base.css`：新增浅/深双主题遮罩 `--bg-scrim`（浅 `0.24` / 深 `0.52`）及语义退场时长 `--dur-drawer`、`--dur-exit-pop`、`--dur-exit-drop`、`--dur-exit-modal`、`--dur-exit-drawer`，同步适配 `calm / ripple / vivid` 三档与 `prefers-reduced-motion: reduce`。
  - `src/lib/motion.ts` & `src/lib/motion.test.ts`：校准 `MOTION_DURATIONS`（`popoverExitMs: 150`、`modalExitMs: 165`、`drawerExitMs: 190`、`dropdownExitMs: 135`、`inlineExitMs: 155`，均含 `+25ms` 安全缓冲防截断）并更新单测。
  - `src/hooks/useAnimatedPresence.ts`：升级进场为双 rAF 消除 WebView2 首帧跳闪；新增 `onExitTransitionEnd` 精准卸载、`useInert`（`closing` 态禁用指针+键盘误触）与 `useLazyEntrance`（修复 `Suspense` 懒加载首开吞动画）。
  - `src/components/AnchoredPopoverPortal.tsx` & `src/components/SignalPathPopover.{tsx,module.css}`：增加未测量首帧 `visibility: hidden` 防跳位、动态计算 `--popover-origin-x/y` 锚点缩放、`closing` 态自动置 `inert`、`onTransitionEnd` 透传，并将 `SignalPathPopover` 合并复用 `AnchoredPopoverPortal`。
- **Batch 2 — 抽屉、全模态弹窗、沉浸页与主题切换**:
  - `src/components/PlayerBar.{tsx,module.css}` & `src/App.{tsx,module.css}` & `src/views/Search.{tsx,module.css}`：全部浮层接入 `onExitTransitionEnd` 与动态 `transform-origin`；`PlayerBar` 5 浮层统一改为 `::after` 1px 香槟金叠层细边防缩放毛刺并补齐 `calm` 档 120ms 齐步过渡；搜索联想改外部 `pointerdown` 立即收起。
  - `src/components/CommentsDrawer.{tsx,module.css}`：切换 `drawerExitMs (165/190ms)`、改 `document.body` Portal + `--bg-scrim` + `useInert` + `::after` 细边，并为楼层回复 `FloorSection` 补齐平滑展开/收起过渡。
  - 全部模态弹窗（`LoginModal`、`AudioDiagnosticsModal`、`OfflineDuplicatesModal`、`OfflineTagEditModal`、`PlaylistBackupModal`、`Cloud` 匹配/删除弹窗 + `Downloads`/`Playlist`/`Settings` 调用端）：统一迁移至 `document.body` Portal、`--bg-scrim`、`useInert`、`onExitTransitionEnd`、`::after` 金边及 `useLazyEntrance` 首开动画修复；`LoginModal` 遮罩统一改用 `onMouseDown`。
  - `src/components/LyricPanel.tsx`：飞行期改只隐藏 `.coverFrame` 解耦 `.miniHatPin` 小帽子，消除扁平主题封面落地瞬闪；`src/components/OceanBackdrop.{tsx,module.css}`：补齐 `calm` 档直接切换拦截并将水线过渡由 `top` 迁至纯 GPU `transform: translate3d`；`src/components/ArkheCurtain.tsx`：微调 `vivid` 档梯度。
- **Batch 3 — 视图内轻展开过渡**:
  - 新增公共组件 `src/components/InlineCollapse.{tsx,module.css}`（`grid-template-rows: 0fr→1fr` + `opacity` + `translate3d`，含 `useInert` 与三档降级）。
  - 接入 `EqEditor`（APO 粘贴面板与导入提示）、`DailyRec`（心动说明栏 / 批量下载条 / 状态条）、`Playlist`（批量下载条 / 下载反馈条）、`History`（本机清空内联确认条与状态提示色过渡）、`Settings`（频谱调参展开区）。
- **验证结果**:
  - `npx tsc --noEmit`：**exit 0**（0 errors）
  - `npm test`（`vitest run`）：**exit 0** — **37 test files passed (37) / 368 tests passed (368)**（含 `motion.test.ts` 15 tests 全绿）

---

## 打包与无损覆盖安装（Release 0.1.0，2027-01-01 16:00–16:06）

- **Date**: 2027-01-01
- **Status: done**
- **边界**: 未修改任何源码；未执行 `git checkout/restore/reset`、`git commit/push`；未发布 GitHub；未读取 `session.enc` 内容（仅文件名/大小/时间戳元数据）。工作区原有未提交改动（`DELIVERY.md`）保持原样，仅在其尾部追加本记录。

### 1. 质量门复核

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| TypeScript 类型检查 | `pnpm exec tsc --noEmit` | **exit 0，0 error** |
| 前端单元测试 | `pnpm test`（Vitest） | **exit 0：37 test files / 368 passed / 0 failed**（3.53s） |
| Rust 全量单测 | `src-tauri` 下 `cargo test` | **exit 0：315 passed / 0 failed / 3 ignored**（5.16s） |
| 临时目录清理 | `src-tauri\target\test-tmp` | 测试后本就不存在，已复核仍为 `GONE` |

### 2. Release 构建与安装包

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| Release 构建 | `pnpm tauri build --no-bundle` | **exit 0**（`Finished release profile … in 4m 14s`）；产物 `src-tauri\target\release\furina-ncm.exe`，**10,518,016 字节**，LastWriteTime `2027-01-01 16:05:15`；编译期仅 1 条既有 `unused_imports` warning（`src\api\music.rs:12`：`highest_playable_level`、`set_account_membership`），未改源码 |
| 安装包构建 | `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-installer.ps1 -SkipBuild` | **exit 0**（`Successful compile (30.954 sec)`）；产物 `installer\out\FurinaNCM-Setup-0.1.0-x64.exe`，**43,474,555 字节（41.46 MB）**，LastWriteTime `2027-01-01 16:05:51` |

- Release 产物 SHA-256：`3af30f6bc156b236448caff3b1b2e00a3f74728eea1aa8f180634bf06b7d8f2a`
- 安装包 SHA-256：`e7c118a99d40ed2c3d51654a4caff68c69301df0f2e7478d7749d7260af05a6a`（与 `installer\out\FurinaNCM-Setup-0.1.0-x64.exe.sha256` 一致）

### 3. 安装前进程与 APPDATA 只读元数据快照

- 仅结束旧 `furina-ncm.exe`：PID `41144`（路径 `D:\Program Files\FurinaNCM\furina-ncm.exe`，标题 `FurinaNCM`）；结束后同名进程计数 `0`。未触碰其他任何进程。
- 对 `%APPDATA%\FurinaNCM`（`C:\Users\34982\AppData\Roaming\FurinaNCM`）做递归**只读元数据**快照（相对路径、类型、长度、CreationTimeUtc、LastWriteTimeUtc、Attributes），共 **78 条**（`covers\` 目录 + 73 个封面文件 + `.lru.json` + `flutter_store.json.tmp` + `furina.db` + `furina.db-shm` + `furina.db-wal` + `session.enc`）。
- `session.enc` 仅记录：名称、长度 `2103` 字节、mtime `2027-01-01T07:34:22.4033764Z`、ctime `2027-01-01T07:34:22.4023783Z`；**未打开、未读取、未哈希其内容**。其余文件同样未读取内容。
- 快照落盘于 `%TEMP%\furina-install-audit\appdata-pre.json`（位于 APPDATA 之外，不污染被观测目录）。

### 4. 临时副本校验与静默覆盖安装

- 复制目标：`C:\Users\34982\AppData\Local\Temp\furina-install-audit\FurinaNCM-Setup-0.1.0-x64.exe`（**无空格路径**，43,474,555 字节）。
- 复制后 SHA-256 与源文件及 `.sha256` 清单三方一致（`e7c118a9…5a6a`）。
- 安装参数：`/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /DIR="D:\Program Files\FurinaNCM"`。
- **安装器退出码 0**，耗时 7.82 秒；无残留 setup 进程；安装目录含 `furina-ncm.exe`(10,518,016)、`libmpv-2.dll`、`README.md`、`DELIVERY.md`、`unins000.exe/.dat`。
- 安装目录 `furina-ncm.exe` SHA-256：`3af30f6bc156b236448caff3b1b2e00a3f74728eea1aa8f180634bf06b7d8f2a`，与 Release 产物**完全一致**（字节数同为 10,518,016）。
- 临时安装包副本已删除并复核 `STILL_EXISTS = False`；两份快照 JSON 保留在 `%TEMP%\furina-install-audit\` 供审计。

### 5. APPDATA 零差异与启动验证

- 安装完成后（启动新版之前）重新采集同样的 78 条元数据并逐字段比对：**PRE_COUNT = 78 / POST_COUNT = 78 / DIFF_COUNT = 0**（无新增、无删除，`length`/`ctimeUtc`/`mtimeUtc`/`attrs` 全等）；`session.enc` 前后元数据完全一致。
- 启动 `D:\Program Files\FurinaNCM\furina-ncm.exe`：PID `50232`；同名进程数 **1**（持续 5 秒后复核仍为 1，单实例守卫生效）；`MainWindowTitle = FurinaNCM`；`Responding = True`；主窗口句柄 `17956966`；工作集 51.6 MB；启动时间 `2027-01-01 16:06:19`。
- 说明：安装包内嵌的 `DELIVERY.md` 是打包时刻（15:58:20）的版本，本记录只追加在仓库本文件中。

---

## 2027-01-01 外科手术动效补齐：沉浸播放页开合时右侧歌词栏双方向水阻过渡

- **状态**: done（未 git commit / 未 push / 未打安装包）
- **范围边界**: 仅修改 `src/components/LyricPanel.tsx`、`src/components/LyricPanel.module.css` 与 `DELIVERY.md`（已清理 `src/App.tsx` / `src/App.module.css` 中重复的 `.lyricsDockExit` 层，确保右侧栏双向动画统一收口在 `LyricPanel` 单一来源）；严格未触碰 `src-tauri/**`、`PlayerBar`、`CommentsDrawer`、`Cloud` 及其他文件，零实时 `backdrop-filter`，全部既有 12 项成果完整保留。
- **改动明细**:
  - **关闭沉浸页（`exiting → docked` 右侧栏丝滑浮入）**（`src/components/LyricPanel.tsx`、`LyricPanel.module.css`）：通过 `pendingDockEntranceRef` 与 `useLayoutEffect` 精确捕获 `exiting → docked` 回落瞬间（免疫 React 19 StrictMode 双调用），使用纯 GPU WAAPI `translate3d + opacity`（`fill: "backwards"` 消除首帧瞬闪；`ripple` 20px / 280ms / 18ms 微延迟接棒封面落位 / `--ease-water-glide`、`vivid` 28px / 320ms、`calm` 130ms 纯淡入、`prefers-reduced-motion: reduce` 0ms 跳过），动画期间无 `scale` 避免影响 `CoverSpectrumRing` 几何测量与 `lyricSpacer` 纯文字歌词居中；快速二次点开沉浸页时自动取消旧动画无残影。
  - **打开沉浸页（`docked → entering` 右侧栏优雅退场）**（`src/components/LyricPanel.tsx`、`LyricPanel.module.css`）：在 `docked → entering` 期间于 `grid-area: lyrics` 挂载静态轻量化退场快照 `.dockExitGhost`（`z-index: 1`，严格位于 `LyricPanel` 沉浸壳 `70` 与顶层 `flyingCoverPortal` `9999` 之下，`pointer-events: none`），以纯 GPU WAAPI `translate3d + opacity` 沿 `--ease-water-exit` 平滑右滑淡出（`ripple` 18px / 220ms、`vivid` 26px / 250ms、`calm` 120ms 纯淡出、`prefers-reduced-motion` 自动跳过），与侧边栏/顶栏/主视图退场协调一致；同时确认移除 `App.tsx` / `App.module.css` 重复的 `.lyricsDockExit` 层，消除双重位移与视觉叠影风险。
- **验证结果**:
  - `npx tsc --noEmit`：**exit 0**（0 errors）
  - `npm test`（`vitest run`）：**exit 0** — **37 test files passed (37) / 368 tests passed (368)**（6.97s）
---

## 2027-01-01 v0.1.5-demo 发版一条龙：质量门 → Release 构建 → 无损覆盖安装 → 提交/推送 → GitHub Pre-release

- **Status**: done（已完成质量门、Release 构建、安装包编译、无损覆盖安装与实机启动验证；随后 git commit / tag v0.1.5-demo / push origin main + tag / gh release create Pre-release）
- **执行边界**: 未修改任何源码（改动均为此前迭代已存在的未提交成果）；未读取、未哈希 `session.enc` 内容（仅文件名/大小/时间戳元数据）；未执行 `git checkout --` / `git restore` / `git reset --hard` / `git clean`（队友脏文件全程保留）；并行只读任务产出的 `docs/research-essential-music-apis.md` **刻意排除**在本次 commit 之外。
- **工作树基线**: `main` 分支，HEAD = `2ce45ac`（fix: v0.1.4-demo likedIds heart sync and realtime PlayerBar seek preview）；`git diff --stat` = **70 files changed, 7620 insertions(+), 1465 deletions(-)**，另有 16 项未跟踪新增项目文件（含 `docs/` 目录）。

### 1. 质量门复核

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| TypeScript 类型检查 | `pnpm exec tsc --noEmit` | **exit 0，0 error** |
| 前端单元测试 | `pnpm test`（Vitest） | **exit 0，37 test files passed / 368 tests passed**（3.98s） |
| Rust 全量单测 | `src-tauri` 下 `cargo test` | **exit 0，315 passed / 0 failed / 3 ignored**（4.29s） |
| 临时目录清理 | `src-tauri\target\test-tmp` | 测试后**不存在**（无残留，无需清理） |

- **偶发失败如实记录**: 本轮首次全量 `cargo test` 出现 1 次偶发失败 —— `api::music::tests::maps_album_detail_fields_and_complete_tracks`（`src\api\music.rs:2717`，期望 `无损 FLAC`、实际 `极高`）。单跑该用例 **pass**，随后连续两次全量复跑均 **315 passed / 0 failed**。定位为该用例 `let _tier = tier_scope(MembershipTier::Svip)` 操作的**进程级会员档位全局状态**与并行用例相互干扰（测试间竞争，非本次发版引入，未改动任何源码以规避）。建议后续为该类全局档位用例加互斥（`serial_test` 或共享 `Mutex`）。

### 2. Release 构建与安装包

| 检查项 | 命令 | 结果 |
| :--- | :--- | :--- |
| Release 构建（不打 bundle） | `pnpm tauri build --no-bundle` | **exit 0**，`Finished release profile [optimized] target(s) in 5m 46s`；前端 `vite build` 一并通过 |
| Inno Setup 打包 | `powershell -ExecutionPolicy Bypass -File scripts\build-installer.ps1 -SkipBuild` | **exit 0**，`Successful compile (34.141 sec)` |

- Release 产物: `src-tauri\target\release\furina-ncm.exe` —— **10,518,016 字节**，mtime `2027-01-01 16:28:27`
  - SHA-256 = `2e07cbedcb11581e9ddd4eaf4f5e85889b973dc0b76afa454bfedffe5389e7ef`
- 安装包: `installer\out\FurinaNCM-Setup-0.1.0-x64.exe` —— **43,473,183 字节（41.46 MB）**
  - SHA-256 = `f117f0f0bb1030cdd106ed4f5e3f3f6533e17e375a204bd2c5511ecc19edad83`
  - 与自动生成的 `FurinaNCM-Setup-0.1.0-x64.exe.sha256` 清单**完全一致**
- 编译告警: 1 条既存 `unused_imports`（`src\api\music.rs:12` 的 `highest_playable_level`、`set_account_membership`），按“严禁修改源码”边界未处理。

### 3. 安装前进程与 APPDATA 只读元数据快照

- **仅结束旧 `furina-ncm.exe`**: PID `50232`（`D:\Program Files\FurinaNCM\furina-ncm.exe`），强制结束后同名进程计数 **0**；未触碰任何其他进程。
- 对 `%APPDATA%\FurinaNCM`（`C:\Users\34982\AppData\Roaming\FurinaNCM`）做递归**只读元数据**快照（相对路径 / 是否目录 / 长度 / CreationTimeUtc / LastWriteTimeUtc / Attributes），共 **78 条**：`covers\` 目录 + 73 个封面图 + `.lru.json` + `flutter_store.json.tmp` + `furina.db` + `furina.db-shm` + `furina.db-wal` + `session.enc` + 根目录。
- `session.enc` 仅记录：名称、长度 `2103` 字节、ctime `2027-01-01T08:06:21.3066486Z`、mtime `2027-01-01T08:06:21.3076579Z`；**未打开、未读取、未哈希其内容**。
- 附加内容级证据（不含 `session.enc`）：
  - `furina.db` = `9483d04dffbfc5e4a0006bb6174cb4080b0108dcdea46933fa6422f04d3285f3`
  - `furina.db-shm` = `0ff1b8f2828416e3217aefbfe19281c5e5295fc8bf707671998d77d5bf03dad9`
  - `furina.db-wal` = `86ec2270b10f314899e730f1ef8abd8bc6190a7111b73fd72fcaa5ef11d764c5`
  - `covers\.lru.json` = `c58f28363804d669a5c34b2930cbd1f968d64f9a13a2862bef38ebc03b942a53`
  - `flutter_store.json.tmp` = `e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`（0 字节空文件）
- 快照落盘于 `%TEMP%\furina-install-audit\appdata-pre.json`（位于 APPDATA 之外，不污染被观测目录）。

### 4. 临时副本校验与静默覆盖安装

- **首次尝试（参数被空格截断，如实记录）**: 以数组形式传入 `/DIR=D:\Program Files\FurinaNCM` 被当作两个参数拆开，Inno 将安装目录解析为 `D:\Program`；安装器仍返回 **exit 0**，但**安装路径不符预期**。已判定失败并回滚：执行 `D:\Program\unins000.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART` 卸载（exit 0），复核 `D:\Program` 目录**已不存在**、注册表 `{9F4C2E7B-5A18-4D63-8B29-3E71C6F04A12}_is1` **无残留**、无遗留进程。
- **修正后重跑（整行参数串，引号原样保留）**:
  - 临时副本: `C:\Users\34982\AppData\Local\Temp\furina-install-audit\FurinaNCM-Setup-0.1.0-x64.exe`（**无空格路径**，43,473,183 字节）
  - 复制后 SHA-256 **三方一致**（源文件 = 副本 = `.sha256` 清单 = `f117f0f0…dad83`）
  - 参数: `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /DIR="D:\Program Files\FurinaNCM"`
  - **安装器退出码 0**，耗时 **5.16 秒**；无残留 setup 进程
  - 临时副本已删除，复核 `STILL_EXISTS = False`
  - 注册表 `InstallLocation = D:\Program Files\FurinaNCM\`，`DisplayVersion = 0.1.0`；误建的 `D:\Program` **不再存在**
- 安装目录内容: `furina-ncm.exe`(10,518,016)、`libmpv-2.dll`(123,267,584)、`README.md`、`DELIVERY.md`（打包时刻快照）、`unins000.exe` / `unins000.dat`

### 5. 安装后校验：exe 一致性 + APPDATA 零差异 + 实机启动

- **exe SHA-256 一致**: 安装目录 `D:\Program Files\FurinaNCM\furina-ncm.exe` = `2e07cbedcb11581e9ddd4eaf4f5e85889b973dc0b76afa454bfedffe5389e7ef`，与 Release 产物**完全一致**（字节数同为 10,518,016，mtime 继承 16:28:26）。
- **APPDATA 零差异**: 安装完成后（启动新版之前）重新采集同样的 78 条元数据并逐字段比对 → **PRE_COUNT = 78 / POST_COUNT = 78 / DIFF_COUNT = 0**（无新增、无删除，`isDir` / `len` / `ctime` / `mtime` / `attrs` 全等）。
  - 5 个附加 SHA-256 前后**全等**（`furina.db`、`-shm`、`-wal`、`covers\.lru.json`、`flutter_store.json.tmp`）。
  - `session.enc` 元数据前后全等（2103 字节，ctime/mtime 未变）——登录态会话文件未被动过。
- **实机启动验证**: 启动 `D:\Program Files\FurinaNCM\furina-ncm.exe` → PID `48416`；进程数 **1**（11 秒后复核仍为 1，单实例守卫生效）；`Responding = True`；`MainWindowTitle = FurinaNCM`；主窗口句柄 `1902898`；工作集 57.7 MB；进程 Path 与安装路径**匹配**；启动时间 `2027-01-01 16:30:11`。
- **说明**: 安装包内嵌的 `DELIVERY.md` 是打包时刻（16:19 权重快照 / 16:29 编译）的版本，其后的发版记录只追加在仓库本文件里。

### 6. 提交、标签与发布（计划与产物清单）

- 提交信息: `feat: v0.1.5-demo readonly comments, cloud fetch P0, playback loading & real audio quality, playlist 1000+ sync, and motion polish`
- 注释标签: `v0.1.5-demo`（`-m "FurinaNCM v0.1.5 Demo"`），推送 `git push origin main v0.1.5-demo`
- GitHub Pre-release: 仓库 `kong-shou/furina-ncm`，标题 `FurinaNCM v0.1.5 Demo`，资产
  - `FurinaNCM-Setup-0.1.0-x64.exe`（43,473,183 字节，SHA-256 `f117f0f0bb1030cdd106ed4f5e3f3f6533e17e375a204bd2c5511ecc19edad83`）
  - `FurinaNCM-Setup-0.1.0-x64.exe.sha256`（校验清单）
- 本轮发布覆盖的能力亮点（对应提交信息五项）
  1. **只读评论 MVP**: Rust `api/comment.rs` + `commands/comment.rs`（eapi `/eapi/v2/resource/comments` 主路径 + weapi 楼层，301/250/-460/405/503 等返回可读中文错误且不自动重试，游标不透明）；前端 `CommentsDrawer` 抽屉（Esc/遮罩关闭、四主题、三档动效、楼层懒加载与分页重试、切歌自动同步）。
  2. **云盘稳定拉取与 P0 如实反馈**: 严格业务码校验、列表主/降级路径与多形态 count/hasMore 兼容；`useCloudStore` 增加 `requestSeq/loadingMore/refreshing/nextOffset/uploadError/loadMoreError` 代次守卫，`refresh` 不再截断 >100 首；UI 侧 toast 自动清除、失败不误关弹窗、错误如实展示。
  3. **加载态与单曲真实音质**: 冷启动恢复起播、显式 loading 与进度冻结、单曲/正在播放的真实音质档位（`quality_label` 由码率/格式推导，云盘文件音质与曲库参考音质分离为 `catalog_quality_label`）。
  4. **歌单 1000+ 同步与红心缓存修复**: `trackIds` 全量按 500/批 串行拉取并严格还原顺序（1005 首不再截断）、`save_playlist_snapshot` 单事务原子重写、`cached_playlist_detail` 不完整缓存判定、`loadPlaylist` stale-while-revalidate、`/weapi/song/like` 严格 `code == 200` 校验与失败零写库。
  5. **动效全面打磨**: `useAnimatedPresence` 单 rAF 进场 + `useInert` + 精确卸载，`AnchoredPopoverPortal` 首帧 `visibility:hidden` 防跳位与锚点缩放，抽屉/全部模态统一 `document.body` Portal + `--bg-scrim` + `::after` 香槟金细边，`InlineCollapse` 视图内轻展开，沉浸页与主题切换水阻过渡，`calm/ripple/vivid` 三档 + `prefers-reduced-motion` 全覆盖，全仓实时 `backdrop-filter` 归零。
- 测试与质量数据: TypeScript **0 error**；前端 **37 files / 368 tests passed**；Rust **315 passed / 0 failed / 3 ignored**。

### 7. 发版结果回填（提交 / 推送 / GitHub Pre-release）

- **commit**: `d1e0a9d742fee59a28030b3f5720c5e58190ae63`（短 hash `d1e0a9d`）—— `feat: v0.1.5-demo readonly comments, cloud fetch P0, playback loading & real audio quality, playlist 1000+ sync, and motion polish`；**88 files changed, 17243 insertions(+), 1465 deletions(-)**，父提交 `2ce45ac`。
- **标签**: 注释标签 `v0.1.5-demo`（`FurinaNCM v0.1.5 Demo`）已创建。
- **推送**: `git push origin main v0.1.5-demo` → `2ce45ac..d1e0a9d main -> main`，`* [new tag] v0.1.5-demo -> v0.1.5-demo`。
- **GitHub Pre-release**: <https://github.com/kong-shou/furina-ncm/releases/tag/v0.1.5-demo>
  - `isPrerelease = true`、`isDraft = false`、`name = FurinaNCM v0.1.5 Demo`、`targetCommitish = main`、publishedAt `2027-01-01T08:31:46Z`
  - 资产 `FurinaNCM-Setup-0.1.0-x64.exe` —— 43,473,183 字节，GitHub 侧 digest `sha256:f117f0f0bb1030cdd106ed4f5e3f3f6533e17e375a204bd2c5511ecc19edad83`（与本地一致）
  - 资产 `FurinaNCM-Setup-0.1.0-x64.exe.sha256` —— 95 字节
- **排除项确认**: `docs/research-essential-music-apis.md`（并行只读任务产出，104,936 字节）**未进入本 commit**，仍为工作树未跟踪文件。
- **收尾状态**: 新版进程持续单实例运行（PID 48416，`Responding = True`）；`src-tauri\target\test-tmp` 无残留；仓库根目录构建日志（`build-tauri.log` / `installer-build.log` / `cargo-test.log`，均被 `.gitignore` 覆盖）已清理。
- **遗留**: 本节由发版完成后追加，因此不包含在 `d1e0a9d` 内（本文件为持续追加的记录流）；如需纳入版本库，可随下一批提交一起带上。
