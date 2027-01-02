import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import { useAnimatedPresence } from "../hooks/useAnimatedPresence";
import { isTauri } from "../lib/env";
import {
  isLikedPlaylist,
  type PlaylistPrivacy,
  type PlaylistSummary,
  type Track,
} from "../lib/models";
import { MOTION_DURATIONS } from "../lib/motion";
import {
  PLAYLIST_NAME_MAX,
  listCreatedPlaylists,
  reloadPlaylistDetail,
} from "../services/playlist";
import { canEditPlaylist, useLibraryStore } from "../stores/library";
import styles from "./AddToPlaylistModal.module.css";

export interface OpenAddToPlaylistInput {
  tracks: Track[];
  /** 可选自定义弹窗副标题；省略时按曲目名/数量自动生成 */
  title?: string;
  /** `"heart"` = 长按红心呼出：仅列出用户创建的可写歌单，优先拉取 playlist_list_created */
  mode?: "default" | "heart";
}

interface ModalState {
  open: boolean;
  tracks: Track[];
  title?: string;
  mode: "default" | "heart";
}

type ModalListener = (state: ModalState) => void;

let currentModalState: ModalState = { open: false, tracks: [], mode: "default" };
const listeners = new Set<ModalListener>();

function emitModalState(next: ModalState): void {
  currentModalState = next;
  listeners.forEach((fn) => fn(next));
}

/**
 * 打开「添加到歌单」全局弹窗。
 * 支持传入单首 Track、Track[] 或 { tracks, title? }。
 */
export function openAddToPlaylistModal(
  input: OpenAddToPlaylistInput | Track | Track[]
): void {
  let tracks: Track[];
  let title: string | undefined;
  let mode: "default" | "heart" = "default";
  if (Array.isArray(input)) {
    tracks = input.filter((t) => t && t.id > 0);
  } else if ("tracks" in input) {
    tracks = input.tracks.filter((t) => t && t.id > 0);
    title = input.title;
    mode = input.mode === "heart" ? "heart" : "default";
  } else {
    tracks = input && input.id > 0 ? [input] : [];
  }
  if (tracks.length === 0) return;
  emitModalState({ open: true, tracks, title, mode });
}

export function closeAddToPlaylistModal(): void {
  if (!currentModalState.open) return;
  emitModalState({ ...currentModalState, open: false });
}

function uneditableReason(
  playlist: PlaylistSummary,
  allPlaylists: readonly PlaylistSummary[]
): string {
  if (isLikedPlaylist(playlist, allPlaylists)) {
    return "「我喜欢的音乐」请使用红心按钮收藏";
  }
  if (playlist.subscribed) {
    return "他人收藏歌单不可编辑";
  }
  return "当前歌单不可写入";
}

