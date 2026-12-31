# FurinaNCM — Phase 24 Global Motion System Specification

> **Scope**: `<repo>`  
> **Applies to**: All four themes (`白昼剧场`, `星夜独舞`, `浅澜`, `深海`), all three motion tiers (`calm`, `ripple`, `vivid`), and OS `@media (prefers-reduced-motion: reduce)`.  
> **Design Philosophy**: Hydro-Damped Spring — fluid, responsive, and physically alive, while remaining disciplined, calm, and zero-clutter.

---

## 1. Core Principles & Engineering Red Lines

1. **Compositor-Only Motion**: Animate strictly GPU-composited properties (`transform`, `opacity`, `clip-path`) plus lightweight color/border transitions (`color`, `background-color`, `border-color`). Never animate `width`, `height`, `top`, `left`, `padding`, `margin`, `box-shadow` spread/blur, or dynamic `backdrop-filter`.
2. **Zero Third-Party Motion Dependencies**: Built purely on CSS Custom Properties, CSS `linear()` spring easing (with `cubic-bezier` fallback), Web Animations API (WAAPI), and lightweight React hooks (< 3 KB gzipped total).
3. **Zero Idle CPU / GPU Overhead**:
   - `LyricPanel` must maintain **0 `requestAnimationFrame` ticks** while paused or when lyrics are empty.
   - Global document visibility pause (`:root[data-paused="true"]`) suspends ambient repeating CSS animations when the window is hidden.
   - Close-to-tray `WebviewWindow` destruction remains untouched.
4. **Zero Interference with Virtualization**: Non-virtualized surfaces may use subtle first-screen entrance choreography; `@tanstack/react-virtual` lists (`Playlist`, `Downloads`) must never attach entrance delays or transform jumps to recycled rows.
5. **Graceful Interruption & Zero Deadlocks**: Every animated popover and modal supports rapid open -> close -> reopen interruption, disables `pointer-events` while exiting (`data-state="closing"`), and guarantees unmount via fallback timeout even when `transitionend` / `animationend` is skipped (e.g. `calm` mode, `prefers-reduced-motion`, or backgrounded tab).
6. **Copy & Theme Purity**: No forbidden terminology in UI strings. Preserve all Phase 23 fixes (`BUG-01` through `BUG-11`).

---

## 2. Motion Token Architecture (`src/styles/tokens.css` & `src/styles/base.css`)

### 2.1 Easing Curves

| Token | Curve Definition | Intended Use |
| :--- | :--- | :--- |
| `--ease-water` / `--ease-water-flow` | `cubic-bezier(0.22, 1, 0.36, 1)` | Critically damped deceleration: view transitions, popovers, cover crossfades, card hover zoom |
| `--ease-water-glide` | `cubic-bezier(0.2, 0.9, 0.25, 1)` | Smooth continuous gliding: shared sliding indicators, tabs, lyric active-line transitions |
| `--ease-water-spring` | `cubic-bezier(0.22, 1, 0.36, 1)` + `@supports (animation-timing-function: linear(0, 1))` spring `linear(...)` (~3.5% overshoot) | Tactile settlement: sliding capsules, switches, sidebar indicator in `ripple` / `vivid` |
| `--ease-water-press` / `--ease-water-tactile` | `cubic-bezier(0.32, 1.42, 0.56, 1)` | Crisp tactile rebound: play/pause button, heart pulse, primary actions |
| `--ease-water-exit` | `cubic-bezier(0.4, 0, 1, 1)` | Fast, clean dismissal: popover exit, modal exit, collapsing suggestion lists |

### 2.2 Three-Tier Motion Contract

| Token | `calm` / `prefers-reduced-motion` | `ripple` (Default) | `vivid` |
| :--- | :--- | :--- | :--- |
| `--dur-instant` | `0ms` | `90ms` | `90ms` |
| `--dur-micro` | `90ms` (`0ms` reduced) | `140ms` | `150ms` |
| `--dur-ui` | `120ms` (`0ms` reduced) | `210ms` | `240ms` |
| `--dur-view` | `110ms` (`0ms` reduced) | `190ms` | `230ms` |
| `--dur-modal` | `130ms` (`0ms` reduced) | `220ms` | `260ms` |
| `--dur-exit` | `90ms` (`0ms` reduced) | `140ms` | `160ms` |
| `--dur-indicator` | `0ms` | `230ms` | `270ms` |
| `--motion-view-shift` | `0px` | `7px` | `10px` |
| `--motion-nav-shift` | `0px` | `12px` | `16px` |
| `--motion-pop-shift` | `0px` | `8px` | `10px` |
| `--motion-lift` | `0px` | `-2px` | `-3px` |
| `--motion-press` | `1` | `0.96` | `0.94` |
| `--motion-pop-scale` | `1` | `0.965` | `0.95` |
| `--motion-stagger-step` | `0ms` | `22ms` | `30ms` |

