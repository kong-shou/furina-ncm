import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEventHandler,
  type ReactNode,
  type RefObject,
  type TransitionEventHandler,
  type WheelEventHandler,
} from "react";
import { createPortal } from "react-dom";
import type { PresenceState } from "../hooks/useAnimatedPresence";

const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 10;

interface AnchoredPopoverPortalProps {
  anchorRef?: RefObject<HTMLElement | null>;
  popoverRef?: RefObject<HTMLDivElement | null>;
  fallbackWidth: number;
  placement?: "top" | "bottom";
  align?: "left" | "right" | "center";
  matchAnchorWidth?: boolean;
  gap?: number;
  className: string;
  presenceState: PresenceState;
  role?: string;
  ariaLabel: string;
  dataTone?: string;
  onTransitionEnd?: TransitionEventHandler<HTMLDivElement>;
  onPointerEnter?: PointerEventHandler<HTMLDivElement>;
  onPointerLeave?: PointerEventHandler<HTMLDivElement>;
  onWheel?: WheelEventHandler<HTMLDivElement>;
  children: ReactNode;
}

interface PopoverCoords {
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
  width?: number;
  originX: string;
  originY: string;
}

/**
 * Shared portal wrapper for topbar, search, and PlayerBar popovers:
 * - mounts directly under `document.body` at `position: fixed; z-index: 115`;
 * - hides first unmeasured frame (`visibility: hidden`) until layout coords settle;
 * - computes dynamic `--popover-origin-x/y` pointing directly at the trigger anchor;
 * - sets DOM `inert` while `presenceState === "closing"` to prevent keyboard/click mistouches.
 */
