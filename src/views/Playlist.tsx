import { lazy, Suspense, useEffect, useMemo, useRef, useState, type WheelEvent } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { AlbumLink } from "../components/AlbumLink";
import { ArtistLinks } from "../components/ArtistLinks";
import { FurinaEmptyState } from "../components/FurinaEmptyState";
import { InlineCollapse } from "../components/InlineCollapse";
import { PlayingBars } from "../components/PlayingBars";
import { useAnimatedPresence } from "../hooks/useAnimatedPresence";
import { useSlidingIndicator } from "../hooks/useSlidingIndicator";
import { MOTION_DURATIONS } from "../lib/motion";
const PlaylistBackupModal = lazy(() =>
  import("../components/PlaylistBackupModal").then((m) => ({ default: m.PlaylistBackupModal }))
);
import { isTauri } from "../lib/env";
import { HEART_MODE_INFO, launchHeartMode } from "../lib/heartMode";
import {
  findLikedPlaylist,
  formatDuration,
  isLosslessGrade,
  type PlaylistSummary,
  type Track,
} from "../lib/models";
import {
  buildDownloadStatusMap,
  countPlaylistGroups,
  filterDownloadableTracks,
  filterPlaylists,
  filterTracks,
  getTrackDownloadStatus,
  toggleIdInSet,
  type PlaylistFilterTab,
} from "../lib/trackActions";
import { useDownloadsStore } from "../stores/downloads";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import styles from "./Playlist.module.css";

interface PlaylistProps {
  mode: "liked" | "playlists";
}

function IconLocate() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="5.5" />
      <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
      <path d="M12 2.8v3.2M12 18v3.2M2.8 12H6M18 12h3.2" />
    </svg>
  );
}

