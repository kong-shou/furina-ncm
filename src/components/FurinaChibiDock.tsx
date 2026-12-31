import { useEffect, useRef, useState } from "react";
import { CHIBI_LINES, FLAT_ASSETS, pickNextLine, spawnFlatSparkles } from "../lib/furinaFlat";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import styles from "./FurinaChibiDock.module.css";

type ChibiMode = "play" | "pause" | "poke";

/**
 * 左侧边栏底部 Q 版芙芙互动舞台（仅扁平二次元主题展示）：
 * - 播放时切换 chibi_play.webp 并随节拍轻晃；
 * - 暂停时切换 chibi_pause.webp 偷吃草莓小蛋糕；
 * - 点击戳戳触发 chibi_poke.webp 跳跃 + 傲娇台词 + 水蓝星光粒子，2.2s 后回归；
 * - 点亮红心时自动切出红心夸奖台词。
 */
export function FurinaChibiDock() {
  const playing = usePlayerStore((s) => s.playing);
  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const motion = useUiStore((s) => s.motion);
  const likePulse = useUiStore((s) => s.likePulse);

  const isPlaying = playing && currentTrackId > 0;
  const [poked, setPoked] = useState(false);
  const [hopKey, setHopKey] = useState(0);
  const [speech, setSpeech] = useState<string>(
    isPlaying ? CHIBI_LINES.play[0] : CHIBI_LINES.pause[0]
  );

  const dockRef = useRef<HTMLDivElement | null>(null);
  const pokeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevLikePulseRef = useRef(likePulse);

  useEffect(() => {
    if (poked) return;
    setSpeech((prev) =>
      pickNextLine(isPlaying ? CHIBI_LINES.play : CHIBI_LINES.pause, prev)
    );
  }, [isPlaying, poked]);

  useEffect(() => {
    if (likePulse === prevLikePulseRef.current) return;
    prevLikePulseRef.current = likePulse;
    setSpeech((prev) => pickNextLine(CHIBI_LINES.like, prev));
    spawnFlatSparkles(dockRef.current, ["♥", "✦", "💧"]);
  }, [likePulse]);

  useEffect(() => {
    return () => {
      if (pokeTimerRef.current) clearTimeout(pokeTimerRef.current);
    };
  }, []);

  const mode: ChibiMode = poked ? "poke" : isPlaying ? "play" : "pause";
  const asset =
    mode === "poke"
      ? FLAT_ASSETS.chibiPoke
      : mode === "play"
        ? FLAT_ASSETS.chibiPlay
        : FLAT_ASSETS.chibiPause;
  const stateLabel =
    mode === "poke" ? "傲娇互动中" : mode === "play" ? "打节拍中" : "偷吃蛋糕中";

  const handlePoke = () => {
    setPoked(true);
    setHopKey((k) => k + 1);
    setSpeech((prev) => pickNextLine(CHIBI_LINES.poke, prev));
    spawnFlatSparkles(dockRef.current, ["✦", "💧", "♪"]);
    if (pokeTimerRef.current) clearTimeout(pokeTimerRef.current);
    pokeTimerRef.current = setTimeout(() => {
      pokeTimerRef.current = null;
      setPoked(false);
    }, 2200);
  };

  return (
    <div
      ref={dockRef}
      className={styles.dock}
      data-playing={isPlaying && !poked && motion !== "calm" ? "true" : "false"}
      data-poked={poked ? "true" : "false"}
      role="button"
      tabIndex={0}
      aria-label={`Q版芙宁娜互动区：${stateLabel}，点击互动`}
      title="点击戳戳芙芙"
      onClick={handlePoke}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          handlePoke();
        }
      }}
    >
      <div className={styles.speech}>{speech}</div>
      <div className={styles.stage}>
        <img
          key={poked ? `poke-${hopKey}` : mode}
          className={styles.art}
          src={asset}
          alt="Q版芙宁娜"
          draggable={false}
        />
      </div>
      <div className={styles.meta}>
        <span className={styles.stateDot}>{stateLabel}</span>
        <span>点我互动</span>
      </div>
    </div>
  );
}
