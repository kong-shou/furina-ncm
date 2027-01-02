import { useCallback, useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

export interface UseLongPressOptions {
  /** 长按触发阈值（毫秒），默认 420ms */
  thresholdMs?: number;
  /** 允许的指针轻微抖动像素，超出即取消长按，默认 8px */
  moveTolerancePx?: number;
  /** 是否禁用长按检测 */
  disabled?: boolean;
  /** 达到阈值后触发的回调 */
  onLongPress: (anchorEl: HTMLElement | null) => void;
  /** 短按点击回调（在未触发长按时执行） */
  onShortClick?: (event: MouseEvent<HTMLElement>) => void;
  /** 是否阻止 click/dblclick 向父级冒泡（用于歌曲行内按钮防误触双击播放） */
  stopPropagation?: boolean;
}

export interface LongPressHandlers {
  onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  onPointerCancel: () => void;
  onPointerLeave: () => void;
  onClick: (event: MouseEvent<HTMLElement>) => void;
  onDoubleClick: (event: MouseEvent<HTMLElement>) => void;
}

/**
 * 轻量指针长按 Hook：
 * - 短按：零延迟走原生 onClick，不破坏现有红心切换手感；
 * - 长按（默认 420ms）：触发 onLongPress 并吞掉随后松手产生的 click，防止重复触发短按；
 * - 指针移动超容差、移出元素、右键点击或组件卸载时自动清理定时器。
 */
export function useLongPress({
  thresholdMs = 420,
  moveTolerancePx = 8,
  disabled = false,
  onLongPress,
  onShortClick,
  stopPropagation = false,
}: UseLongPressOptions): LongPressHandlers {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const triggeredRef = useRef(false);
  const startPosRef = useRef<{ x: number; y: number } | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    startPosRef.current = null;
  }, []);

  useEffect(() => clearTimer, [clearTimer]);

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (stopPropagation) event.stopPropagation();
      if (disabled || event.button !== 0) return;
      clearTimer();
      triggeredRef.current = false;
      startPosRef.current = { x: event.clientX, y: event.clientY };
      anchorRef.current = event.currentTarget;
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        triggeredRef.current = true;
        onLongPress(anchorRef.current);
      }, thresholdMs);
    },
    [clearTimer, disabled, onLongPress, stopPropagation, thresholdMs]
  );

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (!startPosRef.current || timerRef.current === null) return;
      const dx = event.clientX - startPosRef.current.x;
      const dy = event.clientY - startPosRef.current.y;
      if (dx * dx + dy * dy > moveTolerancePx * moveTolerancePx) {
        clearTimer();
      }
    },
    [clearTimer, moveTolerancePx]
  );

  const onPointerUp = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (stopPropagation) event.stopPropagation();
      clearTimer();
    },
    [clearTimer, stopPropagation]
  );

  const onClick = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (stopPropagation) event.stopPropagation();
      if (triggeredRef.current) {
        triggeredRef.current = false;
        event.preventDefault();
        return;
      }
      if (!disabled) {
        onShortClick?.(event);
      }
    },
    [disabled, onShortClick, stopPropagation]
  );

  const onDoubleClick = useCallback(
    (event: MouseEvent<HTMLElement>) => {
      if (stopPropagation) event.stopPropagation();
    },
    [stopPropagation]
  );

  return {
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: clearTimer,
    onPointerLeave: clearTimer,
    onClick,
    onDoubleClick,
  };
}
