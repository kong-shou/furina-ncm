# FurinaNCM × LumenBar 下一阶段开发待办清单（Roadmap & Reference Map）

> **创建日期**：2026-12-30  
> **当前基线**：FurinaNCM `ev_0029`（Rust `120/120`、前端 `88/88`） / LumenBar `v0.3.0`（Rust `65/65`）  
> **参考归档**：`ECHO-main.zip`（版本 `26.11.10`，仅本地参考，不随仓库分发）  
> **合规与工程原则**：ECHO 仓库采用 **AGPL-3.0-only** 且存在历史强耦合代码，**严禁直接复制其源码**。下表中标注的 ECHO 文件仅用于**参考数据结构、交互逻辑、解析规则、打分思路与边界条件**，全部功能须在 FurinaNCM（Tauri v2 + Rust + `libmpv` + React 19）与 LumenBar（原生 Rust + Direct2D/D3D11）架构下**独立轻量重写**。

---

## 一、架构红线（所有待办共同遵守）

- **轻量与零空闲负载**：不引入后台 WebView、不引入常驻重型音频守护进程、禁用动态 CSS `backdrop-filter`；关闭主窗进托盘仍必须销毁 `WebviewWindow`。
- **数据存储克制**：持久化配置与历史全部收口在 `%APPDATA%\FurinaNCM\furina.db` 单库内，不为每首歌生成独立小文件；免 UAC 启动与安装。
- **视觉一致**：新增弹层与设置卡片沿用 1px 香槟金细边，兼容「白昼剧场 / 星夜独舞」与「浅澜 / 深海」四套主题及 `calm` 静谧动效档位；界面文案保持通俗自然中文。
- **双端边界**：任务栏控制与桌面歌词完全交给 `LumenBar`（Tier 1 命名管道直通），FurinaNCM 专注客户端内核与主界面。

---

## 二、P0 · 音频增强与信号链路可视化（FurinaNCM 主体）

建议作为一个完整专题优先落地——音频输出设备、EQ/ReplayGain 与信号链路可视化同属 `libmpv` 管线，联合验收可直观验证每一环是否真实生效。

### [x] 1. 音频信号链路可视化浮层（Roon 风格实时路径）
- **功能目标**：
  - 在底部 `PlayerBar` 音质徽标旁新增链路状态指示灯（四档分色：无损直通 / DSP 增强 / 共享重采样 / 降级异常），点击展开纵向信号路径浮层，展示 **音源 → 解码 → DSP → 重采样检测 → 输出设备** 五段真实实时信息。
  - 仅在浮层打开或切歌/切设备时按需读取 `libmpv` 属性（`audio-codec-name`、`audio-bitrate`、`audio-params/*`、`audio-out-params/*`、`current-ao`、`audio-device`、`audio-exclusive`、`volume`），零常驻开销。
  - 对比 `audio-params` 与 `audio-out-params` 自动识别系统混音/降频并给出一行通俗建议（例如提示可切换 WASAPI 独占）。
- **FurinaNCM 改造落点**：
  - `src-tauri/src/audio/mpv_ffi.rs`：补充 `get_property_string` / `get_property_i64`（安全调用 `mpv_free`）。
  - `src-tauri/src/audio/engine.rs`：新增 `signal_path_snapshot()` 返回 `AudioSignalPath` 结构。
  - `src-tauri/src/commands/player.rs` & `main.rs`：注册 `get_audio_signal_path` IPC。
  - `src/components/PlayerBar.tsx` + 新增 `src/components/SignalPathPopover.tsx`（`.module.css`）。
- **ECHO 可参考代码（思路与 UI 建模）**：
  - `ECHO-main/src/renderer/components/player/AudioSignalPathPopover.tsx`（信号节点分组、`SignalTone` 状态分级、采样率对比与诊断文案结构）
  - `ECHO-main/src/shared/utils/audioQuality.ts`（采样率 / 位深 / 规格格式化逻辑）
- **验收标准**：切换音质、切 WASAPI 独占/共享、开关 EQ 后，浮层内各节点采样率/格式/状态灯实时真实变化；关闭浮层后无额外轮询与 CPU 占用。

### [x] 2. 音频输出设备枚举与热切换（WASAPI）
- **功能目标**：
  - 枚举当前 Windows 可用 WASAPI 音频输出设备（含默认设备、DAC、耳机/音箱），支持设置页与信号链路浮层内切换并持久化到 `settings` 表。
  - 设备拔出或独占被占用时自动优雅回退到 `auto` 并在 UI 给出清晰提示。
