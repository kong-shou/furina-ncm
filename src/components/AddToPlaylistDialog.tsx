import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useAnimatedPresence, useInert } from "../hooks/useAnimatedPresence";
import { isLikedPlaylist, type PlaylistPrivacy, type PlaylistSummary } from "../lib/models";
import { MOTION_DURATIONS } from "../lib/motion";
import { matchesAnyNormalizedField } from "../lib/searchNormalize";
import {
  closeAddToPlaylistDialog,
  getTrackOverlaySnapshot,
  showAppToast,
  subscribeTrackOverlays,
} from "../lib/trackMenuBus";
import { PLAYLIST_NAME_MAX } from "../services/playlist";
import { canEditPlaylist, useLibraryStore } from "../stores/library";
import styles from "./AddToPlaylistDialog.module.css";

function disabledReason(pl: PlaylistSummary, all: PlaylistSummary[]): string {
  if (isLikedPlaylist(pl, all)) return "「我喜欢的音乐」请直接使用红心按钮操作";
  if (pl.subscribed) return "他人创建的收藏歌单不可添加曲目";
  return "该歌单当前不可编辑";
}

export function AddToPlaylistDialog() {
  const { addToPlaylist } = useSyncExternalStore(subscribeTrackOverlays, getTrackOverlaySnapshot, getTrackOverlaySnapshot);
  const playlists = useLibraryStore((s) => s.playlists);
  const playlistWritePending = useLibraryStore((s) => s.playlistWritePending);
  const addTracks = useLibraryStore((s) => s.addToPlaylist);
  const createPlaylist = useLibraryStore((s) => s.createPlaylist);

  const presence = useAnimatedPresence(addToPlaylist.open, { exitMs: MOTION_DURATIONS.modalExitMs });
  const scrimRef = useRef<HTMLDivElement | null>(null);
  useInert(scrimRef, presence.state === "closing");

  const [query, setQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [isPrivate, setIsPrivate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!addToPlaylist.open) return;
    setQuery("");
    setCreateOpen(addToPlaylist.initialCreateMode || addToPlaylist.tracks.length === 0);
    setNewName("");
    setIsPrivate(false);
    setLocalError(null);
  }, [addToPlaylist.open, addToPlaylist.initialCreateMode, addToPlaylist.tracks.length]);

  useEffect(() => {
    if (!addToPlaylist.open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeAddToPlaylistDialog(); }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [addToPlaylist.open]);

  const sortedPlaylists = useMemo(() => {
    const filtered = query.trim()
      ? playlists.filter((p) => matchesAnyNormalizedField([p.name, p.creator], query))
      : playlists;
    return [...filtered].sort((a, b) => Number(canEditPlaylist(b)) - Number(canEditPlaylist(a)));
  }, [playlists, query]);

  if (typeof document === "undefined" || !presence.mounted) return null;
  const tracks = addToPlaylist.tracks;
  const trackIds = tracks.map((t) => t.id).filter((id) => Number.isInteger(id) && id > 0);
  const createOnly = trackIds.length === 0;
  const trimmedName = newName.trim();
  const nameLen = Array.from(trimmedName).length;
  const overMax = nameLen > PLAYLIST_NAME_MAX;
  const handleSelectPlaylist = async (pl: PlaylistSummary) => {
    if (createOnly || !canEditPlaylist(pl) || playlistWritePending[pl.id]) return;
    setLocalError(null);
    const ok = await addTracks(pl.id, trackIds);
    if (!ok) { setLocalError(useLibraryStore.getState().error || "添加到歌单失败"); return; }
    const msg = tracks.length === 1 ? `已添加到「${pl.name}」` : `已添加 ${tracks.length} 首曲目到「${pl.name}」`;
    addToPlaylist.onDone?.(msg);
    showAppToast(msg, "success");
    closeAddToPlaylistDialog();
  };

  const handleCreateSubmit = async () => {
    if (creating) return;
    if (!trimmedName) { setLocalError("歌单名不能为空"); return; }
    if (overMax) { setLocalError(`歌单名最多 ${PLAYLIST_NAME_MAX} 字`); return; }
    setCreating(true); setLocalError(null);
    const privacy: PlaylistPrivacy = isPrivate ? "private" : "public";
    try {
      const created = await createPlaylist({ name: trimmedName, privacy });
      if (!created) { setLocalError(useLibraryStore.getState().error || "新建歌单失败"); return; }
      if (!createOnly) {
        const added = await addTracks(created.id, trackIds);
        if (!added) { setLocalError(useLibraryStore.getState().error || "歌单已创建，但添加曲目失败"); return; }
      }
      const label = isPrivate ? "隐私歌单" : "公开歌单";
      const msg = createOnly ? `已新建${label}「${created.name}」` : `已新建「${created.name}」并添加 ${tracks.length} 首曲目`;
      addToPlaylist.onDone?.(msg);
      showAppToast(msg, "success");
      closeAddToPlaylistDialog();
    } finally { setCreating(false); }
  };
  return createPortal(
    <div ref={scrimRef} className={styles.scrim} data-state={presence.state} role="dialog" aria-modal="true" aria-label={createOnly ? "新建歌单" : "添加到歌单"} onTransitionEnd={presence.onExitTransitionEnd} onClick={(e) => { if (e.target === e.currentTarget && !creating) closeAddToPlaylistDialog(); }}>
      <div className={styles.dialog}>
        <div className={styles.head}>
          <div className={styles.titleWrap}>
            <h2 className={styles.title}>{createOnly ? "新建歌单" : "添加到歌单"}</h2>
            <span className={styles.sub}>{createOnly ? `支持公开 / 隐私设置 · 上限 ${PLAYLIST_NAME_MAX} 字` : tracks.length === 1 ? `《${tracks[0]?.title ?? ""}》` : `已选 ${tracks.length} 首`}</span>
          </div>
          <button type="button" className={styles.closeBtn} aria-label="关闭" onClick={closeAddToPlaylistDialog}>×</button>
        </div>
        <div className={styles.body}>
          {!createOnly ? (
            <div className={styles.toolbar}>
              <input type="search" className={styles.searchInput} placeholder="筛选歌单…" value={query} onChange={(e) => setQuery(e.target.value)} />
              <button type="button" className={styles.newToggleBtn} onClick={() => setCreateOpen((v) => !v)}>{createOpen ? "收起新建" : "+ 新建歌单"}</button>
            </div>
          ) : null}
          {createOpen ? (
            <div className={styles.createBox}>
              <input type="text" className={styles.textInput} placeholder={`歌单名称（最多 ${PLAYLIST_NAME_MAX} 字）`} value={newName} onChange={(e) => { setNewName(e.target.value); setLocalError(null); }} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void handleCreateSubmit(); } }} />
              <div className={styles.createRow}>
                <label className={styles.privacyLabel}><input type="checkbox" checked={isPrivate} onChange={(e) => setIsPrivate(e.target.checked)} /><span>设为隐私歌单</span></label>
                <span className={styles.counter} data-over={overMax ? "true" : "false"}>{nameLen}/{PLAYLIST_NAME_MAX}</span>
              </div>
              <div className={styles.createRow}><span /><button type="button" className={styles.primaryBtn} disabled={creating || !trimmedName || overMax} onClick={() => void handleCreateSubmit()}>{creating ? "创建中…" : createOnly ? "创建歌单" : "创建并添加"}</button></div>
            </div>
          ) : null}
          {localError ? <div className={styles.errorBar} role="alert">{localError}</div> : null}
          {!createOnly ? (sortedPlaylists.length === 0 ? <div className={styles.empty}>暂无匹配歌单，可点击上方「+ 新建歌单」</div> : (
            <div className={styles.list}>
              {sortedPlaylists.map((pl) => {
                const ed = canEditPlaylist(pl), busy = Boolean(playlistWritePending[pl.id]);
                return (
                  <button key={pl.id} type="button" className={styles.plRow} disabled={!ed || busy} title={ed ? `添加到「${pl.name}」` : disabledReason(pl, playlists)} onClick={() => void handleSelectPlaylist(pl)}>
                    <img className={styles.cover} src={pl.cover_url || "/assets/default_cover.webp"} alt="" loading="lazy" />
                    <span className={styles.plMeta}><span className={styles.plName}>{pl.name}</span><span className={styles.plSub}>{pl.track_count} 首 · {pl.subscribed ? "收藏" : "自建"}</span></span>
                    <span className={styles.plBadge}>{busy ? "写入中…" : ed ? "+ 添加" : "不可编辑"}</span>
                  </button>
                );
              })}
            </div>
          )) : null}
        </div>
      </div>
    </div>, document.body
  );
}
