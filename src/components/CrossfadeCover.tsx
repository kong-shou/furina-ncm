import { useEffect, useRef, useState } from "react";
import { MOTION_DURATIONS, isOsReducedMotion } from "../lib/motion";
import styles from "./CrossfadeCover.module.css";

interface CrossfadeCoverProps {
  src: string;
  alt: string;
  className?: string;
  imgClassName?: string;
  decoding?: "async" | "sync" | "auto";
}

/**
 * Gentle, leak-proof cover art crossfade for PlayerBar thumbnail and LyricPanel artwork.
 *
 * - Keeps at most 2 `<img>` layers during transitions and strictly cleans up the previous
 *   layer after `coverCrossfadeMs` so no ghost images ever stack.
 * - Never collapses container dimensions during swaps.
 * - Immediately swaps with 0 ghost layers under `prefers-reduced-motion: reduce`.
 */
export function CrossfadeCover({
  src,
  alt,
  className,
  imgClassName,
  decoding = "async",
}: CrossfadeCoverProps) {
  const [activeSrc, setActiveSrc] = useState(src);
  const [prevSrc, setPrevSrc] = useState<string | null>(null);
  const [fadingIn, setFadingIn] = useState(false);

  const activeSrcRef = useRef(activeSrc);
  activeSrcRef.current = activeSrc;
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (src === activeSrcRef.current) return;

    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }

    if (isOsReducedMotion()) {
      activeSrcRef.current = src;
      setActiveSrc(src);
      setPrevSrc(null);
      setFadingIn(false);
      return;
    }

    const oldSrc = activeSrcRef.current;
    activeSrcRef.current = src;
    setPrevSrc(oldSrc);
    setActiveSrc(src);
    setFadingIn(true);

    if (typeof requestAnimationFrame === "function") {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = null;
        setFadingIn(false);
      });
    } else {
      setFadingIn(false);
    }

    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setPrevSrc(null);
    }, MOTION_DURATIONS.coverCrossfadeMs + 40);

    return () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [src]);

  const imgCls = imgClassName ? `${styles.img} ${imgClassName}` : styles.img;

  return (
    <span className={className ? `${styles.wrap} ${className}` : styles.wrap}>
      {prevSrc ? (
        <img
          className={`${imgCls} ${styles.prev}`}
          src={prevSrc}
          alt=""
          aria-hidden="true"
          draggable={false}
          decoding={decoding}
        />
      ) : null}
      <img
        className={`${imgCls} ${styles.current}`}
        data-entering={fadingIn ? "true" : "false"}
        src={activeSrc}
        alt={alt}
        draggable={false}
        decoding={decoding}
      />
    </span>
  );
}
