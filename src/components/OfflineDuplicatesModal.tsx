import { useCallback, useEffect, useMemo, useRef, useState, type TransitionEventHandler } from "react";
import { createPortal } from "react-dom";
import { useInert, useLazyEntrance, type PresenceState } from "../hooks/useAnimatedPresence";
import {
  defaultDuplicateSelection,
  summarizeDuplicateSelection,
} from "../lib/localLibrary";
import { formatBytes, formatDuration } from "../lib/models";
import { useLocalLibraryStore } from "../stores/localLibrary";
import styles from "./OfflineDuplicatesModal.module.css";

interface OfflineDuplicatesModalProps {
  presenceState?: PresenceState;
  onTransitionEnd?: TransitionEventHandler<HTMLDivElement>;
  onClose: () => void;
}

export function OfflineDuplicatesModal({
  presenceState = "open",
  onTransitionEnd,
  onClose,
}: OfflineDuplicatesModalProps) {
  const effectiveState = useLazyEntrance(presenceState);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useInert(overlayRef, effectiveState === "closing");
  const report = useLocalLibraryStore((s) => s.duplicates);
  const loading = useLocalLibraryStore((s) => s.duplicatesLoading);
  const busy = useLocalLibraryStore((s) => s.removalBusy);
  const removalResult = useLocalLibraryStore((s) => s.removalResult);
  const removalNotice = useLocalLibraryStore((s) => s.removalNotice);
  const refreshDuplicates = useLocalLibraryStore((s) => s.refreshDuplicates);
  const removeTracks = useLocalLibraryStore((s) => s.removeTracks);

  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());

  useEffect(() => {
    setSelectedIds(new Set(report ? defaultDuplicateSelection(report) : []));
  }, [report]);

  const handleClose = useCallback(() => {
    onClose();
  }, [onClose]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !busy) handleClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, handleClose]);

  const selectionSummary = useMemo(
    () => (report ? summarizeDuplicateSelection(report, Array.from(selectedIds)) : { count: 0, localScanCount: 0, cacheCount: 0 }),
    [report, selectedIds]
  );

  const toggle = useCallback((trackId: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(trackId)) next.delete(trackId);
      else next.add(trackId);
      return next;
    });
  }, []);

  const handleRemove = useCallback(async () => {
    if (busy || selectedIds.size === 0) return;
    await removeTracks(Array.from(selectedIds));
  }, [busy, removeTracks, selectedIds]);

  const content = (
    <div
      ref={overlayRef}
      className={styles.overlay}
      data-state={effectiveState}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy && effectiveState !== "closing") handleClose();
      }}
    >
      <div
        className={styles.dialog}
        data-state={effectiveState}
        role="dialog"
        aria-modal="true"
        aria-labelledby="offline-duplicates-title"
        onTransitionEnd={onTransitionEnd}
      >
        <div className={styles.head}>
          <div className={styles.headLeft}>
            <div className={styles.titleRow}>
              <h2 id="offline-duplicates-title" className={styles.title}>
                重复曲目检测
              </h2>
              {report ? (
                <span className={styles.summaryChip}>
                  {report.group_count} 组 · 可精简 {report.duplicate_count} 首
                </span>
              ) : null}
            </div>
            <p className={styles.subtitle}>
              按归一化歌名（去除括号修饰、简繁统一）+ 歌手或相近时长分组，并按音质优先级（无损 FLAC / WAV &gt; 高码率 &gt; 常规 + 文件大小）标出「推荐保留」。
            </p>
          </div>
          <div className={styles.headActions}>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={loading || busy}
              onClick={() => void refreshDuplicates()}
            >
              {loading ? "检测中…" : "重新检测"}
            </button>
            <button
              type="button"
              className={styles.closeBtn}
              aria-label="关闭重复曲目检测弹窗"
              disabled={busy}
              onClick={handleClose}
            >
              ✕
            </button>
          </div>
        </div>

        <div className={styles.body}>
          {loading && !report ? (
            <div className={styles.stateBox}>正在扫描离线曲库并比对重复曲目…</div>
          ) : !report ? (
            <div className={styles.stateBox}>暂未获得检测结果</div>
          ) : report.groups.length === 0 ? (
            <div className={styles.stateBox}>
              未发现重复曲目：已扫描 {report.scanned} 首已就绪离线曲目。
            </div>
          ) : (
            <>
              <div className={styles.summaryRow}>
                <span>已扫描 {report.scanned} 首离线曲目</span>
                <span>发现 {report.group_count} 组重复</span>
                <span>可精简 {report.duplicate_count} 首冗余条目</span>
              </div>
              {removalNotice ? (
                <div className={styles.noticeBox} role="status" data-done={removalResult ? "true" : "false"}>
                  {removalNotice}
                </div>
              ) : null}
              <div className={styles.groupList}>
                {report.groups.map((group) => (
                  <div key={group.key} className={styles.groupCard}>
                    <div className={styles.groupHead}>
                      <span className={styles.groupTitle} title={group.title}>
                        {group.title || "未命名曲目"}
                      </span>
                      <span className={styles.groupReason}>{group.reason}</span>
                      <span className={styles.groupCount}>{group.tracks.length} 个版本</span>
                    </div>
                    <div className={styles.trackList}>
                      {group.tracks.map((track) => {
                        const checked = !track.recommended && selectedIds.has(track.track_id);
                        return (
                          <label
                            key={track.track_id}
                            className={styles.trackRow}
                            data-recommended={track.recommended ? "true" : "false"}
                            data-checked={checked ? "true" : "false"}
                          >
                            <input
                              type="checkbox"
                              className={styles.checkbox}
                              checked={checked}
                              disabled={track.recommended || busy}
                              aria-label={
                                track.recommended
                                  ? `推荐保留 ${track.title}`
                                  : `选择移出 ${track.title}`
                              }
                              onChange={() => toggle(track.track_id)}
                            />
                            <div className={styles.trackMeta}>
                              <div className={styles.trackTop}>
                                <span className={styles.trackName} title={`${track.title} - ${track.artist}`}>
                                  {track.title}
                                  <span className={styles.trackArtist}> · {track.artist}</span>
                                </span>
                                {track.recommended ? (
                                  <span className={styles.keepBadge}>推荐保留</span>
                                ) : null}
                                {track.is_local_scan ? (
                                  <span className={styles.originBadge}>本地扫描</span>
                                ) : (
                                  <span className={styles.originBadge} data-cache="true">
                                    下载缓存
                                  </span>
                                )}
                              </div>
                              <span className={styles.trackPath} title={track.path}>
                                {track.path || "—"}
                              </span>
                            </div>
                            <span className={styles.qualityChip} data-tier={track.tier}>
                              {track.quality || "未知音质"}
                            </span>
                            <span className={styles.sizeText}>{formatBytes(track.bytes)}</span>
                            <span className={styles.durText}>
                              {track.duration_ms > 0 ? formatDuration(track.duration_ms) : "—"}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
          {report && report.groups.length === 0 && removalNotice ? (
            <div className={styles.noticeBox} role="status" data-done={removalResult ? "true" : "false"}>
              {removalNotice}
            </div>
          ) : null}
        </div>

        <div className={styles.foot}>
          <div className={styles.footNote}>
            <span className={styles.footNoteStrong}>移出规则：</span>
            本地扫描曲目仅移出离线曲库索引，<strong>绝不删除本地原音乐文件</strong>；客户端下载缓存会删除应用下载目录内的缓存文件。
          </div>
          <div className={styles.footActions}>
            <span className={styles.selectionText}>
              已选 {selectionSummary.count} 首（本地扫描 {selectionSummary.localScanCount} 首 · 下载缓存{" "}
              {selectionSummary.cacheCount} 首）
            </span>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={busy || selectionSummary.count === 0 || !report || report.groups.length === 0}
              onClick={() => void handleRemove()}
            >
              {busy ? "正在移出…" : `移出所选冗余项 (${selectionSummary.count})`}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}