export function AddToPlaylistModal(): ReactElement | null {
  const [modal, setModal] = useState<ModalState>(() => currentModalState);
  const [query, setQuery] = useState("");
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState("");
  const [isPrivate, setIsPrivate] = useState(false);
  const [creating, setCreating] = useState(false);
  const [addedIds, setAddedIds] = useState<Record<number, boolean>>({});
  const [feedback, setFeedback] = useState<{ tone: "info" | "error"; text: string } | null>(
    null
  );
  const [createdPlaylists, setCreatedPlaylists] = useState<PlaylistSummary[] | null>(null);
  const [createdLoading, setCreatedLoading] = useState(false);
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const playlists = useLibraryStore((s) => s.playlists);
  const playlistWritePending = useLibraryStore((s) => s.playlistWritePending);

  useEffect(() => {
    listeners.add(setModal);
    return () => {
      listeners.delete(setModal);
    };
  }, []);

  useEffect(() => {
    if (!modal.open) return;
    setQuery("");
    setCreateOpen(false);
    setNewName("");
    setIsPrivate(false);
    setCreating(false);
    setAddedIds({});
    setFeedback(null);
    setCreatedPlaylists(null);
    setCreatedLoading(false);
  }, [modal.open, modal.tracks, modal.mode]);

  // 长按红心模式：主动拉取 playlist_list_created（仅当前用户创建的可写歌单）
  useEffect(() => {
    if (!modal.open || modal.mode !== "heart" || !isTauri()) return;
    let alive = true;
    setCreatedLoading(true);
    void listCreatedPlaylists()
      .then((list) => {
        if (!alive) return;
        const items = Array.isArray(list) ? list : [];
        setCreatedPlaylists(items);
        // 同步到全局歌单摘要，保持新建/编辑后的计数一致
        if (items.length > 0) {
          useLibraryStore.setState((st) => {
            const byId = new Map(st.playlists.map((p) => [p.id, p]));
            for (const item of items) {
              const prev = byId.get(item.id);
              byId.set(item.id, prev ? { ...prev, ...item } : item);
            }
            return { playlists: Array.from(byId.values()) };
          });
        }
      })
      .catch(() => {
        if (alive) setCreatedPlaylists(null);
      })
      .finally(() => {
        if (alive) setCreatedLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [modal.open, modal.mode]);

  useEffect(() => {
    if (createOpen) {
      const raf = window.requestAnimationFrame(() => nameInputRef.current?.focus());
      return () => window.cancelAnimationFrame(raf);
    }
    return undefined;
  }, [createOpen]);

  useEffect(() => {
    if (!modal.open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeAddToPlaylistModal();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [modal.open]);

  const presence = useAnimatedPresence(modal.open, {
    exitMs: MOTION_DURATIONS.modalExitMs,
  });

  const trackIds = useMemo(
    () => Array.from(new Set(modal.tracks.map((t) => t.id).filter((id) => id > 0))),
    [modal.tracks]
  );

  const sortedPlaylists = useMemo(() => {
    const q = query.trim().toLowerCase();
    const base =
      modal.mode === "heart"
        ? (createdPlaylists ?? playlists.filter((p) => !p.subscribed && canEditPlaylist(p))).filter(
            canEditPlaylist
          )
        : playlists;
    const list = q
      ? base.filter((p) => p.name.toLowerCase().includes(q))
      : base.slice();
    return list.sort((a, b) => {
      const ea = canEditPlaylist(a) ? 0 : 1;
      const eb = canEditPlaylist(b) ? 0 : 1;
      return ea - eb;
    });
  }, [playlists, query, modal.mode, createdPlaylists]);

  if (!presence.mounted || typeof document === "undefined") return null;

  const subtitle =
    modal.title ??
    (modal.tracks.length === 1
      ? `${modal.tracks[0].title} · ${modal.tracks[0].artist}`
      : `已选择 ${modal.tracks.length} 首曲目`);

  const trimmedName = newName.trim();
  const nameLen = Array.from(trimmedName).length;
  const nameTooLong = nameLen > PLAYLIST_NAME_MAX;

  const handleAddToExisting = async (playlist: PlaylistSummary) => {
    if (!canEditPlaylist(playlist) || playlistWritePending[playlist.id] || trackIds.length === 0) {
      return;
    }
    setFeedback(null);
    const libState = useLibraryStore.getState();
    const alreadyPresent =
      libState.activePlaylistId === playlist.id &&
      trackIds.length === 1 &&
      libState.playlistTracks.some((t) => t.id === trackIds[0]);
    const ok = await useLibraryStore.getState().addToPlaylist(playlist.id, trackIds);
    if (!ok) {
      const err = useLibraryStore.getState().error;
      setFeedback({ tone: "error", text: err || "添加到歌单失败，请稍后重试" });
      return;
    }
    // 写后以 force:true 的 reloadPlaylistDetail 回读确认，并同步刷新活跃歌单状态
    if (isTauri()) {
      await reloadPlaylistDetail(playlist.id).catch(() => null);
    }
    setAddedIds((prev) => ({ ...prev, [playlist.id]: true }));
    const singleTitle = trackIds.length === 1 ? modal.tracks[0]?.title : "";
    setFeedback({
      tone: "info",
      text: alreadyPresent
        ? `《${singleTitle}》已在「${playlist.name}」中`
        : trackIds.length === 1
          ? `已添加到「${playlist.name}」`
          : `已添加 ${trackIds.length} 首曲目到「${playlist.name}」`,
    });
  };

  const handleCreateAndAdd = async (event: FormEvent) => {
    event.preventDefault();
    if (creating) return;
    if (!trimmedName) {
      setFeedback({ tone: "error", text: "歌单名不能为空" });
      nameInputRef.current?.focus();
      return;
    }
    if (nameTooLong) {
      setFeedback({ tone: "error", text: `歌单名最多 ${PLAYLIST_NAME_MAX} 字` });
      nameInputRef.current?.focus();
      return;
    }
    setCreating(true);
    setFeedback(null);
    const privacy: PlaylistPrivacy = isPrivate ? "private" : "public";
    try {
      const created = await useLibraryStore.getState().createPlaylist({
        name: trimmedName,
        privacy,
      });
      if (!created) {
        const err = useLibraryStore.getState().error;
        setFeedback({ tone: "error", text: err || "新建歌单失败，请稍后重试" });
        return;
      }
      if (trackIds.length > 0) {
        const added = await useLibraryStore.getState().addToPlaylist(created.id, trackIds);
        if (!added) {
          const err = useLibraryStore.getState().error;
          setFeedback({
            tone: "error",
            text: err || `歌单「${created.name}」已创建，但加入曲目失败`,
          });
          setCreateOpen(false);
          setNewName("");
          return;
        }
        if (isTauri()) {
          await reloadPlaylistDetail(created.id).catch(() => null);
        }
        setAddedIds((prev) => ({ ...prev, [created.id]: true }));
      }
      setCreateOpen(false);
      setNewName("");
      setIsPrivate(false);
      setFeedback({
        tone: "info",
        text: `已新建${isPrivate ? "私密" : ""}歌单「${created.name}」并加入曲目`,
      });
    } finally {
      setCreating(false);
    }
  };

  return createPortal(
    <div
      className={styles.overlay}
      data-state={presence.state}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeAddToPlaylistModal();
      }}
      onTransitionEnd={presence.onExitTransitionEnd}
    >
      <div
        className={styles.panel}
        data-state={presence.state}
        role="dialog"
        aria-modal="true"
        aria-label="添加到歌单"
      >
        <header className={styles.head}>
          <div className={styles.headText}>
            <h3 className={styles.title}>添加到歌单</h3>
            <p className={styles.subtitle} title={subtitle}>
              {subtitle}
            </p>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            aria-label="关闭添加到歌单弹窗"
            onClick={closeAddToPlaylistModal}
          >
            <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
              <path
                d="m4 4 8 8M12 4l-8 8"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
              />
            </svg>
          </button>
        </header>

        <div className={styles.toolbar}>
          <input
            type="search"
            className={styles.searchInput}
            value={query}
            placeholder="筛选我的歌单..."
            aria-label="筛选歌单"
            onChange={(e) => setQuery(e.target.value)}
          />
          <button
            type="button"
            className={styles.newToggleBtn}
            onClick={() => {
              setCreateOpen((v) => !v);
              setFeedback(null);
            }}
          >
            {createOpen ? "收起新建" : "+ 新建歌单"}
          </button>
        </div>

        {createOpen ? (
          <form className={styles.createForm} onSubmit={(e) => void handleCreateAndAdd(e)}>
            <div className={styles.createRow}>
              <input
                ref={nameInputRef}
                type="text"
                className={styles.nameInput}
                value={newName}
                maxLength={PLAYLIST_NAME_MAX}
                placeholder={`输入新歌单名称（最多 ${PLAYLIST_NAME_MAX} 字）`}
                aria-label="新歌单名称"
                onChange={(e) => setNewName(e.target.value)}
              />
              <span className={styles.charCount} data-over={nameTooLong ? "true" : "false"}>
                {nameLen}/{PLAYLIST_NAME_MAX}
              </span>
            </div>
            <div className={styles.createFoot}>
              <label className={styles.privacyToggle}>
                <input
                  type="checkbox"
                  checked={isPrivate}
                  onChange={(e) => setIsPrivate(e.target.checked)}
                />
                <span>设为私密歌单</span>
              </label>
              <div className={styles.createActions}>
                <button
                  type="button"
                  className={styles.ghostBtn}
                  disabled={creating}
                  onClick={() => {
                    setCreateOpen(false);
                    setNewName("");
                  }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  className={styles.primaryBtn}
                  disabled={creating || !trimmedName || nameTooLong}
                >
                  {creating ? "创建中…" : "创建并添加"}
                </button>
              </div>
            </div>
          </form>
        ) : null}

        {feedback ? (
          <div className={styles.notice} data-tone={feedback.tone} role="status">
            {feedback.text}
          </div>
        ) : null}

        <div className={styles.list} role="list">
          {sortedPlaylists.length === 0 ? (
            <div className={styles.empty}>
              {createdLoading
                ? "正在加载自建歌单…"
                : playlists.length === 0
                  ? "暂无自建歌单，可点击上方「+ 新建歌单」快速创建"
                  : "没有匹配的歌单"}
            </div>
          ) : (
            sortedPlaylists.map((playlist) => {
              const editable = canEditPlaylist(playlist);
              const pending = Boolean(playlistWritePending[playlist.id]);
              const added = Boolean(addedIds[playlist.id]);
              const disabledReason = editable ? undefined : uneditableReason(playlist, playlists);
              return (
                <button
                  key={playlist.id}
                  type="button"
                  role="listitem"
                  className={styles.row}
                  disabled={!editable || pending}
                  title={disabledReason ?? `添加到「${playlist.name}」`}
                  onClick={() => void handleAddToExisting(playlist)}
                >
                  <img
                    className={styles.cover}
                    src={playlist.cover_url || "/assets/default_cover.webp"}
                    alt=""
                    draggable={false}
                  />
                  <span className={styles.rowInfo}>
                    <span className={styles.rowName}>{playlist.name}</span>
                    <span className={styles.rowMeta}>
                      {playlist.track_count} 首
                      {!editable ? ` · ${disabledReason}` : ""}
                    </span>
                  </span>
                  <span className={styles.rowAction} data-done={added ? "true" : "false"}>
                    {!editable ? "只读" : pending ? "写入中…" : added ? "已添加" : "添加"}
                  </span>
                </button>
              );
            })
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}
