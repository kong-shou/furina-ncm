import { useCallback, useEffect, useMemo, useRef, useState, type TransitionEventHandler } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { useInert, useLazyEntrance, type PresenceState } from "../hooks/useAnimatedPresence";
import { isTauri } from "../lib/env";
import { backupKindLabel } from "../lib/localLibrary";
import { formatDuration, type ImportedPlaylistBackup, type Track } from "../lib/models";
import {
  buildImportedPreview,
  defaultBackupFileName,
  downloadTextInBrowser,
  formatExportedAt,
  formatImportSummary,
  importedToPlayableTracks,
  parsePlaylistBackupText,
  serializePlaylistBackupJson,
  serializePlaylistBackupM3u8,
  type BackupFormat,
} from "../lib/playlistBackup";
import { usePlayerStore } from "../stores/player";
import styles from "./PlaylistBackupModal.module.css";

interface PlaylistBackupModalProps {
  playlistName: string;
  tracks: Track[];
  presenceState?: PresenceState;
  onTransitionEnd?: TransitionEventHandler<HTMLDivElement>;
  onClose: () => void;
  onNotice?: (message: string) => void;
}

function errorText(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export function PlaylistBackupModal({
  playlistName,
  tracks,
  presenceState = "open",
  onTransitionEnd,
  onClose,
  onNotice,
}: PlaylistBackupModalProps) {
  const effectiveState = useLazyEntrance(presenceState);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useInert(overlayRef, effectiveState === "closing");
  const playQueue = usePlayerStore((s) => s.playQueue);
  const appendToQueue = usePlayerStore((s) => s.appendToQueue);

  const [exporting, setExporting] = useState<BackupFormat | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportedPlaylistBackup | null>(null);
  const [applyNotice, setApplyNotice] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !applying) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [applying, onClose]);

  const playableTracks = useMemo(
    () => (preview ? importedToPlayableTracks(preview) : []),
    [preview]
  );

  const handleExport = useCallback(
    async (format: BackupFormat) => {
      if (exporting || applying) return;
      setExportNotice(null);
      setApplyNotice(null);
      if (tracks.length === 0) {
        setExportNotice("当前歌单没有可导出的曲目");
        return;
      }
      setExporting(format);
      try {
        if (isTauri()) {
          const savedPath = await invoke<string | null>("playlist_export_backup", {
            name: playlistName,
            tracks,
            format,
          });
          setExportNotice(
            savedPath
              ? `已导出 ${format.toUpperCase()} 备份：${savedPath}`
              : "已取消导出"
          );
          return;
        }
        const exportedAt = formatExportedAt();
        const content =
          format === "json"
            ? serializePlaylistBackupJson(playlistName, tracks, exportedAt)
            : serializePlaylistBackupM3u8(playlistName, tracks, exportedAt);
        const fileName = defaultBackupFileName(playlistName, format);
        const downloaded = downloadTextInBrowser(
          fileName,
          content,
          format === "json" ? "application/json" : "audio/x-mpegurl"
        );
        setExportNotice(
          `演示模式已生成 ${format.toUpperCase()} 备份 ${fileName}${
            downloaded ? " 并触发浏览器下载" : "（当前环境不支持浏览器下载，内容仅用于预览）"
          }`
        );
      } catch (err) {
        setExportNotice(`导出失败：${errorText(err, "未知错误")}`);
      } finally {
        setExporting(null);
      }
    },
    [applying, exporting, playlistName, tracks]
  );

  const handleImportClick = useCallback(async () => {
    if (importing || applying) return;
    setImportError(null);
    setExportNotice(null);
    setApplyNotice(null);
    if (!isTauri()) {
      fileInputRef.current?.click();
      return;
    }
    setImporting(true);
    try {
      const result = await invoke<ImportedPlaylistBackup | null>("playlist_import_backup_pick");
      if (result) {
        setPreview(result);
      }
    } catch (err) {
      setImportError(`导入失败：${errorText(err, "未知错误")}`);
    } finally {
      setImporting(false);
    }
  }, [applying, importing]);

  const handleDemoFileChosen = useCallback(async (file: File | null | undefined) => {
    if (!file) return;
    setImportError(null);
    setApplyNotice(null);
    setImporting(true);
    try {
      const text = await file.text();
      const parsed = parsePlaylistBackupText(text, file.name);
      setPreview(buildImportedPreview(parsed, file.name));
    } catch (err) {
      setImportError(`导入失败：${errorText(err, "无法解析备份文件")}`);
      setPreview(null);
    } finally {
      setImporting(false);
    }
  }, []);

  const handleReplaceAndPlay = useCallback(async () => {
    if (applying || playableTracks.length === 0) return;
    setApplying(true);
    setApplyNotice(null);
    try {
      await playQueue(playableTracks, 0, "normal");
      onNotice?.(`已用备份替换队列并播放（${playableTracks.length} 首）`);
      onClose();
    } catch (err) {
      setApplyNotice(`播放队列更新失败：${errorText(err, "未知错误")}`);
      setApplying(false);
    }
  }, [applying, onClose, onNotice, playQueue, playableTracks]);

  const handleAppend = useCallback(async () => {
    if (applying || playableTracks.length === 0) return;
    setApplying(true);
    setApplyNotice(null);
    try {
      const added = await appendToQueue(playableTracks);
      if (added <= 0) {
        setApplyNotice("所选曲目已全部在播放队列中，未追加新曲目");
        setApplying(false);
        return;
      }
      onNotice?.(`已追加 ${added} 首备份曲目到队尾`);
      onClose();
    } catch (err) {
      setApplyNotice(`追加到队列失败：${errorText(err, "未知错误")}`);
      setApplying(false);
    }
  }, [appendToQueue, applying, onClose, onNotice, playableTracks]);

  const busy = exporting !== null || importing || applying;

  const content = (
    <div
      ref={overlayRef}
      className={styles.overlay}
      data-state={effectiveState}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !applying && effectiveState !== "closing") onClose();
      }}
    >
      <div
        className={styles.dialog}
        data-state={effectiveState}
        role="dialog"
        aria-modal="true"
        aria-labelledby="playlist-backup-title"
        onTransitionEnd={onTransitionEnd}
      >
        <div className={styles.head}>
          <div className={styles.headLeft}>
            <div className={styles.titleRow}>
              <h2 id="playlist-backup-title" className={styles.title}>
                歌单备份 / 恢复
              </h2>
              <span className={styles.countChip}>{tracks.length} 首</span>
              {!isTauri() ? <span className={styles.demoChip}>演示模式</span> : null}
            </div>
            <p className={styles.subtitle}>
              「{playlistName}」可导出为结构化 JSON 备份或标准 #EXTM3U（.m3u8）播放列表；导入本地备份后可一键替换队列播放或追加到队尾。
            </p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            aria-label="关闭歌单备份弹窗"
            disabled={applying}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className={styles.body}>
          <section className={styles.section}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionTitle}>导出当前歌单</span>
              <span className={styles.sectionHint}>
                JSON 保留完整元数据与本地路径；M3U8 兼容常见播放器
              </span>
            </div>
            <div className={styles.exportRow}>
              <button
                type="button"
                className={styles.ghostBtn}
                disabled={busy || tracks.length === 0}
                onClick={() => void handleExport("json")}
              >
                {exporting === "json" ? "正在导出…" : "导出 JSON 备份"}
              </button>
              <button
                type="button"
                className={styles.ghostBtn}
                disabled={busy || tracks.length === 0}
                onClick={() => void handleExport("m3u8")}
              >
                {exporting === "m3u8" ? "正在导出…" : "导出 M3U8 播放列表"}
              </button>
            </div>
            {exportNotice ? (
              <div className={styles.infoBox} role="status">
                {exportNotice}
              </div>
            ) : null}
          </section>

          <section className={styles.section}>
            <div className={styles.sectionHead}>
              <span className={styles.sectionTitle}>从本地备份恢复</span>
              <span className={styles.sectionHint}>
                支持 .json / .m3u8 / .m3u，单文件不超过 4 MiB
              </span>
            </div>
            <div className={styles.exportRow}>
              <button
                type="button"
                className={styles.ghostBtn}
                disabled={busy}
                onClick={() => void handleImportClick()}
              >
                {importing ? "正在读取备份…" : "选择本地备份文件…"}
              </button>
              {!isTauri() ? (
                <input
                  ref={fileInputRef}
                  className={styles.hiddenInput}
                  type="file"
                  accept=".json,.m3u,.m3u8,application/json,audio/x-mpegurl"
                  aria-label="选择本地歌单备份文件"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    e.target.value = "";
                    void handleDemoFileChosen(file);
                  }}
                />
              ) : null}
            </div>
            {importError ? (
              <div className={styles.errorBox} role="alert">
                {importError}
              </div>
            ) : null}
            {preview ? (
              <div className={styles.previewCard}>
                <div className={styles.previewHead}>
                  <span className={styles.previewName} title={preview.playlist_name}>
                    {preview.playlist_name}
                  </span>
                  <span className={styles.formatChip}>{preview.format.toUpperCase()}</span>
                  {preview.exported_at ? (
                    <span className={styles.exportedAt}>导出于 {preview.exported_at}</span>
                  ) : null}
                </div>
                <div className={styles.previewSummary}>{formatImportSummary(preview)}</div>
                {preview.warnings.length > 0 ? (
                  <div className={styles.warnBox} title={preview.warnings.join("\n")}>
                    {preview.warnings.slice(0, 2).join("；")}
                    {preview.warnings.length > 2 ? ` 等 ${preview.warnings.length} 项` : ""}
                  </div>
                ) : null}
                <div className={styles.previewList}>
                  {preview.tracks.length === 0 ? (
                    <div className={styles.emptyList}>备份中没有可导入的曲目</div>
                  ) : (
                    preview.tracks.map((track, index) => (
                      <div
                        key={`${track.id}-${track.resolved_track_id}-${index}`}
                        className={styles.previewRow}
                        data-playable={track.playable ? "true" : "false"}
                      >
                        <span className={styles.previewIdx}>{index + 1}</span>
                        <div className={styles.previewMeta}>
                          <span className={styles.previewTitle} title={track.title}>
                            {track.title}
                          </span>
                          <span className={styles.previewSub} title={track.path || track.artist}>
                            {track.artist}
                            {track.path ? ` · ${track.path}` : ""}
                          </span>
                        </div>
                        {track.duration_ms > 0 ? (
                          <span className={styles.previewDur}>{formatDuration(track.duration_ms)}</span>
                        ) : null}
                        <span className={styles.kindChip} data-kind={track.kind}>
                          {backupKindLabel(track.kind)}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : null}
          </section>

          {applyNotice ? (
            <div className={styles.infoBox} role="status">
              {applyNotice}
            </div>
          ) : null}
        </div>

        <div className={styles.foot}>
          <span className={styles.footHint}>
            {preview
              ? `可播放 ${playableTracks.length} 首 · 导入不会修改或删除任何本地文件`
              : "导出仅写入你选择的位置；导入前会先展示曲目预览清单"}
          </span>
          <div className={styles.footActions}>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={applying}
              onClick={onClose}
            >
              关闭
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={busy || playableTracks.length === 0}
              title="把备份中可播放的曲目追加到当前播放队列末尾"
              onClick={() => void handleAppend()}
            >
              追加到队尾
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={busy || playableTracks.length === 0}
              title="用备份曲目替换当前播放队列并立即播放"
              onClick={() => void handleReplaceAndPlay()}
            >
              {applying ? "正在应用…" : "替换队列并播放"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}