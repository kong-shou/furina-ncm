# FurinaNCM 交互控件开合动画全面排查与完善方案

> 范围：主分支 `main`（`D:\Gemini work\FurinaNCM`），覆盖 `src/components/`、`src/views/`、`src/App.tsx`、`src/hooks/`、`src/lib/`、`src/styles/`。  
> 状态：**仅设计方案（未修改任何动画代码），待拍板后分批施工。**  
> 硬性性能与风格红线：
> 1. 仅使用 GPU 合成层属性（`transform` / `opacity` / `clip-path`），严禁动画化 `top/left/width/height/margin/box-shadow` 等触发布局重排的属性；
> 2. 全仓严禁使用实时 `backdrop-filter`（扁平二次元与实时 WebGL2 水波均保持零 `backdrop-filter`），保持 1px 香槟金细边与克制水波阻尼质感；
> 3. 完整遵守三档动效（`calm` 静谧 / `ripple` 轻涟 / `vivid` 灵动）与系统级 `prefers-reduced-motion: reduce`，空闲/隐藏时 0 空跑 rAF 与动画。

---

## 一、全局基础设施层共性问题（先治本，收益覆盖全仓）

### 1.1 `useAnimatedPresence`（`src/hooks/useAnimatedPresence.ts`）与 `src/lib/motion.ts`
| 现状问题 | 源码依据 | 表现 |
| :--- | :--- | :--- |
| **退场时长低于 CSS `--dur-exit`，导致退场末尾被提前截断** | `src/lib/motion.ts:28-33` 定义 `popoverExitMs: 110`、`dropdownExitMs: 100`，而 `src/styles/tokens.css:23` `--dur-exit: 115ms`（`vivid` 档 `125ms`） | 浮层/下拉关闭最后 10–25ms 尚在过渡中途即被 `setTimeout` 强制卸载，肉眼看像“半途咔哒消失” |
| **单 rAF 切换 `entering → open` 存在首帧跳闪风险** | `useAnimatedPresence.ts:121-127` 仅做一次 `requestAnimationFrame(() => setState("open"))` | WebView2 / Chromium 在高帧率或首帧合批时可能把 `entering`（`opacity: 0; transition: none`）与 `open` 合并进同一帧，导致首次弹出直接闪现无入场过渡 |
| **未接入 `onTransitionEnd` 精准收尾** | `useAnimatedPresence` 返回了 `onExitComplete`，但全仓所有调用方均未绑定 | 完全依赖固定 timer 卸载，与实际 CSS 过渡结束时机可能错位 |
| **退场期间缺少键盘/焦点防误触（`inert`）** | 各组件仅在 CSS 加 `pointer-events: none` | `closing` 的 115–165ms 窗口内，若焦点仍在弹窗/浮层按钮上，按 `Enter`/`Space` 仍可触发操作 |

### 1.2 `AnchoredPopoverPortal`（`src/components/AnchoredPopoverPortal.tsx`）
| 现状问题 | 源码依据 | 表现 |
| :--- | :--- | :--- |
| **首帧坐标为空时可能产生位置/宽度跳闪** | `AnchoredPopoverPortal.tsx:68, 165-174`：初始 `coords = null` 时 `style={undefined}`，先按 CSS 兜底定位（如 `right: 18px; bottom: 84px` / 默认宽度）挂载，随后 `useLayoutEffect` 才写入真实坐标 | 极快打开或 `matchAnchorWidth`（如搜索联想）时，首帧偶发从兜底位置/宽度闪跳到真实锚点 |
| **固定写死的 `transform-origin` 与实际按钮锚点错位** | `PlayerBar.module.css` 中 `sleepPopover`/`speedPopover`/`qualityPopover`/`queuePopover` 均写死 `transform-origin: bottom right` | 位于播放条中右区的按钮（倍速、睡眠定时、音质）打开/关闭缩放时，浮层会“斜着缩向右下角”而非向按钮方向收敛 |
| **`SignalPathPopover` 重复造轮子未复用 Portal** | `src/components/SignalPathPopover.tsx:140-166` 自建 `coords` 与 `createPortal` | 与其余 5 个浮层的边缘夹紧、视口 resize 响应及首帧隐藏策略不一致 |

