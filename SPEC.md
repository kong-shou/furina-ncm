# FurinaNCM 技术规格书（SPEC）

> 面向个人黑胶 VIP 用户的轻量、高个性化网易云音乐 Windows 桌面客户端。当前阶段已完成架构基线、前端技术栈拍板与视觉方案对齐，正在推进「浅澜 / 深海」视觉资产与本地交互原型验货，验收后进入 M1 脚手架开发。

## 1. 核心目标与约束

- **极简低占**：剥离直播、社交动态与广告模块；后台常驻时彻底回收前端浏览器进程，内存控制在 20–30 MB，CPU/GPU 占用近乎归零。
- **高个性化**：支持水深双主题（`浅澜` / `深海`）、自定义强调色、透明度/动效三档调节、时间与天气氛围以及侧边栏模块裁剪。
- **自带 VIP 红利**：依赖有效 VIP 登录态直接获取官方高音质标准音频流（极高 / 无损 FLAC / Hi-Res / 超清母带），无需处理 `.ncm` 离线解密，也不接入不稳定的第三方替代音源。
- **主号风控安全**：模拟正常客户端行为，严禁并发批量抓链或高频刷接口。

---

## 2. 系统架构基线

```text
+-------------------------------------------------------------------+
|  Tauri v2 WebView2 (按需拉起的遥控器，关窗即销毁，后台 0 占用)         |
|  React 19 + TypeScript + Vite + CSS Modules + Zustand               |
|  - @tanstack/react-virtual 虚拟列表 / 日推 / 搜索 / 歌手 / 逐字歌词   |
|  - 独立纯 TS 动效引擎 (OceanEngine WebGL2 + rAF DOM ref 零重渲染)    |
+------------------------------+------------------------------------+
                               | Tauri IPC (快照恢复 + 低频状态事件)
                               | cover:// 自定义协议 (本地磁盘流式封面)
+------------------------------v------------------------------------+
|  常驻纯 Rust 后台内核 (关窗后仅保留系统托盘，约 20–30 MB)            |
|  - api/       网易云协议层 (weapi/eapi/linuxapi，参考 ncm-api-rs)   |
|  - audio/     libloading 动态加载 libmpv-2.dll (WASAPI 纯音频引擎)  |
|  - lyric/     LRC / YRC 逐字歌词与翻译解析                          |
|  - download/  单队列限速下载器 + lofty 元数据/封面/歌词写入          |
|  - storage/   SQLite (歌单缓存、离线曲目索引、听歌历史、配置)         |
|  - system/    独立隐藏 Win32 HWND 承载 SMTC + 托盘 + 全局热键       |
+-------------------------------------------------------------------+
```

### 关键底层设计决策

1. **真销毁 WebView 而非假隐藏**
   - 点击关闭按钮时销毁主窗口 `WebviewWindow` 实例以回收 `msedgewebview2.exe` 进程树。
   - 在 Tauri 事件循环中拦截 `RunEvent::ExitRequested` 并调用 `api.prevent_exit()`，保持托盘与 Rust 播放引擎常驻。
   - 窗口重建时前端仅调用一次 `get_player_snapshot` 同步状态，不重复请求网易云接口。
2. **独立隐藏 HWND 保活 SMTC**
   - Rust 启动时创建永久不可见的轻量 Win32 消息窗口承载 Windows SMTC，避免主窗口销毁后系统媒体键、蓝牙耳机切歌与音量浮窗失效。
3. **进程内 `libmpv-2.dll` 动态加载**
   - 使用 `libloading` 运行时按符号加载约 10 个核心 C API（`mpv_create`、`mpv_initialize`、`mpv_set_option_string`、`mpv_command`、`mpv_set_property_string`、`mpv_get_property`、`mpv_observe_property`、`mpv_wait_event`、`mpv_terminate_destroy`），规避 Windows 下 MSVC 静态链接 MinGW 导入库的构建摩擦。
   - `libmpv-2.dll` 随应用放在可执行文件同级目录。
   - 固定纯音频初始化参数：
     ```text
     --idle=yes
     --no-terminal
     --force-window=no
     --vid=no
     --audio-display=no
     --ytdl=no
     --ao=wasapi
     --gapless-audio=yes
     --prefetch-playlist=yes
     --cache=yes
     --demuxer-max-bytes=50MiB
     --demuxer-max-back-bytes=20MiB
     --stream-lavf-o=reconnect=1,reconnect_streamed=1,reconnect_delay_max=3
     ```
   - 默认采用 WASAPI 共享模式；设置页提供可选的 `audio-exclusive=yes`（WASAPI 独占模式）开关。