- `calm` removes spatial displacement, scaling, and ambient repeating animations (such as equalizer bars and vinyl spin), retaining only short opacity/color transitions so interactive state remains legible.
- `@media (prefers-reduced-motion: reduce)` collapses all durations to near-zero and short-circuits JS animation hooks (`exitMs = 0`, instant sliding indicator).

---

## 3. Reusable Motion Primitives

### 3.1 `src/lib/motion.ts`
- `MOTION_DURATIONS`: canonical JS fallback exit durations (`popoverExitMs: 150`, `modalExitMs: 170`, `toastExitMs: 140`).
- `isReducedMotionPreferred()`: checks `document.documentElement.dataset.motion === "calm"` and `window.matchMedia("(prefers-reduced-motion: reduce)")`.
- `isZeroDurationMotion()`: checks OS `prefers-reduced-motion: reduce` (used to short-circuit unmount timers immediately).
- `computeNavDirection(prevNav, nextNav, order, historyDelta)`: deterministic direction classifier returning `"forward" | "back" | "up" | "down" | "fade"` based on sidebar order and history stack traversal.
- `computeIndicatorMetrics(containerRect, targetRect, orientation)`: pure geometry helper with zero-rect / hidden guards returning `{ x, y, width, height, visible }`.
- `clampStaggerIndex(index, max = 4)`: caps stagger slots to keep first-screen choreography under 120ms.

### 3.2 `src/hooks/useAnimatedPresence.ts`
- Input: `(open: boolean, options?: { exitMs?: number })`
- Output: `{ mounted: boolean; state: "entering" | "open" | "closing" }`
- Behavior:
  - Opening mounts immediately in `"entering"`, promotes to `"open"` on the next animation frame (ensuring initial CSS frame paints before transitioning).
  - Closing switches to `"closing"` (with `pointer-events: none` applied in CSS) and schedules unmount after `exitMs` (or `0ms` when reduced motion is active).
  - Re-opening mid-exit cancels the pending unmount timer immediately and transitions back to `"open"` without remounting or losing DOM state.
  - Strictly clears all timers and rAF handles on unmount and under React 19 StrictMode double-effect invocation.

### 3.3 `src/hooks/useSlidingIndicator.ts`
- Input: `(containerRef, activeKey, options?: { orientation?: "horizontal" | "vertical"; deps?: readonly unknown[] })`
- Output: `{ indicatorRef, ready: boolean, visible: boolean, style: CSSProperties }`
- Behavior:
  - Measures `[data-indicator-key]` or `[data-active="true"]` inside `containerRef` using `offsetLeft/offsetTop/offsetWidth/offsetHeight` (relative to container padding box, immune to ancestor transforms).
  - Positions the indicator exclusively with `transform: translate3d(x, y, 0)` and exact dimensions, skipping transition on initial mount (`data-ready="false"` -> `"true"` after first paint) so there is zero startup slide-in jump.
  - Re-measures on `ResizeObserver` and dependency changes (e.g. sidebar module customization), hiding cleanly (`opacity: 0`) when the active target is absent or has a zero rect (`width === 0 || height === 0`).

### 3.4 `src/components/PlayingBars.tsx`
- Three-bar restrained equalizer indicator (`scaleY`-only GPU keyframes), driven by `playing: boolean` and automatically paused under `calm`, `prefers-reduced-motion`, or `:root[data-paused="true"]`.

---

## 4. Component Choreography Map

### 4.1 App Shell & Directional View Transitions (`src/App.tsx`, `src/stores/ui.ts`, `src/App.module.css`)
- **Sidebar Glide Indicator**: Single shared vertical accent droplet bar inside `.navScroll` driven by `useSlidingIndicator`, plus smooth `.navDiamond` rotation/opacity settle in flat themes.
- **Theme Capsule Sliding Pill**: Shared pill indicator inside `.themeCapsule` gliding cleanly between `白昼剧场`/`星夜独舞` or `浅澜`/`深海`.
- **Topbar Drag Handle**: Replace `width`/`height` CSS transitions on `.topbarEdgeGlow` and `.topbarDragPill` with GPU `transform: scaleX(...)` transitions.
- **Directional View Stage**: `useUiStore` tracks `navDirection` (`"up" | "down" | "forward" | "back" | "fade"`). `.viewStage` maps `data-dir` to directional GPU entrance keyframes (`translate3d`). To remain seamless with `React.lazy` Suspense chunks, `<Suspense>` renders an empty non-flashing shell so loaded views animate in once cleanly without double-flash.
- **Global Visibility Pause**: `App.tsx` synchronizes `document.hidden` to `document.documentElement.dataset.paused = "true" | "false"`.

