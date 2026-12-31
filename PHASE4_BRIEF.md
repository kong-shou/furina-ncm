# FurinaNCM Phase 4 任务简报：扫码登录修复 + 1:1 视觉重构

> 项目根目录：`<repo>`
> 参考设计图（必看）：
> - 浅澜预期效果：`<repo>\assets\ref_shallows.jpg`
> - 深海预期效果：`<repo>\assets\ref_deep.jpg`

---

## 任务一（最高优先级）：彻底修通网易云扫码登录

**现象**：真机运行 `furina-ncm.exe` 打开扫码登录，扫描二维码一直提示「二维码已失效 / 无法登录」，点击刷新二维码也无效。

**排查与修复要求**：
1. 全面检查 `src-tauri/src/api/crypto.rs`、`client.rs`、`auth.rs`、`commands/auth.rs` 以及前端 `LoginModal.tsx`、`stores/library.ts`、`lib/env.ts`：
   - 核查 `weapi` RSA 模幂与 AES-CBC 随机 16 字节密钥反转/填充、POST 表单 `params` & `encSecKey` URL 编码。
   - 核查 `/weapi/login/qrcode/unikey`（`type: 1` 或 `type: 3`）、二维码内容是否严格为 `https://music.163.com/login?codekey=<unikey>`、`/weapi/login/qrcode/client/login` 参数与 Cookie/设备头（如 `os=pc`）。
   - 核查前端 `isTauri()` 判定与 `tauri.conf.json`（`withGlobalTauri` 或 `@tauri-apps/api/core` `invoke`）是否导致桌面端误走了浏览器演示占位二维码。
2. **必须真实联网验证**：
   - 修复后实际调用一次网易云 `/weapi/login/qrcode/unikey` 获取真实 `unikey`，紧接着调用 `/weapi/login/qrcode/client/login` 轮询一次，确认返回 `code: 801`（等待扫码）而非 `800`（失效）或报错。
   - 确认 `code: 803` 登录成功时的 `MUSIC_U` / `__csrf` Cookie 提取、加密落盘与 `/user/account` 校验链路无误。

---

## 任务二：1:1 对照 `assets/ref_shallows.jpg` & `assets/ref_deep.jpg` 重塑主界面 UI

彻底抛弃旧版厚重密挤的后台卡片风格，严格对齐两张参考图的通透二次元水光美学：

1. **无边框自定义窗口 + 1px 香槟金圆角外框**：
   - `src-tauri/tauri.conf.json` 设置 `decorations: false`，并在 `capabilities/default.json` 补齐窗口拖拽、最小化、最大化、关闭权限。
   - 顶栏支持拖拽移动窗口，右上角提供极简最小化/最大化/关闭按钮（关闭保持真销毁 `WebviewWindow` 退居托盘）。
2. **左侧清爽导航栏（约 190–210px 宽，轻透玻璃底）**：
   - 顶部：水滴线性 Logo + `FurinaNCM`（无多余副标题）。
   - 中部：极简单列图标 + 文字菜单（`每日推荐`、`我喜欢`、`收藏夹`、`关注`、`搜索`、`下载管理`、`音乐云盘`、`个性化`），选中态左侧 3px 亮蓝竖条 + 轻透高亮底，去掉所有大块分组标题。
   - **底部**：删除原左下角大块访客/扫码卡片！**左下角仅放一个精致的 `浅澜 | 深海` 切换胶囊**（配极简水滴图标）。
3. **极简顶栏（约 52px 高）**：
   - 左：`<` `>` 前进后退箭头 + 圆角半透搜索框（`搜索音乐、歌手、歌单...`，回车/输入直达搜索视图）。
   - 右：圆形用户头像（点击打开扫码登录弹窗或账号菜单）+ 氛围/通知图标（点开轻浮层调时间/天气/动效，不在顶栏堆满胶囊）+ 设置齿轮图标 + 窗口三键。
4. **中间主内容区（通透直出云海 / 深海光束与 20% 玻璃感微倾波浪水线）**：
   - **顶部 Banner 卡**：左侧大标题 `每日歌曲推荐` + 副标题 `根据你的音乐口味 · 每天 06:00 更新` + `播放全部` 实心蓝胶囊 + `心动模式` 描边胶囊；右侧自然融合淡入清澈水波焦散纹理。
   - **通透表格式曲目列表**：列为 `序号 | 歌曲 | 歌手 | 专辑 | 时长 | 红心 | 音质细边徽标（Hi-Res / FLAC）`，直接浮在通透的天空云海（浅澜）/ 深海光束（深海）背景上，行间仅用极淡细线分隔，不做厚重不透明白卡片。
   - 调优 `OceanEngine` 与水线层：浅澜上半部晴空白云清澈明亮、底部 20% 呈现晶莹自然波浪玻璃水线，第 5–6 行自然半浸水下；深海顶部透入柔和丁达尔光束、深邃通透不发灰。
5. **右侧「正在播放」栏（约 290–310px 宽）**：
   - 顶部 `正在播放` 标题 + 中上**超大方形专辑封面（1px 香槟金圆角饰边相框）** + 下方居中 **歌名 & 歌手** + 再下方居中 **4–5 行优雅逐字歌词**（当前行高亮带 `♪ ... ♪`，上下行柔和淡出，rAF 本地插值零高频 IPC）。
6. **底部通透播放条（约 72px 高）**：
   - 左：小封面 + 歌名/歌手 + `Hi-Res` 小标 + 红心。
   - 中：上排控制按钮（随机 / 上一首 / 实心蓝圆播放暂停 / 下一首 / 循环 / 心动或歌词），下排细长居中进度条（左当前时间、右总时长）。
   - 右：音量图标 + `Hi-Res 无损 / 24bit/96kHz` 双行细边徽标 + 播放列表按钮。
7. 严格遵守性能红线（动态 WebGL2 背景上禁止实时 `backdrop-filter`），所有已有 M1–M3 功能视图（搜索、歌手、关注、下载、云盘、设置）保持可用且视觉风格统一。

---

## 任务三：全量验证、视觉对比验收与 Release 出包

1. 运行 `cd src-tauri && cargo test`、`cargo clippy --all-targets`、`pnpm test`、`pnpm build` 全部通过（0 error）。
2. 无头浏览器截取 `1280×800` 截图至 `<repo>\visual-checks\redesign\`（至少 `shallows_main.png`、`deep_main.png`、`login_modal.png`），**亲自对比 `assets/ref_shallows.jpg` 与 `assets/ref_deep.jpg`** 审查微调，直至还原度高、无遮挡无溢出无 Console Error。
3. 结束可能占锁的 `furina-ncm.exe` 进程后，运行 **`pnpm tauri build --no-bundle`** 产出真正内嵌 `dist/` 的独立可执行文件 `src-tauri/target/release/furina-ncm.exe`。
4. 在 `DELIVERY.md` 追加 `## Phase 4 (QR Login Fix & Visual Redesign)` 结构化交付记录（含 `Status: done`、扫码登录真实联网返回 `code: 801` 验证结果、UI 重构说明、测试与 Release 产物体积），增量更新 `AGENT_MAP.md`，追加 SeedLine 事件节点（切勿 `git push`）。聊天回复保持简短。
