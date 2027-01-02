import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import { useAnimatedPresence } from "../hooks/useAnimatedPresence";
import { setWindowFullscreen } from "../lib/immersive";
import { formatDuration, type PlaylistSummary, type Track } from "../lib/models";
import { MOTION_DURATIONS } from "../lib/motion";
import { loadSimiSongs } from "../services/discover";
import { useCloudStore } from "../stores/cloud";
import { canEditPlaylist, useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import { openAddToPlaylistModal } from "./AddToPlaylistModal";
import styles from "./TrackMenu.module.css";

export type TrackMenuSource =
  | "default"
  | "daily"
  | "playlist"
  | "queue"
  | "cloud"
  | "search"
  | "artist"
  | "album"
  | "history"
  | "ranking";

export interface OpenTrackMenuInput {
  track: Track;
  /** 触发点视口 X 坐标（clientX） */
  x: number;
  /** 触发点视口 Y 坐标（clientY） */
  y: number;
  /** 触发按钮的视口矩形（用于三点菜单紧贴按钮定位与四边翻折） */
  anchor?: {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
  };
  /** 来源上下文（用于按场景显隐特定菜单项） */
  source?: TrackMenuSource;
  /** 歌单详情页传入当前歌单，可写歌单显示「从当前歌单移除」 */
  playlist?: PlaylistSummary | null;
  /** 是否处于播放队列内（显示「从队列移除」） */
  inQueue?: boolean;
  /** 云盘曲目 id（用于云盘取消匹配 adjustSongId=0） */
  cloudSongId?: number;
  /** 云盘已匹配的官方曲目 id（>0 时显示「云盘取消匹配」） */
  matchedSongId?: number;
  /** 可选自定义播放行为（如整列起播） */
  onPlay?: () => void;
  /** 可选云盘取消匹配完成回调 */
  onAfterUnmatch?: () => void;
}

interface MenuState {
  open: boolean;
  input: OpenTrackMenuInput | null;
}

type MenuListener = (state: MenuState) => void;

const VIEWPORT_MARGIN = 10;

let currentMenuState: MenuState = { open: false, input: null };
const menuListeners = new Set<MenuListener>();

function emitMenuState(next: MenuState): void {
  currentMenuState = next;
  menuListeners.forEach((fn) => fn(next));
}

export function openTrackMenu(input: OpenTrackMenuInput): void {
  if (!input.track || input.track.id <= 0) return;
  emitMenuState({ open: true, input });
}

export function openTrackMenuFromEvent(
  event: ReactMouseEvent<HTMLElement>,
  options: Omit<OpenTrackMenuInput, "x" | "y">
): void {
  event.preventDefault();
  event.stopPropagation();
  const isContext = event.type === "contextmenu";
  let x = event.clientX;
  let y = event.clientY;
  let anchor: OpenTrackMenuInput["anchor"];
  if (!isContext && event.currentTarget) {
    const rect = event.currentTarget.getBoundingClientRect();
    x = rect.right;
    y = rect.bottom + 4;
    anchor = {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      width: rect.width,
      height: rect.height,
    };
  }
  openTrackMenu({ ...options, x, y, anchor });
}

export function closeTrackMenu(): void {
  if (!currentMenuState.open) return;
  emitMenuState({ ...currentMenuState, open: false });
}

function resolvePrimaryArtist(track: Track): { id: number; name: string } | null {
  if (track.artists && track.artists.length > 0) {
    const valid = track.artists.find((a) => a.id > 0);
    if (valid) return valid;
  }
  if ((track.artist_id ?? 0) > 0) {
    return { id: track.artist_id!, name: track.artist };
  }
  if (track.artist_ids && track.artist_ids.length > 0 && track.artist_ids[0] > 0) {
    return { id: track.artist_ids[0], name: track.artist };
  }
  return null;
}

function collapseImmersiveBeforeNavigate(): void {
  const ui = useUiStore.getState();
  if (ui.immersiveOpen) {
    if (ui.isFullscreen) {
      void setWindowFullscreen(false).then(ui.setFullscreen);
    }
    ui.beginCollapseImmersive();
  }
}

export function TrackMenuHost(): ReactElement | null {
  const [menuState, setMenuState] = useState<MenuState>(() => currentMenuState);
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: 16, top: 16 });
  const [placed, setPlaced] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // 相似歌曲轻量弹窗状态
  const [simiSeed, setSimiSeed] = useState<Track | null>(null);
  const [simiOpen, setSimiOpen] = useState(false);
  const [simiLoading, setSimiLoading] = useState(false);
  const [simiError, setSimiError] = useState<string | null>(null);
  const [simiTracks, setSimiTracks] = useState<Track[]>([]);
  const simiReqRef = useRef(0);

  // 轻量操作反馈
  const [toast, setToast] = useState<{ text: string; tone: "info" | "error" } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const likedIds = useLibraryStore((s) => s.likedIds);
  const queueBusy = usePlayerStore((s) => s.queueBusy);

  const pushToast = (text: string, tone: "info" | "error" = "info") => {
    setToast({ text, tone });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 2400);
  };

  useEffect(() => {
    menuListeners.add(setMenuState);
    return () => {
      menuListeners.delete(setMenuState);
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  const menuPresence = useAnimatedPresence(menuState.open, {
    exitMs: MOTION_DURATIONS.popoverExitMs,
  });
  const simiPresence = useAnimatedPresence(simiOpen, {
    exitMs: MOTION_DURATIONS.modalExitMs,
  });

  // 视口溢出钳制 + 紧贴触发按钮定位：菜单挂载后（menuPresence.mounted）测量宽高并自动四边翻折
  useLayoutEffect(() => {
    if (!menuPresence.mounted) {
      setPlaced(false);
      return;
    }
    if (!menuState.open || !menuState.input || !menuRef.current) return;
    const { x, y, anchor } = menuState.input;
    const rect = menuRef.current.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left: number;
    let top: number;
    if (anchor) {
      // 默认紧贴触发按钮下方左对齐；越界时翻折到上方 / 右对齐
      left = anchor.left;
      top = anchor.bottom + 6;
      if (left + rect.width + VIEWPORT_MARGIN > vw) {
        left = anchor.right - rect.width;
      }
      if (top + rect.height + VIEWPORT_MARGIN > vh) {
        top = anchor.top - rect.height - 6;
      }
    } else {
      left = x;
      top = y;
      if (left + rect.width + VIEWPORT_MARGIN > vw) {
        left = Math.max(VIEWPORT_MARGIN, x - rect.width);
      }
      if (top + rect.height + VIEWPORT_MARGIN > vh) {
        top = Math.max(VIEWPORT_MARGIN, y - rect.height);
      }
    }
    left = Math.min(Math.max(VIEWPORT_MARGIN, left), Math.max(VIEWPORT_MARGIN, vw - rect.width - VIEWPORT_MARGIN));
    top = Math.min(Math.max(VIEWPORT_MARGIN, top), Math.max(VIEWPORT_MARGIN, vh - rect.height - VIEWPORT_MARGIN));
    setPos({ left: Math.round(left), top: Math.round(top) });
    setPlaced(true);
  }, [menuState.open, menuState.input, menuPresence.mounted]);

  // 外部点击 / ESC / 滚动 / 缩放关闭菜单
  useEffect(() => {
    if (!menuState.open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        closeTrackMenu();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeTrackMenu();
      }
    };
    const onViewportChange = () => closeTrackMenu();
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onViewportChange, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onViewportChange, true);
    };
  }, [menuState.open]);

  // 相似歌曲弹窗 ESC 关闭
  useEffect(() => {
    if (!simiOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setSimiOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [simiOpen]);

  const handleOpenSimiSongs = async (track: Track) => {
    closeTrackMenu();
    const seq = ++simiReqRef.current;
    setSimiSeed(track);
    setSimiOpen(true);
    setSimiLoading(true);
    setSimiError(null);
    setSimiTracks([]);
    try {
      const list = await loadSimiSongs(track.id);
      if (simiReqRef.current !== seq) return;
      setSimiTracks(list);
    } catch (err) {
      if (simiReqRef.current !== seq) return;
      const msg = err instanceof Error ? err.message : String(err || "获取相似歌曲失败");
      setSimiError(msg);
    } finally {
      if (simiReqRef.current === seq) {
        setSimiLoading(false);
      }
    }
  };

  if (typeof document === "undefined") return null;

  const input = menuState.input;
  const track = input?.track ?? null;
  const liked = track ? likedIds.has(track.id) : false;
  const primaryArtist = track ? resolvePrimaryArtist(track) : null;
  const hasAlbum = Boolean(track && (track.album_id ?? 0) > 0);
  const canRemoveFromPlaylist = Boolean(input?.playlist && canEditPlaylist(input.playlist));
  const showQueueRemove = Boolean(input?.inQueue || input?.source === "queue");
  const cloudSongId = input?.cloudSongId ?? 0;
  const showCloudUnmatch = Boolean(cloudSongId > 0 && (input?.matchedSongId ?? 0) > 0);

  return createPortal(
    <>
      {menuPresence.mounted && track && input ? (
        <div
          ref={menuRef}
          className={styles.menu}
          style={{
            left: `${pos.left}px`,
            top: `${pos.top}px`,
            visibility: placed ? "visible" : "hidden",
          }}
          data-state={menuPresence.state}
          data-track-menu="true"
          role="menu"
          aria-label={`${track.title} 更多操作`}
          onTransitionEnd={menuPresence.onExitTransitionEnd}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onContextMenu={(e) => e.preventDefault()}
        >
          <div className={styles.header}>
            <span className={styles.headerTitle} title={track.title}>
              {track.title}
            </span>
            <span className={styles.headerSub} title={track.artist}>
              {track.artist}
            </span>
          </div>

          <button
            type="button"
            role="menuitem"
            className={styles.item}
            onClick={() => {
              closeTrackMenu();
              if (input.onPlay) input.onPlay();
              else void usePlayerStore.getState().selectTrack(track);
            }}
          >
            <span className={styles.itemIcon} aria-hidden="true">
              <svg viewBox="0 0 24 24" width="14" height="14">
                <path fill="currentColor" d="M8 5.2v13.6L19 12z" />
              </svg>
            </span>
            <span className={styles.itemLabel}>立即播放</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className={styles.item}
            disabled={queueBusy}
            onClick={() => {
              closeTrackMenu();
              void usePlayerStore
                .getState()
                .insertNext([track])
                .then((ok) => {
                  if (ok) pushToast(`已安排「${track.title}」下一首播放`);
                  else pushToast("播放队列正忙，请稍后再试", "error");
                });
            }}
          >
            <span className={styles.itemIcon} aria-hidden="true">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 6h12M4 11h8M4 16h8M16 12v6M13 15h6" />
              </svg>
            </span>
            <span className={styles.itemLabel}>下一首播放</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className={styles.item}
            onClick={() => {
              closeTrackMenu();
              openAddToPlaylistModal({ tracks: [track] });
            }}
          >
            <span className={styles.itemIcon} aria-hidden="true">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </span>
            <span className={styles.itemLabel}>添加到歌单…</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className={styles.item}
            onClick={() => {
              closeTrackMenu();
              void useLibraryStore.getState().toggleLike(track.id);
              pushToast(liked ? "已从我喜欢移除" : "已加入我喜欢");
            }}
          >
            <span className={styles.itemIcon} aria-hidden="true">
              <svg viewBox="0 0 24 24" width="14" height="14">
                <path
                  fill={liked ? "currentColor" : "none"}
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinejoin="round"
                  d="M12 20.2 5 13.5a4.6 4.6 0 0 1 0-6.6 4.8 4.8 0 0 1 6.6 0l.4.4.4-.4a4.8 4.8 0 0 1 6.6 0 4.6 4.6 0 0 1 0 6.6Z"
                />
              </svg>
            </span>
            <span className={styles.itemLabel}>{liked ? "取消喜欢" : "喜欢这首歌"}</span>
          </button>

          <div className={styles.sep} role="separator" />

          <button
            type="button"
            role="menuitem"
            className={styles.item}
            onClick={() => void handleOpenSimiSongs(track)}
          >
            <span className={styles.itemIcon} aria-hidden="true">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="8" cy="12" r="4.5" />
                <circle cx="16" cy="12" r="4.5" />
              </svg>
            </span>
            <span className={styles.itemLabel}>查看相似歌曲</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className={styles.item}
            disabled={!primaryArtist}
            title={primaryArtist ? `查看歌手：${primaryArtist.name}` : "暂无歌手主页信息"}
            onClick={() => {
              if (!primaryArtist) return;
              closeTrackMenu();
              collapseImmersiveBeforeNavigate();
              useUiStore.getState().openArtist(primaryArtist.id, primaryArtist.name);
            }}
          >
            <span className={styles.itemIcon} aria-hidden="true">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="8.5" r="3.5" />
                <path d="M5 19.5c1.1-3.4 3.6-5 7-5s5.9 1.6 7 5" />
              </svg>
            </span>
            <span className={styles.itemLabel}>跳转歌手</span>
            {primaryArtist ? (
              <span className={styles.itemHint}>{primaryArtist.name.slice(0, 8)}</span>
            ) : null}
          </button>

          <button
            type="button"
            role="menuitem"
            className={styles.item}
            disabled={!hasAlbum}
            title={hasAlbum ? `查看专辑：${track.album || "专辑详情"}` : "暂无专辑详情"}
            onClick={() => {
              if (!hasAlbum || !track.album_id) return;
              closeTrackMenu();
              collapseImmersiveBeforeNavigate();
              useUiStore.getState().openAlbum(track.album_id, track.album);
            }}
          >
            <span className={styles.itemIcon} aria-hidden="true">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.85">
                <circle cx="12" cy="12" r="7.5" />
                <circle cx="12" cy="12" r="2.1" />
              </svg>
            </span>
            <span className={styles.itemLabel}>跳转专辑</span>
          </button>

          {canRemoveFromPlaylist || showQueueRemove || showCloudUnmatch ? (
            <div className={styles.sep} role="separator" />
          ) : null}

          {canRemoveFromPlaylist && input.playlist ? (
            <button
              type="button"
              role="menuitem"
              className={styles.item}
              data-danger="true"
              onClick={() => {
                const targetPlaylist = input.playlist!;
                closeTrackMenu();
                void useLibraryStore
                  .getState()
                  .removeFromPlaylist(targetPlaylist.id, [track.id])
                  .then((ok) => {
                    if (ok) pushToast(`已从「${targetPlaylist.name}」移除`);
                    else {
                      pushToast(
                        useLibraryStore.getState().error || "从歌单移除失败",
                        "error"
                      );
                    }
                  });
              }}
            >
              <span className={styles.itemIcon} aria-hidden="true">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round">
                  <path d="M5 12h14" />
                </svg>
              </span>
              <span className={styles.itemLabel}>从当前歌单移除</span>
            </button>
          ) : null}

          {showQueueRemove ? (
            <button
              type="button"
              role="menuitem"
              className={styles.item}
              data-danger="true"
              disabled={queueBusy}
              onClick={() => {
                closeTrackMenu();
                void usePlayerStore
                  .getState()
                  .removeQueueItem(track.id)
                  .then((ok) => {
                    if (ok) pushToast(`已从播放队列移除「${track.title}」`);
                    else pushToast("移除队列曲目失败", "error");
                  });
              }}
            >
              <span className={styles.itemIcon} aria-hidden="true">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round">
                  <path d="M6 6l12 12M18 6 6 18" />
                </svg>
              </span>
              <span className={styles.itemLabel}>从队列移除</span>
            </button>
          ) : null}

          {showCloudUnmatch ? (
            <button
              type="button"
              role="menuitem"
              className={styles.item}
              data-danger="true"
              onClick={() => {
                closeTrackMenu();
                void useCloudStore
                  .getState()
                  .unmatchCloudSong(cloudSongId)
                  .then((ok) => {
                    if (ok) {
                      pushToast("已取消云盘曲目匹配");
                      input.onAfterUnmatch?.();
                    } else {
                      pushToast(
                        useCloudStore.getState().error || "云盘取消匹配失败",
                        "error"
                      );
                    }
                  });
              }}
            >
              <span className={styles.itemIcon} aria-hidden="true">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M9.5 14.5 14.5 9.5M7 11l-1.5 1.5a3.5 3.5 0 0 0 5 5L12 16M17 13l1.5-1.5a3.5 3.5 0 0 0-5-5L12 8M4 4l16 16" />
                </svg>
              </span>
              <span className={styles.itemLabel}>云盘取消匹配</span>
            </button>
          ) : null}
        </div>
      ) : null}

      {simiPresence.mounted && simiSeed ? (
        <div
          className={styles.simiOverlay}
          data-state={simiPresence.state}
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setSimiOpen(false);
          }}
          onTransitionEnd={simiPresence.onExitTransitionEnd}
        >
          <div
            className={styles.simiPanel}
            data-state={simiPresence.state}
            role="dialog"
            aria-modal="true"
            aria-label="相似歌曲推荐"
          >
            <header className={styles.simiHead}>
              <div className={styles.simiHeadText}>
                <h3 className={styles.simiTitle}>相似歌曲</h3>
                <p className={styles.simiSub} title={`${simiSeed.title} · ${simiSeed.artist}`}>
                  基于「{simiSeed.title}」— {simiSeed.artist}
                </p>
              </div>
              <button
                type="button"
                className={styles.simiCloseBtn}
                aria-label="关闭相似歌曲弹窗"
                onClick={() => setSimiOpen(false)}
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

            <div className={styles.simiList}>
              {simiLoading ? (
                <div className={styles.simiState}>正在查找相似旋律…</div>
              ) : simiError ? (
                <div className={`${styles.simiState} ${styles.simiError}`}>{simiError}</div>
              ) : simiTracks.length === 0 ? (
                <div className={styles.simiState}>暂未找到相似歌曲</div>
              ) : (
                simiTracks.map((item) => (
                  <div key={item.id} className={styles.simiRow}>
                    <img
                      className={styles.simiCover}
                      src={item.cover_url || "/assets/default_cover.webp"}
                      alt=""
                      draggable={false}
                    />
                    <div className={styles.simiInfo}>
                      <span className={styles.simiName} title={item.title}>
                        {item.title}
                      </span>
                      <span className={styles.simiMeta}>
                        {item.artist}
                        {item.duration_ms > 0 ? ` · ${formatDuration(item.duration_ms)}` : ""}
                      </span>
                    </div>
                    <div className={styles.simiActions}>
                      <button
                        type="button"
                        className={styles.simiActBtn}
                        onClick={() => {
                          void usePlayerStore.getState().selectTrack(item);
                        }}
                      >
                        播放
                      </button>
                      <button
                        type="button"
                        className={styles.simiActBtn}
                        disabled={queueBusy}
                        onClick={() => {
                          void usePlayerStore
                            .getState()
                            .insertNext([item])
                            .then((ok) => {
                              if (ok) pushToast(`已安排「${item.title}」下一首播放`);
                            });
                        }}
                      >
                        下一首
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}

      {toast ? (
        <div className={styles.toast} data-tone={toast.tone} role="status">
          {toast.text}
        </div>
      ) : null}
    </>,
    document.body
  );
}