- **FurinaNCM 改造落点**：
  - `src-tauri/src/audio/mpv_ffi.rs` & `engine.rs`：读取 `audio-device-list` JSON 属性与写入 `audio-device`。
  - `src-tauri/src/storage/settings.rs`：新增 `audio_device: String` 字段与清洗逻辑。
  - `src-tauri/src/commands/settings.rs`：新增 `list_audio_devices` IPC。
  - `src/views/Settings.tsx`：在音频设置区新增输出设备下拉框与刷新按钮。
- **ECHO 可参考代码（思路与边界处理）**：
  - `ECHO-main/src/main/audio/DeviceService.ts`（设备标识去重与展示名清洗）
  - `ECHO-main/src/main/audio/OutputFallbackPolicy.ts`（独占失败 / 设备失效后的自动降级策略）
  - `ECHO-main/src/renderer/components/player/audioOutputMemory.ts`（记忆用户偏好设备并在设备重连时恢复的思路）
- **验收标准**：播放中热切换扬声器/耳机无缝出声；重启后沿用所选设备；拔出外接 DAC 自动回退默认设备不崩溃。

### [x] 3. 多段参数 EQ、内置预设与 Equalizer APO / AutoEQ 耳机补偿
- **功能目标**：
  - 利用 `libmpv` 内置 `af=lavfi=[equalizer=...]` 滤镜链实现零额外 DSP 线程的 10 段参数 EQ（支持前置增益 Preamp、开关旁通、若干常用内置预设、自定义频段保存）。
  - 支持导入标准 **Equalizer APO / AutoEQ** `.txt` 文本预设（`Preamp` + `Filter N: ON PK Fc ... Gain ... Q ...`），满足便携 Hi-Fi 耳机频响补偿需求。
- **FurinaNCM 改造落点**：
  - `src-tauri/src/audio/engine.rs`：新增 `EqConfig` 与 `build_mpv_af_chain()`，实时下发 `af` 属性并同步反映到信号链路可视化。
  - `src-tauri/src/storage/settings.rs`：持久化 EQ 开关、预设与自定义频段。
  - `src-tauri/src/commands/settings.rs`：新增 EQ 更新与 APO 预设导入命令。
  - `src/views/Settings.tsx` + 新增 `src/components/EqEditor.tsx`（含轻量 SVG 频响曲线预览）。
- **ECHO 可参考代码（预设参数与解析规则）**：
  - `ECHO-main/src/shared/audio/eqBuiltInPresets.ts`（内置预设频点与增益参考）
  - `ECHO-main/src/shared/utils/equalizerApoPreset.ts`（Equalizer APO / AutoEQ 文本格式解析正则与边界校验）
  - `ECHO-main/src/renderer/components/audio/EqCurveView.tsx` & `eqPanelUtils.ts`（二阶 Peaking/Shelf 滤波器频响曲线计算公式）
  - `ECHO-main/docs/ECHO_NEXT_EQ.md`（防削波 Headroom 与 Preamp 联动规则）
- **验收标准**：开启/关闭/拖动频段即时听感生效且无爆音；导入一份真实 AutoEQ `.txt` 曲线能正确解析并生效；关闭 EQ 时 `af` 清空，信号链路恢复「旁通」。

### [x] 4. ReplayGain 响度均衡 & 倍速播放 / 轻量化淡入淡出
- **功能目标**：
  - 支持 ReplayGain 模式切换（关闭 / 单曲 `track` / 专辑 `album`），直连 `libmpv` `replaygain`、`replaygain-preamp` 与 `replaygain-clip=no` 属性，消除不同年代歌曲音量落差。
  - 支持播放倍速调节（如 `0.75x ~ 1.5x`，映射 `libmpv` `speed` 属性，默认 `1.0x` 且切歌可配置是否保持）。
- **FurinaNCM 改造落点**：
  - `src-tauri/src/audio/engine.rs` & `storage/settings.rs`：透传 `replaygain` 与 `speed` 控制。
  - `src/components/PlayerBar.tsx` / `src/views/Settings.tsx`：设置项与快捷调节入口。
- **ECHO 可参考代码**：
  - `ECHO-main/src/main/audio/helpers/replayGainHelpers.ts`（ReplayGain 增益上限与防削波保护逻辑）
  - `ECHO-main/src/shared/utils/replayGain.ts`（Track / Album 模式语义与默认值）
- **验收标准**：开启 ReplayGain 后跨专辑切歌音量平稳；调节倍速时进度条与 `LumenBar` 歌词时钟同步准确（管道时钟锚点同步考虑播放速率或暂停态）。

