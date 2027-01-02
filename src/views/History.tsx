import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlbumLink } from "../components/AlbumLink";
import { ArtistLinks } from "../components/ArtistLinks";
import { FurinaEmptyState } from "../components/FurinaEmptyState";
import { InlineCollapse } from "../components/InlineCollapse";
import { LongPressHeartButton } from "../components/LongPressHeartButton";
import { openTrackMenuFromEvent } from "../components/TrackMenu";
import { useSlidingIndicator } from "../hooks/useSlidingIndicator";
import { isTauri } from "../lib/env";
import {
  dedupeTracksById,
  filterHistoryEntries,
  filterRankItems,
  formatPlayedAt,
  HISTORY_DATE_FILTERS,
  type HistoryTab,
  type RankPeriod,
} from "../lib/history";
import { isLosslessGrade, type Track } from "../lib/models";
import { useHistoryStore } from "../stores/history";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import styles from "./History.module.css";

function shortQuality(label: string): string {
  if (/母带/.test(label)) return "母带";
  if (/hi-?res/i.test(label)) return "Hi-Res";
  if (/flac|无损/i.test(label)) return "FLAC";
  if (/极高/i.test(label)) return "HQ";
  return label || "SQ";
}

function IconCloud() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7.2 18h9.6a3.6 3.6 0 0 0 .6-7.15A5.2 5.2 0 0 0 7.4 9.7 4.1 4.1 0 0 0 7.2 18Z" />
    </svg>
  );
}

function IconRank() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M6 18v-5M12 18V6M18 18v-8" />
    </svg>
  );
}

function IconLocal() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="4" y="5" width="16" height="11" rx="2" />
      <path d="M9 19h6M12 16v3" />
    </svg>
  );
}

function IconPlaySolid() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <path fill="currentColor" d="M8 5.4v13.2L18.8 12z" />
    </svg>
  );
}

function IconQueueAdd() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <path d="M4.5 7h10.5M4.5 12h10.5M4.5 17h6.5M17.5 14v6M14.5 17h6" />
    </svg>
  );
}

function IconRefresh() {
  return (
    <svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 11a8 8 0 1 0 1.4 4.5" />
      <path d="M20 4.8V11h-6.2" />
    </svg>
  );
}

function IconHeart({ filled }: { filled: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="14.5" height="14.5" aria-hidden="true">
      <path
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
        d="M12 20.2 5 13.5a4.6 4.6 0 0 1 0-6.6 4.8 4.8 0 0 1 6.6 0l.4.4.4-.4a4.8 4.8 0 0 1 6.6 0 4.6 4.6 0 0 1 0 6.6Z"
      />
    </svg>
  );
}

function IconTrash() {
  return (
    <svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M4.5 7h15M9.5 7V5.2c0-.7.5-1.2 1.2-1.2h2.6c.7 0 1.2.5 1.2 1.2V7M7 7l.8 11.4c.1 1 .9 1.6 1.8 1.6h4.8c1 0 1.7-.7 1.8-1.6L17 7" />
    </svg>
  );
}

function IconSearch() {
  return (
    <svg viewBox="0 0 24 24" width="13.5" height="13.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <circle cx="11" cy="11" r="6" />
      <path d="m15.6 15.6 4 4" />
    </svg>
  );
}

function HeroArchesBackdrop() {
  return (
    <svg className={styles.heroArt} viewBox="0 0 260 150" fill="none" aria-hidden="true">
      <path d="M22 150 A108 108 0 0 1 238 150" stroke="var(--gold-border)" strokeWidth="1" opacity="0.6" />
      <path d="M52 150 A78 78 0 0 1 208 150" stroke="var(--gold-border)" strokeWidth="1" opacity="0.82" />
      <path d="M84 150 A46 46 0 0 1 176 150" stroke="var(--gold-trim)" strokeWidth="1.1" opacity="0.65" />
      <path
        d="M130 78 L133.4 88.6 L144 92 L133.4 95.4 L130 106 L126.6 95.4 L116 92 L126.6 88.6 Z"
        fill="var(--accent)"
        opacity="0.82"
      />
      <circle cx="96" cy="56" r="2" fill="var(--gold-trim)" opacity="0.72" />
      <circle cx="174" cy="64" r="1.8" fill="var(--accent)" opacity="0.65" />
      <circle cx="192" cy="112" r="1.6" fill="var(--gold-trim)" opacity="0.55" />
      <circle cx="72" cy="108" r="1.5" fill="var(--accent)" opacity="0.5" />
    </svg>
  );
}