### 4.2 Popover & Modal Enter + Exit Choreography
All 5 PlayerBar popovers (`SignalPathPopover`, Sleep Timer, Speed, Quality, Queue) and all 6 Modals (`LoginModal`, `OfflineTagEditModal`, `OfflineDuplicatesModal`, `PlaylistBackupModal`, `AudioDiagnosticsModal`, `Cloud` Match/Delete modals) adopt `useAnimatedPresence`:
- `data-state="entering"` / `"open"`: enter along `--ease-water-flow` (`opacity: 0 -> 1`, `translate3d(0, var(--motion-pop-shift), 0) scale(var(--motion-pop-scale)) -> identity`).
- `data-state="closing"`: fast exit along `--ease-water-exit` (`var(--dur-exit)`), with **`pointer-events: none`** enforced on both overlay and dialog/popover so rapid clicks immediately pass through to underlying controls or sibling popovers.
- Mutual-switch in `PlayerBar`: opening popover B closes popover A smoothly while A cannot intercept clicks or visually stack above B (`z-index` of active popover > closing popover).

### 4.3 PlayerBar Living Details (`src/components/PlayerBar.tsx`, `PlayerBar.module.css`)
- **Cover Crossfade**: Reusable `CrossfadeCover` (or dual-layer image stack with `max 2` layers and deterministic cleanup on load/timeout) fades new track artwork over the previous cover without height collapse or residual stacked `<img>` nodes.
- **Play/Pause Icon Morph**: Layered Play & Pause glyphs inside `.playBtn` cross-rotate/scale (`scale(0.68) rotate(±22deg)` <-> `scale(1) rotate(0deg)`) on state change.
- **Progress Bar & Salon Member**: Hover thickens track via `scaleY` (no `height` layout shift); Salon member switch in flat theme triggers a clean 180ms spring pop-in (`salonPopIn`); drag applies subtle damped feedback.
- **Heart & Mode Feedback**: Heart retains spring pulse + subtle `vivid`-tier radial ring pseudo-element; Play mode button applies micro-rotation transition on icon swap.

### 4.4 LyricPanel Living Details (`src/components/LyricPanel.tsx`, `LyricPanel.module.css`)
- **Cover Crossfade + Flat Vinyl Harmony**: Same clean `CrossfadeCover` in `.coverFrame`; `.vinylPeek` glides out smoothly when playing and tucks gently back when paused using `transform` + `animation-play-state: paused` (preserving rotation angle).
- **Zero-Jump Active Line Styling**: Reserve consistent horizontal/vertical padding across `.line` items in flat mode so switching `data-state="active"` never changes line height or shifts neighboring lines.
- **Damped Active-Line Centering**: Trigger smooth damped centering scroll strictly when `active` line or `lyricTrackId` changes, settling cleanly and immediately stopping its internal animation — **strictly 0 rAF ticks while paused or when lyrics are empty**. Preserve Phase 23 `BUG-01` `.word` + `.note` DOM structure verbatim.

### 4.5 Shared Segmented Tabs, Cards & Track Rows
- **Shared Sliding Tabs**: `History` (3-source switcher + rank period), `Search` (4 tabs + animated suggestion dropdown), `Playlist` (group filter All / Owned / Subscribed), and `Settings` (segmented option groups) adopt `useSlidingIndicator`.
- **Track Rows & PlayingBars**: Replace static active play glyph with `<PlayingBars playing={playing} />` on active track rows (`DailyRec`, `Playlist`, `History`, `Search`, `Downloads`, `Cloud`); row action buttons fade/slide gently (`translate3d(4px, 0, 0) -> 0`) on hover without shifting row height.
- **Playlist/Album Cards**: Internal cover image gently zooms (`scale(1.035)`) on hover inside `overflow: hidden`; floating play badge glides up smoothly.
- **Non-Virtualized Stagger Only**: Subtle `data-stagger` entrance on Hero + Toolbar + Content container (capped at 4 slots); strictly excluded from `@tanstack/react-virtual` rows in `Playlist` and `Downloads`.

---

## 5. Verification & Regression Gates

1. **Vitest (`pnpm test`)**: Dedicated unit and race tests covering `motion.ts`, `useAnimatedPresence`, `useSlidingIndicator`, and `ui` store directional navigation.
2. **Build (`pnpm build`)**: 0 TypeScript errors, 0 Vite/Rollup warnings, main chunk size stays lean.
3. **Playwright Suites**:
   - `node scripts/visual-flat-theme.mjs`
   - `node scripts/visual-phase23.mjs`
   - `node scripts/visual-phase24.mjs` (4 themes × 2 viewports + rapid sidebar switch, rapid popover mutual-switch, rapid modal reopen mid-exit, cover crossfade leak check, 120-item virtual scroll + tag edit scrollTop preservation, paused LyricPanel 0 rAF verification, 1.5x word-fill & `BUG-01` `wordsSplit=0`, `calm`/`ripple`/`vivid` + `prefers-reduced-motion` checks).