### [x] 5. 无声快速排查与诊断日志导出
- **功能目标**：
  - 当检测到播放中异常无声或 `libmpv` 打开音频设备失败时，提供一键「音频排查向导」（检查应用音量/静音、WASAPI 独占冲突、当前输出设备有效性、`libmpv-2.dll` 加载状态）与一键导出诊断摘要文本（脱敏 Cookie / Session）。
- **FurinaNCM 改造落点**：
  - `src-tauri/src/commands/settings.rs`：新增 `get_audio_diagnostics` IPC。
  - `src/views/Settings.tsx` 或信号链路浮层底部入口。
- **ECHO 可参考代码**：
  - `ECHO-main/src/renderer/pages/settings/playback/PlaybackNoSoundGuideDialog.tsx`（排查步骤清单与用户通俗引导文案）
  - `ECHO-main/src/main/diagnostics/CrashReportService.ts`（诊断信息结构与敏感字段脱敏思路）
- **验收标准**：模拟独占冲突或静音时可准确指出原因并给出一步修复按钮；导出内容不含 `MUSIC_U` 等任何登录凭据。

---

## 三、P1 · 播放体验补强（FurinaNCM 主体）

### [x] 6. 睡眠定时器
- **功能目标**：
  - 支持快捷预设（15 / 30 / 45 / 60 分钟 / 自定义）以及「播完当前歌曲后再暂停」开关；顶部或播放条显示剩余倒计时，到期自动优雅暂停并保存播放记忆。
- **FurinaNCM 改造落点**：
  - `src-tauri/src/audio/engine.rs` & `main.rs`：在现有 250ms tick 线程中检查截止时间戳，零额外线程。
  - `src-tauri/src/commands/player.rs`：新增 `player_set_sleep_timer` / `player_get_sleep_timer` IPC。
  - `src/components/PlayerBar.tsx`：新增轻量倒计时触发图标与弹层。
- **ECHO 可参考代码**：
  - `ECHO-main/src/main/sleepTimer/SleepTimerService.ts`（倒计时状态机、播完当前曲停止逻辑与取消/延展语义）
- **验收标准**：倒计时归零自动暂停并落盘进度；勾选「播完当前曲目」时在 EOF 切歌前准确暂停。

### [x] 7. 本地播放历史页（按日期回看）
- **功能目标**：
  - 在现有 `furina.db` 新增 `play_history` 表（按上限滚动清理，如保留最近 2000 条），记录每次有效播放（如播放 ≥15s 或切歌 scrobble 时写入）。
  - 提供「最近播放」视图，支持按今日 / 近 7 天 / 近 30 天 / 全部筛选、双击播放、一键加入当前队列或清空历史。
- **FurinaNCM 改造落点**：
  - `src-tauri/src/storage/db.rs`：Schema 迁移新增 `play_history` 表与分页查询方法。
  - `src-tauri/src/main.rs`（`CoreEvents::on_scrobble`）：复用现有 scrobble 回调同步写库。
  - `src/views/` 新增 `History.tsx` + 侧边栏模块注册（遵循 `sidebar_schema` 可裁剪规则）。
- **ECHO 可参考代码**：
  - `ECHO-main/src/renderer/pages/HistoryPage.tsx`
  - `ECHO-main/src/renderer/pages/history/HistoryDateFilters.tsx` & `historyDateRange.ts`（日期分组与区间过滤纯函数）
- **验收标准**：切歌/播完后历史页立即出现记录；按日期筛选与重启持久化正常。

### [x] 8. 队列尾连续推荐续播
- **功能目标**：
  - 顺序队列播放到最后一首且未开启单曲循环时，可选自动基于末尾曲目调用网易云相似歌曲/心动推荐接口追加到队尾续播（设置页可开关，默认关闭或显式提示）。
- **FurinaNCM 改造落点**：
  - `src-tauri/src/api/music.rs`：补充相似单曲推荐端点（复用现有 `weapi` 客户端与心动模式能力）。
  - `src-tauri/src/audio/engine.rs` & `main.rs`：在队尾预加载窗口触发续播拉取并去重追加。
- **ECHO 可参考代码**：
  - `ECHO-main/src/main/library/ContinuousPlayRecommendation.ts`（去重冷却窗口、防重复推荐近期已播曲目的策略）
- **验收标准**：播完短歌单最后 15s 自动衔接新推荐曲目，且不重复近期已听曲目。

---

## 四、P1 · 双端歌词与搜索增强（FurinaNCM × LumenBar 协同）