### 1.3 弹窗容器架构与圆角/遮罩统一性
| 现状问题 | 源码依据 | 表现 |
| :--- | :--- | :--- |
| **懒加载 `Suspense` 首开吞掉入场动画** | `App.tsx:1062`（`LoginModal`）、`PlayerBar.tsx:2447` / `Settings.tsx`（`AudioDiagnosticsModal`）把 `Suspense` 包在已由 `useAnimatedPresence` 驱动的弹窗内 | 首次点击加载 chunk 期间 `presence` 已从 `entering` 推进为 `open`，chunk 挂载后直接跳到静止态、首开无动画 |
| **视图内弹窗未挂载到 `document.body` Portal** | `Cloud.tsx`（匹配/删除弹窗）、`Downloads.tsx`（`OfflineTagEditModal`/`OfflineDuplicatesModal`）、`Playlist.tsx`（`PlaylistBackupModal`）直接在 View 内联渲染 | `.viewStage` 路由切换动画期间带 `transform`，会临时改变 `position: fixed` 包含块，存在被主区域裁切或层叠错位风险 |
| **缩放期间原生 `1px border + overflow: hidden` 圆角发毛** | `PlayerBar.module.css` 5 个浮层、`LoginModal.module.css`、`Cloud.module.css` 使用原生 `border`，而 `App.module.css`（`.atmosPopover`）与 `SignalPathPopover`/`AudioDiagnosticsModal` 等使用 `::after` 叠层细边 | Windows 125%/150% DPI 下做 `scale(0.965)` 动画帧时，原生 `border + overflow: hidden` 四角偶发亚像素渗色与边线粗细跳动 |
| **模态遮罩色值与浅色主题通透度不统一** | `CommentsDrawer` `rgba(4,12,24,0.42)`、`LoginModal` `rgba(4,12,24,0.56)`、诊断/查重/标签/备份 `rgba(8,16,30,0.56)`、`Cloud` `rgba(4,10,20,0.60)` | 白昼剧场/浅澜下 `0.56–0.60` 遮罩偏沉发灰，且各弹窗观感割裂 |

---

## 二、全仓控件逐项现状排查表

### 2.1 抽屉类（Drawer）
| 控件 | 涉及文件 | 当前机制 | 现状问题 |
| :--- | :--- | :--- | :--- |
| **评论抽屉 `CommentsDrawer`** | `src/components/CommentsDrawer.tsx`<br>`CommentsDrawer.module.css` | `useAnimatedPresence(drawerOpen, { exitMs: modalExitMs })`；右侧 `translate3d(28px→0→22px, 0, 0)` + `opacity` | 1. 440px 宽大抽屉退场仅 `115/125ms` 偏急促；<br>2. 退场期未设 `inert`，键盘可误触内部按钮；<br>3. 内部楼层回复 `FloorSection`（`CommentsDrawer.tsx:194`）直接条件挂载/卸载，展开/收起瞬间跳变无过渡；<br>4. 缺少 `onTransitionEnd` 精准收尾与双 rAF 保护 |