export function AnchoredPopoverPortal({
  anchorRef,
  popoverRef,
  fallbackWidth,
  placement = "top",
  align = "right",
  matchAnchorWidth = false,
  gap = ANCHOR_GAP,
  className,
  presenceState,
  role = "dialog",
  ariaLabel,
  dataTone,
  onTransitionEnd,
  onPointerEnter,
  onPointerLeave,
  onWheel,
  children,
}: AnchoredPopoverPortalProps) {
  const internalRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  useEffect(() => {
    const el = internalRef.current as (HTMLDivElement & { inert?: boolean }) | null;
    if (el) {
      el.inert = presenceState === "closing";
    }
  }, [presenceState]);

  useLayoutEffect(() => {
    const anchor = anchorRef?.current;
    if (!anchor || typeof window === "undefined") return;

    const updatePosition = () => {
      const rect = anchor.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const el = internalRef.current;
      const clampedAnchorW = Math.max(
        160,
        Math.min(rect.width, vw - VIEWPORT_MARGIN * 2)
      );
      const popW = matchAnchorWidth ? clampedAnchorW : el?.offsetWidth || fallbackWidth;
      const popH = el?.offsetHeight || 0;

      const next: PopoverCoords = {
        originX: align === "left" ? "0%" : align === "center" ? "50%" : "100%",
        originY: placement === "bottom" ? "0%" : "100%",
      };
      let resolvedLeft = VIEWPORT_MARGIN;
      if (matchAnchorWidth) {
        const maxLeft = Math.max(VIEWPORT_MARGIN, vw - popW - VIEWPORT_MARGIN);
        const left = Math.min(Math.max(rect.left, VIEWPORT_MARGIN), maxLeft);
        next.left = left;
        next.width = Math.round(popW);
        resolvedLeft = left;
      } else if (align === "left") {
        const maxLeft = Math.max(VIEWPORT_MARGIN, vw - popW - VIEWPORT_MARGIN);
        const left = Math.min(Math.max(rect.left, VIEWPORT_MARGIN), maxLeft);
        next.left = left;
        resolvedLeft = left;
      } else {
        const rawRight =
          align === "center"
            ? vw - (rect.left + rect.width / 2 + popW / 2)
            : vw - rect.right;
        const maxRight = Math.max(VIEWPORT_MARGIN, vw - popW - VIEWPORT_MARGIN);
        const right = Math.min(Math.max(rawRight, VIEWPORT_MARGIN), maxRight);
        next.right = right;
        resolvedLeft = vw - right - popW;
      }

      if (popW > 24 && !matchAnchorWidth) {
        const anchorCx = rect.left + rect.width / 2;
        const ox = Math.round(Math.min(popW - 12, Math.max(12, anchorCx - resolvedLeft)));
        next.originX = `${ox}px`;
      } else if (matchAnchorWidth) {
        next.originX = "50%";
      }

      if (placement === "bottom") {
        const rawTop = rect.bottom + gap;
        const maxTop =
          popH > 0
            ? Math.max(VIEWPORT_MARGIN, vh - popH - VIEWPORT_MARGIN)
            : Math.max(VIEWPORT_MARGIN, vh - VIEWPORT_MARGIN);
        next.top = Math.min(Math.max(rawTop, VIEWPORT_MARGIN), maxTop);
      } else {
        const rawBottom = vh - rect.top + gap;
        const maxBottom =
          popH > 0
            ? Math.max(VIEWPORT_MARGIN, vh - popH - VIEWPORT_MARGIN)
            : Math.max(VIEWPORT_MARGIN, vh - VIEWPORT_MARGIN);
        next.bottom = Math.min(Math.max(rawBottom, VIEWPORT_MARGIN), maxBottom);
      }

      setCoords((prev) => {
        if (
          prev &&
          prev.left === next.left &&
          prev.right === next.right &&
          prev.top === next.top &&
          prev.bottom === next.bottom &&
          prev.width === next.width &&
          prev.originX === next.originX &&
          prev.originY === next.originY
        ) {
          return prev;
        }
        const close = (a?: number, b?: number) =>
          (a === undefined && b === undefined) ||
          (a !== undefined && b !== undefined && Math.abs(a - b) < 0.5);
        if (
          prev &&
          close(prev.left, next.left) &&
          close(prev.right, next.right) &&
          close(prev.top, next.top) &&
          close(prev.bottom, next.bottom) &&
          close(prev.width, next.width) &&
          prev.originX === next.originX &&
          prev.originY === next.originY
        ) {
          return prev;
        }
        return next;
      });
    };

    updatePosition();
    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);
    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(updatePosition) : null;
    ro?.observe(anchor);
    if (internalRef.current) ro?.observe(internalRef.current);

    return () => {
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      ro?.disconnect();
    };
  }, [anchorRef, fallbackWidth, placement, align, matchAnchorWidth, gap]);

  const setMergedRef = (el: HTMLDivElement | null) => {
    internalRef.current = el;
    if (el) {
      (el as HTMLDivElement & { inert?: boolean }).inert = presenceState === "closing";
    }
    if (popoverRef) {
      (popoverRef as { current: HTMLDivElement | null }).current = el;
    }
  };

  const waitingForAnchor = Boolean(anchorRef && coords === null);
  const positionStyle: CSSProperties | undefined = coords
    ? ({
        ...(coords.left !== undefined ? { left: `${coords.left}px` } : {}),
        ...(coords.right !== undefined ? { right: `${coords.right}px` } : {}),
        ...(coords.top !== undefined ? { top: `${coords.top}px` } : {}),
        ...(coords.bottom !== undefined ? { bottom: `${coords.bottom}px` } : {}),
        ...(coords.width !== undefined ? { width: `${coords.width}px` } : {}),
        transformOrigin: `${coords.originX} ${coords.originY}`,
        "--popover-origin-x": coords.originX,
        "--popover-origin-y": coords.originY,
      } as CSSProperties)
    : waitingForAnchor
      ? { visibility: "hidden" }
      : undefined;

  const content = (
    <div
      ref={setMergedRef}
      className={className}
      style={positionStyle}
      data-state={presenceState}
      data-tone={dataTone}
      role={role}
      aria-label={ariaLabel}
      onTransitionEnd={onTransitionEnd}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onWheel={onWheel}
    >
      {children}
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}
