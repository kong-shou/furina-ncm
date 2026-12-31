import {
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type PointerEventHandler,
  type ReactNode,
  type RefObject,
  type WheelEventHandler,
} from "react";
import { createPortal } from "react-dom";
import type { PresenceState } from "../hooks/useAnimatedPresence";

const VIEWPORT_MARGIN = 12;
const ANCHOR_GAP = 10;

interface AnchoredPopoverPortalProps {
  anchorRef: RefObject<HTMLElement | null>;
  popoverRef: RefObject<HTMLDivElement | null>;
  fallbackWidth: number;
  placement?: "top" | "bottom";
  align?: "left" | "right" | "center";
  matchAnchorWidth?: boolean;
  gap?: number;
  className: string;
  presenceState: PresenceState;
  role?: string;
  ariaLabel: string;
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
}

/**
 * Shared portal wrapper for topbar, search, and PlayerBar popovers:
 * mounts directly under `document.body` at `position: fixed; z-index: 115`
 * (below modals 120+, above main content / cards / LyricPanel) so local
 * `isolation: isolate` or `will-change: transform` stacking contexts can
 * never trap or clip popovers underneath adjacent panels.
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
  onPointerEnter,
  onPointerLeave,
  onWheel,
  children,
}: AnchoredPopoverPortalProps) {
  const internalRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<PopoverCoords | null>(null);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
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

      const next: PopoverCoords = {};
      if (matchAnchorWidth) {
        const maxLeft = Math.max(VIEWPORT_MARGIN, vw - popW - VIEWPORT_MARGIN);
        next.left = Math.min(Math.max(rect.left, VIEWPORT_MARGIN), maxLeft);
        next.width = Math.round(popW);
      } else if (align === "left") {
        const maxLeft = Math.max(VIEWPORT_MARGIN, vw - popW - VIEWPORT_MARGIN);
        next.left = Math.min(Math.max(rect.left, VIEWPORT_MARGIN), maxLeft);
      } else {
        const rawRight =
          align === "center"
            ? vw - (rect.left + rect.width / 2 + popW / 2)
            : vw - rect.right;
        const maxRight = Math.max(VIEWPORT_MARGIN, vw - popW - VIEWPORT_MARGIN);
        next.right = Math.min(Math.max(rawRight, VIEWPORT_MARGIN), maxRight);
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
          prev.width === next.width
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
          close(prev.width, next.width)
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
    (popoverRef as { current: HTMLDivElement | null }).current = el;
  };

  const positionStyle: CSSProperties | undefined = coords
    ? {
        ...(coords.left !== undefined ? { left: `${coords.left}px` } : {}),
        ...(coords.right !== undefined ? { right: `${coords.right}px` } : {}),
        ...(coords.top !== undefined ? { top: `${coords.top}px` } : {}),
        ...(coords.bottom !== undefined ? { bottom: `${coords.bottom}px` } : {}),
        ...(coords.width !== undefined ? { width: `${coords.width}px` } : {}),
      }
    : undefined;

  const content = (
    <div
      ref={setMergedRef}
      className={className}
      style={positionStyle}
      data-state={presenceState}
      role={role}
      aria-label={ariaLabel}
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