### 2.2 锚定浮层类（Popover / Dropdown）
| 控件 | 涉及文件 | 当前机制 | 现状问题 |
| :--- | :--- | :--- | :--- |
| **播放队列 `queuePopover`** | `PlayerBar.tsx`<br>`PlayerBar.module.css` | `AnchoredPopoverPortal` + `useAnimatedPresence(exitMs: 110, instantExit)` | 1. `popoverExitMs (110ms) < --dur-exit (115/125ms)` 退场截断；<br>2. 原生 `border + overflow: hidden` 缩放边线微抖；<br>3. 首帧 `coords === null` 存在潜在跳位；<br>4. 退场未加 `inert` |
| **音质选择 `qualityPopover`** | `PlayerBar.tsx`<br>`PlayerBar.module.css` | 同上 | 同上 + `transform-origin: bottom right` 与按钮水平位置偏移 |
| **音量调节 `volumePopover`** | `PlayerBar.tsx`<br>`PlayerBar.module.css` | 同上（`align="center"`，悬停/点击混合触发） | 同上（退场截断 + 原生 border + 首帧跳位）；悬停离开 180ms 延迟后关闭，快速反复划过按钮时容易触发进入/退出抖动 |
| **播放倍速 `speedPopover`** | `PlayerBar.tsx`<br>`PlayerBar.module.css` | 同上 | 同上（退场截断 + `transform-origin` 偏右下 + 原生 border） |
| **睡眠定时 `sleepPopover`** | `PlayerBar.tsx`<br>`PlayerBar.module.css` | 同上 | 同上（退场截断 + `transform-origin` 偏右下 + 原生 border） |
| **音频信号链路 `SignalPathPopover`** | `SignalPathPopover.tsx`<br>`SignalPathPopover.module.css` | 自建 `createPortal` + `useAnimatedPresence(exitMs: 110)`；已有 `::after` 细边 | 1. 未复用 `AnchoredPopoverPortal`；<br>2. 退场时长 110ms 截断；<br>3. `coords === null` 首帧按 `right:18px; bottom:84px` 闪跳；<br>4. `transform-origin: bottom right` 与锚点偏离 |
| **顶栏氛围浮层 `atmosPopover`** | `App.tsx`<br>`App.module.css` | `AnchoredPopoverPortal`（`placement="bottom"`）+ `useAnimatedPresence(exitMs: 110)`；已有 `::after` 细边 | 1. 退场时长 110ms 截断；<br>2. 未加 `inert` 防退场键盘误触；<br>3. 首帧 `coords === null` 潜在跳位 |
| **搜索联想下拉 `suggestList`** | `Search.tsx`<br>`Search.module.css` | `AnchoredPopoverPortal`（`matchAnchorWidth`）+ `useAnimatedPresence(exitMs: 100)`；已有 `::after` 细边 | 1. `dropdownExitMs (100ms) < --dur-exit (115/125ms)` 退场截断更明显；<br>2. `onBlur` 硬编码 `140ms` 延迟导致外部点击关闭拖沓；<br>3. `matchAnchorWidth` 首帧 `coords === null` 时宽度按 `fallbackWidth` 再跳到实际宽度 |

### 2.3 模态弹窗类（Modal）
| 控件 | 涉及文件 | 当前机制 | 现状问题 |
| :--- | :--- | :--- | :--- |
| **扫码登录 `LoginModal`** | `LoginModal.tsx`<br>`LoginModal.module.css`<br>`App.tsx` | `useAnimatedPresence(exitMs: 125)` + `Suspense` 懒加载 | 1. `Suspense` 首次加载吞掉入场动画；<br>2. 遮罩关闭绑定 `onClick`（拖拽松手在遮罩会误关，其余弹窗均为 `onMouseDown`）；<br>3. 原生 `border` 非 `::after`；<br>4. 遮罩在浅色主题偏暗；无 `inert` |
| **音频诊断 `AudioDiagnosticsModal`** | `AudioDiagnosticsModal.tsx`<br>`AudioDiagnosticsModal.module.css`<br>`PlayerBar.tsx` / `Settings.tsx` | `useAnimatedPresence(exitMs: 125)` + `Suspense` 懒加载；已有 `::after` 细边 | 1. `Suspense` 首次加载吞掉入场动画；<br>2. 浅色主题遮罩偏暗；无 `inert`；<br>3. 挂载在 `PlayerBar`/`Settings` 下而非统一 `document.body` Portal |
| **离线查重 `OfflineDuplicatesModal`** | `OfflineDuplicatesModal.tsx`<br>`OfflineDuplicatesModal.module.css`<br>`Downloads.tsx` | `useAnimatedPresence(exitMs: 125)`；已有 `::after` 细边 | 1. 在 `Downloads` 视图内部渲染（非 Portal）；<br>2. 浅色主题遮罩偏暗；无 `inert` |
| **标签编辑 `OfflineTagEditModal`** | `OfflineTagEditModal.tsx`<br>`OfflineTagEditModal.module.css`<br>`Downloads.tsx` | 同上 | 同上 |
| **歌单备份 `PlaylistBackupModal`** | `PlaylistBackupModal.tsx`<br>`PlaylistBackupModal.module.css`<br>`Playlist.tsx` | 同上 | 同上 |
| **云盘匹配 / 删除弹窗** | `Cloud.tsx`<br>`Cloud.module.css` | `useAnimatedPresence(exitMs: 125)` | 1. 在 `Cloud` 视图内部渲染（非 Portal）；<br>2. `.modal` 原生 `border + overflow-y: auto` 圆角滚动条贴边、缩放时边线微抖；<br>3. 遮罩 `rgba(4,10,20,0.6)` 全仓最暗；无 `inert` |

