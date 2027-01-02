import { useEffect, useMemo, useRef, useState, type WheelEvent } from "react";
import { AlbumLink } from "../components/AlbumLink";
import { ArtistLinks } from "../components/ArtistLinks";
import { BannerCaustics } from "../components/BannerCaustics";
import { FurinaEmptyState } from "../components/FurinaEmptyState";
import { InlineCollapse } from "../components/InlineCollapse";
import { PlayingBars } from "../components/PlayingBars";
import { LongPressHeartButton } from "../components/LongPressHeartButton";
import { openTrackMenuFromEvent } from "../components/TrackMenu";
import { isTauri } from "../lib/env";
import {
  FLAT_ASSETS,
  HERO_QUOTES_DAYLIGHT,
  HERO_QUOTES_MIDNIGHT,
  pickNextLine,
  spawnFlatSparkles,
} from "../lib/furinaFlat";
import { HEART_MODE_INFO, launchHeartMode } from "../lib/heartMode";
import { formatDuration, isLosslessGrade, type PlaylistSummary, type Track } from "../lib/models";
import {
  buildDownloadStatusMap,
  filterDownloadableTracks,
  getTrackDownloadStatus,
  toggleIdInSet,
} from "../lib/trackActions";
import { useDiscoverStore } from "../stores/discover";
import { useDownloadsStore } from "../stores/downloads";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import styles from "./DailyRec.module.css";

function shortQuality(label: string): string {
  if (/母带/.test(label)) return "Hi-Res";
  if (/hi-?res/i.test(label)) return "Hi-Res";
  if (/flac|无损/i.test(label)) return "FLAC";
  return label;
}

