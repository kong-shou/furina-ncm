/**
 * 播放队列 / 快进快退热键解析（纯逻辑，零 DOM 依赖）。
 *
 * 调用方（UI 段）负责：
 * 1) 判断焦点是否在 input / textarea / contenteditable（可用 `lib/immersive.ts` 的 `isEditableTarget`）；
 * 2) 判断是否有弹层正在独占键盘；
 * 3) 命中后 `event.preventDefault()`。
 * 本模块只做「按键组合 → 动作」以及「动作 → 秒数 / 中文说明」的纯映射。
 */

export type QueueShortcutAction =
  | "seek-back-5"
  | "seek-forward-5"
  | "seek-back-30"
  | "seek-forward-30"
  | "toggle-stop-after-current";

export interface ShortcutKeyEvent {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
}

/** 方向键的各种写法（DOM 标准 / 旧 WebKit / 中文输入法）归一。 */
const KEY_LEFT = new Set(["arrowleft", "left", "←"]);
const KEY_RIGHT = new Set(["arrowright", "right", "→"]);
const KEY_S = new Set(["s"]);

function normalizeKey(key: string): string {
  return typeof key === "string" ? key.trim().toLowerCase() : "";
}

/**
 * 解析一次按键：命中返回动作，未命中（含所有冲突组合）返回 null。
 *
 * 绑定：
 * - `←` / `→`                → ∓5s
 * - `Shift+←` / `Shift+→`    → ∓30s
 * - `Alt+S`                  → 切换「播完当前曲目后停止」
 *
 * 明确不接受的组合（返回 null）：带 Ctrl / Meta（系统与全局热键区）、Alt+方向键
 * （主流浏览器的后退/前进）、Alt+Shift 组合、裸 `S`（普通输入/字母键）。
 */
export function resolveQueueShortcut(event: ShortcutKeyEvent): QueueShortcutAction | null {
  if (!event) return null;
  const key = normalizeKey(event.key);
  if (!key) return null;
  const ctrl = Boolean(event.ctrlKey);
  const alt = Boolean(event.altKey);
  const shift = Boolean(event.shiftKey);
  const meta = Boolean(event.metaKey);

  // Ctrl / Meta 一律让位：既有全局热键（Ctrl+Alt+Space / Left / Right / L）与系统快捷键优先。
  if (ctrl || meta) return null;

  if (KEY_LEFT.has(key)) {
    if (alt) return null;
    return shift ? "seek-back-30" : "seek-back-5";
  }
  if (KEY_RIGHT.has(key)) {
    if (alt) return null;
    return shift ? "seek-forward-30" : "seek-forward-5";
  }
  if (KEY_S.has(key)) {
    if (!alt || shift) return null;
    return "toggle-stop-after-current";
  }
  return null;
}

/** 动作对应的快进/快退秒数（负数为后退）；非 seek 动作返回 null。 */
export function seekDeltaSeconds(action: QueueShortcutAction): number | null {
  switch (action) {
    case "seek-back-5":
      return -5;
    case "seek-forward-5":
      return 5;
    case "seek-back-30":
      return -30;
    case "seek-forward-30":
      return 30;
    case "toggle-stop-after-current":
      return null;
  }
}

/**
 * 把「当前位置 + 增量」钳到 `[0, durationMs]`。
 * - `durationMs` 为 0 / 负数 / 非有限 → 0（无时长信息时不猜目标）
 * - `currentMs` / `deltaSec` 非有限 → 按 0 处理
 */
export function clampSeekTarget(
  currentMs: number,
  durationMs: number,
  deltaSec: number
): number {
  const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0;
  if (duration <= 0) return 0;
  const current = Number.isFinite(currentMs) && currentMs > 0 ? currentMs : 0;
  const delta = Number.isFinite(deltaSec) ? deltaSec : 0;
  const target = Math.round(current + delta * 1000);
  if (!Number.isFinite(target)) return 0;
  return Math.min(duration, Math.max(0, target));
}

/** 动作的中文说明，供快捷键设置面板 / 提示气泡复用。 */
export function describeQueueShortcut(action: QueueShortcutAction): string {
  switch (action) {
    case "seek-back-5":
      return "后退 5 秒";
    case "seek-forward-5":
      return "快进 5 秒";
    case "seek-back-30":
      return "后退 30 秒";
    case "seek-forward-30":
      return "快进 30 秒";
    case "toggle-stop-after-current":
      return "切换「播完当前曲目后停止」";
  }
}

export interface QueueShortcutBinding {
  action: QueueShortcutAction;
  /** 展示用组合键文本（与 `resolveQueueShortcut` 的按键归一规则一致）。 */
  chord: string;
  description: string;
}

/**
 * 默认绑定表：UI 段可直接遍历渲染，无需再抄一份字符串。
 * 顺序 = 设置面板展示顺序。
 */
export const QUEUE_SHORTCUT_BINDINGS: QueueShortcutBinding[] = [
  { action: "seek-back-5", chord: "ArrowLeft", description: describeQueueShortcut("seek-back-5") },
  {
    action: "seek-forward-5",
    chord: "ArrowRight",
    description: describeQueueShortcut("seek-forward-5"),
  },
  {
    action: "seek-back-30",
    chord: "Shift+ArrowLeft",
    description: describeQueueShortcut("seek-back-30"),
  },
  {
    action: "seek-forward-30",
    chord: "Shift+ArrowRight",
    description: describeQueueShortcut("seek-forward-30"),
  },
  {
    action: "toggle-stop-after-current",
    chord: "Alt+S",
    description: describeQueueShortcut("toggle-stop-after-current"),
  },
];
