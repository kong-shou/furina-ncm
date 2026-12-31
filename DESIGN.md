# FurinaNCM 视觉与交互设计规范（DESIGN）

> 以「水深」与芙宁娜（Furina）清澈水光意象为视觉锚点，兼顾扁平二次元美学、高个性化定制空间与低 GPU 渲染预算。

## 1. 美学基调与克制原则

- **扁平二次元美学**：大面积通透色块与清晰信息层级，不做厚重拟物阴影或花哨装饰。
- **1px 饰金细边（克制使用）**：香槟金细线仅用于**主窗口外框、专辑封面相框、无损音质徽标、激活浮层/菜单**；常规歌单分割线与侧边栏分界采用低对比水蓝灰。
- **纯主题名控件**：主题切换胶囊直接展示 `浅澜` / `深海`（可配极简水滴图标），不加冗余动词。
- **可读性优先**：水纹、云层与光束始终压在内容层之下，曲目列表与逐字歌词文字对比度优先保障。

---

## 2. 水深双主题构图与光学设计

### 2.1 浅澜（`shallows` — 浅蓝色主题 + 20% 微倾半浸水面）
- **去纯白原则**：主界面不采用刺眼纯白，统一使用清透浅天蓝与晴湾浅蓝作为界面基调。
- **水上 80%**：真实晴空渐变（高空蔚蓝向海平亮天蓝过渡）、柔和白云与高空太阳柔光晕，避免均匀发白感。
- **水下 20%**：底部约 20% 处切入一条带有轻微倾角（约 `5°`）与自然弧度的半透明玻璃水线（Meniscus），覆盖下端曲目与底部播放条区域；水线下方呈现清澈青蓝浅水、柔和焦散光纹与细微气泡。

### 2.2 深海（`deep` — 完全潜入深水视角）
- **深水纵深**：镜头完全没入水下，底部为静谧午夜深海蓝，向顶部自然过渡至深潜海蓝。
- **水下光束**：顶部透入柔和的丁达尔效应光束（God Rays）与远方水面微弱焦散闪烁，向下柔和衰减，点缀极稀疏的细微上浮气泡。

---

## 3. 核心色板与 CSS Design Tokens

| 语义角色 | 浅澜（`shallows`） | 深海（`deep`） | 使用场景 |
| :--- | :--- | :--- | :--- |
| **主画布底色 (`--bg-canvas`)** | `#DCEEFF` | `#08111F` | 静态模式主画布 / 天光基调兜底 |
| **侧边栏 (`--bg-sidebar`)** | `#CBE4FA` | `#0B1628` | 左侧导航区 |
| **卡片与容器 (`--bg-surface`)** | `#E6F3FF` | `#101E34` | 歌单卡片、搜索框、设置分组 |
| **悬停 / 选中态** | `#C5E0FA` / `#B3D6F7` | `#172A47` / `#1E375C` | 列表行悬停与当前播放高亮 |
| **底部播放条 (`--bg-playerbar`)** | `rgba(218, 238, 255, 0.78)` | `rgba(11, 22, 40, 0.84)` | 底部半透明控台 |
| **主文字 / 次级 / 弱化** | `#0F2742` / `#3A5A7E` / `#6F8EAE` | `#E9F2FC` / `#8CA6C7` / `#557091` | 歌名、歌手专辑、时长与序号 |
| **主强调色 (`--accent`)** | `#1677E6`（可由 `--user-accent` 覆盖） | `#4FA8FF`（可由 `--user-accent` 覆盖） | 播放按钮、进度条、激活胶囊 |
| **饰金主色 / 外框线** | `#C8A86B` / `rgba(200, 168, 107, 0.44)` | `#D8BC82` / `rgba(216, 188, 130, 0.30)` | 1px 窗口外框、封面相框 |
| **红心收藏** | `#E54D6E` | `#FF6B8B` | 「我喜欢」红心激活态 |
| **无损 / Hi-Res 徽标** | `#967332` / `rgba(200, 168, 107, 0.16)` | `#E3C78C` / `rgba(216, 188, 130, 0.14)` | `FLAC` / `Hi-Res` / `母带` 标签 |
| **逐字歌词（已唱 / 未唱）** | `#1677E6` / `rgba(15, 39, 66, 0.36)` | `#69BAFF` / `rgba(233, 242, 252, 0.32)` | 页内 YRC 逐字高亮推进 |

### 标准 CSS 变量模板（`src/styles/tokens.css`）

