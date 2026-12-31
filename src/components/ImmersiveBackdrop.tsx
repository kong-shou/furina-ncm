import { useEffect, useRef, useState, type CSSProperties } from "react";
import { resolveCoverTriplet, subscribeCoverPalette } from "../lib/coverPalette";
import { rgba } from "../lib/spectrumCanvas";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import styles from "./ImmersiveBackdrop.module.css";

interface ImmersiveBackdropProps {
  phase: "entering" | "open" | "exiting";
}

/**
 * Restrained fluid ambient wash driven by the active album cover's extracted 3-color
 * palette (`coverPalette.ts`). Adapts to all 4 FurinaNCM theme pairs
 * (`flat` / `ocean` × `shallows` / `deep`) with zero real-time `backdrop-filter`
 * and zero `filter: blur()`.
 */
export function ImmersiveBackdrop({ phase }: ImmersiveBackdropProps) {
  const coverUrl = usePlayerStore((s) => s.currentTrack.cover_url);
  const theme = useUiStore((s) => s.theme);
  const visualStyle = useUiStore((s) => s.visualStyle);
  const motion = useUiStore((s) => s.motion);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [paletteTick, setPaletteTick] = useState(0);

  useEffect(() => {
    return subscribeCoverPalette(() => setPaletteTick((n) => n + 1));
  }, []);

  const dark = theme === "deep";
  const triplet = resolveCoverTriplet(coverUrl, hostRef.current, dark);
  void paletteTick;

  const orb1Alpha = dark ? 0.28 : 0.23;
  const orb2Alpha = dark ? 0.22 : 0.18;
  const orb3Alpha = dark ? 0.17 : 0.15;

  const vars = {
    "--imm-orb-1": rgba(triplet.b, orb1Alpha),
    "--imm-orb-2": rgba(triplet.a, orb2Alpha),
    "--imm-orb-3": rgba(triplet.c, orb3Alpha),
    "--imm-glow": rgba(triplet.glow, dark ? 0.18 : 0.14),
  } as CSSProperties;

  return (
    <div
      ref={hostRef}
      className={styles.backdrop}
      style={vars}
      data-phase={phase}
      data-theme={theme}
      data-style={visualStyle}
      data-motion={motion}
      aria-hidden="true"
    >
      <span className={styles.base} />
      <span className={`${styles.orb} ${styles.orbPrimary}`} />
      <span className={`${styles.orb} ${styles.orbSecondary}`} />
      <span className={`${styles.orb} ${styles.orbAccent}`} />
      <span className={styles.veil} />
    </div>
  );
}
