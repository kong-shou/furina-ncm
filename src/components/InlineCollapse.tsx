import { useRef, type ReactNode } from "react";
import { useAnimatedPresence, useInert } from "../hooks/useAnimatedPresence";
import { MOTION_DURATIONS } from "../lib/motion";
import styles from "./InlineCollapse.module.css";

interface InlineCollapseProps {
  open: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * Restrained inline disclosure wrapper for low-frequency manual expand/collapse sections
 * (EQ APO paste panel, DailyRec heart info / batch bars, History confirm/notice, Settings spectrum tuning).
 * Uses `grid-template-rows: 0fr -> 1fr` + `opacity` + subtle `translate3d`, zero `backdrop-filter`,
 * automatic `inert` while closing, and full `calm` / `prefers-reduced-motion` degradation.
 */
export function InlineCollapse({ open, className, children }: InlineCollapseProps) {
  const presence = useAnimatedPresence(open, {
    exitMs: MOTION_DURATIONS.inlineExitMs,
  });
  const wrapRef = useRef<HTMLDivElement | null>(null);
  useInert(wrapRef, presence.state === "closing");

  if (!presence.mounted) return null;

  return (
    <div
      ref={wrapRef}
      className={className ? `${styles.collapse} ${className}` : styles.collapse}
      data-state={presence.state}
      onTransitionEnd={presence.onExitTransitionEnd}
    >
      <div className={styles.inner}>{children}</div>
    </div>
  );
}
