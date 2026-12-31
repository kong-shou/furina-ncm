# FurinaNCM × LumenBar 开发交接文档

- **交接时间**：2026-12-30（会话 `GB-7148-2A78-A151`，执行者：Gemini）
- **触发原因**：API/工具额度耗尽，需将双端当前进展、已部署产物、构建红线与 P1 接力点完整交接。

---

## 一、双端基线与部署状态

### 1. FurinaNCM（`<repo>`）
- **最新 SeedLine 节点**：`ev_0034 [feat]`（P0 音频增强专题 #1–#5 全部收官）
- **最近验证结果**：
  - Rust：`cargo test` 136/136 通过，`cargo clippy --all-targets` 0 warning（共 69 个 Tauri IPC 命令）
  - 前端：`pnpm test` 100/100 通过，`pnpm build` 0 error / 0 warning
- **已部署安装包内二进制**：`<install dir>\furina-ncm.exe`
  - 大小：`9,706,496` 字节（`9.26 MB`，已内嵌最新 `dist/`）
  - SHA256：`D4D415F45CDD273473B356D5B3F9DE6BF155991597A9A72CE982FACA4C7AC295`
  - 状态：覆盖时检测到运行中进程，已热替换并自动重启。

### 2. LumenBar（`<lumen-bar repo>`）
- **最新 SeedLine 节点**：`ev_0009 [feat]`
- **最近验证结果**：`cargo test --locked` 68/68 通过，`--smoke-test` 通过，Release 编译通过
- **已部署二进制**：`<LumenBar install dir>\lumen-bar.exe`
  - 大小：`2,456,064` 字节（`2.34 MB`）
  - SHA256：`782F79E726A0842D1CDC8D204851BA0BC8A1C84DA2DE32E6EA6CF17CB5C25BFB`

---

## 二、本会话完成清单

1. **LumenBar 侧（P1 #10 前置协同）**
   - `NativeLyricFeed v1` 向后兼容扩展：`ruby` / `romaji`（含逐字聚合）、`instrumental` 标识与 `playback_rate` 倍速时钟同步。
   - 新增 `LyricPhoneticMode`（`Auto` / `Ruby` / `Romaji` / `Off`）配置与右键菜单切换，支持 NetEase `romalrc` 对齐与 Direct2D 悬浮窗双行注音/纯音乐渲染。
2. **FurinaNCM · P0 #2（WASAPI 设备枚举与热切换）**
   - 新增 `src-tauri/src/audio/devices.rs` 与 `list_audio_devices` / `set_audio_device` IPC，持久化 `audio_device`；播放中热切换、拔出自动回退 `auto`、重连恢复与独占冲突降级；`Settings.tsx` 与 `SignalPathPopover.tsx` 接入设备选择与刷新。
3. **FurinaNCM · P0 #3（10 段参数 EQ & AutoEQ 导入）**
   - 新增 `src-tauri/src/audio/eq.rs`、RBJ Biquad 频响峰值估算与自动防削波 headroom、Equalizer APO / AutoEQ `.txt` 解析器与 `libmpv` `af=lavfi` 滤镜链实时下发；前端新增 `src/lib/eq.ts` 与 `src/components/EqEditor.tsx`（SVG 曲线预览 + 7 套预设 + 导入）。
4. **FurinaNCM · P0 #4（ReplayGain 响度均衡 & 倍速播放）**
   - 支持 `replaygain`（`no` / `track` / `album`、`replaygain-preamp`、`replaygain-clip=no`）与 `0.5x–2.0x` 倍速播放（`player_set_speed` IPC、切歌保持开关、引擎与 `LumenFeedHost` 同步 `playback_rate`）；前端 `PlayerBar` 新增倍速胶囊弹层，`LyricPanel` / 进度条 / `WebAudio` 按倍速插值。
5. **FurinaNCM · P0 #5（无声快速排查向导与脱敏诊断导出）**
   - 新增 `src-tauri/src/audio/diagnostics.rs` 与 `get_audio_diagnostics` / `apply_audio_diagnostic_fix` / `export_audio_diagnostics_file` IPC；严格脱敏（清洗 `MUSIC_U`、`__csrf`、`Cookie`/`Set-Cookie`、`Authorization`/`Bearer` 与用户名路径）；前端新增 `AudioDiagnosticsModal.tsx` 并接入设置页与信号链路浮层。

---

## 三、关键工程红线（接力必读）

- **严禁直接用裸 `cargo build --release` 覆盖 FurinaNCM 安装目录**：缺少 `tauri/custom-protocol` 特性不会内嵌 `dist/`，会导致启动后误连 `localhost:1420` 报 `ERR_CONNECTION_REFUSED`。
  - 推荐构建命令：`cd <repo>\src-tauri && cargo build --release --features tauri/custom-protocol`（先确保 `pnpm build` 已产出最新 `dist/`；`pnpm tauri build` 在当前环境受 `node_modules` junction 挂载点限制）。
- **SeedLine 规范**：`.project-log/events.jsonl` 只追加不改写；每次代码改动后追加一条节点并增量维护 `AGENT_MAP.md`。
- **架构约束**：零后台轮询、禁用动态 CSS `backdrop-filter`、持久化收口在 `%APPDATA%\FurinaNCM\furina.db` 单库。

---

## 四、后续待办接力顺序（见 `<repo>\ROADMAP_TODO.md`）

1. **P1 #6 · 睡眠定时器**：复用 250ms tick 线程检查截止时间戳，支持 15/30/45/60 分钟/自定义与「播完当前曲暂停」。
2. **P1 #7 · 本地播放历史页**：`furina.db` 新增 `play_history` 表（滚动上限如 2000 条）与按日期筛选视图。
3. **P1 #8 · 队列尾连续推荐续播**：队尾预加载窗口拉取相似/心动推荐并去重追加。
4. **P1 #9–#11 · 双端歌词与搜索增强**：TTML 逐字与侧车/AMLL/LRCLIB 回退、FurinaNCM 侧注音/协议发送联调、简繁与罗马音检索。
5. **P2 #12–#13 & P3 #14**：`.ncm` 解密、本地目录扫描/标签编辑/查重/歌单备份、MV 播放与 `audio-delay` 微调。
