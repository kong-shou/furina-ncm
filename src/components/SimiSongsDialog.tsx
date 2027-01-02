import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useAnimatedPresence, useInert } from "../hooks/useAnimatedPresence";
import { DEMO_TRACKS } from "../lib/demo";
import { isTauri } from "../lib/env";
import { formatDuration, type Track } from "../lib/models";
import { MOTION_DURATIONS } from "../lib/motion";
import {
  closeSimiSongsDialog,
  getTrackOverlaySnapshot,
  openTrackMenu,
  openTrackMenuFromButton,
  showAppToast,
  subscribeTrackOverlays,
} from "../lib/trackMenuBus";
import { loadSimiSongs } from "../services/discover";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import { LongPressHeartButton } from "./LongPressHeartButton";
import styles from "./SimiSongsDialog.module.css";

export function SimiSongsDialog() {
  const { simiSongs } = useSyncExternalStore(subscribeTrackOverlays, getTrackOverlaySnapshot, getTrackOverlaySnapshot);
  const lastSeedRef = useRef<Track | null>(null);
  if (simiSongs.seedTrack) lastSeedRef.current = simiSongs.seedTrack;
  const seed = simiSongs.seedTrack ?? lastSeedRef.current;

  const presence = useAnimatedPresence(simiSongs.open && Boolean(seed), { exitMs: MOTION_DURATIONS.modalExitMs });
  const scrimRef = useRef<HTMLDivElement | null>(null);
  useInert(scrimRef, presence.state === "closing");

  const [songs, setSongs] = useState<Track[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const likedIds = useLibraryStore((s) => s.likedIds);
  const toggleLike = useLibraryStore((s) => s.toggleLike);

  useEffect(() => {
    if (!simiSongs.open || !simiSongs.seedTrack) return;
    let cancelled = false;
    setLoading(true); setError(null); setSongs([]);
    const run = async () => {
      if (!isTauri()) {
        if (!cancelled) { setSongs(DEMO_TRACKS.filter((t) => t.id !== simiSongs.seedTrack!.id).slice(0, 8)); setLoading(false); }
        return;
      }
      try {
        const res = await loadSimiSongs(simiSongs.seedTrack!.id);
        if (!cancelled) setSongs(res);
      } catch (err) {
        if (!cancelled) setError(typeof err === "string" ? err : err instanceof Error ? err.message : "加载相似歌曲失败");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => { cancelled = true; };
  }, [simiSongs.open, simiSongs.seedTrack]);

  useEffect(() => {
    if (!simiSongs.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeSimiSongsDialog(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [simiSongs.open]);
  if (typeof document === "undefined" || !presence.mounted || !seed) return null;

  return createPortal(
    <div
      ref={scrimRef}
      className={styles.scrim}
      data-state={presence.state}
      role="dialog"
      aria-modal="true"
      aria-label="相似歌曲推荐"
      onTransitionEnd={presence.onExitTransitionEnd}
      onClick={(e) => { if (e.target === e.currentTarget) closeSimiSongsDialog(); }}
    >
      <div className={styles.dialog}>
        <div className={styles.head}>
          <div className={styles.titleWrap}>
            <h2 className={styles.title}>相似歌曲</h2>
            <span className={styles.sub}>基于《{seed.title}》· {seed.artist || "未知歌手"}</span>
          </div>
          <div className={styles.headActions}>
            <button type="button" className={styles.playAllBtn} disabled={songs.length === 0} onClick={() => { void usePlayerStore.getState().playQueue(songs, 0, "normal"); closeSimiSongsDialog(); }}>
              播放全部
            </button>
            <button type="button" className={styles.closeBtn} aria-label="关闭" onClick={closeSimiSongsDialog}>×</button>
          </div>
        </div>
        <div className={styles.body}>
          {loading ? <div className={styles.empty}>正在发现相似曲目…</div> : error ? (
            <div className={styles.error} role="alert">{error}</div>
          ) : songs.length === 0 ? (
            <div className={styles.empty}>暂无匹配的相似歌曲</div>
          ) : (
            <div className={styles.list}>
              {songs.map((track, idx) => (
                <div
                  key={`${track.id}-${idx}`}
                  className={styles.row}
                  onDoubleClick={() => void usePlayerStore.getState().playQueue(songs, idx, "normal")}
                  onContextMenu={(e) => openTrackMenu(e, { track, source: "simi", onPlay: () => void usePlayerStore.getState().playQueue(songs, idx, "normal") })}
                >
                  <img className={styles.cover} src={track.cover_url || "/assets/default_cover.webp"} alt="" loading="lazy" />
                  <div className={styles.meta}>
                    <span className={styles.songTitle} title={track.title}>{track.title}</span>
                    <span className={styles.songArtist}>{track.artist || "未知歌手"}{track.album ? ` · ${track.album}` : ""}</span>
                  </div>
                  <span className={styles.dur}>{formatDuration(track.duration_ms)}</span>
                  <div
                    className={styles.ops}
                    onClick={(e) => e.stopPropagation()}
                    onDoubleClick={(e) => e.stopPropagation()}
                  >
                    <button type="button" className={styles.iconBtn} title="播放" onClick={() => void usePlayerStore.getState().playQueue(songs, idx, "normal")} onDoubleClick={(e) => e.stopPropagation()}>▶</button>
                    <button type="button" className={styles.iconBtn} title="下一首播放" onClick={async () => {
                      const ok = await usePlayerStore.getState().insertNext([track]);
                      showAppToast(ok ? `已设为下一首播放：《${track.title}》` : "队列忙，请稍候", ok ? "success" : "error");
                    }} onDoubleClick={(e) => e.stopPropagation()}>+</button>
                    <LongPressHeartButton
                      track={track}
                      liked={likedIds.has(track.id)}
                      className={styles.iconBtn}
                      onToggle={(id) => void toggleLike(id)}
                    />
                    <button type="button" className={styles.iconBtn} title="更多操作" onClick={(e) => openTrackMenuFromButton(e, { track, source: "simi", onPlay: () => void usePlayerStore.getState().playQueue(songs, idx, "normal") })} onDoubleClick={(e) => e.stopPropagation()}>⋯</button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
