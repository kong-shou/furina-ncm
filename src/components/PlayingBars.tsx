import styles from "./PlayingBars.module.css";

interface PlayingBarsProps {
  playing: boolean;
  /** Compact variant for dense list index columns. */
  size?: "sm" | "md";
  className?: string;
}

/**
 * Restrained three-bar GPU-only equalizer indicator (transform: scaleY only).
 * Automatically settles to a calm resting posture when paused, in `calm` motion tier,
 * under `prefers-reduced-motion`, or when the document is hidden (`data-paused="true"`).
 */
export function PlayingBars({ playing, size = "sm", className }: PlayingBarsProps) {
  return (
    <span
      className={className ? `${styles.bars} ${className}` : styles.bars}
      data-playing={playing ? "true" : "false"}
      data-size={size}
      aria-hidden="true"
    >
      <span className={styles.bar} />
      <span className={styles.bar} />
      <span className={styles.bar} />
    </span>
  );
}
