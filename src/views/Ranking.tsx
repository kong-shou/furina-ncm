import { useEffect, useRef, useState } from "react";
import { AlbumLink } from "../components/AlbumLink";
import { ArtistLinks } from "../components/ArtistLinks";
import { FurinaEmptyState } from "../components/FurinaEmptyState";
import { PlayingBars } from "../components/PlayingBars";
import { LongPressHeartButton } from "../components/LongPressHeartButton";
import { openTrackMenuFromEvent } from "../components/TrackMenu";
import { isTauri } from "../lib/env";
import {
  formatDuration,
  isLosslessGrade,
  type PlaylistDetail,
  type ToplistEntry,
  type Track,
} from "../lib/models";
import { loadPlaylistDetail } from "../services/playlist";
import { useDiscoverStore } from "../stores/discover";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import styles from "./Ranking.module.css";

function fmtPlay(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1)}亿`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, "")}万`;
  return String(Math.floor(n));
}

export function Ranking() {
  const toplists = useDiscoverStore((s) => s.toplists);
  const toplistsLoading = useDiscoverStore((s) => s.toplistsLoading);
  const toplistsError = useDiscoverStore((s) => s.toplistsError);
  const loadToplists = useDiscoverStore((s) => s.loadToplists);
  const loadToplistDetail = useDiscoverStore((s) => s.loadToplistDetail);

  const likedIds = useLibraryStore((s) => s.likedIds);
  const toggleLike = useLibraryStore((s) => s.toggleLike);
  const isPlaylistSubscribed = useLibraryStore((s) => s.isPlaylistSubscribed);
  const togglePlaylistSubscribe = useLibraryStore((s) => s.togglePlaylistSubscribe);
  const subscriptionPending = useLibraryStore((s) => s.subscriptionPending);

  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const playing = usePlayerStore((s) => s.playing);
  const queueBusy = usePlayerStore((s) => s.queueBusy);
  const playQueue = usePlayerStore((s) => s.playQueue);
  const insertNext = usePlayerStore((s) => s.insertNext);

  const [selectedEntry, setSelectedEntry] = useState<ToplistEntry | null>(null);
  const [detail, setDetail] = useState<PlaylistDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const detailSeqRef = useRef(0);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    void loadToplists();
  }, [loadToplists]);

  useEffect(() => {
    return () => {
      detailSeqRef.current += 1;
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  const flashNotice = (msg: string) => {
    setNotice(msg);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      setNotice(null);
    }, 3200);
  };

  const openToplist = async (entry: ToplistEntry) => {
    const seq = ++detailSeqRef.current;
    setSelectedEntry(entry);
    setDetail(null);
    setDetailError(null);
    setDetailLoading(true);
    try {
      if (isTauri()) {
        const res = await loadPlaylistDetail(entry.id);
        if (seq !== detailSeqRef.current) return;
        setDetail(res);
        setDetailLoading(false);
        return;
      }
      await loadToplistDetail(entry.id);
      if (seq !== detailSeqRef.current) return;
      const storeDetail = useDiscoverStore.getState().toplistDetail;
      const fallbackTracks =
        storeDetail && storeDetail.id === entry.id && storeDetail.tracks.length > 0
          ? storeDetail.tracks
          : entry.preview_tracks;
      setDetail({
        playlist: {
          id: entry.id,
          name: storeDetail?.name || entry.name,
          cover_url: storeDetail?.cover_url || entry.cover_url,
          track_count: storeDetail?.track_count || entry.track_count || fallbackTracks.length,
          creator: "网易云音乐",
          description: storeDetail?.description || "",
          subscribed: isPlaylistSubscribed(entry.id),
        },
        tracks: fallbackTracks,
      });
      setDetailLoading(false);
    } catch (err) {
      if (seq !== detailSeqRef.current) return;
      setDetailError(err instanceof Error && err.message ? err.message : "加载榜单详情失败，请稍后重试");
      if (entry.preview_tracks.length > 0) {
        setDetail({
          playlist: {
            id: entry.id,
            name: entry.name,
            cover_url: entry.cover_url,
            track_count: entry.track_count || entry.preview_tracks.length,
            creator: "网易云音乐",
            description: "",
            subscribed: isPlaylistSubscribed(entry.id),
          },
          tracks: entry.preview_tracks,
        });
      }
      setDetailLoading(false);
    }
  };

  const handlePlayNext = async (track: Track) => {
    const ok = await insertNext([track]);
    flashNotice(ok ? `已加入下一首播放：《${track.title}》` : "播放队列操作繁忙，请稍后重试");
  };

  if (selectedEntry) {
    const detailTracks = detail?.tracks ?? [];
    const displayName = detail?.playlist.name || selectedEntry.name;
    const displayCover = detail?.playlist.cover_url || selectedEntry.cover_url || "/assets/default_cover.webp";
    const subscribed = isPlaylistSubscribed(selectedEntry.id);
    const subPending = Boolean(subscriptionPending[`playlist:${selectedEntry.id}`]);
    const plays = fmtPlay(selectedEntry.play_count);

    return (
      <div className={`${styles.wrap} ${styles.detailWrap}`}>
        <div className={styles.detailTopRow}>
          <button
            type="button"
            className={styles.backBtn}
            onClick={() => {
              detailSeqRef.current += 1;
              setSelectedEntry(null);
              setDetail(null);
              setDetailError(null);
            }}
          >
            ← 返回榜单
          </button>
          <span className={styles.detailCrumb} title={displayName}>
            排行榜 · {displayName}
          </span>
        </div>

        <section className={styles.detailHero}>
          <div className={styles.detailCoverWrap}>
            <img className={styles.cover} src={displayCover} alt={displayName} />
          </div>
          <div className={styles.detailMeta}>
            <span className={styles.eyebrow}>
              TOPLIST · {selectedEntry.update_frequency || "实时榜单"}
            </span>
            <h1 className={styles.title}>{displayName}</h1>
            <p className={styles.subtitle}>
              {detail?.playlist.description?.trim() ||
                `共 ${detail?.playlist.track_count || selectedEntry.track_count || detailTracks.length} 首曲目${plays ? ` · 播放 ${plays}` : ""}`}
            </p>
          </div>
          <div className={styles.detailActions}>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={detailTracks.length === 0}
              onClick={() => void playQueue(detailTracks, 0, "normal")}
            >
              ▶ 播放全部
            </button>
            <button
              type="button"
              className={styles.refreshBtn}
              data-active={subscribed ? "true" : "false"}
              aria-pressed={subscribed}
              disabled={subPending}
              onClick={async () => {
                const prev = subscribed;
                const ok = await togglePlaylistSubscribe(selectedEntry.id);
                if (ok) {
                  flashNotice(prev ? `已取消收藏「${displayName}」` : `已收藏榜单「${displayName}」`);
                } else {
                  flashNotice(useLibraryStore.getState().error || "收藏榜单操作失败");
                }
              }}
            >
              {subPending ? "处理中…" : subscribed ? "♥ 已收藏" : "♡ 收藏榜单"}
            </button>
          </div>
        </section>

        {notice ? (
          <div className={styles.noticeBar} role="status">
            {notice}
          </div>
        ) : null}

        {detailError ? (
          <div className={styles.errorBar} role="alert">
            <span>{detailError}</span>
            <button
              type="button"
              className={styles.refreshBtn}
              onClick={() => void openToplist(selectedEntry)}
            >
              重试
            </button>
          </div>
        ) : null}

        <section className={styles.detailListCard} aria-live="polite">
          {detailLoading && detailTracks.length === 0 ? (
            <div className={styles.detailState}>正在加载完整榜单曲目…</div>
          ) : detailTracks.length === 0 ? (
            <FurinaEmptyState
              compact
              title="暂无榜单曲目"
              description={detailError ?? "可点击重试重新拉取该榜单详情。"}
            />
          ) : (
            <>
              <div className={styles.listHead}>
                <span>#</span>
                <span>歌曲 / 歌手</span>
                <span className={styles.colAlbum}>专辑</span>
                <span className={styles.right}>音质</span>
                <span className={styles.right}>时长</span>
                <span className={styles.right}>操作</span>
              </div>
              <div className={styles.trackList}>
                {detailTracks.map((track, idx) => {
                  const active = track.id === currentTrackId;
                  const liked = likedIds.has(track.id);
                  const gold = isLosslessGrade(track.quality_label);
                  return (
                    <div
                      key={`${track.id}-${idx}`}
                      className={styles.trackRow}
                      data-active={active ? "true" : "false"}
                      tabIndex={0}
                      onDoubleClick={() => void playQueue(detailTracks, idx, "normal")}
                      onContextMenu={(event) => {
                        openTrackMenuFromEvent(event, {
                          track,
                          source: "ranking",
                          onPlay: () => void playQueue(detailTracks, idx, "normal"),
                        });
                      }}
                      onKeyDown={(event) => {
                        if (event.target !== event.currentTarget) return;
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void playQueue(detailTracks, idx, "normal");
                        }
                      }}
                    >
                      <span className={styles.trackIdx} data-top={idx < 3 ? "true" : "false"}>
                        {active && playing ? (
                          <PlayingBars playing={playing} />
                        ) : (
                          String(idx + 1).padStart(2, "0")
                        )}
                      </span>
                      <span className={styles.trackMain}>
                        <span className={styles.trackTitle} title={track.title}>
                          {track.title}
                        </span>
                        <span className={styles.trackArtist}>
                          <ArtistLinks track={track} />
                        </span>
                      </span>
                      <span className={`${styles.trackAlbum} ${styles.colAlbum}`} title={track.album}>
                        <AlbumLink track={track} emptyText="—" />
                      </span>
                      <span className={styles.quality} data-gold={gold ? "true" : "false"}>
                        {track.quality_label}
                      </span>
                      <span className={styles.dur}>{formatDuration(track.duration_ms)}</span>
                      <span
                        className={styles.rowOps}
                        onClick={(event) => event.stopPropagation()}
                        onDoubleClick={(event) => event.stopPropagation()}
                      >
                        <button
                          type="button"
                          className={styles.opBtn}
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
                        <LongPressHeartButton
                          track={track}
                          liked={liked}
                          className={styles.heartBtn}
                          onToggle={(id) => void toggleLike(id)}
                        />
                        <button
                          type="button"
                          className={styles.opBtn}
                          aria-label={`更多操作 ${track.title}`}
                          title="更多操作（右键菜单）"
                          onClick={(event) => {
                            openTrackMenuFromEvent(event, {
                              track,
                              source: "ranking",
                              onPlay: () => void playQueue(detailTracks, idx, "normal"),
                            });
                          }}
                          onDoubleClick={(event) => event.stopPropagation()}
                        >
                          ⋯
                        </button>
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </section>
      </div>
    );
  }

  return (
    <div className={styles.wrap}>
      <section className={styles.header}>
        <div className={styles.titleWrap}>
          <span className={styles.eyebrow}>TOPLISTS · CHARTS</span>
          <h1 className={styles.title}>排行榜</h1>
          <p className={styles.subtitle}>免登录浏览实时榜单 · 点击榜单查看完整曲目列表</p>
        </div>
        <button
          type="button"
          className={styles.refreshBtn}
          disabled={toplistsLoading}
          onClick={() => void loadToplists(true)}
        >
          {toplistsLoading ? "同步中…" : "刷新榜单"}
        </button>
      </section>
      {toplistsError ? (
        <div className={styles.errorBar} role="alert">
          <span>{toplistsError}</span>
          <button type="button" className={styles.refreshBtn} onClick={() => void loadToplists(true)}>
            重试
          </button>
        </div>
      ) : null}
      {toplistsLoading && toplists.length === 0 ? (
        <div className={styles.grid} aria-busy="true">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className={styles.skeletonCard} />
          ))}
        </div>
      ) : toplists.length === 0 ? (
        <FurinaEmptyState
          title="暂无可展示的榜单"
          description={toplistsError ?? "点击右上角刷新重新拉取实时榜单列表。"}
        />
      ) : (
        <div className={styles.grid}>
          {toplists.map((entry) => {
            const plays = fmtPlay(entry.play_count);
            return (
              <button
                key={entry.id}
                type="button"
                className={styles.card}
                onClick={() => void openToplist(entry)}
              >
                <div className={styles.cardTop}>
                  <div className={styles.coverWrap}>
                    <img
                      className={styles.cover}
                      src={entry.cover_url || "/assets/default_cover.webp"}
                      alt=""
                      loading="lazy"
                    />
                    {entry.update_frequency ? (
                      <span className={styles.freqBadge}>{entry.update_frequency}</span>
                    ) : null}
                  </div>
                  <div className={styles.cardMeta}>
                    <span className={styles.cardName} title={entry.name}>
                      {entry.name}
                    </span>
                    <span className={styles.cardStats}>
                      {entry.track_count > 0 ? `${entry.track_count} 首` : "实时榜单"}
                      {plays ? ` · 播放 ${plays}` : ""}
                    </span>
                  </div>
                </div>
                {entry.preview_tracks.length > 0 ? (
                  <div className={styles.previewList}>
                    {entry.preview_tracks.slice(0, 3).map((t, i) => (
                      <div key={`${entry.id}-${t.id}-${i}`} className={styles.previewItem}>
                        <span className={styles.previewIdx}>{i + 1}</span>
                        <span className={styles.previewTitle}>
                          {t.title}
                          {t.artist ? ` - ${t.artist}` : ""}
                        </span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