const TAB_ITEMS: { id: HistoryTab; label: string }[] = [
  { id: "cloud", label: "云端最近" },
  { id: "rank", label: "听歌排行" },
  { id: "local", label: "本机记录" },
];

const RANK_PERIODS: { id: RankPeriod; label: string }[] = [
  { id: "week", label: "最近一周" },
  { id: "all", label: "所有时间" },
];

export function History() {
  const activeTab = useHistoryStore((s) => s.activeTab);
  const dateFilter = useHistoryStore((s) => s.dateFilter);
  const rankPeriod = useHistoryStore((s) => s.rankPeriod);
  const keyword = useHistoryStore((s) => s.keyword);
  const cloudEntries = useHistoryStore((s) => s.cloudEntries);
  const cloudLoading = useHistoryStore((s) => s.cloudLoading);
  const cloudError = useHistoryStore((s) => s.cloudError);
  const localEntries = useHistoryStore((s) => s.localEntries);
  const localLoading = useHistoryStore((s) => s.localLoading);
  const localError = useHistoryStore((s) => s.localError);
  const rankItems = useHistoryStore((s) => s.rankItems);
  const rankLoading = useHistoryStore((s) => s.rankLoading);
  const rankError = useHistoryStore((s) => s.rankError);

  const setActiveTab = useHistoryStore((s) => s.setActiveTab);
  const setDateFilter = useHistoryStore((s) => s.setDateFilter);
  const setRankPeriod = useHistoryStore((s) => s.setRankPeriod);
  const setKeyword = useHistoryStore((s) => s.setKeyword);
  const loadCloudRecent = useHistoryStore((s) => s.loadCloudRecent);
  const loadLocalHistory = useHistoryStore((s) => s.loadLocalHistory);
  const loadPlayRecord = useHistoryStore((s) => s.loadPlayRecord);
  const deleteLocalEntry = useHistoryStore((s) => s.deleteLocalEntry);
  const clearLocalHistory = useHistoryStore((s) => s.clearLocalHistory);

  const authStatus = useLibraryStore((s) => s.authStatus);
  const likedIds = useLibraryStore((s) => s.likedIds);
  const openLoginModal = useLibraryStore((s) => s.openLoginModal);
  const toggleLike = useLibraryStore((s) => s.toggleLike);

  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const playing = usePlayerStore((s) => s.playing);
  const playQueue = usePlayerStore((s) => s.playQueue);
  const appendToQueue = usePlayerStore((s) => s.appendToQueue);

  const [selectedRowKey, setSelectedRowKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [lastSyncedAt, setLastSyncedAt] = useState<string>(() => {
    const d = new Date();
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  });
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const didAutoLocalRef = useRef(false);
  const sourceTabsRef = useRef<HTMLDivElement | null>(null);
  const filterGroupRef = useRef<HTMLDivElement | null>(null);

  const sourceIndicator = useSlidingIndicator(sourceTabsRef, activeTab, {
    orientation: "horizontal",
  });
  const activeFilterKey = activeTab === "rank" ? rankPeriod : dateFilter;
  const filterIndicator = useSlidingIndicator(filterGroupRef, activeFilterKey, {
    orientation: "horizontal",
    deps: [activeTab],
  });

  const flashNotice = useCallback((msg: string) => {
    setNotice(msg);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setNotice(null), 2400);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  // Desktop logged-out users land directly on Local History so they can browse offline plays immediately.
  useEffect(() => {
    if (didAutoLocalRef.current) return;
    if (isTauri() && authStatus === "logged_out") {
      didAutoLocalRef.current = true;
      setActiveTab("local");
    }
  }, [authStatus, setActiveTab]);

  // Hydrate active tab data on demand.
  useEffect(() => {
    setConfirmClear(false);
    if (activeTab === "cloud") {
      if (!isTauri() || authStatus === "logged_in") {
        void loadCloudRecent(false);
      }
    } else if (activeTab === "rank") {
      if (!isTauri() || authStatus === "logged_in") {
        void loadPlayRecord(rankPeriod, false);
      }
    } else {
      void loadLocalHistory();
    }
  }, [activeTab, authStatus, rankPeriod, dateFilter, loadCloudRecent, loadPlayRecord, loadLocalHistory]);

  // Re-query local SQLite smoothly when keyword changes in local tab.
  useEffect(() => {
    if (activeTab !== "local" || !isTauri()) return;
    const t = window.setTimeout(() => {
      void loadLocalHistory();
    }, 180);
    return () => window.clearTimeout(t);
  }, [activeTab, keyword, loadLocalHistory]);

  const filteredCloudEntries = useMemo(
    () => filterHistoryEntries(cloudEntries, dateFilter, keyword),
    [cloudEntries, dateFilter, keyword]
  );

  const filteredLocalEntries = useMemo(
    () =>
      isTauri()
        ? localEntries
        : filterHistoryEntries(localEntries, dateFilter, keyword),
    [localEntries, dateFilter, keyword]
  );

  const filteredRankItems = useMemo(
    () => filterRankItems(rankItems, keyword),
    [rankItems, keyword]
  );

  const activeTracks: Track[] = useMemo(() => {
    if (activeTab === "cloud") {
      return dedupeTracksById(filteredCloudEntries.map((e) => e.track));
    }
    if (activeTab === "rank") {
      return dedupeTracksById(filteredRankItems.map((r) => r.track));
    }
    return dedupeTracksById(filteredLocalEntries.map((e) => e.track));
  }, [activeTab, filteredCloudEntries, filteredRankItems, filteredLocalEntries]);

  const displayCount =
    activeTab === "cloud"
      ? filteredCloudEntries.length
      : activeTab === "rank"
        ? filteredRankItems.length
        : filteredLocalEntries.length;

  const isLoading =
    activeTab === "cloud"
      ? cloudLoading
      : activeTab === "rank"
        ? rankLoading
        : localLoading;

  const activeError =
    activeTab === "cloud"
      ? cloudError
      : activeTab === "rank"
        ? rankError
        : localError;

  const handleRefresh = async () => {
    if (activeTab === "cloud") {
      await loadCloudRecent(true);
    } else if (activeTab === "rank") {
      await loadPlayRecord(rankPeriod, true);
    } else {
      await loadLocalHistory();
    }
    const d = new Date();
    setLastSyncedAt(`${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`);
    flashNotice("列表已刷新");
  };

  const handlePlayAll = () => {
    if (activeTracks.length === 0) return;
    void playQueue(activeTracks, 0, "normal");
  };

  const handlePlayTrack = (track: Track) => {
    if (activeTracks.length === 0) {
      void playQueue([track], 0, "normal");
      return;
    }
    const idx = Math.max(0, activeTracks.findIndex((t) => t.id === track.id));
    void playQueue(activeTracks, idx, "normal");
  };

  const handleAppendAll = async () => {
    if (activeTracks.length === 0) return;
    const added = await appendToQueue(activeTracks);
    flashNotice(added > 0 ? `已将 ${added} 首曲目加入当前播放队列` : "当前列表曲目均已在队列中");
  };

  const handleAppendOne = async (track: Track) => {
    const added = await appendToQueue([track]);
    flashNotice(added > 0 ? `已加入队列：${track.title}` : `「${track.title}」已在播放队列中`);
  };

  const handleDeleteLocal = async (entryId: number, title: string) => {
    const ok = await deleteLocalEntry(entryId);
    if (ok) flashNotice(`已移除记录：${title}`);
  };

  const handleClearLocal = async () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    const removed = await clearLocalHistory();
    setConfirmClear(false);
    flashNotice(removed > 0 ? `已清空 ${removed} 条本机播放记录` : "本机播放记录已是空的");
  };

  const needsLoginForCloud =
    isTauri() && authStatus !== "logged_in" && (activeTab === "cloud" || activeTab === "rank");

  const subtitle =
    activeTab === "cloud"
      ? "云端多端同步，手机端与桌面端听过的旋律无缝汇聚"
      : activeTab === "rank"
        ? "基于网易云多端听歌统计，回看你反复循环的心头好"
        : "离线可用 · 本机 SQLite 滚动保留最近 2000 条有效播放流水";

  const statusText =
    activeTab === "cloud"
      ? isTauri()
        ? `云端已同步 · ${lastSyncedAt}`
        : `演示预览 · 云端同步视图`
      : activeTab === "rank"
        ? rankPeriod === "week"
          ? `最近一周听歌排行 · ${lastSyncedAt}`
          : `全部时间听歌排行 · ${lastSyncedAt}`
        : `本机单库持久化 · 上限 2000 条`;

  const renderTrackArtist = (track: Track) => (
    <ArtistLinks track={track} buttonClassName={styles.artistLink} />
  );

  const listEntries = activeTab === "cloud" ? filteredCloudEntries : filteredLocalEntries;

  return (
    <div className={styles.wrap}>
      <section className={styles.hero}>
        <HeroArchesBackdrop />
        <div className={styles.heroTop}>
          <div className={styles.heroHeading}>
            <div className={styles.eyebrow}>✦ FURINANCM / HISTORY</div>
            <h1 className={styles.title}>最近播放</h1>
            <p className={styles.subtitle}>{subtitle}</p>
          </div>

          <div className={styles.heroActions}>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={activeTracks.length === 0}
              onClick={handlePlayAll}
            >
              <IconPlaySolid />
              <span>播放全部</span>
            </button>
            <button
              type="button"
              className={styles.outlineBtn}
              disabled={activeTracks.length === 0}
              onClick={() => void handleAppendAll()}
            >
              <IconQueueAdd />
              <span>加入队列</span>
            </button>
            <button
              type="button"
              className={styles.outlineBtn}
              disabled={isLoading}
              onClick={() => void handleRefresh()}
            >
              <IconRefresh />
              <span>{isLoading ? "同步中" : "刷新"}</span>
            </button>
            {activeTab === "local" ? (
              <button
                type="button"
                className={styles.dangerBtn}
                data-confirm={confirmClear ? "true" : "false"}
                disabled={filteredLocalEntries.length === 0}
                onClick={() => void handleClearLocal()}
                onBlur={() => setConfirmClear(false)}
              >
                <IconTrash />
                <span>{confirmClear ? "确认清空" : "清空"}</span>
              </button>
            ) : null}
          </div>
        </div>

        <div className={styles.heroBottom}>
          <div
            ref={sourceTabsRef}
            className={styles.sourceTabs}
            role="tablist"
            aria-label="播放历史来源"
          >
            <span
              className={styles.sourceIndicator}
              data-sliding-indicator="true"
              data-ready={sourceIndicator.ready ? "true" : "false"}
              style={sourceIndicator.style}
              aria-hidden="true"
            />
            {TAB_ITEMS.map((item) => {
              const active = activeTab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={styles.sourceTab}
                  data-indicator-key={item.id}
                  data-active={active ? "true" : "false"}
                  onClick={() => setActiveTab(item.id)}
                >
                  {item.id === "cloud" ? (
                    <IconCloud />
                  ) : item.id === "rank" ? (
                    <IconRank />
                  ) : (
                    <IconLocal />
                  )}
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>

          <div className={styles.syncStatus} data-notice={notice ? "true" : "false"}>
            <span className={styles.statusDot} aria-hidden="true" />
            <span>{notice ?? statusText}</span>
          </div>
        </div>

        <InlineCollapse open={activeTab === "local" && confirmClear}>
          <div className={styles.confirmStrip} role="alert">
            <span>确认清空本机全部播放历史？此操作不可撤销。</span>
            <div className={styles.confirmActions}>
              <button
                type="button"
                className={styles.confirmCancelBtn}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setConfirmClear(false)}
              >
                取消
              </button>
              <button
                type="button"
                className={styles.confirmDangerBtn}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => void handleClearLocal()}
              >
                确认清空
              </button>
            </div>
          </div>
        </InlineCollapse>
      </section>

      <div className={styles.toolbar}>
        {activeTab === "rank" ? (
          <div ref={filterGroupRef} className={styles.filterGroup} role="group" aria-label="排行统计区间">
            <span
              className={styles.filterIndicator}
              data-sliding-indicator="true"
              data-ready={filterIndicator.ready ? "true" : "false"}
              style={filterIndicator.style}
              aria-hidden="true"
            />
            {RANK_PERIODS.map((p) => (
              <button
                key={p.id}
                type="button"
                className={styles.filterBtn}
                data-indicator-key={p.id}
                data-active={rankPeriod === p.id ? "true" : "false"}
                onClick={() => setRankPeriod(p.id)}
              >
                {p.label}
              </button>
            ))}
          </div>
        ) : (
          <div ref={filterGroupRef} className={styles.filterGroup} role="group" aria-label="按日期筛选">
            <span
              className={styles.filterIndicator}
              data-sliding-indicator="true"
              data-ready={filterIndicator.ready ? "true" : "false"}
              style={filterIndicator.style}
              aria-hidden="true"
            />
            {HISTORY_DATE_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                className={styles.filterBtn}
                data-indicator-key={f.id}
                data-active={dateFilter === f.id ? "true" : "false"}
                onClick={() => setDateFilter(f.id)}
              >
                {f.label}
              </button>
            ))}
          </div>
        )}

        <label className={styles.searchBox}>
          <IconSearch />
          <input
            type="text"
            className={styles.searchInput}
            value={keyword}
            placeholder="搜索歌曲、歌手或专辑"
            aria-label="在最近播放中筛选"
            onChange={(event) => setKeyword(event.target.value)}
          />
          {keyword ? (
            <button
              type="button"
              className={styles.searchClear}
              aria-label="清空搜索词"
              onClick={() => setKeyword("")}
            >
              ×
            </button>
          ) : null}
        </label>

        <div className={styles.countPill}>
          <span className={styles.countDot} aria-hidden="true" />
          <span>共 {displayCount} 首</span>
        </div>
      </div>

      {needsLoginForCloud ? (
        <FurinaEmptyState
          title="登录网易云账号，同步多端播放历史"
          description="扫码登录后即可直接查看手机端与桌面端同步的最近播放与听歌排行；未登录时也可以切换到「本机记录」离线回看。"
          action={
            <div className={styles.emptyActions}>
              <button type="button" className={styles.primaryBtn} onClick={openLoginModal}>
                扫码登录
              </button>
              <button
                type="button"
                className={styles.outlineBtn}
                onClick={() => setActiveTab("local")}
              >
                查看本机记录
              </button>
            </div>
          }
        />
      ) : activeError ? (
        <FurinaEmptyState
          title="加载播放记录遇到一点小插曲"
          description={activeError}
          action={
            <div className={styles.emptyActions}>
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() => void handleRefresh()}
              >
                重试加载
              </button>
              {activeTab !== "local" ? (
                <button
                  type="button"
                  className={styles.outlineBtn}
                  onClick={() => setActiveTab("local")}
                >
                  切换本机记录
                </button>
              ) : null}
            </div>
          }
        />
      ) : displayCount === 0 && !isLoading ? (
        <FurinaEmptyState
          title={keyword || dateFilter !== "all" ? "当前筛选条件下没有找到曲目" : "还没有留下播放足迹"}
          description={
            keyword || dateFilter !== "all"
              ? "试着切换成「全部」时间区间，或清空筛选关键词看看吧。"
              : activeTab === "local"
                ? "听歌满 15 秒或播完切歌后，本机记录会自动悄悄替你记下来。"
                : "在网易云任意设备听几首歌，刷新即可同步到这里。"
          }
          action={
            <button
              type="button"
              className={styles.outlineBtn}
              onClick={() => {
                if (keyword || dateFilter !== "all") {
                  setKeyword("");
                  setDateFilter("all");
                } else {
                  void handleRefresh();
                }
              }}
            >
              {keyword || dateFilter !== "all" ? "重置筛选" : "刷新列表"}
            </button>
          }
        />
      ) : activeTab === "rank" ? (
        <section className={styles.listCard} aria-label="听歌排行列表">
          <div className={`${styles.tableHead} ${styles.rankCols}`}>
            <span>排名</span>
            <span>歌曲</span>
            <span>歌手</span>
            <span>播放热度</span>
            <span className={styles.headActions}>操作</span>
          </div>
          <div className={styles.rows}>
            {filteredRankItems.map((item) => {
              const rowKey = `rank-${item.rank}-${item.track.id}`;
              const isPlayingRow = item.track.id === currentTrackId;
              const isSelected = selectedRowKey === rowKey;
              const isLiked = likedIds.has(item.track.id);
              const topThree = item.rank <= 3;
              const heatPct = Math.max(8, Math.min(100, item.score || 10));
              return (
                <div
                  key={rowKey}
                  className={`${styles.row} ${styles.rankCols}`}
                  data-playing={isPlayingRow ? "true" : "false"}
                  data-selected={isSelected ? "true" : "false"}
                  onClick={() => setSelectedRowKey(rowKey)}
                  onDoubleClick={() => handlePlayTrack(item.track)}
                  onContextMenu={(event) => {
                    openTrackMenuFromEvent(event, {
                      track: item.track,
                      source: "history",
                      onPlay: () => handlePlayTrack(item.track),
                    });
                  }}
                >
                  <span className={styles.rankBadge} data-top={topThree ? "true" : "false"}>
                    {String(item.rank).padStart(2, "0")}
                  </span>

                  <div className={styles.songCell}>
                    <img
                      className={styles.cover}
                      src={item.track.cover_url || "/assets/default_cover.webp"}
                      alt=""
                      loading="lazy"
                    />
                    <div className={styles.songText}>
                      <span className={styles.songTitle} title={item.track.title}>
                        {item.track.title}
                      </span>
                      <span className={styles.songAlbumSub} title={item.track.album}>
                        <AlbumLink track={item.track} emptyText="单曲" />
                      </span>
                    </div>
                  </div>

                  <div className={styles.artistCell}>{renderTrackArtist(item.track)}</div>

                  <div className={styles.heatCell}>
                    <div className={styles.heatBarTrack} aria-hidden="true">
                      <div
                        className={styles.heatBarFill}
                        data-top={topThree ? "true" : "false"}
                        style={{ width: `${heatPct}%` }}
                      />
                    </div>
                    <span className={styles.heatMeta}>
                      {item.play_count > 0 ? `${item.play_count} 次` : `${item.score}%`}
                    </span>
                  </div>

                  <div
                    className={styles.rowActions}
                    onClick={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                  >
                    <LongPressHeartButton
                      track={item.track}
                      liked={isLiked}
                      className={styles.rowIconBtn}
                      title={isLiked ? "取消喜欢（长按可添加到歌单）" : "喜欢（长按可添加到歌单）"}
                      onToggle={(id) => void toggleLike(id)}
                    >
                      <IconHeart filled={isLiked} />
                    </LongPressHeartButton>
                    <button
                      type="button"
                      className={styles.rowQueueBtn}
                      aria-label={`将 ${item.track.title} 加入播放队列`}
                      title="加入当前播放队列"
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleAppendOne(item.track);
                      }}
                    >
                      <IconQueueAdd />
                    </button>
                    <button
                      type="button"
                      className={styles.rowIconBtn}
                      aria-label={`更多操作 ${item.track.title}`}
                      title="更多操作（右键菜单）"
                      onClick={(event) => {
                        openTrackMenuFromEvent(event, {
                          track: item.track,
                          source: "history",
                          onPlay: () => handlePlayTrack(item.track),
                        });
                      }}
                    >
                      ⋯
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      ) : (
        <section className={styles.listCard} aria-label="最近播放曲目列表">
          <div className={`${styles.tableHead} ${styles.historyCols}`}>
            <span>序号</span>
            <span>歌曲</span>
            <span>歌手</span>
            <span className={styles.colAlbum}>专辑</span>
            <span>音质</span>
            <span className={styles.headTime}>播放时间</span>
            <span className={styles.headActions}>操作</span>
          </div>
          <div className={styles.rows}>
            {listEntries.map((entry, idx) => {
              const rowKey = `${entry.source}-${entry.id}-${entry.track.id}-${idx}`;
              const isPlayingRow = entry.track.id === currentTrackId;
              const isSelected = selectedRowKey === rowKey;
              const isLiked = likedIds.has(entry.track.id);
              const qLabel = shortQuality(entry.track.quality_label);
              const gold = isLosslessGrade(entry.track.quality_label);
              return (
                <div
                  key={rowKey}
                  className={`${styles.row} ${styles.historyCols}`}
                  data-playing={isPlayingRow ? "true" : "false"}
                  data-selected={isSelected ? "true" : "false"}
                  onClick={() => setSelectedRowKey(rowKey)}
                  onDoubleClick={() => handlePlayTrack(entry.track)}
                  onContextMenu={(event) => {
                    openTrackMenuFromEvent(event, {
                      track: entry.track,
                      source: "history",
                      onPlay: () => handlePlayTrack(entry.track),
                    });
                  }}
                >
                  <span className={styles.indexNum}>
                    {isPlayingRow && playing ? "▶" : String(idx + 1).padStart(2, "0")}
                  </span>

                  <div className={styles.songCell}>
                    <img
                      className={styles.cover}
                      src={entry.track.cover_url || "/assets/default_cover.webp"}
                      alt=""
                      loading="lazy"
                    />
                    <span className={styles.songTitle} title={entry.track.title}>
                      {entry.track.title}
                    </span>
                  </div>

                  <div className={styles.artistCell}>{renderTrackArtist(entry.track)}</div>

                  <span className={`${styles.albumText} ${styles.colAlbum}`} title={entry.track.album}>
                    <AlbumLink track={entry.track} emptyText="—" />
                  </span>

                  <span>
                    <span className={styles.qualityPill} data-gold={gold ? "true" : "false"}>
                      {qLabel}
                    </span>
                  </span>

                  <span
                    className={styles.playedTime}
                    title={
                      entry.played_at_ms > 0
                        ? new Date(entry.played_at_ms).toLocaleString("zh-CN")
                        : "云端同步记录"
                    }
                  >
                    {formatPlayedAt(entry.played_at_ms)}
                  </span>

                  <div
                    className={styles.rowActions}
                    onClick={(event) => event.stopPropagation()}
                    onDoubleClick={(event) => event.stopPropagation()}
                  >
                    <LongPressHeartButton
                      track={entry.track}
                      liked={isLiked}
                      className={styles.rowIconBtn}
                      title={isLiked ? "取消喜欢（长按可添加到歌单）" : "喜欢（长按可添加到歌单）"}
                      onToggle={(id) => void toggleLike(id)}
                    >
                      <IconHeart filled={isLiked} />
                    </LongPressHeartButton>
                    <button
                      type="button"
                      className={styles.rowQueueBtn}
                      aria-label={`将 ${entry.track.title} 加入播放队列`}
                      title="加入当前播放队列"
                      onClick={(event) => {
                        event.stopPropagation();
                        void handleAppendOne(entry.track);
                      }}
                    >
                      <IconQueueAdd />
                    </button>
                    {activeTab === "local" && entry.id > 0 ? (
                      <button
                        type="button"
                        className={styles.rowDeleteBtn}
                        aria-label={`删除 ${entry.track.title} 的本机播放记录`}
                        title="删除此条记录"
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleDeleteLocal(entry.id, entry.track.title);
                        }}
                      >
                        <IconTrash />
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className={styles.rowIconBtn}
                      aria-label={`更多操作 ${entry.track.title}`}
                      title="更多操作（右键菜单）"
                      onClick={(event) => {
                        openTrackMenuFromEvent(event, {
                          track: entry.track,
                          source: "history",
                          onPlay: () => handlePlayTrack(entry.track),
                        });
                      }}
                    >
                      ⋯
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