4. **页内逐字歌词（零高频 IPC）**
   - 仅支持开窗时的页内逐字歌词，不做桌面悬浮歌词。
   - 切歌时 Rust 一次性解析 `yrc` 与 `tlyric` 随快照下发；播放期间仅在状态变化（播放/暂停/Seek/切歌）时下发基准点 `{ position_ms, host_timestamp_ms, playing }`，前端通过 `requestAnimationFrame` 本地插值驱动逐字高亮。
5. **本地优先播放与安全下载**
   - 切歌解析音源时优先查询 SQLite `downloads` 表，存在有效离线文件则直接交给 `libmpv` 播放；否则按需单条请求 `/song/url/v1` 并支持高音质缺失时自动向下回退。
   - 下载器默认单任务串行（附随机冷却间隔），落盘时通过 `lofty` 写入歌名、歌手、专辑、封面与内嵌歌词。

---

## 3. 规划目录结构

```text
FurinaNCM/
├── README.md
├── AGENT_MAP.md
├── SPEC.md
├── DESIGN.md
├── .project-log/                  # SeedLine 不可变事件日志与元数据快照
├── assets/                        # 共享视觉资产（云层 WebP、512x512 无缝焦散、空态封面）
├── prototype/                     # 本地「浅澜 / 深海」光学与交互验货原型
├── src/                           # 前端（React 19 + TypeScript + Vite + CSS Modules）
│   ├── styles/
│   │   ├── tokens.css             # 浅澜 / 深海语义变量与个性化覆盖位
│   │   └── base.css
│   ├── engine/
│   │   └── OceanEngine.ts         # 独立纯 TS 动效引擎（WebGL2 + rAF DOM ref，不经 React 渲染周期）
│   ├── stores/
│   │   ├── player.ts              # Zustand：Rust 快照镜像 + 本地 rAF 时间插值
│   │   └── library.ts             # Zustand：歌单、日推、搜索缓存视图
│   ├── views/
│   │   ├── DailyRec.tsx           # 每日推荐
│   │   ├── Playlist.tsx           # 我喜欢 / 收藏夹（@tanstack/react-virtual 虚拟列表）
│   │   ├── Search.tsx             # 综合搜索
│   │   ├── Artist.tsx             # 歌手主页
│   │   ├── Following.tsx          # 关注列表与收藏歌手
│   │   ├── Downloads.tsx          # 下载队列与离线曲库
│   │   ├── Cloud.tsx              # 音乐云盘（M3）
│   │   └── Settings.tsx           # 音质、输出模式、主题、时间天气、动效、热键
│   └── components/
│       ├── OceanBackdrop.tsx      # 独立海景背景层外壳（挂载 OceanEngine）
│       ├── PlayerBar.tsx          # 底部控台与音质切换
│       └── LyricPanel.tsx         # 右侧页内逐字歌词（YRC + 翻译，rAF ref 驱动）
└── src-tauri/
    ├── libs/                      # 放置 libmpv-2.dll
    └── src/
        ├── main.rs                # Tauri 入口、关窗销毁 WebView 与托盘保活
        ├── api/                   # 网易云协议层（Provider 抽象隔离原始字段）
        │   ├── crypto.rs          # weapi / eapi / linuxapi 加解密
        │   ├── client.rs          # 会话、Cookie 持久化、设备头与限流
        │   ├── auth.rs            # 扫码登录与状态校验
        │   ├── music.rs           # 播放直链、歌词、歌单、日推、心动、搜索、歌手、关注
        │   └── cloud.rs           # 音乐云盘查询与 NOS 分片上传
        ├── audio/
        │   ├── mpv_ffi.rs         # libloading 动态加载 libmpv-2.dll
        │   ├── engine.rs          # 播放状态机、预加载下一首、WASAPI 配置
        │   └── queue.rs           # 普通队列与心动模式队列隔离
        ├── lyric/
        │   └── parser.rs          # LRC / YRC / 翻译合并解析
        ├── download/
        │   ├── manager.rs         # 单队列限速下载管理
        │   └── tagger.rs          # lofty 音频元数据与封面内嵌
        ├── storage/
        │   ├── db.rs              # SQLite 持久化
        │   └── cover_cache.rs     # 封面 LRU 缓存 + cover:// 协议
        ├── system/
        │   ├── smtc.rs            # 隐藏 HWND + Win32 SMTC
        │   ├── tray.rs            # 托盘菜单与盲操控制
        │   └── hotkeys.rs         # 全局快捷键
        └── commands/              # Tauri IPC 命令层
```