### 2.4 沉浸播放页与主题切换（Stage & Backdrop）
| 控件 | 涉及文件 | 当前机制 | 现状问题 |
| :--- | :--- | :--- | :--- |
| **沉浸播放页开合** | `LyricPanel.tsx` / `.module.css`<br>`ImmersiveBackdrop.tsx`<br>`PlayerBar.tsx` / `.module.css`<br>`App.module.css` | 单实例复用 + `flyingCoverPortal`（`body` Portal `z-index: 9999`）FLIP + WAAPI 径向 `clip-path` + `PlayerBar` 按钮/进度条 FLIP | 1. **扁平主题小帽子（`.miniHatPin`）落地闪现**：飞行期父级 `.coverPulse` 设为 `visibility: hidden`，导致 `hatEl` 的 `opacity` 过渡不可见，直到 `590ms` `clearInline` 才突然弹出；<br>2. **固定 `setTimeout` 交接**：高负载丢帧时结束交接可能与 CSS `transition` 差 1–2 帧；<br>3. **`PlayerBar` 硬编码 `320ms` 过渡**：`PlayerBar.module.css:13, 324, 464` 未用 `--dur-ui`/calm 降级变量，`calm` 档下与 `LyricPanel` 的 `120ms` 淡入淡出节奏割裂 |
| **水波主题深浅切换 `OceanBackdrop`** | `OceanBackdrop.tsx` | 620ms WAAPI 水线扫过 + 气泡 | 1. **未遵守 `calm` 档！** `OceanBackdrop.tsx:121` 仅检查 `prefers-reduced-motion`，漏检 `ui.motion === "calm"`，导致静谧档仍播放 620ms 全屏大水浪与气泡；<br>2. **使用 layout 属性 `top` 做动画**（`fromTop → toTop`），应改为纯合成层 `transform: translate3d(0, ..., 0)` |
| **扁平主题切换 `ArkheCurtain`** | `ArkheCurtain.tsx` | 520ms WAAPI 始基力水刃扫幕（纯 `transform` + `opacity`） | 已正确支持 `calm` 与 `prefers-reduced-motion`；可微调 `vivid` 档轻微延长至 `560ms` 保持三档梯度一致 |

### 2.5 视图内折叠 / 工具栏 / 提示条（当前为无动画生硬显隐）
| 控件 | 涉及文件 | 现状问题 |
| :--- | :--- | :--- |
| **`EqEditor` 粘贴 APO 文本面板 & 提示条** | `EqEditor.tsx:297` / `.module.css` | `{pasteOpen ? <div className={styles.pastePanel}>...` **无任何开合过渡**，点击瞬间生硬撑开/塌陷页面；`noticeOk`/`noticeErr` 同理 |
| **`DailyRec` 心动说明栏 / 批量条 / 状态条** | `DailyRec.tsx:310, 328, 372` / `.module.css` | `heartInfoOpen`、`batchMode`、`statusNotice` 均直接条件渲染，曲目表瞬间上下跳变 |
| **`Playlist` 批量条 / 状态条** | `Playlist.tsx` / `.module.css` | `batchMode` 与 `statusNotice` 直接显隐，无过渡 |
| **`History` 清空确认条 / 提示条** | `History.tsx:177` / `.module.css` | `confirmClear` 与 `notice` 直接显隐 |
| **`Settings` 频谱调参展开区** | `Settings.tsx:573` / `.module.css` | `{spectrumMode !== "off" ? <div className={styles.spectrumPanel}>...` 直接显隐 |

---

## 三、《控件开合动画完善方案》统一设计规范

### 3.1 统一动效物理参数与三档时长矩阵
在 `src/styles/tokens.css` 与 `src/lib/motion.ts` 保持唯一单一真源（SSOT），**严格确保 JS 卸载超时 = CSS 退场时长 + 25ms 安全缓冲**（并由 `onTransitionEnd` 提前完成卸载，彻底杜绝截断）：