export function Playlist({ mode }: PlaylistProps) {
  const playlists = useLibraryStore((s) => s.playlists);
  const activePlaylistId = useLibraryStore((s) => s.activePlaylistId);
  const playlistTracks = useLibraryStore((s) => s.playlistTracks);
  const likedTracks = useLibraryStore((s) => s.likedTracks);
  const likedIds = useLibraryStore((s) => s.likedIds);
  const demoMode = useLibraryStore((s) => s.demoMode);
  const authStatus = useLibraryStore((s) => s.authStatus);
  const openLoginModal = useLibraryStore((s) => s.openLoginModal);
  const loadPlaylist = useLibraryStore((s) => s.loadPlaylist);
  const toggleLike = useLibraryStore((s) => s.toggleLike);

  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const playing = usePlayerStore((s) => s.playing);
  const heartSourceNote = usePlayerStore((s) => s.heartSourceNote);
  const playQueue = usePlayerStore((s) => s.playQueue);
  const playHeart = usePlayerStore((s) => s.playHeart);

  const downloadTasks = useDownloadsStore((s) => s.tasks);
  const enqueueDownloads = useDownloadsStore((s) => s.enqueue);

  const playlistView = useUiStore((s) => s.playlistView);
  const setPlaylistView = useUiStore((s) => s.setPlaylistView);
  const navigate = useUiStore((s) => s.navigate);

  const [heartBusy, setHeartBusy] = useState(false);
  const [heartNotice, setHeartNotice] = useState<string | null>(null);
  const [heartInfoOpen, setHeartInfoOpen] = useState(false);

  // 多歌单总览过滤状态
  const [filterTab, setFilterTab] = useState<PlaylistFilterTab>("all");
  const [playlistQuery, setPlaylistQuery] = useState("");
  // 歌单 / 我喜欢详情页内的曲目筛选（简繁 + 罗马音兼容）
  const [trackQuery, setTrackQuery] = useState("");

  // 单击选中 & 多选批量下载状态
  const [selectedTrackId, setSelectedTrackId] = useState<number | null>(null);
  const [locatedTrackId, setLocatedTrackId] = useState<number | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<number>>(() => new Set());
  const [downloadFeedback, setDownloadFeedback] = useState<string | null>(null);
  const lastFeedbackRef = useRef<string | null>(null);
  if (downloadFeedback) lastFeedbackRef.current = downloadFeedback;
  const [backupOpen, setBackupOpen] = useState(false);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const railRef = useRef<HTMLDivElement | null>(null);
  const filterPillsRef = useRef<HTMLDivElement | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const locateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openPlaylistSeqRef = useRef(0);

  const backupPresence = useAnimatedPresence(backupOpen, {
    exitMs: MOTION_DURATIONS.modalExitMs,
  });
  const filterIndicator = useSlidingIndicator(filterPillsRef, filterTab, {
    orientation: "horizontal",
    deps: [mode, playlistView, playlists.length],
  });

  const remoteLikedPlaylist = useMemo(
    () => findLikedPlaylist(playlists),
    [playlists]
  );

  useEffect(() => {
    if (mode !== "playlists") return;
    if (demoMode) return;
    if (playlists.length > 0 && !playlists.some((p) => p.id === activePlaylistId)) {
      const first = playlists[0];
      if (first) void loadPlaylist(first.id);
    }
  }, [mode, demoMode, playlists, activePlaylistId, loadPlaylist]);

  useEffect(() => {
    if (mode !== "liked") return;
    if (demoMode) return;
    if (
      remoteLikedPlaylist &&
      activePlaylistId !== remoteLikedPlaylist.id &&
      playlistTracks.length === 0
    ) {
      void loadPlaylist(remoteLikedPlaylist.id);
    }
  }, [mode, demoMode, remoteLikedPlaylist, activePlaylistId, playlistTracks.length, loadPlaylist]);

  // 切换歌单或模式时清空多选与歌单内筛选
  useEffect(() => {
    setBatchMode(false);
    setCheckedIds(new Set());
    setSelectedTrackId(null);
    setLocatedTrackId(null);
    setTrackQuery("");
  }, [mode, activePlaylistId, playlistView]);

  useEffect(() => {
    return () => {
      openPlaylistSeqRef.current += 1;
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      if (locateTimerRef.current) clearTimeout(locateTimerRef.current);
    };
  }, []);

  const showDownloadNotice = (msg: string) => {
    setDownloadFeedback(msg);
    if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = setTimeout(() => {
      feedbackTimerRef.current = null;
      setDownloadFeedback(null);
    }, 3600);
  };

  const likedViewTracks = useMemo<Track[]>(() => {
    if (demoMode || !remoteLikedPlaylist) return likedTracks;
    if (activePlaylistId === remoteLikedPlaylist.id) {
      return playlistTracks.filter((t) => likedIds.has(t.id));
    }
    return likedTracks;
  }, [demoMode, remoteLikedPlaylist, activePlaylistId, playlistTracks, likedTracks, likedIds]);

  const activePlaylist = useMemo(
    () => playlists.find((p) => p.id === activePlaylistId) ?? playlists[0],
    [playlists, activePlaylistId]
  );

  const groupCounts = useMemo(() => countPlaylistGroups(playlists), [playlists]);
  const visiblePlaylists = useMemo(
    () => filterPlaylists(playlists, filterTab, playlistQuery),
    [playlists, filterTab, playlistQuery]
  );

  const tracks: Track[] = mode === "liked" ? likedViewTracks : playlistTracks;
  const visibleTracks = useMemo(() => filterTracks(tracks, trackQuery), [tracks, trackQuery]);
  const downloadStatusMap = useMemo(
    () => buildDownloadStatusMap(downloadTasks),
    [downloadTasks]
  );
  const downloadableAll = useMemo(
    () => filterDownloadableTracks(visibleTracks, downloadTasks),
    [visibleTracks, downloadTasks]
  );
  const checkedTracks = useMemo(
    () => visibleTracks.filter((t) => checkedIds.has(t.id)),
    [visibleTracks, checkedIds]
  );

  const rowVirtualizer = useVirtualizer({
    count: visibleTracks.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 54,
    overscan: 6,
    getItemKey: (index) => visibleTracks[index]?.id ?? index,
  });

  const playFromIndex = (index: number) => {
    const track = visibleTracks[index];
    if (!track) return;
    if (mode === "liked") {
      void playHeart(
        visibleTracks,
        track.id,
        `来源：「我喜欢的音乐」红心歌单（共 ${visibleTracks.length} 首）`
      );
    } else {
      void playQueue(visibleTracks, index, "normal");
    }
  };

  const startHeartIntelligence = async () => {
    if (heartBusy) return;
    setHeartBusy(true);
    setHeartNotice(null);
    try {
      const res = await launchHeartMode({
        playlists,
        likedTracks,
        fallbackSeedTracks: tracks,
        authStatus,
        openLoginModal,
      });
      if (res.message) setHeartNotice(res.message);
    } finally {
      setHeartBusy(false);
    }
  };

  const playAll = () => {
    if (visibleTracks.length === 0) return;
    if (mode === "liked") {
      void playHeart(
        visibleTracks,
        visibleTracks[0]?.id,
        `来源：「我喜欢的音乐」红心歌单（共 ${visibleTracks.length} 首）`
      );
    } else {
      void playQueue(visibleTracks, 0, "normal");
    }
  };

  const openPlaylistDetail = async (pl: PlaylistSummary, autoPlay = false) => {
    const reqSeq = (openPlaylistSeqRef.current += 1);
    setPlaylistView("detail");
    await loadPlaylist(pl.id);
    if (reqSeq !== openPlaylistSeqRef.current) return;
    const lib = useLibraryStore.getState();
    if (lib.activePlaylistId !== pl.id) return;
    if (autoPlay && lib.playlistTracks.length > 0) {
      void playQueue(lib.playlistTracks, 0, "normal");
    }
  };

  const handleQuickDownload = (track: Track) => {
    const status = getTrackDownloadStatus(track.id, downloadStatusMap);
    if (status === "done") {
      showDownloadNotice(`《${track.title}》已缓存离线（本地优先播放）`);
      return;
    }
    if (status === "active") {
      showDownloadNotice(`《${track.title}》已在下载队列中`);
      return;
    }
    void enqueueDownloads([track]);
    showDownloadNotice(`已加入下载队列：《${track.title}》`);
  };

  const handleBatchDownloadAll = () => {
    if (downloadableAll.length === 0) {
      showDownloadNotice("当前列表曲目已全部在离线曲库或下载队列中");
      return;
    }
    void enqueueDownloads(downloadableAll);
    showDownloadNotice(`已将 ${downloadableAll.length} 首曲目批量加入下载队列`);
  };

  const handleBatchDownloadSelected = () => {
    if (checkedTracks.length === 0) return;
    const pending = filterDownloadableTracks(checkedTracks, downloadTasks);
    if (pending.length === 0) {
      showDownloadNotice("所选曲目均已缓存或在下载队列中");
      return;
    }
    void enqueueDownloads(pending);
    showDownloadNotice(`已将所选 ${pending.length} 首曲目加入下载队列`);
    setBatchMode(false);
    setCheckedIds(new Set());
  };

  const handleRailWheel = (event: WheelEvent<HTMLDivElement>) => {
    const el = railRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      el.scrollLeft += event.deltaY;
    }
  };

  const currentIndex = tracks.findIndex((t) => t.id === currentTrackId);
  const visibleCurrentIndex = visibleTracks.findIndex((t) => t.id === currentTrackId);
  const allChecked = visibleTracks.length > 0 && visibleTracks.every((t) => checkedIds.has(t.id));
  const showPlaylistGrid = mode === "playlists" && playlistView === "grid";

  const locateCurrentTrack = () => {
    if (visibleCurrentIndex < 0) return;
    const target = visibleTracks[visibleCurrentIndex];
    rowVirtualizer.scrollToIndex(visibleCurrentIndex, { align: "center", behavior: "smooth" });
    if (target) {
      setSelectedTrackId(target.id);
      setLocatedTrackId(target.id);
      if (locateTimerRef.current) clearTimeout(locateTimerRef.current);
      locateTimerRef.current = setTimeout(() => {
        locateTimerRef.current = null;
        setLocatedTrackId(null);
      }, 1500);
    }
  };

  // ==================== 收藏夹 · 多歌单总览网格 ====================
  if (showPlaylistGrid) {
    return (
      <div className={styles.wrap}>
        <section className={styles.gridHeadCard}>
          <div className={styles.headRow}>
            <div>
              <div className={styles.eyebrow}>COLLECTIONS · 收藏夹</div>
              <h1 className={styles.compactTitle}>
                全部歌单
                <span className={styles.inlineCount}>
                  共 {groupCounts.all} 个（自建 {groupCounts.created} · 收藏 {groupCounts.subscribed}）
                </span>
              </h1>
            </div>
            <div className={styles.headMeta}>
              {activePlaylist ? (
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={() => setPlaylistView("detail")}
                >
                  当前歌单 · {activePlaylist.name}
                </button>
              ) : null}
            </div>
          </div>

          <div className={styles.gridToolbar}>
            <div
              ref={filterPillsRef}
              className={styles.filterPills}
              role="tablist"
              aria-label="歌单分组筛选"
            >
              <span
                className={styles.filterIndicator}
                data-sliding-indicator="true"
                data-ready={filterIndicator.ready ? "true" : "false"}
                style={filterIndicator.style}
                aria-hidden="true"
              />
              {(
                [
                  { id: "all", label: `全部 (${groupCounts.all})` },
                  { id: "created", label: `我创建的 (${groupCounts.created})` },
                  { id: "subscribed", label: `我收藏的 (${groupCounts.subscribed})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={filterTab === tab.id}
                  className={styles.filterPill}
                  data-indicator-key={tab.id}
                  data-active={filterTab === tab.id ? "true" : "false"}
                  onClick={() => setFilterTab(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <input
              type="search"
              className={styles.playlistSearch}
              value={playlistQuery}
              placeholder="筛选歌单名或创建者（简繁 / 罗马音兼容）…"
              aria-label="筛选歌单"
              onChange={(e) => setPlaylistQuery(e.target.value)}
            />
          </div>
        </section>

        <div className={styles.gridViewport}>
          {playlists.length === 0 ? (
            <div className={styles.empty}>
              {isTauri() && authStatus !== "logged_in" ? (
                <FurinaEmptyState
                  title={authStatus === "loading" ? "正在连接欧庇克莱歌剧院…" : "舞台后台暂时空空如也"}
                  description={
                    authStatus === "loading"
                      ? "正在校验网易云登录会话…"
                      : "请先扫码登录网易云音乐，同步你的自建与收藏歌单。"
                  }
                  action={
                    authStatus !== "loading" ? (
                      <button type="button" className={styles.playAllBtn} onClick={openLoginModal}>
                        扫码登录网易云音乐
                      </button>
                    ) : null
                  }
                />
              ) : (
                <FurinaEmptyState
                  title="暂未同步到歌单"
                  description="去网易云创建或收藏几张歌单，刷新后即可在这里浏览。"
                />
              )}
            </div>
          ) : visiblePlaylists.length === 0 ? (
            <div className={styles.empty}>
              <FurinaEmptyState
                compact
                title="没有匹配的歌单"
                description={`未找到包含「${playlistQuery.trim()}」的歌单，换个关键词试试。`}
              />
            </div>
          ) : (
            <div className={styles.playlistGrid}>
              {visiblePlaylists.map((pl) => {
                const isActive = pl.id === activePlaylistId;
                return (
                  <div
                    key={pl.id}
                    className={styles.playlistCard}
                    data-active={isActive ? "true" : "false"}
                    role="button"
                    tabIndex={0}
                    onClick={() => void openPlaylistDetail(pl, false)}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        void openPlaylistDetail(pl, false);
                      }
                    }}
                  >
                    <div className={styles.cardCoverWrap}>
                      <img
                        className={styles.cardCover}
                        src={pl.cover_url || "/assets/default_cover.webp"}
                        alt=""
                        loading="lazy"
                      />
                      <span className={styles.cardCountBadge}>{pl.track_count} 首</span>
                      <button
                        type="button"
                        className={styles.cardQuickPlay}
                        aria-label={`播放歌单 ${pl.name}`}
                        title="加载并播放该歌单"
                        onClick={(e) => {
                          e.stopPropagation();
                          void openPlaylistDetail(pl, true);
                        }}
                      >
                        ▶
                      </button>
                    </div>
                    <div className={styles.cardInfo}>
                      <div className={styles.cardName} title={pl.name}>
                        {pl.name}
                      </div>
                      <div className={styles.cardSub}>
                        <span className={styles.cardKindTag}>
                          {pl.subscribed ? "收藏" : "自建"}
                        </span>
                        <span className={styles.cardCreator} title={pl.creator}>
                          {pl.creator || "未知创建者"}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    );
  }

  // ==================== 我喜欢 / 收藏夹歌单详情 ====================
  return (
    <div className={styles.wrap}>
      {mode === "liked" ? (
        <section className={styles.hero}>
          <div className={styles.coverFrame}>
            <img className={styles.cover} src="/assets/default_cover.webp" alt="" />
          </div>
          <div className={styles.heroBody}>
            <div className={styles.eyebrow}>MY FAVORITES · 心动队列</div>
            <h1 className={styles.title}>我喜欢的音乐</h1>
            <p className={styles.desc}>
              红心曲目随网易云同步，与普通播放队列隔离；支持双击播放与一键缓存离线。
            </p>
            <div className={styles.badges}>
              <span className={styles.badgeSoft}>
                {trackQuery.trim() ? `${visibleTracks.length} / ${tracks.length} 首` : `${tracks.length} 首`}
              </span>
              <span className={styles.badgeSoft}>
                {demoMode ? "演示曲库" : authStatus === "logged_in" ? "已同步网易云红心" : "未登录"}
              </span>
              <button
                type="button"
                className={styles.infoPillBtn}
                data-open={heartInfoOpen ? "true" : "false"}
                aria-expanded={heartInfoOpen}
                onClick={() => setHeartInfoOpen((v) => !v)}
              >
                ? 心动模式来源说明
              </button>
            </div>
            {heartInfoOpen ? (
              <div className={styles.heartInfoBox} role="note">
                <strong>{HEART_MODE_INFO.title}：</strong>
                <span>{HEART_MODE_INFO.detail}</span>
              </div>
            ) : null}
          </div>
          <div className={styles.actions}>
            <div className={styles.actionRow}>
              <button
                type="button"
                className={styles.playAllBtn}
                disabled={visibleTracks.length === 0}
                onClick={playAll}
              >
                <span aria-hidden="true">▶</span>
                播放心动队列
              </button>
              <button
                type="button"
                className={styles.ghostActionBtn}
                disabled={heartBusy}
                title={HEART_MODE_INFO.detail}
                onClick={() => void startHeartIntelligence()}
              >
                {heartBusy ? "生成心动队列…" : "心动模式 · 智能续播"}
              </button>
            </div>
            <div className={styles.actionRow}>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={visibleTracks.length === 0}
                title="将当前列表未缓存曲目批量加入下载队列"
                onClick={handleBatchDownloadAll}
              >
                ↓ {downloadableAll.length > 0 ? `下载全部 (${downloadableAll.length})` : "已全部缓存 ✓"}
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                data-active={batchMode ? "true" : "false"}
                disabled={visibleTracks.length === 0}
                onClick={() => {
                  setBatchMode((v) => !v);
                  setCheckedIds(new Set());
                }}
              >
                {batchMode ? "退出多选" : "多选下载"}
              </button>
              <button
                type="button"
                className={styles.locateBtn}
                disabled={visibleCurrentIndex < 0}
                aria-label="定位到正在播放的歌曲"
                title={
                  visibleCurrentIndex >= 0
                    ? `定位到正在播放的歌曲（第 ${visibleCurrentIndex + 1} 首）`
                    : currentIndex >= 0
                      ? "当前播放的歌曲被筛选条件隐藏"
                      : "当前播放的歌曲不在此列表中"
                }
                onClick={locateCurrentTrack}
              >
                <IconLocate />
                <span>定位当前</span>
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={tracks.length === 0}
                title="导出当前歌单为 JSON / M3U8 备份，或从本地备份恢复并替换 / 追加播放队列"
                onClick={() => setBackupOpen(true)}
              >
                备份 / 恢复
              </button>
            </div>
            <span className={styles.actionHint} title={heartNotice ?? heartSourceNote ?? HEART_MODE_INFO.short}>
              {heartNotice ?? heartSourceNote ?? "心动模式：红心收藏 + 网易云相似推荐"}
            </span>
          </div>
        </section>
      ) : (
        <section className={styles.listHeadSection}>
          <div className={styles.detailTopNav}>
            <button
              type="button"
              className={styles.backGridBtn}
              onClick={() => setPlaylistView("grid")}
            >
              ← 全部歌单 ({playlists.length})
            </button>
            <div
              ref={railRef}
              className={styles.playlistRail}
              onWheel={handleRailWheel}
              aria-label="歌单快速切换栏（滚轮横向滚动）"
            >
              {playlists.map((pl) => {
                const active = pl.id === activePlaylistId;
                return (
                  <button
                    key={pl.id}
                    type="button"
                    className={styles.playlistChip}
                    data-active={active ? "true" : "false"}
                    aria-pressed={active}
                    onClick={() => {
                      openPlaylistSeqRef.current += 1;
                      void loadPlaylist(pl.id);
                    }}
                  >
                    <img
                      className={styles.chipCover}
                      src={pl.cover_url || "/assets/default_cover.webp"}
                      alt=""
                    />
                    <span className={styles.chipMeta}>
                      <span className={styles.chipName} title={pl.name}>
                        {pl.name}
                      </span>
                      <span className={styles.chipSub}>
                        {pl.track_count} 首 · {pl.subscribed ? "收藏" : "自建"}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className={styles.headRow}>
            <div className={styles.detailHeroLeft}>
              <img
                className={styles.detailCover}
                src={activePlaylist?.cover_url || "/assets/default_cover.webp"}
                alt=""
              />
              <div className={styles.detailTitleBox}>
                <h1 className={styles.compactTitle}>
                  {activePlaylist?.name ?? "收藏歌单"}
                  <span className={styles.inlineCount}>
                    {trackQuery.trim()
                      ? `命中 ${visibleTracks.length} / ${tracks.length} 首`
                      : `${tracks.length} 首`}
                  </span>
                </h1>
                <span className={styles.detailSub}>
                  {activePlaylist
                    ? `${activePlaylist.subscribed ? "收藏歌单" : "自建歌单"} · ${activePlaylist.creator}`
                    : demoMode
                      ? "演示曲库 · 无需登录"
                      : "网易云同步 · 本地缓存"}
                </span>
              </div>
            </div>
            <div className={styles.headMeta}>
              <button
                type="button"
                className={styles.headPlayBtn}
                disabled={visibleTracks.length === 0}
                onClick={playAll}
              >
                <span aria-hidden="true">▶</span>
                播放全部
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={visibleTracks.length === 0}
                onClick={handleBatchDownloadAll}
              >
                ↓ {downloadableAll.length > 0 ? `下载全部 (${downloadableAll.length})` : "已全缓存 ✓"}
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                data-active={batchMode ? "true" : "false"}
                disabled={visibleTracks.length === 0}
                onClick={() => {
                  setBatchMode((v) => !v);
                  setCheckedIds(new Set());
                }}
              >
                {batchMode ? "退出多选" : "多选下载"}
              </button>
              <button
                type="button"
                className={styles.locateBtn}
                disabled={visibleCurrentIndex < 0}
                aria-label="定位到正在播放的歌曲"
                title={
                  visibleCurrentIndex >= 0
                    ? `定位到正在播放的歌曲（第 ${visibleCurrentIndex + 1} 首）`
                    : currentIndex >= 0
                      ? "当前播放的歌曲被筛选条件隐藏"
                      : "当前播放的歌曲不在此歌单中"
                }
                onClick={locateCurrentTrack}
              >
                <IconLocate />
                <span>定位</span>
              </button>
              <button
                type="button"
                className={styles.secondaryBtn}
                disabled={tracks.length === 0}
                title="导出当前歌单为 JSON / M3U8 备份，或从本地备份恢复并替换 / 追加播放队列"
                onClick={() => setBackupOpen(true)}
              >
                备份 / 恢复
              </button>
            </div>
          </div>
        </section>
      )}

      <div className={styles.trackFilterBar}>
        <input
          type="search"
          className={styles.trackFilterInput}
          value={trackQuery}
          placeholder="筛选歌单内曲目（支持简繁与罗马音，如 hoshi / 星星）…"
          aria-label="筛选歌单内曲目"
          onChange={(e) => setTrackQuery(e.target.value)}
        />
        {trackQuery.trim() ? (
          <>
            <span className={styles.trackFilterCount}>
              命中 {visibleTracks.length} / {tracks.length} 首
            </span>
            <button
              type="button"
              className={styles.trackFilterClear}
              onClick={() => setTrackQuery("")}
            >
              清空筛选
            </button>
          </>
        ) : null}
      </div>

      <InlineCollapse open={batchMode}>
        <div className={styles.batchBar} role="region" aria-label="批量下载工具栏">
          <label className={styles.checkAllLabel}>
            <input
              type="checkbox"
              checked={allChecked}
              onChange={() => {
                if (allChecked) setCheckedIds(new Set());
                else setCheckedIds(new Set(visibleTracks.map((t) => t.id)));
              }}
            />
            <span>{allChecked ? "取消全选" : "全选当前列表"}</span>
          </label>
          <span className={styles.batchCount}>已选 {checkedTracks.length} 首</span>
          <div className={styles.batchActions}>
            <button
              type="button"
              className={styles.headPlayBtn}
              disabled={checkedTracks.length === 0}
              onClick={handleBatchDownloadSelected}
            >
              ↓ 下载所选 ({checkedTracks.length})
            </button>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => navigate("offline")}
            >
              查看下载管理
            </button>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={() => {
                setBatchMode(false);
                setCheckedIds(new Set());
              }}
            >
              完成
            </button>
          </div>
        </div>
      </InlineCollapse>

      <InlineCollapse open={Boolean(downloadFeedback)}>
        <div className={styles.downloadToast} role="status">
          <span>{downloadFeedback ?? lastFeedbackRef.current}</span>
          <button
            type="button"
            className={styles.toastLink}
            onClick={() => navigate("offline")}
          >
            去下载管理 →
          </button>
        </div>
      </InlineCollapse>

      <div className={styles.listHead} data-batch={batchMode ? "true" : "false"}>
        <span>{batchMode ? "选" : "#"}</span>
        <span>曲目 / 专辑</span>
        <span className={styles.rightAlign}>音质</span>
        <span className={styles.rightAlign}>时长</span>
        <span className={styles.centerAlign} aria-label="操作">
          操作
        </span>
      </div>

      <div ref={scrollRef} className={styles.viewport}>
        {tracks.length === 0 ? (
          <div className={styles.empty}>
            {isTauri() && authStatus !== "logged_in" ? (
              <FurinaEmptyState
                title={authStatus === "loading" ? "正在连接欧庇克莱歌剧院…" : "舞台后台暂时空空如也"}
                description={
                  authStatus === "loading"
                    ? "正在校验网易云登录会话…"
                    : mode === "liked"
                      ? "请先扫码登录网易云音乐，同步「我喜欢的音乐」"
                      : "请先扫码登录网易云音乐，同步收藏歌单"
                }
                action={
                  authStatus !== "loading" ? (
                    <button type="button" className={styles.playAllBtn} onClick={openLoginModal}>
                      扫码登录网易云音乐
                    </button>
                  ) : null
                }
              />
            ) : (
              <FurinaEmptyState
                title={mode === "liked" ? "还没有喜欢的曲目" : "该歌单暂无曲目"}
                description={
                  mode === "liked"
                    ? "点亮红心后，喜欢的乐章就会收藏在这里。"
                    : "切换其他歌单或先去搜索收藏几首心仪歌曲吧。"
                }
              />
            )}
          </div>
        ) : visibleTracks.length === 0 ? (
          <div className={styles.empty}>
            <FurinaEmptyState
              compact
              title="没有匹配的曲目"
              description={`未找到包含「${trackQuery.trim()}」的曲目，支持简繁与罗马音检索，试试换个关键词。`}
            />
          </div>
        ) : (
          <div className={styles.canvas} style={{ height: `${rowVirtualizer.getTotalSize()}px` }}>
            {rowVirtualizer.getVirtualItems().map((vRow) => {
              const track = visibleTracks[vRow.index];
              if (!track) return null;
              const active = track.id === currentTrackId;
              const located = track.id === locatedTrackId;
              const selected = batchMode ? checkedIds.has(track.id) : selectedTrackId === track.id;
              const gold = isLosslessGrade(track.quality_label);
              const dlState = getTrackDownloadStatus(track.id, downloadStatusMap);
              const liked = likedIds.has(track.id);
              return (
                <div
                  key={track.id}
                  className={styles.row}
                  data-active={active ? "true" : "false"}
                  data-located={located ? "true" : "false"}
                  data-selected={selected ? "true" : "false"}
                  data-batch={batchMode ? "true" : "false"}
                  tabIndex={0}
                  style={{
                    height: `${vRow.size}px`,
                    transform: `translateY(${vRow.start}px)`,
                  }}
                  onClick={() => {
                    if (batchMode) {
                      setCheckedIds((prev) => toggleIdInSet(prev, track.id));
                    } else {
                      setSelectedTrackId(track.id);
                    }
                  }}
                  onDoubleClick={() => {
                    if (!batchMode) playFromIndex(vRow.index);
                  }}
                  onKeyDown={(event) => {
                    // Ignore Enter bubbling from inner controls (play / artist /
                    // checkbox buttons) so one keypress never triggers two actions
                    // and batch-mode selection stays selection-only.
                    if (event.target !== event.currentTarget) return;
                    if (event.key === "Enter") {
                      event.preventDefault();
                      if (batchMode) {
                        setCheckedIds((prev) => toggleIdInSet(prev, track.id));
                      } else {
                        playFromIndex(vRow.index);
                      }
                    }
                  }}
                >
                  <span className={styles.rowIdx}>
                    {batchMode ? (
                      <input
                        type="checkbox"
                        className={styles.rowCheck}
                        checked={checkedIds.has(track.id)}
                        aria-label={`选择 ${track.title}`}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => setCheckedIds((prev) => toggleIdInSet(prev, track.id))}
                      />
                    ) : (
                      <>
                        <span className={styles.idxNum}>
                          {active && playing ? (
                            <PlayingBars playing={playing} />
                          ) : (
                            String(vRow.index + 1).padStart(2, "0")
                          )}
                        </span>
                        <button
                          type="button"
                          className={styles.rowPlayBtn}
                          aria-label={`播放 ${track.title}`}
                          title="播放"
                          onClick={(e) => {
                            e.stopPropagation();
                            playFromIndex(vRow.index);
                          }}
                        >
                          ▶
                        </button>
                      </>
                    )}
                  </span>

                  <span className={styles.rowMain}>
                    <span className={styles.rowTitle} title={track.title}>
                      {track.title}
                    </span>
                    <span className={styles.rowSub} title={`${track.artist}${track.album ? ` · ${track.album}` : ""}`}>
                      <ArtistLinks track={track} buttonClassName={styles.artistLink} />
                      {track.album || (track.album_id ?? 0) > 0 ? (
                        <span className={styles.subAlbum} title={track.album}>
                          {" · "}
                          <AlbumLink track={track} />
                        </span>
                      ) : null}
                    </span>
                  </span>

                  <span className={styles.rowQuality} data-gold={gold ? "true" : "false"}>
                    {track.quality_label}
                  </span>

                  <span className={styles.rowDur}>{formatDuration(track.duration_ms)}</span>

                  <span className={styles.rowOps}>
                    <button
                      type="button"
                      className={styles.dlBtn}
                      data-state={dlState}
                      aria-label={
                        dlState === "done"
                          ? `已缓存 ${track.title}`
                          : dlState === "active"
                            ? `正在下载 ${track.title}`
                            : `快捷下载 ${track.title}`
                      }
                      title={
                        dlState === "done"
                          ? "已缓存离线（本地优先）"
                          : dlState === "active"
                            ? "下载队列进行中…"
                            : "快捷下载到本地"
                      }
                      onClick={(event) => {
                        event.stopPropagation();
                        handleQuickDownload(track);
                      }}
                    >
                      {dlState === "done" ? "✓" : dlState === "active" ? "…" : "↓"}
                    </button>
                    <button
                      type="button"
                      className={styles.heartBtn}
                      data-liked={liked ? "true" : "false"}
                      aria-label={liked ? "取消喜欢" : "喜欢"}
                      aria-pressed={liked}
                      onClick={(event) => {
                        event.stopPropagation();
                        void toggleLike(track.id);
                      }}
                    >
                      {liked ? "♥" : "♡"}
                    </button>
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className={styles.footerMeta}>
        <span className={styles.footerLeft}>
          <span>
            @tanstack/react-virtual · 虚拟列表 · 共 {tracks.length} 首
            {trackQuery.trim() ? ` · 筛选命中 ${visibleTracks.length} 首` : ""}
          </span>
          {visibleCurrentIndex >= 0 ? (
            <button
              type="button"
              className={styles.footerLocateLink}
              title="点击快速滚动到正在播放的歌曲"
              onClick={locateCurrentTrack}
            >
              <IconLocate />
              <span>当前第 {currentIndex + 1} 首</span>
            </button>
          ) : null}
        </span>
        <span className={styles.footerHint}>双击曲目播放 · 单击选中 · 支持快捷与批量下载</span>
      </div>

      {backupPresence.mounted ? (
        <Suspense fallback={null}>
          <PlaylistBackupModal
            playlistName={mode === "liked" ? "我喜欢的音乐" : activePlaylist?.name ?? "收藏歌单"}
            tracks={tracks}
            presenceState={backupPresence.state}
            onTransitionEnd={backupPresence.onExitTransitionEnd}
            onClose={() => setBackupOpen(false)}
            onNotice={(msg) => showDownloadNotice(msg)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
