import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { FurinaEmptyState } from "../components/FurinaEmptyState";
import { PlayingBars } from "../components/PlayingBars";
import { openTrackMenuFromEvent } from "../components/TrackMenu";
import { useAnimatedPresence, useInert } from "../hooks/useAnimatedPresence";
import { MOTION_DURATIONS } from "../lib/motion";
import {
  cloudTrackToTrack,
  cloudUploadModeLabel,
  cloudUploadStatusLine,
  demoMatchCandidates,
  isActiveCloudUpload,
  isLosslessCloudLabel,
} from "../lib/demoCloud";
import { isTauri } from "../lib/env";
import {
  formatBytes,
  type CloudMatchResult,
  type CloudTrack,
  type CloudUploadTask,
  type SearchResult,
  type Track,
} from "../lib/models";
import { useCloudStore } from "../stores/cloud";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import styles from "./Cloud.module.css";

const CLOUD_STATE_TEXT: Record<CloudUploadTask["state"], string> = {
  queued: "排队中",
  hashing: "计算 MD5",
  checking: "秒传校验",
  uploading: "分片上传",
  publishing: "发布入库",
  done: "已完成",
  failed: "上传失败",
  cancelled: "已取消",
};

function UploadGlyph({ state }: { state: CloudUploadTask["state"] }) {
  if (state === "done") {
    return (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m5 12.5 4.2 4.2L19 7" />
      </svg>
    );
  }
  if (state === "failed") {
    return (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M12 7.5v5.5m0 3.4v.1" />
        <circle cx="12" cy="12" r="8.5" />
      </svg>
    );
  }
  if (state === "cancelled") {
    return (
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
        <path d="m7 7 10 10M17 7 7 17" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 16V5m0 0-3.8 3.8M12 5l3.8 3.8M5 19.5h14" />
    </svg>
  );
}

function parseSongId(raw: string): number | null {
  const cleaned = raw.trim().replace(/^#/, "");
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function Cloud() {
  const demoMode = useLibraryStore((s) => s.demoMode);
  const authStatus = useLibraryStore((s) => s.authStatus);
  const openLoginModal = useLibraryStore((s) => s.openLoginModal);

  const tracks = useCloudStore((s) => s.tracks);
  const count = useCloudStore((s) => s.count);
  const usedBytes = useCloudStore((s) => s.usedBytes);
  const totalBytes = useCloudStore((s) => s.totalBytes);
  const hasMore = useCloudStore((s) => s.hasMore);
  const loading = useCloudStore((s) => s.loading);
  const refreshing = useCloudStore((s) => s.refreshing);
  const loadingMore = useCloudStore((s) => s.loadingMore);
  const hydrated = useCloudStore((s) => s.hydrated);
  const nextOffset = useCloudStore((s) => s.nextOffset);
  const storeError = useCloudStore((s) => s.error);
  const loadMoreError = useCloudStore((s) => s.loadMoreError);
  const uploadError = useCloudStore((s) => s.uploadError);
  const uploads = useCloudStore((s) => s.uploads);

  const hydrate = useCloudStore((s) => s.hydrate);
  const refresh = useCloudStore((s) => s.refresh);
  const loadMore = useCloudStore((s) => s.loadMore);
  const pickAndEnqueue = useCloudStore((s) => s.pickAndEnqueue);
  const cancelUpload = useCloudStore((s) => s.cancelUpload);
  const retryUpload = useCloudStore((s) => s.retryUpload);
  const matchCloudTrack = useCloudStore((s) => s.matchCloudTrack);
  const unmatchCloudSong = useCloudStore((s) => s.unmatchCloudSong);
  const deleteCloudTrack = useCloudStore((s) => s.deleteCloudTrack);
  const playCloudTrack = useCloudStore((s) => s.playCloudTrack);

  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const playing = usePlayerStore((s) => s.playing);

  const [toast, setToast] = useState<string | null>(null);
  const [unmatchBusyId, setUnmatchBusyId] = useState<number | null>(null);

  // Match modal state
  const [matchTarget, setMatchTarget] = useState<CloudTrack | null>(null);
  const lastMatchTargetRef = useRef<CloudTrack | null>(null);
  if (matchTarget) lastMatchTargetRef.current = matchTarget;
  const matchPresence = useAnimatedPresence(matchTarget !== null, {
    exitMs: MOTION_DURATIONS.modalExitMs,
  });
  const matchOverlayRef = useRef<HTMLDivElement | null>(null);
  useInert(matchOverlayRef, matchPresence.state === "closing");
  const [matchInput, setMatchInput] = useState("");
  const [candQuery, setCandQuery] = useState("");
  const [matchSelectedId, setMatchSelectedId] = useState<number | null>(null);
  const [matchError, setMatchError] = useState<string | null>(null);
  const [matchBusy, setMatchBusy] = useState(false);
  const [candidates, setCandidates] = useState<Track[]>([]);
  const [candLoading, setCandLoading] = useState(false);

  // Delete confirmation state
  const [deleteTarget, setDeleteTarget] = useState<CloudTrack | null>(null);
  const lastDeleteTargetRef = useRef<CloudTrack | null>(null);
  if (deleteTarget) lastDeleteTargetRef.current = deleteTarget;
  const deletePresence = useAnimatedPresence(deleteTarget !== null, {
    exitMs: MOTION_DURATIONS.modalExitMs,
  });
  const deleteOverlayRef = useRef<HTMLDivElement | null>(null);
  useInert(deleteOverlayRef, deletePresence.state === "closing");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const demo = !isTauri();
  const desktopLoggedOut = isTauri() && authStatus !== "logged_in";
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  // Auto-dismiss transient success feedback after 3 seconds.
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => {
      setToast(null);
    }, 3000);
    return () => window.clearTimeout(timer);
  }, [toast]);

  useEffect(() => {
    void hydrate();
  }, [hydrate, authStatus, demoMode]);

  // Esc closes whichever modal is open.
  useEffect(() => {
    if (!matchTarget && !deleteTarget) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (matchBusy || deleteBusy) return;
      setMatchTarget(null);
      setDeleteTarget(null);
      setDeleteError(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [matchTarget, deleteTarget, matchBusy, deleteBusy]);

  useEffect(() => {
    if (matchTarget) closeBtnRef.current?.focus();
  }, [matchTarget]);

  // Candidate lookup: local demo filter, or official search_cloud on desktop.
  useEffect(() => {
    if (!matchTarget) return;
    if (demo) {
      setCandidates(demoMatchCandidates(candQuery));
      setCandLoading(false);
      return;
    }
    const keyword = candQuery.trim();
    if (!keyword) {
      setCandidates([]);
      return;
    }
    let cancelled = false;
    setCandLoading(true);
    const timer = setTimeout(async () => {
      try {
        const res = await invoke<SearchResult>("search_cloud", {
          keywords: keyword.replace(/^#/, ""),
          kind: "song",
          limit: 6,
          offset: 0,
        });
        if (!cancelled) setCandidates(res.songs ?? []);
      } catch {
        if (!cancelled) setCandidates([]);
      } finally {
        if (!cancelled) setCandLoading(false);
      }
    }, 280);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [matchTarget, candQuery, demo]);

  const matchedCount = useMemo(() => tracks.filter((t) => t.matched_song_id > 0).length, [tracks]);
  const activeUploads = useMemo(() => uploads.filter(isActiveCloudUpload).length, [uploads]);
  const pct = totalBytes > 0 ? Math.min(100, (usedBytes / totalBytes) * 100) : 0;
  const pctLabel = pct >= 10 ? pct.toFixed(1) : pct.toFixed(2);

  const effectiveTargetId = useMemo(() => {
    if (matchSelectedId !== null) return matchSelectedId;
    return parseSongId(matchInput);
  }, [matchInput, matchSelectedId]);

  const openMatch = (track: CloudTrack) => {
    setMatchTarget(track);
    setMatchInput("");
    setCandQuery("");
    setMatchSelectedId(null);
    setMatchError(null);
    setMatchBusy(false);
  };

  const closeMatch = () => {
    if (matchBusy) return;
    setMatchTarget(null);
    setMatchInput("");
    setCandQuery("");
    setMatchSelectedId(null);
    setMatchError(null);
  };

  const openDelete = (track: CloudTrack) => {
    setDeleteTarget(track);
    setDeleteError(null);
    setDeleteBusy(false);
  };

  const closeDelete = () => {
    if (deleteBusy) return;
    setDeleteTarget(null);
    setDeleteError(null);
  };

  const confirmMatch = async () => {
    if (!matchTarget || matchBusy) return;
    const targetId = effectiveTargetId;
    if (!targetId) {
      setMatchError("请输入有效的官方曲目 ID（正整数），或从下方候选中选择");
      return;
    }
    setMatchBusy(true);
    setMatchError(null);
    try {
      const res: CloudMatchResult = await matchCloudTrack(matchTarget.song_id, targetId);
      if (!res.matched) {
        setMatchError(res.message || "匹配失败，请稍后重试");
        return;
      }
      setToast(res.message || `已将「${matchTarget.title}」匹配至 #${res.matched_song_id || targetId}`);
      setMatchTarget(null);
    } catch (err) {
      setMatchError(err instanceof Error && err.message ? err.message : "匹配曲库失败，请稍后重试");
    } finally {
      setMatchBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget || deleteBusy) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const ok = await deleteCloudTrack(deleteTarget.song_id);
      if (ok) {
        setToast(`已从音乐云盘删除「${deleteTarget.title}」`);
        setDeleteTarget(null);
        setDeleteError(null);
      } else {
        setDeleteError(useCloudStore.getState().error || "删除云盘曲目失败，请稍后重试");
      }
    } catch (err) {
      setDeleteError(err instanceof Error && err.message ? err.message : "删除云盘曲目失败，请稍后重试");
    } finally {
      setDeleteBusy(false);
    }
  };

  const handleUpload = () => {
    setToast(null);
    void pickAndEnqueue();
  };

  const handleUnmatch = async (track: CloudTrack) => {
    if (track.matched_song_id <= 0 || unmatchBusyId === track.song_id) return;
    setUnmatchBusyId(track.song_id);
    try {
      const ok = await unmatchCloudSong(track.song_id);
      if (ok) {
        setToast(`已取消「${track.title}」的官方曲库匹配`);
      } else {
        setToast(useCloudStore.getState().error || "取消匹配失败，请稍后重试");
      }
    } finally {
      setUnmatchBusyId((prev) => (prev === track.song_id ? null : prev));
    }
  };

  const heroNote =
    toast ??
    (demo
      ? "演示模式：点击「上传本地音频」一键入队示例文件，可完整观察 MD5 秒传、NOS 分片与发布入库状态机。"
      : desktopLoggedOut
        ? "请先扫码登录网易云音乐，查看个人音乐云盘、上传本地无损音频或匹配官方曲库。"
        : `云盘曲目 ${count} 首，其中 ${matchedCount} 首已匹配官方曲库，可同步完整封面与歌词。`);

  return (
    <div className={styles.wrap}>
      <section className={styles.hero}>
        <div className={styles.heroMain}>
          <div className={styles.eyebrow}>CLOUD DRIVE · MUSIC CLOUD</div>
          <div className={styles.heroTitleRow}>
            <h1 className={styles.heroTitle}>音乐云盘</h1>
            <span className={styles.heroBadge}>
              {demo ? "演示模式 · 完整上传状态机" : desktopLoggedOut ? "未登录" : "云端曲库 · 实时同步"}
            </span>
          </div>
          <p className={styles.heroNote} data-tone={toast ? "accent" : "muted"} role="status">
            {heroNote}
          </p>
        </div>
        <div className={styles.heroActions}>
          {desktopLoggedOut ? (
            <button type="button" className={styles.primaryBtn} onClick={openLoginModal}>
              扫码登录网易云音乐
            </button>
          ) : (
            <>
              <button type="button" className={styles.primaryBtn} onClick={handleUpload}>
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 16V5m0 0-3.8 3.8M12 5l3.8 3.8M5 19.5h14" />
                </svg>
                上传本地音频
              </button>
              <button
                type="button"
                className={styles.ghostBtn}
                disabled={loading || refreshing}
                onClick={() => void refresh()}
              >
                {refreshing || loading ? "同步中…" : "刷新云盘"}
              </button>
            </>
          )}
        </div>
      </section>

      <section className={styles.capacityCard} aria-label="云盘容量">
        <div className={styles.capacityHead}>
          <span className={styles.capacityTitle}>容量使用</span>
          <span className={styles.capacityValue}>
            <strong>{formatBytes(usedBytes)}</strong>
            <span className={styles.capacitySep}>/</span>
            {formatBytes(totalBytes)}
          </span>
          <span className={styles.capacityPct}>{pctLabel}%</span>
        </div>
        <div
          className={styles.meter}
          role="meter"
          aria-label="云盘已用容量百分比"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pct * 10) / 10}
        >
          <div className={styles.meterFill} style={{ width: `${Math.max(2, pct)}%` }} />
        </div>
        <div className={styles.capacityMeta}>
          <span>已用 {formatBytes(usedBytes)}</span>
          <span>总容量 {formatBytes(totalBytes)}</span>
          <span>曲目 {count} 首 · 已匹配 {matchedCount} 首</span>
          <span>上传队列活跃 {activeUploads} 项</span>
        </div>
      </section>

      {storeError && storeError !== uploadError ? (
        <div className={styles.errorBar} role="alert">
          <span>{storeError}</span>
          {!desktopLoggedOut ? (
            <button
              type="button"
              className={styles.errorRetryBtn}
              disabled={loading || refreshing}
              onClick={() => void (tracks.length > 0 ? refresh() : hydrate(true))}
            >
              重试
            </button>
          ) : null}
        </div>
      ) : null}

      <div className={styles.body}>
        <section className={styles.card} aria-label="云盘上传队列">
          <header className={styles.cardHead}>
            <div className={styles.cardTitleWrap}>
              <h2 className={styles.cardTitle}>上传队列</h2>
              <span className={styles.cardCount}>{uploads.length} 项 · 串行 FIFO</span>
            </div>
            <span className={styles.cardHint}>
              读取 lofty 标签 → 计算 MD5 → 秒传校验 → NOS 4 MiB 分片 → 发布入库
            </span>
          </header>
          {uploadError ? (
            <div className={styles.inlineErrorBar} role="alert">
              <span>{uploadError}</span>
              <button
                type="button"
                className={styles.errorRetryBtn}
                disabled={loading}
                onClick={() => void hydrate(true)}
              >
                重新同步
              </button>
            </div>
          ) : null}
          {uploads.length === 0 ? (
            <div className={styles.emptyLine}>暂无上传任务，点击右上角「上传本地音频」开始。</div>
          ) : (
            <div className={styles.uploadList}>
              {uploads.map((task) => {
                const active = isActiveCloudUpload(task);
                const retryable = task.state === "failed" || task.state === "cancelled";
                const widthPct = Math.round(Math.min(1, Math.max(0, task.progress)) * 100);
                return (
                  <div key={task.id} className={styles.uploadRow} data-state={task.state}>
                    <div className={styles.uploadGlyph} data-state={task.state}>
                      <UploadGlyph state={task.state} />
                    </div>
                    <div className={styles.uploadMain}>
                      <div className={styles.uploadTitleRow}>
                        <span className={styles.uploadTitle} title={task.title}>
                          {task.title}
                        </span>
                        <span className={styles.modeChip} data-mode={task.mode || "pending"}>
                          {cloudUploadModeLabel(task.mode)}
                        </span>
                        <span className={styles.stateChip} data-state={task.state}>
                          {CLOUD_STATE_TEXT[task.state]}
                        </span>
                      </div>
                      <div className={styles.uploadSub} title={task.file_name}>
                        {task.artist ? `${task.artist} · ` : ""}
                        {task.file_name} · {task.file_type.toUpperCase()}
                      </div>
                      <div className={styles.uploadProgressRow}>
                        <div className={styles.progressTrack}>
                          <div
                            className={styles.progressFill}
                            data-state={task.state}
                            data-mode={task.mode || "pending"}
                            style={{ width: `${widthPct}%` }}
                          />
                        </div>
                        <span className={styles.progressText} data-failed={task.state === "failed" ? "true" : "false"}>
                          {cloudUploadStatusLine(task)}
                        </span>
                      </div>
                    </div>
                    <div className={styles.uploadActions}>
                      {active ? (
                        <button
                          type="button"
                          className={styles.rowGhostBtn}
                          aria-label={`取消上传 ${task.title}`}
                          onClick={() => void cancelUpload(task.id)}
                        >
                          取消
                        </button>
                      ) : null}
                      {retryable ? (
                        <button
                          type="button"
                          className={styles.rowAccentBtn}
                          aria-label={`重试上传 ${task.title}`}
                          onClick={() => void retryUpload(task.id)}
                        >
                          重试
                        </button>
                      ) : null}
                      {task.state === "done" ? <span className={styles.doneTag}>已入库</span> : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className={styles.card} aria-label="云盘曲目列表">
          <header className={styles.cardHead}>
            <div className={styles.cardTitleWrap}>
              <h2 className={styles.cardTitle}>云盘曲目</h2>
              <span className={styles.cardCount}>
                {count > tracks.length && tracks.length > 0
                  ? `已加载 ${tracks.length} / ${count} 首`
                  : `${count} 首`}
              </span>
              {refreshing ? <span className={styles.refreshingPill}>正在刷新…</span> : null}
            </div>
            <span className={styles.cardHint}>点击曲目播放 · 未匹配曲目可绑定官方曲目 ID 获取封面与歌词</span>
          </header>
          {!hydrated || (loading && tracks.length === 0) ? (
            <div className={styles.emptyLine}>正在读取音乐云盘…</div>
          ) : tracks.length === 0 && storeError ? (
            <div className={styles.emptyLine}>
              <FurinaEmptyState
                compact
                title="读取音乐云盘失败"
                description={storeError}
                action={
                  <button
                    type="button"
                    className={styles.primaryBtn}
                    disabled={loading}
                    onClick={() => void hydrate(true)}
                  >
                    重新加载
                  </button>
                }
              />
            </div>
          ) : tracks.length === 0 ? (
            <div className={styles.emptyLine}>
              <FurinaEmptyState
                compact
                title={desktopLoggedOut ? "扫码登录后查看音乐云盘" : "云盘舞台暂时空着"}
                description={
                  desktopLoggedOut
                    ? "登录后即可同步个人网易云盘、上传本地无损音频或匹配官方曲库。"
                    : "云盘为空，点击右上角「上传本地音频」或刷新重试。"
                }
              />
            </div>
          ) : (
            <div className={styles.trackList}>
              {tracks.map((t, index) => {
                const isCurrent = t.matched_song_id > 0 ? t.matched_song_id === currentTrackId : t.song_id === currentTrackId;
                const matched = t.matched_song_id > 0;
                return (
                  <div
                    key={t.song_id}
                    className={styles.trackRow}
                    data-current={isCurrent ? "true" : "false"}
                    onDoubleClick={() => void playCloudTrack(t.song_id)}
                    onContextMenu={(event) => {
                      openTrackMenuFromEvent(event, {
                        track: cloudTrackToTrack(t),
                        source: "cloud",
                        cloudSongId: t.song_id,
                        matchedSongId: t.matched_song_id,
                        onPlay: () => void playCloudTrack(t.song_id),
                        onAfterUnmatch: () => setToast(`已取消「${t.title}」的官方曲库匹配`),
                      });
                    }}
                  >
                    <span className={styles.rowIdx}>
                      {isCurrent && playing ? (
                        <PlayingBars playing={playing} />
                      ) : (
                        String(index + 1).padStart(2, "0")
                      )}
                    </span>
                    <div className={styles.coverFrame}>
                      <img className={styles.cover} src={t.cover_url || "/assets/default_cover.webp"} alt="" loading="lazy" />
                    </div>
                    <div className={styles.trackMain}>
                      <button
                        type="button"
                        className={styles.trackTitleBtn}
                        title={t.title}
                        onClick={(event) => {
                          event.stopPropagation();
                          void playCloudTrack(t.song_id);
                        }}
                        onDoubleClick={(event) => event.stopPropagation()}
                      >
                        {t.title}
                      </button>
                      <span className={styles.trackSub} title={`${t.artist} · ${t.album}`}>
                        {t.artist || "未知歌手"}
                        {t.album ? ` · ${t.album}` : ""}
                      </span>
                    </div>
                    <span
                      className={styles.qualityBadge}
                      data-gold={isLosslessCloudLabel(t.quality_label) ? "true" : "false"}
                      title={
                        t.catalog_quality_label && t.catalog_quality_label !== t.quality_label
                          ? `云盘原文件：${t.quality_label} · 关联曲库最高：${t.catalog_quality_label}`
                          : `云盘原文件音质：${t.quality_label}`
                      }
                    >
                      {t.quality_label}
                    </span>
                    <span className={styles.sizeText}>{formatBytes(t.file_size)}</span>
                    <span className={styles.matchBadge} data-matched={matched ? "true" : "false"}>
                      {matched ? `已匹配 #${t.matched_song_id}` : "未匹配"}
                    </span>
                    <div
                      className={styles.rowActions}
                      onClick={(event) => event.stopPropagation()}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      <button
                        type="button"
                        className={styles.rowAccentBtn}
                        aria-label={`匹配曲库 ${t.title}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          openMatch(t);
                        }}
                        onDoubleClick={(event) => event.stopPropagation()}
                      >
                        匹配曲库
                      </button>
                      {matched ? (
                        <button
                          type="button"
                          className={styles.rowUnmatchBtn}
                          disabled={unmatchBusyId === t.song_id}
                          aria-label={`取消匹配 ${t.title}`}
                          title="解除官方曲库关联（adjustSongId=0）"
                          onClick={(event) => {
                            event.stopPropagation();
                            void handleUnmatch(t);
                          }}
                          onDoubleClick={(event) => event.stopPropagation()}
                        >
                          {unmatchBusyId === t.song_id ? "取消中…" : "取消匹配"}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={styles.rowGhostBtn}
                        aria-label={`删除云盘曲目 ${t.title}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          openDelete(t);
                        }}
                        onDoubleClick={(event) => event.stopPropagation()}
                      >
                        删除
                      </button>
                      <button
                        type="button"
                        className={styles.rowMoreBtn}
                        aria-label={`更多操作 ${t.title}`}
                        title="更多操作（右键菜单）"
                        onClick={(event) => {
                          openTrackMenuFromEvent(event, {
                            track: cloudTrackToTrack(t),
                            source: "cloud",
                            cloudSongId: t.song_id,
                            matchedSongId: t.matched_song_id,
                            onPlay: () => void playCloudTrack(t.song_id),
                            onAfterUnmatch: () => setToast(`已取消「${t.title}」的官方曲库匹配`),
                          });
                        }}
                        onDoubleClick={(event) => event.stopPropagation()}
                      >
                        ⋯
                      </button>
                    </div>
                  </div>
                );
              })}
              {loadMoreError ? (
                <div className={styles.inlineErrorBar} role="alert">
                  <span>{loadMoreError}</span>
                  <button
                    type="button"
                    className={styles.errorRetryBtn}
                    disabled={loadingMore || loading || refreshing}
                    onClick={() => void loadMore()}
                  >
                    重试加载
                  </button>
                </div>
              ) : null}
              {hasMore ? (
                <button
                  type="button"
                  className={styles.moreBtn}
                  disabled={loading || loadingMore || refreshing}
                  data-next-offset={nextOffset}
                  onClick={() => void loadMore()}
                >
                  {loadingMore
                    ? "加载更多中…"
                    : count > tracks.length
                      ? `加载更多云盘曲目（已加载 ${tracks.length} / ${count}）`
                      : "加载更多云盘曲目"}
                </button>
              ) : (
                <div className={styles.listEndNote}>已展示全部 {tracks.length} 首云盘曲目</div>
              )}
            </div>
          )}
        </section>

        <p className={styles.footNote}>
          云端匹配成功后通过 cover_cache_remote 写入本地封面缓存（8 MiB 上限 / 10s 超时 / JPG·PNG·GIF·WebP 嗅探）。
        </p>
      </div>

      {matchPresence.mounted && lastMatchTargetRef.current
        ? (() => {
            const activeMatch = lastMatchTargetRef.current;
            const modalNode = (
              <div
                ref={matchOverlayRef}
                className={styles.overlay}
                data-state={matchPresence.state}
                role="presentation"
                onMouseDown={(event) => {
                  if (event.target === event.currentTarget && matchPresence.state !== "closing") closeMatch();
                }}
              >
                <div
                  className={styles.modal}
                  data-state={matchPresence.state}
                  role="dialog"
                  aria-modal="true"
                  aria-label="匹配曲库"
                  onTransitionEnd={matchPresence.onExitTransitionEnd}
                >
                  <div className={styles.modalScroll}>
            <header className={styles.modalHead}>
              <div className={styles.modalGlyph} aria-hidden="true">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9.5 14.5 14.5 9.5" />
                  <path d="M8 11 5.8 13.2a3.4 3.4 0 0 0 4.8 4.8L12.8 16M16 13l2.2-2.2a3.4 3.4 0 0 0-4.8-4.8L11.2 8" />
                </svg>
              </div>
              <div className={styles.modalTitleWrap}>
                <h2 className={styles.modalTitle}>匹配曲库</h2>
                <p className={styles.modalSub}>为云盘曲目绑定官方曲目 ID，同步完整封面与歌词</p>
              </div>
              <button
                ref={closeBtnRef}
                type="button"
                className={styles.closeBtn}
                aria-label="关闭匹配弹窗"
                disabled={matchBusy}
                onClick={closeMatch}
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="m7 7 10 10M17 7 7 17" />
                </svg>
              </button>
            </header>

            <div className={styles.modalTarget}>
              <div className={styles.modalTargetCover}>
                <img src={activeMatch.cover_url || "/assets/default_cover.webp"} alt="" />
              </div>
              <div className={styles.modalTargetMeta}>
                <div className={styles.modalTargetTitle}>{activeMatch.title}</div>
                <div className={styles.modalTargetSub}>
                  {activeMatch.file_name} · {activeMatch.file_type.toUpperCase()} · {formatBytes(activeMatch.file_size)}
                </div>
              </div>
              <span className={styles.matchBadge} data-matched={activeMatch.matched_song_id > 0 ? "true" : "false"}>
                {activeMatch.matched_song_id > 0 ? `已匹配 #${activeMatch.matched_song_id}` : "未匹配"}
              </span>
            </div>

            <label className={styles.fieldLabel} htmlFor="cloud-match-id">
              目标官方曲目 ID
              <span className={styles.fieldHint}>输入数字 ID，或点击下方候选自动填入</span>
            </label>
            <div className={styles.inputRow}>
              <span className={styles.inputPrefix} aria-hidden="true">#</span>
              <input
                id="cloud-match-id"
                className={styles.textInput}
                type="text"
                inputMode="numeric"
                autoComplete="off"
                spellCheck={false}
                placeholder="例如 1（La Vaguelette）"
                value={matchInput}
                aria-invalid={matchInput.trim().length > 0 && effectiveTargetId === null}
                onChange={(event) => {
                  setMatchInput(event.target.value);
                  setCandQuery(event.target.value);
                  setMatchSelectedId(null);
                  setMatchError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void confirmMatch();
                }}
              />
              <span className={styles.targetPreview} data-valid={effectiveTargetId ? "true" : "false"}>
                {effectiveTargetId ? `目标 #${effectiveTargetId}` : "等待输入"}
              </span>
            </div>

            <div className={styles.candidateHead}>
              <span className={styles.candidateTitle}>候选曲目</span>
              <span className={styles.candidateHint}>
                {candLoading ? "正在搜索官方曲库…" : demo ? "演示曲库候选 · 选择后将绑定官方封面与歌词" : "官方搜索结果 · 最多 6 条"}
              </span>
            </div>
            <div className={styles.candidateList} role="listbox" aria-label="匹配候选曲目">
              {candidates.length === 0 ? (
                <div className={styles.candidateEmpty}>
                  {candLoading ? "搜索中…" : "没有找到候选曲目，可直接输入数字 ID 后确认匹配。"}
                </div>
              ) : (
                candidates.map((c) => {
                  const selected = effectiveTargetId === c.id;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={styles.candidateRow}
                      data-selected={selected ? "true" : "false"}
                      onClick={() => {
                        setMatchSelectedId(c.id);
                        setMatchInput(String(c.id));
                        setMatchError(null);
                      }}
                    >
                      <div className={styles.candidateCover}>
                        <img src={c.cover_url || "/assets/default_cover.webp"} alt="" />
                      </div>
                      <div className={styles.candidateMeta}>
                        <span className={styles.candidateName}>{c.title}</span>
                        <span className={styles.candidateSub}>
                          {c.artist} · {c.album}
                        </span>
                      </div>
                      <span className={styles.candidateQuality} data-gold={isLosslessCloudLabel(c.quality_label) ? "true" : "false"}>
                        {c.quality_label}
                      </span>
                      <span className={styles.candidateId}>#{c.id}</span>
                      <span className={styles.candidateRadio} aria-hidden="true" />
                    </button>
                  );
                })
              )}
            </div>

            {matchError ? (
              <div className={styles.matchError} role="alert">
                {matchError}
              </div>
            ) : null}

            <footer className={styles.modalActions}>
              <span className={styles.modalFootnote}>匹配后仅更新云盘曲目的关联信息，不会修改云端文件。</span>
              <div className={styles.modalBtns}>
                <button type="button" className={styles.ghostBtn} disabled={matchBusy} onClick={closeMatch}>
                  取消
                </button>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={matchBusy || effectiveTargetId === null}
                  onClick={() => void confirmMatch()}
                >
                  {matchBusy ? "匹配中…" : "确认匹配"}
                </button>
              </div>
            </footer>
                  </div>
                </div>
              </div>
            );
            return typeof document !== "undefined" ? createPortal(modalNode, document.body) : modalNode;
          })()
        : null}

      {deletePresence.mounted && lastDeleteTargetRef.current
        ? (() => {
            const activeDelete = lastDeleteTargetRef.current;
            const deleteNode = (
              <div
                ref={deleteOverlayRef}
                className={styles.overlay}
                data-state={deletePresence.state}
                role="presentation"
                onMouseDown={(event) => {
                  if (event.target === event.currentTarget && !deleteBusy && deletePresence.state !== "closing") {
                    closeDelete();
                  }
                }}
              >
                <div
                  className={`${styles.modal} ${styles.confirmModal}`}
                  data-state={deletePresence.state}
                  role="dialog"
                  aria-modal="true"
                  aria-label="删除云盘曲目确认"
                  onTransitionEnd={deletePresence.onExitTransitionEnd}
                >
                  <div className={styles.modalScroll}>
            <header className={styles.modalHead}>
              <div className={`${styles.modalGlyph} ${styles.modalGlyphDanger}`} aria-hidden="true">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M5 7h14M10 7V5.5h4V7m-6.5 0 .7 11.2a1.3 1.3 0 0 0 1.3 1.3h4.9a1.3 1.3 0 0 0 1.3-1.3L16.5 7M10.2 10.5v5.5m3.6-5.5v5.5" />
                </svg>
              </div>
              <div className={styles.modalTitleWrap}>
                <h2 className={styles.modalTitle}>删除云盘曲目？</h2>
                <p className={styles.modalSub}>此操作将从网易云音乐云盘永久移除该文件，无法撤销</p>
              </div>
              <button
                type="button"
                className={styles.closeBtn}
                aria-label="关闭删除弹窗"
                disabled={deleteBusy}
                onClick={closeDelete}
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                  <path d="m7 7 10 10M17 7 7 17" />
                </svg>
              </button>
            </header>
            <div className={styles.modalTarget}>
              <div className={styles.modalTargetCover}>
                <img src={activeDelete.cover_url || "/assets/default_cover.webp"} alt="" />
              </div>
              <div className={styles.modalTargetMeta}>
                <div className={styles.modalTargetTitle}>{activeDelete.title}</div>
                <div className={styles.modalTargetSub}>
                  {activeDelete.artist} · {formatBytes(activeDelete.file_size)} · {activeDelete.quality_label}
                </div>
              </div>
            </div>
            {deleteError ? (
              <div className={styles.matchError} role="alert">
                {deleteError}
              </div>
            ) : null}
            <footer className={styles.modalActions}>
              <span className={styles.modalFootnote}>删除后容量将立即释放，本地已下载文件不受影响。</span>
              <div className={styles.modalBtns}>
                <button type="button" className={styles.ghostBtn} disabled={deleteBusy} onClick={closeDelete}>
                  取消
                </button>
                <button
                  type="button"
                  className={styles.dangerBtn}
                  disabled={deleteBusy}
                  onClick={() => void confirmDelete()}
                >
                  {deleteBusy ? "删除中…" : "确认删除"}
                </button>
              </div>
            </footer>
                  </div>
                </div>
              </div>
            );
            return typeof document !== "undefined" ? createPortal(deleteNode, document.body) : deleteNode;
          })()
        : null}
    </div>
  );
}