| 控件类别 | 动效属性（纯合成层） | 进场曲线 / 时长（`ripple` 基准） | 退场曲线 / 时长（`ripple` 基准） | `calm` 档（静谧） | `vivid` 档（灵动） | `prefers-reduced-motion` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **锚定浮层**<br>（音量/音质/倍速/定时/队列/信号链路/氛围） | `opacity` + `translate3d(0, ±shift, 0)` + `scale(0.965→1)` | `--ease-water-flow` (`0.22,1,0.36,1`)<br>**`--dur-ui`: 200ms** | `--ease-water-exit` (`0.4,0,1,1`)<br>**`--dur-exit-pop`: 125ms**<br>（JS 兜底 `150ms`） | 位移 `0px`、缩放 `1`<br>进 `110ms` / 退 `80ms` 纯淡入淡出 | 进 `230ms` / 退 `135ms`<br>`shift: 10px`, `scale: 0.95` | `0ms` 即时显隐 |
| **联想下拉**<br>（搜索建议） | `opacity` + `translate3d(0, -5px→0, 0)` + `scale(0.985→1)` | `--ease-water-flow`<br>**`170ms`** | `--ease-water-exit`<br>**`--dur-exit-drop`: 110ms**<br>（JS 兜底 `135ms`） | 纯淡入淡出 `90ms / 75ms` | 进 `195ms` / 退 `120ms` | `0ms` 即时显隐 |
| **居中模态弹窗**<br>（登录/诊断/查重/标签/备份/云盘） | 遮罩：`opacity`<br>对话框：`opacity` + `translate3d(0, 8px→0, 0)` + `scale(0.965→1)` | `--ease-water-flow`<br>**`--dur-modal`: 220ms**（遮罩 `190ms`） | `--ease-water-exit`<br>**`--dur-exit-modal`: 140ms**<br>（JS 兜底 `165ms`） | 位移 `0px`、缩放 `1`<br>进 `120ms` / 退 `85ms` 纯淡入淡出 | 进 `250ms` / 退 `150ms`<br>`shift: 10px`, `scale: 0.95` | `0ms` 即时显隐 |
| **右侧滑出抽屉**<br>（`CommentsDrawer`） | 遮罩：`opacity`<br>抽屉：`opacity` + `translate3d(24px→0→18px, 0, 0)` | `--ease-water-flow`<br>**`--dur-drawer`: 240ms** | `--ease-water-exit`<br>**`--dur-exit-drawer`: 165ms**<br>（JS 兜底 `190ms`） | 位移 `0px`<br>进 `120ms` / 退 `90ms` 纯淡入淡出 | 进 `270ms` / 退 `180ms`<br>位移 `32px→0→22px` | `0ms` 即时显隐 |
| **行内轻展开区**<br>（楼层回复 / APO 粘贴 / 心动说明 / 批量条 / 频谱调参） | 外层：`grid-template-rows: 0fr→1fr`（仅低频手动点击，内容短小）<br>内层：`opacity` + `translate3d(0, -4px→0, 0)` | `--ease-water-glide`<br>**`190ms`** | `--ease-water-exit`<br>**`130ms`** | 取消 `translateY`，仅 `100ms` 淡入淡出 | 进 `220ms` / 退 `140ms` | `0ms` 即时显隐 |
| **沉浸播放页开合** | Portal 飞行封面 `translate3d + scale` + 背景 `clip-path` + `PlayerBar` FLIP | `520ms`（现有曲线不变，同步修复小帽子延迟显现与 `calm` 底栏 `120ms` 对齐） | `420ms`（`calm` 统一切至 `120ms` 纯淡出） | 全链路 `120ms` 纯淡入淡出（0 空间位移/缩放） | 保持现有水波弹性曲线 | `0ms` 即时切换 |
| **主题切换幕布** | `ArkheCurtain`: `translate3d + opacity`<br>`OceanBackdrop`: 改用 `translate3d(0, ..., 0)` 替代 `top` | `flat: 520ms` / `ocean: 620ms` | — | **统一跳过幕布/水浪动画，直接切换主题** | `flat: 560ms` / `ocean: 650ms` | 直接切换 |

### 3.2 四项核心架构升级细节