```css
:root {
  --user-surface-alpha: 0.78;
  --user-backdrop-blur: 0px; /* 动态背景开启时默认关闭实时 blur，静态模式可开启 */
  --radius-sm: 6px;
  --radius-md: 10px;
  --radius-lg: 14px;
  --radius-pill: 999px;
  --border-width: 1px;
  --ease-water: cubic-bezier(0.22, 1, 0.36, 1);
}

:root[data-theme="shallows"] {
  color-scheme: light;
  --bg-canvas: #DCEEFF;
  --bg-sidebar: #CBE4FA;
  --bg-surface: #E6F3FF;
  --bg-surface-hover: #C5E0FA;
  --bg-surface-active: #B3D6F7;
  --bg-panel-glass: rgba(226, 242, 255, 0.56);
  --bg-playerbar: rgba(218, 238, 255, 0.78);
  --text-primary: #0F2742;
  --text-secondary: #3A5A7E;
  --text-muted: #6F8EAE;
  --accent: var(--user-accent, #1677E6);
  --accent-soft: color-mix(in srgb, var(--accent) 14%, transparent);
  --gold-trim: #C8A86B;
  --gold-border: rgba(200, 168, 107, 0.44);
  --border-subtle: rgba(15, 39, 66, 0.10);
  --heart-active: #E54D6E;
  --badge-lossless-fg: #967332;
  --badge-lossless-bg: rgba(200, 168, 107, 0.16);
  --lyric-passed: var(--accent);
  --lyric-upcoming: rgba(15, 39, 66, 0.36);
}

:root[data-theme="deep"] {
  color-scheme: dark;
  --bg-canvas: #08111F;
  --bg-sidebar: #0B1628;
  --bg-surface: #101E34;
  --bg-surface-hover: #172A47;
  --bg-surface-active: #1E375C;
  --bg-panel-glass: rgba(11, 22, 40, 0.54);
  --bg-playerbar: rgba(11, 22, 40, 0.84);
  --text-primary: #E9F2FC;
  --text-secondary: #8CA6C7;
  --text-muted: #557091;
  --accent: var(--user-accent, #4FA8FF);
  --accent-soft: color-mix(in srgb, var(--accent) 18%, transparent);
  --gold-trim: #D8BC82;
  --gold-border: rgba(216, 188, 130, 0.30);
  --border-subtle: rgba(233, 242, 252, 0.08);
  --heart-active: #FF6B8B;
  --badge-lossless-fg: #E3C78C;
  --badge-lossless-bg: rgba(216, 188, 130, 0.14);
  --lyric-passed: color-mix(in srgb, var(--accent) 84%, #FFFFFF);
  --lyric-upcoming: rgba(233, 242, 252, 0.32);
}
```

---

## 4. 「潜水 / 上浮」主题过渡动画

- **潜水（`浅澜 → 深海`，约 550–700 ms）**：底部 20% 处微倾 SVG 波浪线沿 `--ease-water` 缓动自下而上扫过全屏，通过 `clip-path` 实时裁切切换双主题；水线掠过顶部后淡入深海丁达尔光束，伴随 3–5 颗瞬态上浮气泡，结束后立即销毁临时过渡节点。
- **上浮（`深海 → 浅澜`，约 550–700 ms）**：水线携带细微水面高光自顶向下退回底部 20% 处，在终点附带轻微阻尼回弹。

---

## 5. 时间 × 天气氛围系统（与水深正交解耦）

| 维度 | 档位 | 表现要点 |
| :--- | :--- | :--- |
| **时间流转** | `晨曦`（05:30–08:00）/ `晴昼`（08:00–16:30）/ `落日`（16:30–19:00）/ `星夜`（19:00–05:30） | 决定天空色温、太阳/月亮位置与深海顶部透射光束色调；支持跟随本机时间、手动锁定或日落自动潜入深海 |
| **天气状态** | `晴朗` / `多云` / `微雨` / `星晴`（夜间专属） | 决定云量、水面扰动与微雨同心涟漪；默认离线预设/手动切换，可选每 2–3 小时低频同步公开免密天气接口（如 Open-Meteo） |

---

## 6. 动态光影三档个性化与性能红线

背景层封装为独立组件 `<OceanBackdrop />`（M1 先以纯 CSS + 静态 SVG 水线落地，M2/M3 无痛升级至低分辨率 WebGL2 着色器）。

| 动效档位 | 渲染规格 | 前台 GPU 预算 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **静谧** | 静态时间/天气海景 + 仅保留潜水/上浮切换过渡 | ~0% | 极致省电或低配核显 |
| **轻涟（默认）** | 单 Pass WebGL2，`0.35x–0.5x` 分辨率、`30 FPS` 限帧（双层焦散干涉 + 柔和丁达尔光束 + 20% 微荡水线）；失焦 3 秒自动冻结 | 1% – 3% | 日常听歌与视觉平衡 |
| **灵动** | `60 FPS` 流畅水光、云层缓动与微雨同心涟漪（可选关闭失焦冻结） | 3% – 6% | 副屏挂机欣赏 |

### 强制性能红线
1. **禁止在动态背景上叠加全屏实时 CSS `backdrop-filter`**：动态模式下 UI 面板使用半透明微色调玻璃（`--bg-panel-glass`）+ 1px 描边；仅在 `静谧` 静态模式下允许启用高半径 `backdrop-filter`。
2. **后台零开销**：主窗口关闭即销毁 WebView2，所有背景与光学渲染随之释放，后台常驻严格 0% GPU。
3. **失焦自动定格**：默认监听窗口 `blur`/最小化事件，失焦超过 3 秒自动停止渲染循环，避免与前台高负载任务或游戏抢占 GPU 3D 队列。