---

## 4. 功能里程碑与网易云接口映射

所有原始接口均在 `src-tauri/src/api/` 内映射为统一内部领域模型（`Track`、`Playlist`、`Artist`、`LyricData`），不向前端透传原始 JSON。

| 阶段 | 功能模块 | 核心接口路径 | 工程要点 |
| :--- | :--- | :--- | :--- |
| **M1（MVP）** | 扫码登录与会话 | `/login/qr/key`、`/login/qr/create`、`/login/qr/check`、`/user/account` | 加密持久化 `MUSIC_U` 等核心 Cookie，启动静默校验 |
| **M1（MVP）** | 我喜欢 / 收藏夹 | `/user/playlist`、`/playlist/detail`、`/song/detail`、`/like`、`/likelist` | 大歌单按 `trackIds` 分批拉取并缓存入 SQLite |
| **M1（MVP）** | 每日推荐 | `/recommend/songs` | 按日期缓存，支持一键全部播放 |
| **M1（MVP）** | 音质与播放直链 | `/song/url/v1` | `exhigh` / `lossless` / `hires` / `jymaster` 自动向下回退，切歌前约 15s 预加载下一首 |
| **M1（MVP）** | 页内逐字歌词 | `/lyric/new` | 优先解析 `yrc`，无 `yrc` 降级至 `lrc`，同步挂接 `tlyric` |
| **M1（MVP）** | 听歌行为上报 | `/scrobble` | 切歌或播完时上报真实收听秒数，维持日推质量 |
| **M2（主力替代）** | 心动模式 | `/playmode/intelligence/list` | 传入当前曲目 ID 与「我喜欢」歌单 ID，独立队列状态 |
| **M2（主力替代）** | 搜索与联想 | `/cloudsearch`、`/search/suggest` | 单曲 / 歌手 / 专辑 / 歌单分标签页检索 |
| **M2（主力替代）** | 歌手主页 | `/artist/detail`、`/artist/top/song`、`/artist/songs`、`/artist/album` | 热门 50 首、全部单曲分页、专辑列表与订阅态 |
| **M2（主力替代）** | 关注与收藏歌手 | `/user/follows`、`/artist/sublist`、`/follow` | 兼顾用户关注与歌手订阅 |
| **M2（主力替代）** | 下载与离线播放 | `/song/url/v1` 落盘 + `lofty` 写标签 | 单队列限速防风控，本地优先播放路由 |
| **M2（主力替代）** | 个性化与氛围 | 本地配置 + `/recommend/dislike` | 浅澜/深海、自定义主色、时间天气、三档动效、模块开关、快捷键 |
| **M3（进阶）** | 音乐云盘（只读） | `/user/cloud`、`/user/cloud/del`、`/cloud/match` | 云盘列表浏览、播放、删除与曲库匹配 |
| **M3（进阶）** | 音乐云盘（上传） | `/cloud/upload/check` → `/nos/token/alloc` → NOS 分片上传 → `/upload/cloud/info/v2` → `/cloud/pub/v2` | MD5 秒传校验 + NOS 分片上传 |
| **暂缓项** | 一起听 | — | 暂不纳入前期开发，待核心播放器稳定后再决定路线（官方协议或自建轻量同步房） |

---

## 5. 已确认技术决策与当前阶段

1. **前端技术栈（已拍板）**：`React 19 + TypeScript + Vite + CSS Modules + Zustand + @tanstack/react-virtual + 独立纯 TS 动效引擎（OceanEngine + rAF DOM ref）`，兼顾多 AI 协作效率、虚拟长列表性能与高频动画零 React 重渲染。
2. **视觉资产策略（已拍板）**：预生成云层贴图（WebP）、512×512 无缝焦散贴图与空态默认封面落盘至 `assets/`，配合轻量化 WebGL2 着色器与 SVG 水线将画面还原度提升至 90%–95%。
3. **远程 GitHub 仓库（已关联）**：公开仓库 `https://github.com/kong-shou/furina-ncm` 已绑定本地 `origin`，首次 `commit` / `push` 需经用户显式确认后执行（许可证：MIT，见 `LICENSE`）。