1. **升级 `useAnimatedPresence`（双 rAF + `onTransitionEnd` 精准收尾）**：
   - 将进场 `entering → open` 升级为**双 rAF**（第 1 帧提交 `entering` 初始样式，第 2 帧切 `open` 触发稳定过渡），彻底消除 WebView2 首帧跳闪。
   - 退场逻辑：允许组件将 `onExitComplete` 挂在主动画节点 `onTransitionEnd` 上（校验 `event.target === event.currentTarget` 且 `propertyName === "opacity"`），并以 `resolveExitDurationMs(baseMs) + 28ms` 作为兜底 timer，彻底解决退场末尾截断。
   - `MOTION_DURATIONS` 统一按新矩阵对齐：`popoverExitMs: 150`、`dropdownExitMs: 135`、`modalExitMs: 165`、`drawerExitMs: 190`（均自带 25ms 缓冲）。
2. **增强 `AnchoredPopoverPortal`（零跳位 + 动态锚点 `transform-origin` + `inert` 防误触）**：
   - 当 `coords === null` 时自动设置 `visibility: "hidden"`，待 `useLayoutEffect` 首次算完真实坐标后同帧显影，杜绝从右下角/默认宽度闪跳。
   - 根据 `anchor` 中心点与浮层最终 `left/right/top/bottom` 的相对偏移，自动写入内联 CSS 变量 `--popover-origin-x` 与 `--popover-origin-y`（如 `bottom`/`top` 对应 `100%`/`0%`，水平精确指向按钮中心），让所有浮层**真正从触发按钮处生长、向触发按钮处收起**。
   - 当 `presenceState === "closing"` 时自动为浮层容器附加 `inert` 属性（通过 ref 设置 `el.inert = presenceState === "closing"`），实现**鼠标 + 键盘 + 读屏全维度退场防误触**。
   - 将 `SignalPathPopover` 迁移至复用 `AnchoredPopoverPortal`，消除重复坐标代码。
3. **统一模态遮罩与 `document.body` Portal（解决浅色发灰、懒加载跳闪、包含块错位）**：
   - 在 `tokens.css` 新增语义遮罩 token `--bg-scrim`：
     - 浅色主题（白昼剧场 / 浅澜）：`rgba(16, 36, 68, 0.24)`（轻盈清透，不脏不灰）
     - 深色主题（星夜独舞 / 深海）：`rgba(4, 10, 22, 0.52)`（沉稳聚焦）
   - 为所有弹窗（含 `LoginModal`、`AudioDiagnosticsModal`、`OfflineDuplicatesModal`、`OfflineTagEditModal`、`PlaylistBackupModal`、`Cloud` 匹配/删除弹窗）统一：
     - 通过 `createPortal(..., document.body)` 渲染，彻底脱离 `.viewStage` 的 `transform` 层叠影响；
     - 统一改用 `onMouseDown` 判定遮罩外部点击（修复 `LoginModal` 拖选误关）；
     - 统一在 `closing` 态对 `.overlay` 设置 `inert` 防止退场键盘误触；
     - 统一采用 `::after` 1px 金边叠层（`pointer-events: none; z-index: 5`），消除 `PlayerBar` 5 个浮层、`LoginModal`、`Cloud` 弹窗在缩放时的圆角亚像素发毛；
     - 针对 `Suspense` 懒加载弹窗（`LoginModal` / `AudioDiagnosticsModal`）：将 `useAnimatedPresence` 下沉到弹窗内部或仅在组件实际挂载后再启动 `entering → open` 双 rAF，确保**首次懒加载打开同样完整播放入场动画**。
4. **沉浸页 & 主题切换专项打磨**：
   - **`LyricPanel` 扁平主题小帽子**：飞行期将 `.miniHatPin` 的隐藏控制从父级 `.coverPulse { visibility: hidden }` 中解耦（改为只隐藏 `.coverFrame`，让小帽子在封面即将到位前 `240ms` 顺滑淡入并轻微落定），消除落地瞬闪。
   - **`PlayerBar` `calm` 档齐步**：将 `PlayerBar.module.css` 中硬编码的 `320ms` / `340ms` / `360ms` 布局/淡隐过渡统一映射为 `var(--dur-ui)`，并在 `:root[data-motion="calm"]` 下归齐为 `120ms` 纯透明切换。
   - **`OceanBackdrop` 性能与 `calm` 档修复**：`runThemeTransition` 补齐 `useUiStore.getState().motion === "calm"` 拦截直接切换；水线过渡动画由 `top` 改为 `transform: translate3d(0, ..., 0)`，实现 100% 合成层驱动。