export function DailyRec() {
  const dailyTracks = useLibraryStore((s) => s.dailyTracks);
  const likedIds = useLibraryStore((s) => s.likedIds);
  const playlists = useLibraryStore((s) => s.playlists);
  const likedTracks = useLibraryStore((s) => s.likedTracks);
  const demoMode = useLibraryStore((s) => s.demoMode);
  const authStatus = useLibraryStore((s) => s.authStatus);
  const libraryError = useLibraryStore((s) => s.error);
  const openLoginModal = useLibraryStore((s) => s.openLoginModal);
  const loadDaily = useLibraryStore((s) => s.loadDaily);
  const loadPlaylist = useLibraryStore((s) => s.loadPlaylist);
  const dislikeDaily = useLibraryStore((s) => s.dislikeDaily);
  const toggleLike = useLibraryStore((s) => s.toggleLike);

  const dailyPlaylists = useDiscoverStore((s) => s.dailyPlaylists);
  const dailyPlaylistsLoading = useDiscoverStore((s) => s.dailyLoading);
  const dailyPlaylistsError = useDiscoverStore((s) => s.dailyError);
  const loadDailyPlaylists = useDiscoverStore((s) => s.loadDailyPlaylists);

  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const playing = usePlayerStore((s) => s.playing);
  const queueBusy = usePlayerStore((s) => s.queueBusy);
  const playQueue = usePlayerStore((s) => s.playQueue);
  const insertNext = usePlayerStore((s) => s.insertNext);

  const downloadTasks = useDownloadsStore((s) => s.tasks);
  const enqueueDownloads = useDownloadsStore((s) => s.enqueue);

  const navigate = useUiStore((s) => s.navigate);
  const setPlaylistView = useUiStore((s) => s.setPlaylistView);
  const visualStyle = useUiStore((s) => s.visualStyle);
  const theme = useUiStore((s) => s.theme);
  const isFlat = visualStyle === "flat";
  const isMidnight = theme === "deep";

  const [heartBusy, setHeartBusy] = useState(false);
  const [heartInfoOpen, setHeartInfoOpen] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const lastStatusNoticeRef = useRef<string | null>(null);
  if (statusNotice) lastStatusNoticeRef.current = statusNotice;
  const [selectedTrackId, setSelectedTrackId] = useState<number | null>(null);
  const [batchMode, setBatchMode] = useState(false);
  const [checkedIds, setCheckedIds] = useState<Set<number>>(() => new Set());

  const [heroQuote, setHeroQuote] = useState<string>(HERO_QUOTES_DAYLIGHT[0]!);
  const [quoteVisible, setQuoteVisible] = useState(false);
  const portraitRef = useRef<HTMLDivElement | null>(null);
  const recRailRef = useRef<HTMLDivElement | null>(null);
  const quoteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    void loadDailyPlaylists();
  }, [loadDailyPlaylists, authStatus]);

  useEffect(() => {
    setHeroQuote(isMidnight ? HERO_QUOTES_MIDNIGHT[0]! : HERO_QUOTES_DAYLIGHT[0]!);
    setQuoteVisible(false);
  }, [isMidnight]);

  useEffect(() => {
    return () => {
      if (quoteTimerRef.current) clearTimeout(quoteTimerRef.current);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const downloadStatusMap = useMemo(
    () => buildDownloadStatusMap(downloadTasks),
    [downloadTasks]
  );
  const downloadableAll = useMemo(
    () => filterDownloadableTracks(dailyTracks, downloadTasks),
    [dailyTracks, downloadTasks]
  );
  const checkedTracks = useMemo(
    () => dailyTracks.filter((t) => checkedIds.has(t.id)),
    [dailyTracks, checkedIds]
  );
  const allChecked = dailyTracks.length > 0 && checkedIds.size === dailyTracks.length;

  const flashNotice = (msg: string) => {
    setStatusNotice(msg);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      setStatusNotice(null);
    }, 4200);
  };

  const handlePortraitClick = () => {
    const pool = isMidnight ? HERO_QUOTES_MIDNIGHT : HERO_QUOTES_DAYLIGHT;
    setHeroQuote((prev) => pickNextLine(pool, prev));
    setQuoteVisible(true);
    spawnFlatSparkles(portraitRef.current, ["✦", "♪", "💧"]);
    if (quoteTimerRef.current) clearTimeout(quoteTimerRef.current);
    quoteTimerRef.current = setTimeout(() => {
      quoteTimerRef.current = null;
      setQuoteVisible(false);
    }, 3200);
  };

  const startHeartMode = async () => {
    if (heartBusy) return;
    setHeartBusy(true);
    try {
      const res = await launchHeartMode({
        playlists,
        likedTracks,
        fallbackSeedTracks: dailyTracks,
        authStatus,
        openLoginModal,
      });
      if (res.message) flashNotice(res.message);
    } finally {
      setHeartBusy(false);
    }
  };

  const handleQuickDownload = (track: Track) => {
    const st = getTrackDownloadStatus(track.id, downloadStatusMap);
    if (st === "done") {
      flashNotice(`《${track.title}》已缓存离线（本地优先播放）`);
      return;
    }
    if (st === "active") {
      flashNotice(`《${track.title}》已在下载队列中`);
      return;
    }
    void enqueueDownloads([track]);
    flashNotice(`已加入下载队列：《${track.title}》`);
  };

  const handlePlayNext = async (track: Track) => {
    const ok = await insertNext([track]);
    flashNotice(ok ? `已加入下一首播放：《${track.title}》` : "播放队列操作繁忙，请稍后重试");
  };

  const openRecPlaylist = async (pl: PlaylistSummary) => {
    await loadPlaylist(pl.id);
    setPlaylistView("detail");
    navigate("playlists");
  };

  const handleRecRailWheel = (event: WheelEvent<HTMLDivElement>) => {
    const el = recRailRef.current;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      el.scrollLeft += event.deltaY;
    }
  };

  const handleBatchDownloadAll = () => {
    if (downloadableAll.length === 0) {
      flashNotice("今日推荐已全部在离线曲库或下载队列中");
      return;
    }
    void enqueueDownloads(downloadableAll);
    flashNotice(`已将今日推荐 ${downloadableAll.length} 首曲目批量加入下载队列`);
  };

  const handleBatchDownloadSelected = () => {
    if (checkedTracks.length === 0) return;
    const pending = filterDownloadableTracks(checkedTracks, downloadTasks);
    if (pending.length === 0) {
      flashNotice("所选曲目均已缓存或在下载队列中");
      return;
    }
    void enqueueDownloads(pending);
    flashNotice(`已将所选 ${pending.length} 首曲目加入下载队列`);
    setBatchMode(false);
    setCheckedIds(new Set());
  };

  return (
    <div className={styles.wrap} data-flat={isFlat ? "true" : "false"}>
      <section className={styles.banner} data-flat={isFlat ? "true" : "false"}>
        {isFlat ? (
          <div className={styles.heroRibbon} aria-hidden="true" />
        ) : (
          <div className={styles.bannerWater} aria-hidden="true">
            <BannerCaustics className={styles.bannerWaterCanvas} />
          </div>
        )}

        <div className={styles.bannerBody}>
          <h1 className={styles.title}>
            {isFlat
              ? isMidnight
                ? "星夜独舞 · 每日歌曲推荐"
                : "白昼剧场 · 每日歌曲推荐"
              : "每日歌曲推荐"}
          </h1>
          <p className={styles.subtitle}>
            {isFlat
              ? "欧庇克莱歌剧院今日曲单已就绪 · 双击曲目播放，点右侧立绘解锁评语"
              : "根据你的音乐口味 · 每天 06:00 更新 · 双击曲目播放"}
          </p>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.playAllBtn}
              disabled={dailyTracks.length === 0}
              onClick={() => void playQueue(dailyTracks, 0, "normal")}
            >
              <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" aria-hidden="true">
                <path d="M8 5.2v13.6L19 12z" />
              </svg>
              <span>播放全部</span>
            </button>

            <div className={styles.heartGroup}>
              <button
                type="button"
                className={styles.heartModeBtn}
                disabled={heartBusy}
                title={HEART_MODE_INFO.detail}
                onClick={() => void startHeartMode()}
              >
                <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 20.2 5 13.5a4.6 4.6 0 0 1 0-6.6 4.8 4.8 0 0 1 6.6 0l.4.4.4-.4a4.8 4.8 0 0 1 6.6 0 4.6 4.6 0 0 1 0 6.6Z" />
                </svg>
                <span>{heartBusy ? "启动中…" : "心动模式"}</span>
              </button>
              <button
                type="button"
                className={styles.heartHelpBtn}
                data-open={heartInfoOpen ? "true" : "false"}
                aria-label="心动模式来源说明"
                aria-expanded={heartInfoOpen}
                title="查看心动模式歌曲来源说明"
                onClick={() => setHeartInfoOpen((v) => !v)}
              >
                ?
              </button>
            </div>

            <button
              type="button"
              className={styles.batchActionBtn}
              disabled={dailyTracks.length === 0}
              title="将今日推荐未缓存曲目一键加入下载队列"
              onClick={handleBatchDownloadAll}
            >
              ↓ {downloadableAll.length > 0 ? `下载全部 (${downloadableAll.length})` : "已全缓存 ✓"}
            </button>

            <button
              type="button"
              className={styles.batchActionBtn}
              data-active={batchMode ? "true" : "false"}
              disabled={dailyTracks.length === 0}
              onClick={() => {
                setBatchMode((v) => !v);
                setCheckedIds(new Set());
              }}
            >
              {batchMode ? "退出多选" : "多选"}
            </button>

            <button
              type="button"
              className={styles.refreshBtn}
              title={!isTauri() && demoMode ? "换一批预览" : "刷新每日推荐"}
              aria-label={!isTauri() && demoMode ? "换一批预览" : "刷新每日推荐"}
              onClick={() => {
                void loadDaily(true);
                void loadDailyPlaylists(true);
              }}
            >
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6" />
              </svg>
            </button>
          </div>
        </div>

        {isFlat ? (
          <>
            <div
              ref={portraitRef}
              className={styles.heroPortraitWrap}
              role="button"
              tabIndex={0}
              aria-label="点击与芙宁娜立绘互动"
              title="点击与芙芙互动"
              onClick={handlePortraitClick}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  handlePortraitClick();
                }
              }}
            >
              <img
                className={styles.heroPortraitImg}
                src={isMidnight ? FLAT_ASSETS.heroNight : FLAT_ASSETS.heroDay}
                alt={isMidnight ? "星夜独舞 · 芙宁娜" : "白昼剧场 · 芙宁娜"}
                draggable={false}
              />
            </div>
            <div
              className={styles.heroQuotePill}
              data-visible={quoteVisible ? "true" : "false"}
              aria-live="polite"
            >
              {heroQuote}
            </div>
          </>
        ) : null}
      </section>

      <InlineCollapse open={heartInfoOpen}>
        <div className={styles.heartInfoBar} role="note">
          <div>
            <strong>{HEART_MODE_INFO.title}：</strong>
            <span>{HEART_MODE_INFO.detail}</span>
          </div>
          <button
            type="button"
            className={styles.infoCloseBtn}
            aria-label="收起说明"
            onClick={() => setHeartInfoOpen(false)}
          >
            收起
          </button>
        </div>
      </InlineCollapse>

      <InlineCollapse open={batchMode}>
        <div className={styles.batchBar} role="region" aria-label="日推批量下载工具栏">
          <label className={styles.checkAllLabel}>
            <input
              type="checkbox"
              checked={allChecked}
              onChange={() => {
                if (allChecked) setCheckedIds(new Set());
                else setCheckedIds(new Set(dailyTracks.map((t) => t.id)));
              }}
            />
            <span>{allChecked ? "取消全选" : "全选今日推荐"}</span>
          </label>
          <span className={styles.batchCount}>已选 {checkedIds.size} 首</span>
          <div className={styles.batchBtns}>
            <button
              type="button"
              className={styles.batchPrimary}
              disabled={checkedIds.size === 0}
              onClick={handleBatchDownloadSelected}
            >
              ↓ 下载所选 ({checkedIds.size})
            </button>
            <button
              type="button"
              className={styles.batchActionBtn}
              onClick={() => navigate("offline")}
            >
              下载管理
            </button>
            <button
              type="button"
              className={styles.batchActionBtn}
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

      <InlineCollapse open={Boolean(statusNotice)}>
        {(() => {
          const msg = statusNotice ?? lastStatusNoticeRef.current ?? "";
          return (
            <div className={styles.noticeBar} role="status">
              <span>{msg}</span>
              {msg.includes("下载") ? (
                <button
                  type="button"
                  className={styles.noticeLink}
                  onClick={() => navigate("offline")}
                >
                  去下载管理 →
                </button>
              ) : null}
            </div>
          );
        })()}
      </InlineCollapse>

      <section
        className={styles.recPlaylistSection}
        data-flat={isFlat ? "true" : "false"}
        aria-label="每日推荐歌单"
      >
        <div className={styles.recPlaylistHead}>
          <div className={styles.recPlaylistTitleWrap}>
            <span className={styles.recPlaylistTitle}>每日推荐歌单</span>
            {dailyPlaylists.length > 0 ? (
              <span className={styles.recPlaylistCount}>{dailyPlaylists.length} 张</span>
            ) : null}
          </div>
          <div className={styles.recPlaylistHeadActions}>
            {dailyPlaylistsError ? (
              <span className={styles.recPlaylistError}>{dailyPlaylistsError}</span>
            ) : null}
            <button
              type="button"
              className={styles.recPlaylistRefresh}
              disabled={dailyPlaylistsLoading}
              onClick={() => void loadDailyPlaylists(true)}
            >
              {dailyPlaylistsLoading ? "加载中…" : "换一批"}
            </button>
          </div>
        </div>
        {dailyPlaylistsLoading && dailyPlaylists.length === 0 ? (
          <div className={styles.recPlaylistRail} aria-busy="true">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className={styles.recPlaylistSkeleton} />
            ))}
          </div>
        ) : dailyPlaylists.length === 0 ? (
          <div className={styles.recPlaylistEmpty}>
            <span>
              {isTauri() && authStatus !== "logged_in"
                ? "登录后查看每日推荐歌单"
                : dailyPlaylistsError || "暂无每日推荐歌单"}
            </span>
            {isTauri() && authStatus !== "logged_in" ? (
              <button type="button" className={styles.recPlaylistLoginBtn} onClick={openLoginModal}>
                扫码登录
              </button>
            ) : null}
          </div>
        ) : (
          <div
            ref={recRailRef}
            className={styles.recPlaylistRail}
            onWheel={handleRecRailWheel}
          >
            {dailyPlaylists.map((pl) => (
              <button
                key={pl.id}
                type="button"
                className={styles.recPlaylistCard}
                title={pl.name}
                onClick={() => void openRecPlaylist(pl)}
              >
                <div className={styles.recPlaylistCoverWrap}>
                  <img
                    className={styles.recPlaylistCover}
                    src={pl.cover_url || "/assets/default_cover.webp"}
                    alt=""
                    loading="lazy"
                    draggable={false}
                  />
                  {pl.track_count > 0 ? (
                    <span className={styles.recPlaylistBadge}>{pl.track_count} 首</span>
                  ) : null}
                </div>
                <span className={styles.recPlaylistName}>{pl.name}</span>
              </button>
            ))}
          </div>
        )}
      </section>

      <div className={styles.tableCard} data-flat={isFlat ? "true" : "false"}>
        <div className={styles.tableHead} role="row">
          <span>{batchMode ? "选" : "#"}</span>
          <span>歌曲</span>
          <span>歌手</span>
          <span className={styles.colAlbum}>专辑</span>
          <span className={styles.colRight}>时长</span>
          <span className={styles.colCenter} aria-label="操作">
            操作
          </span>
          <span className={styles.colRight}>音质</span>
        </div>

        <div className={styles.tableBody}>
          {dailyTracks.length === 0 ? (
            <div className={styles.empty}>
              {isTauri() && authStatus !== "logged_in" ? (
                <FurinaEmptyState
                  title={authStatus === "loading" ? "正在连接欧庇克莱歌剧院…" : "舞台后台暂时空空如也"}
                  description={
                    authStatus === "loading"
                      ? "正在校验网易云登录会话…"
                      : "请先扫码登录网易云音乐，获取你的每日歌曲推荐。"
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
                  title="暂无今日推荐曲目"
                  description={libraryError ?? "点击上方刷新按钮重新获取今日歌单。"}
                />
              )}
            </div>
          ) : (
            dailyTracks.map((track, index) => {
              const active = track.id === currentTrackId;
              const selected = batchMode ? checkedIds.has(track.id) : selectedTrackId === track.id;
              const gold = isLosslessGrade(track.quality_label);
              const dlState = getTrackDownloadStatus(track.id, downloadStatusMap);
              const liked = likedIds.has(track.id);
              return (
                <div
                  key={track.id}
                  className={styles.row}
                  data-active={active ? "true" : "false"}
                  data-selected={selected ? "true" : "false"}
                  tabIndex={0}
                  onClick={() => {
                    if (batchMode) {
                      setCheckedIds((prev) => toggleIdInSet(prev, track.id));
                    } else {
                      setSelectedTrackId(track.id);
                    }
                  }}
                  onDoubleClick={() => {
                    if (!batchMode) void playQueue(dailyTracks, index, "normal");
                  }}
                  onContextMenu={(event) => {
                    openTrackMenuFromEvent(event, {
                      track,
                      source: "daily",
                      onPlay: () => void playQueue(dailyTracks, index, "normal"),
                    });
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void playQueue(dailyTracks, index, "normal");
                    }
                  }}
                >
                  <span className={styles.idx}>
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
                          {active ? (
                            <PlayingBars playing={playing} />
                          ) : (
                            String(index + 1).padStart(2, "0")
                          )}
                        </span>
                        <button
                          type="button"
                          className={styles.rowPlayBtn}
                          aria-label={`播放 ${track.title}`}
                          title="播放"
                          onClick={(e) => {
                            e.stopPropagation();
                            void playQueue(dailyTracks, index, "normal");
                          }}
                          onDoubleClick={(e) => e.stopPropagation()}
                        >
                          ▶
                        </button>
                      </>
                    )}
                  </span>

                  <span className={styles.songCell}>
                    <span className={styles.songTitle} title={track.title}>
                      {track.title}
                    </span>
                  </span>

                  <span className={styles.artistCell}>
                    <ArtistLinks track={track} buttonClassName={styles.artistLink} />
                  </span>

                  <span className={`${styles.albumCell} ${styles.colAlbum}`} title={track.album}>
                    <AlbumLink track={track} emptyText="—" />
                  </span>

                  <span className={styles.duration}>{formatDuration(track.duration_ms)}</span>

                  <span
                    className={styles.rowActions}
                    onClick={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                  >
                    <button
                      type="button"
                      className={styles.nextBtn}
                      disabled={queueBusy}
                      aria-label={`下一首播放 ${track.title}`}
                      title="下一首播放"
                      onClick={(event) => {
                        event.stopPropagation();
                        void handlePlayNext(track);
                      }}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      +
                    </button>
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
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      {dlState === "done" ? "✓" : dlState === "active" ? "…" : "↓"}
                    </button>
                    <LongPressHeartButton
                      track={track}
                      liked={liked}
                      className={styles.heartBtn}
                      onToggle={(id) => void toggleLike(id)}
                    />
                    <button
                      type="button"
                      className={styles.dislikeBtn}
                      aria-label={`不喜欢 ${track.title}`}
                      title="不喜欢：从今日推荐移除"
                      onClick={(event) => {
                        event.stopPropagation();
                        void dislikeDaily(track.id);
                      }}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      ⊘
                    </button>
                    <button
                      type="button"
                      className={styles.moreBtn}
                      aria-label={`更多操作 ${track.title}`}
                      title="更多操作（右键菜单）"
                      onClick={(event) => {
                        openTrackMenuFromEvent(event, {
                          track,
                          source: "daily",
                          onPlay: () => void playQueue(dailyTracks, index, "normal"),
                        });
                      }}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      ⋯
                    </button>
                  </span>

                  <span className={styles.qualityCell}>
                    <span
                      className={styles.quality}
                      data-gold={gold ? "true" : "false"}
                      title={track.quality_label}
                    >
                      {shortQuality(track.quality_label)}
                    </span>
                  </span>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