### [x] 9. 多源逐字歌词聚合与本地侧车歌词回退
- **功能目标**：
  - 当网易云 `lyric_new` 无歌词或仅有逐行 LRC（缺失 YRC 逐字）时，按优先级后台回退 **本地同名侧车歌词（`.ttml` / `.lrc`）→ AMLL TTML 逐字歌词 → LRCLIB**，按歌名/歌手/时长差打分择优并缓存。
  - 识别纯音乐曲目（`nolyric` / `pureMusic` 或空有效词行），展示简洁器乐标识，避免误匹配无关歌词。
- **FurinaNCM 改造落点**：
  - `src-tauri/src/lyric/`：扩展 `parser.rs` 支持 TTML 逐字解析；新增 `fallback.rs` 实现多源拉取、时长打分与本地侧车读取。
  - `src-tauri/src/state.rs` & `main.rs`：歌词结果统一存入 `active_lyric`（`Arc<LyricData>`）供主界面、SMTC 与 `LumenFeedHost` 共享。
- **ECHO 可参考代码**：
  - `ECHO-main/src/main/lyrics/AmllTtmlLyricsProvider.ts`（AMLL TTML 索引查找与逐字解析结构）
  - `ECHO-main/src/main/lyrics/LrclibProvider.ts`（LRCLIB 查询参数与 syncedLyrics 匹配）
  - `ECHO-main/src/main/lyrics/lyricsScoring.ts` & `lyricsCandidateDedup.ts`（基于歌名/歌手归一化与时长偏差的候选打分算法）
  - `ECHO-main/src/main/lyrics/lyricsSidecarPaths.ts` & `docs/local-lyrics-formats.md`（本地侧车歌词查找顺序）
  - `ECHO-main/src/main/lyrics/instrumentalPlaceholders.ts`（纯音乐判定规则）
- **验收标准**：网易云缺失 YRC 的老歌/冷门动漫曲能自动补齐逐字歌词或精准 LRC；纯音乐不乱配词。

### [x] 10. 日语假名注音 / 罗马音 & LumenBar 管道协议升级
- **功能目标**：
  - 为日文歌词提供可选**罗马音 / 假名注音**显示（主界面歌词栏与 LumenBar 均支持开关）。
  - 升级本机命名管道协议 `\\.\pipe\LumenBar.NativeLyricFeed.v1`（向后兼容 NDJSON v1，新增可选字段）：
    - `ruby` / `romaji`（可选逐行或逐字注音）；
    - `instrumental: bool`（纯音乐标识）；
    - `playback_rate: f64`（配合倍速播放保持 60fps 逐字扫光精准不漂移）。
  - **LumenBar 任务栏控制承接**：继续由 LumenBar 任务栏播放器承担上一首 / 播放暂停 / 下一首交互，无需在 FurinaNCM 重复开发 Windows 缩略图工具栏按钮。
- **双端改造落点**：
  - **FurinaNCM**：`src-tauri/src/lyric/parser.rs`、`src-tauri/src/system/lumen_feed.rs`、`src/components/LyricPanel.tsx`、`src/views/Settings.tsx`。
  - **LumenBar（已完成 `ev_0009`，Rust `68/68`）**：`<lumen-bar repo>\src\lyrics\native_feed.rs`（扩展反序列化字段，保留 `#[serde(default)]` 向后兼容）、`src\lyrics\mod.rs`、`src\ui\renderer.rs`（注音副行与纯音乐渲染）、`src\config.rs`（注音显示开关 `LyricPhoneticMode`）与 `src\ui\menu.rs`（右键菜单注音模式切换）。
- **ECHO 可参考代码**：
  - `ECHO-main/src/main/lyrics/UtatenKanaProvider.ts`（日文假名注音数据源思路）
  - `ECHO-main/src/main/lyrics/lyricsRomanization.ts`（日文歌词检测、分词注音与缓存策略）
- **验收标准**：日文歌开启注音后 FurinaNCM 歌词栏与 LumenBar 任务栏同步渲染清晰无遮挡；旧版 LumenBar 收到含新字段的 NDJSON 仍能正常解析不报错。

### [x] 11. 中文简繁搜索与罗马音检索兼容
- **功能目标**：
  - 本地歌单过滤、收藏夹歌单筛选与网易云搜索词归一化支持简繁互通（搜繁体能命中简体歌名，反之亦然），可选轻量假名→罗马音索引辅助检索日文曲目。
- **FurinaNCM 改造落点**：
  - `src/lib/trackActions.ts`（前端歌单/曲目过滤归一化纯函数）与 `src-tauri/src/api/music.rs`（搜索词兜底）。