---

## 四、建议分批施工改动文件清单（待拍板后执行）

### 第 1 批：底座与公共浮层（最高性价比，一次修复全仓截断/跳闪/误触）
- `src/styles/tokens.css`：新增 `--bg-scrim`、`--dur-exit-pop` / `--dur-exit-drop` / `--dur-exit-modal` / `--dur-exit-drawer` 语义时长 token，校准三档数值。
- `src/lib/motion.ts`：校准 `MOTION_DURATIONS`（补足 25ms 安全缓冲，新增 `drawerExitMs`）。
- `src/hooks/useAnimatedPresence.ts`：升级双 rAF `entering → open` 防首帧跳闪，完善 `onExitComplete` 配合 `onTransitionEnd`。
- `src/components/AnchoredPopoverPortal.tsx`：补齐 `!coords` 首帧隐藏、动态计算 `--popover-origin-x/y`、`closing` 自动置 `inert`、绑定 `onTransitionEnd`。
- `src/components/SignalPathPopover.tsx` & `SignalPathPopover.module.css`：迁移复用 `AnchoredPopoverPortal`。

### 第 2 批：抽屉、浮层与全部模态弹窗统一收口
- `src/components/CommentsDrawer.tsx` & `CommentsDrawer.module.css`：切换 `drawerExitMs`、补 `inert`、`onTransitionEnd`、楼层回复 `FloorSection` 平滑展开/收起。
- `src/components/PlayerBar.tsx` & `PlayerBar.module.css`：5 个浮层改用动态 `transform-origin` + `::after` 1px 金边防缩放毛刺 + `calm` 档底栏过渡时长对齐。
- `src/App.tsx` & `src/App.module.css`：`atmosPopover` 接动态 `transform-origin` 与新退场时长。
- `src/views/Search.tsx` & `src/views/Search.module.css`：联想下拉 `onBlur` 140ms 延迟改 `pointerdown` 外部检测 + 新 `dropdownExitMs`。
- `src/components/LoginModal.tsx` / `.module.css`、`AudioDiagnosticsModal.tsx` / `.module.css`、`OfflineDuplicatesModal.tsx` / `.module.css`、`OfflineTagEditModal.tsx` / `.module.css`、`PlaylistBackupModal.tsx` / `.module.css`、`src/views/Cloud.tsx` / `.module.css`：统一 `document.body` Portal、`--bg-scrim`、`onMouseDown`、`inert`、`::after` 金边及 `Suspense` 首开动画修复。

### 第 3 批：沉浸页细节、主题切换合规与视图内轻展开区
- `src/components/OceanBackdrop.tsx` & `.module.css`：补齐 `calm` 档拦截 + 水线动画由 `top` 迁至 `transform: translate3d`。
- `src/components/LyricPanel.tsx` & `.module.css`：解耦飞行期小帽子与 `coverFrame` 隐藏逻辑、使用 `transitionend` + 兜底 timer 精准交接（不触碰纯文字歌词与 `flyingCoverPortal` 层级）。
- `src/components/EqEditor.tsx` / `.module.css`、`src/views/DailyRec.tsx` / `.module.css`、`src/views/Playlist.tsx` / `.module.css`、`src/views/History.tsx` / `.module.css`、`src/views/Settings.tsx` / `.module.css`：为 APO 粘贴面板、心动说明栏、批量下载条、清空确认条、频谱调参区接入克制的 `grid-template-rows` / `opacity` 展开过渡。

---

## 五、验收检查清单（施工后必跑）
1. `npx tsc --noEmit` 0 errors，`npm test` 全绿（含更新 `src/lib/motion.test.ts` 对新 `MOTION_DURATIONS` 与 `useAnimatedPresence` 双 rAF 状态的单测）；
2. `node scripts/visual-phase24.mjs`（覆盖 `calm / ripple / vivid` + `prefers-reduced-motion` + 0 `backdrop-filter` + 0 空闲 rAF）；
3. 实机检查四套主题（白昼剧场 / 星夜独舞 / 浅澜 / 深海）下：所有浮层首开无跳闪、退场无半途截断、关闭期间点击/回车无误触、圆角细边无发毛、`calm` 档水波切换无多余波浪动画。
