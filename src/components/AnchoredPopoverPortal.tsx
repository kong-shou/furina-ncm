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
  align?: "right" | "center";
  className: string;
  presenceState: PresenceState;
  role?: string;
  ariaLabel: string;
  onPointerEnter?: PointerEventHandler<HTMLDivElement>;
  onPointerLeave?: PointerEventHandler<HTMLDivElement>;
  onWheel?: WheelEventHandler<HTMLDivElement>;
  children: ReactNode;
}

/**
 * Portal wrapper for PlayerBar popovers:
 * mounts directly under `document.body` so `PlayerBar`'s `isolation: isolate`
 * stacking context can never trap popovers underneath main content or Settings cards.
 * Mirrors SignalPathPopover's positioning lifecycle (useLayoutEffect + resize/scroll + ResizeObserver).
 */
export function AnchoredPopoverPortal({
  anchorRef,
  popoverRef,
  fallbackWidth,
  align = "right",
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
  const [coords, setCoords] = useState<{ right: number; bottom: number } | null>(null);

  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!anchor || typeof window === "undefined") return;

    const updatePosition = () => {
      const rect = anchor.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const el = internalRef.current;
      const popW = el?.offsetWidth || fallbackWidth;
      const popH = el?.offsetHeight || 0;
      const rawRight =
        align === "center"
          ? vw - (rect.left + rect.width / 2 + popW / 2)
          : vw - rect.right;
      const maxRight = Math.max(VIEWPORT_MARGIN, vw - popW - VIEWPORT_MARGIN);
      const right = Math.min(Math.max(rawRight, VIEWPORT_MARGIN), maxRight);
      const rawBottom = vh - rect.top + ANCHOR_GAP;
      const maxBottom =
        popH > 0
          ? Math.max(VIEWPORT_MARGIN, vh - popH - VIEWPORT_MARGIN)
          : Math.max(VIEWPORT_MARGIN, vh - VIEWPORT_MARGIN);
      const bottom = Math.min(Math.max(rawBottom, VIEWPORT_MARGIN), maxBottom);
      setCoords((prev) =>
        prev && Math.abs(prev.right - right) < 0.5 && Math.abs(prev.bottom - bottom) < 0.5
          ? prev
          : { right, bottom }
      );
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
  }, [anchorRef, fallbackWidth, align]);

  const setMergedRef = (el: HTMLDivElement | null) => {
    internalRef.current = el;
    (popoverRef as { current: HTMLDivElement | null }).current = el;
  };

  const positionStyle: CSSProperties | undefined = coords
    ? { right: `${coords.right}px`, bottom: `${coords.bottom}px` }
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