- **ECHO 可参考代码**：
  - `ECHO-main/src/main/library/ChineseSearchVariants.ts` & `src/main/text/openccConverters.ts`
  - `ECHO-main/src/main/library/JapaneseSearchRomanizer.ts`
- **验收标准**：在歌单筛选框输入繁体或简体关键词均能即时匹配对应曲目，单测覆盖。

---

## 五、P2 · 本地离线曲库与实用维护工具（按需分批实施）

### [x] 12. 网易云 `.ncm` 本地加密文件解包转换
- **功能目标**：支持在离线曲库中选择本地 `.ncm` 文件一键解密还原为原始 FLAC / MP3 并补全元数据与封面（复用现有 `lofty`）。
- **FurinaNCM 改造落点**：`src-tauri/src/download/` 新增 `ncm_decrypt.rs`（复用已引入的 `aes`、`base64`、`lofty` 依赖，几乎零新依赖）+ `src/views/Downloads.tsx` 入口。
- **ECHO 可参考代码**：`ECHO-main/src/main/library/NcmConverter.ts`（NCM 文件头魔数、AES-128-ECB 密钥与 RC4 音频流解密流程）。

### [x] 13. 本地音乐目录扫描、标签编辑与曲库维护
- **功能目标**：
  - 支持将本地已有音乐文件夹纳入离线曲库（增量扫描 + `lofty` 读标签），并支持对离线曲目直接编辑歌名/歌手/专辑/封面。
  - 支持基于时长/歌名/音质检测重复曲目，以及将自建/收藏歌单导出为本地 JSON / M3U 备份文件或从备份恢复。
- **FurinaNCM 改造落点**：`src-tauri/src/download/tagger.rs`、`storage/db.rs`、`src/views/Downloads.tsx`、`src/views/Playlist.tsx`。
- **ECHO 可参考代码**：
  - `ECHO-main/src/main/library/LibraryScanner.ts` & `LibraryWatcherService.ts`（增量扫描与防抖监听思路）
  - `ECHO-main/src/main/library/TagWriter.ts`（标签回写字段映射）
  - `ECHO-main/src/main/library/duplicates/DuplicateTrackIdentity.ts` & `DuplicateTrackQuality.ts`（重复曲目归组与音质优先级评分）
  - `ECHO-main/src/main/library/PlaylistBackup.ts`（歌单备份序列化结构）
  - `ECHO-main/src/main/audio/CueSheet.ts` & `src/main/library/AlbumSplitService.ts`（如后续需要整轨 CUE 分轨可参考）

---

## 六、P3 · 中长期排期（后续阶段）

### [ ] 14. MV 播放与音画延迟毫秒微调
- **功能目标**：
  - 对存在 `mv_id` 的曲目提供「播放 MV」入口，复用 `libmpv` 视频解码（或轻量内嵌视频视图），支持实时 `audio-delay` 毫秒级音画同步微调与记忆。
- **FurinaNCM 改造落点**：`src-tauri/src/api/music.rs`（网易云 MV 播放地址端点）、`src-tauri/src/audio/mpv_ffi.rs`、`src/views/` 新增 MV 视图/浮层。
- **ECHO 可参考代码**：
  - `ECHO-main/src/main/mv/MvService.ts`、`MvScoring.ts`、`OnlineMvProviders.ts`
  - `ECHO-main/src/shared/constants/mvOffset.ts`（音画偏移步进与边界常量）

---

## 七、明确不做（范围红线，防止需求膨胀）

以下 ECHO 模块已与用户确认**不纳入 FurinaNCM / LumenBar 范围**：

- Windows 任务栏缩略图工具栏按钮（已由 `LumenBar` 任务栏播放器直接承担）
- 独立迷你悬浮窗、桌宠模式、独立 WebView 桌面歌词窗（已有更轻量的 `LumenBar`）
- 10+ 平台流媒体音源聚合（Spotify / Tidal / Qobuz / QQ / 酷狗 / YouTube / Bilibili / SoundCloud / M3U8 等）
- 远程自建曲库挂载（Subsonic / Navidrome / WebDAV / 百度网盘）与 `osu!` 谱面压缩包/目录导入
- 局域网遥控与多端投放（Echo Link、AirPlay 接收端、DLNA）
- 社区与智能家居联动（Discord Rich Presence、Last.fm Scrobble、Home Assistant / MQTT 双向联动）
- 自研 C++ Audio Host / CUDA 重采样 / ASIO+DSD 底层守护进程 / HQPlayer 推流 / 物理 Audio CD / Wallpaper Engine 与 OBS 浏览器源插件生态
