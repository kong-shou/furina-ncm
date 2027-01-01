import { useCallback, useEffect, useRef, useState, type TransitionEventHandler } from "react";
import { createPortal } from "react-dom";
import { useInert, useLazyEntrance, type PresenceState } from "../hooks/useAnimatedPresence";
import { isTauri } from "../lib/env";
import {
  formatCoverMeta,
  normalizeTagEditInput,
} from "../lib/localLibrary";
import { formatBytes, type DownloadTask, type OfflineTagsView } from "../lib/models";
import { useLocalLibraryStore } from "../stores/localLibrary";
import styles from "./OfflineTagEditModal.module.css";

interface OfflineTagEditModalProps {
  task: DownloadTask;
  presenceState?: PresenceState;
  onTransitionEnd?: TransitionEventHandler<HTMLDivElement>;
  onClose: () => void;
  onSaved: (view: OfflineTagsView) => void;
}

function errorText(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export function OfflineTagEditModal({
  task,
  presenceState = "open",
  onTransitionEnd,
  onClose,
  onSaved,
}: OfflineTagEditModalProps) {
  const effectiveState = useLazyEntrance(presenceState);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useInert(overlayRef, effectiveState === "closing");
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [view, setView] = useState<OfflineTagsView | null>(null);
  const [title, setTitle] = useState(task.title);
  const [artist, setArtist] = useState(task.artist);
  const [album, setAlbum] = useState(task.album);
  const [originalCover, setOriginalCover] = useState("");
  const [coverPath, setCoverPath] = useState<string | null>(null);
  const [coverPreview, setCoverPreview] = useState("");
  const [coverMeta, setCoverMeta] = useState("");
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    setError(null);
    void useLocalLibraryStore
      .getState()
      .readOfflineTags(task.track_id)
      .then((next) => {
        if (cancelled) return;
        setView(next);
        setTitle(next.title);
        setArtist(next.artist);
        setAlbum(next.album);
        setOriginalCover(next.cover_data_url);
        setCoverPreview(next.cover_data_url);
        setCoverPath(null);
        setCoverMeta(next.cover_data_url ? formatCoverMeta(next.cover_mime, 0) : "");
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setLoadError(errorText(err, "读取曲目标签失败"));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [task.track_id]);

  useEffect(() => {
    if (!loading && !loadError) titleRef.current?.focus();
  }, [loading, loadError]);

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && !saving) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  const handlePickCover = useCallback(async () => {
    if (picking || saving) return;
    setPicking(true);
    setError(null);
    try {
      const picked = await useLocalLibraryStore.getState().pickCoverImage();
      if (picked) {
        setCoverPath(picked.path);
        setCoverPreview(picked.data_url);
        setCoverMeta(formatCoverMeta(picked.mime, picked.size_bytes));
      }
    } catch (err) {
      setError(errorText(err, "选择封面图片失败"));
    } finally {
      setPicking(false);
    }
  }, [picking, saving]);

  const handleResetCover = useCallback(() => {
    setCoverPath(null);
    setCoverPreview(originalCover);
    setCoverMeta(originalCover ? "原内嵌封面" : "");
    setError(null);
  }, [originalCover]);

  const handleSave = useCallback(async () => {
    if (saving) return;
    const normalized = normalizeTagEditInput(title, artist, album);
    if ("error" in normalized) {
      setError(normalized.error);
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const updated = await useLocalLibraryStore.getState().editOfflineTags(
        task.track_id,
        normalized.title,
        normalized.artist,
        normalized.album,
        coverPath
      );
      onSaved(updated);
      onClose();
    } catch (err) {
      setError(errorText(err, "回写标签失败"));
      setSaving(false);
    }
  }, [album, artist, coverPath, onClose, onSaved, saving, task.track_id, title]);

  const previewSrc = coverPreview || task.cover_url || "/assets/default_cover.webp";
  const coverChanged = coverPath !== null;

  const content = (
    <div
      ref={overlayRef}
      className={styles.overlay}
      data-state={effectiveState}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !saving && effectiveState !== "closing") onClose();
      }}
    >
      <div
        className={styles.dialog}
        data-state={effectiveState}
        role="dialog"
        aria-modal="true"
        aria-labelledby="offline-tag-modal-title"
        onTransitionEnd={onTransitionEnd}
      >
        <div className={styles.head}>
          <div className={styles.headLeft}>
            <div className={styles.titleRow}>
              <h2 id="offline-tag-modal-title" className={styles.title}>
                编辑离线曲目标签
              </h2>
              {view?.is_local_scan ? (
                <span className={styles.originChip}>本地目录扫描</span>
              ) : null}
            </div>
            <p className={styles.subtitle} title={task.path}>
              {task.path || "—"}
            </p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            aria-label="关闭标签编辑弹窗"
            disabled={saving}
            onClick={onClose}
          >
            ✕
          </button>
        </div>

        <div className={styles.body}>
          {loading ? (
            <div className={styles.stateBox}>正在读取音频文件内嵌标签…</div>
          ) : loadError ? (
            <div className={styles.errorBox} role="alert">
              {loadError}
            </div>
          ) : (
            <>
              {view && !view.file_exists ? (
                <div className={styles.warnBox} role="alert">
                  本地音频文件已不存在或已被移动，仅可查看曲库记录，无法回写标签。
                </div>
              ) : null}
              {view?.has_lyrics ? (
                <div className={styles.infoBar}>
                  检测到内嵌歌词：保存时仅修改歌名 / 歌手 / 专辑与封面，原有歌词与其他未修改标签会完整保留。
                </div>
              ) : null}
              <div className={styles.formGrid}>
                <label className={styles.field}>
                  <span className={styles.label}>歌名</span>
                  <input
                    ref={titleRef}
                    className={styles.input}
                    type="text"
                    value={title}
                    maxLength={200}
                    placeholder="必填"
                    disabled={saving || !view?.file_exists}
                    onChange={(e) => setTitle(e.target.value)}
                  />
                </label>
                <label className={styles.field}>
                  <span className={styles.label}>歌手</span>
                  <input
                    className={styles.input}
                    type="text"
                    value={artist}
                    maxLength={200}
                    placeholder="留空将写作「未知歌手」"
                    disabled={saving || !view?.file_exists}
                    onChange={(e) => setArtist(e.target.value)}
                  />
                </label>
                <label className={styles.field}>
                  <span className={styles.label}>专辑</span>
                  <input
                    className={styles.input}
                    type="text"
                    value={album}
                    maxLength={200}
                    placeholder="可留空"
                    disabled={saving || !view?.file_exists}
                    onChange={(e) => setAlbum(e.target.value)}
                  />
                </label>
              </div>

              <div className={styles.coverRow}>
                <div className={styles.coverPreview}>
                  <img src={previewSrc} alt="封面预览" />
                </div>
                <div className={styles.coverMeta}>
                  <span className={styles.coverTitle}>封面</span>
                  <span className={styles.coverSub}>
                    {coverChanged
                      ? `已选择新封面：${coverMeta}`
                      : coverPreview
                        ? `当前封面：${coverMeta || formatCoverMeta(view?.cover_mime ?? "", view?.bytes ?? 0)}`
                        : "当前无内嵌封面，可点击右侧更换本地图片"}
                  </span>
                  <div className={styles.coverActions}>
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      disabled={picking || saving || !view?.file_exists}
                      title={
                        isTauri()
                          ? "选择 JPG / PNG / WebP 图片（≤ 8 MiB）写入音频文件"
                          : "演示模式仅支持修改文字标签"
                      }
                      onClick={() => void handlePickCover()}
                    >
                      {picking ? "正在读取图片…" : "更换封面…"}
                    </button>
                    {coverChanged ? (
                      <button
                        type="button"
                        className={styles.linkBtn}
                        disabled={saving}
                        onClick={handleResetCover}
                      >
                        恢复原封面
                      </button>
                    ) : null}
                  </div>
                </div>
              </div>

              {view ? (
                <div className={styles.metaRow}>
                  <span>
                    格式 {view.format ? view.format.toUpperCase() : "未知"}
                  </span>
                  {view.bitrate_kbps > 0 ? <span>{view.bitrate_kbps} kbps</span> : null}
                  <span>{view.quality_label || "本地音频"}</span>
                  <span>{formatBytes(view.bytes)}</span>
                </div>
              ) : null}
            </>
          )}
          {error ? (
            <div className={styles.errorBox} role="alert">
              {error}
            </div>
          ) : null}
        </div>

        <div className={styles.foot}>
          <span className={styles.footHint}>
            保存后会同步写回音频文件标签与离线曲库记录。
          </span>
          <div className={styles.footActions}>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={saving}
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={saving || loading || Boolean(loadError) || !view?.file_exists}
              onClick={() => void handleSave()}
            >
              {saving ? "正在保存…" : "保存标签"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}