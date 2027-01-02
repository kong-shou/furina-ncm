import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlbumLink } from "../components/AlbumLink";
import { ArtistLinks } from "../components/ArtistLinks";
import { PlayingBars } from "../components/PlayingBars";
import { LongPressHeartButton } from "../components/LongPressHeartButton";
import { openTrackMenuFromEvent } from "../components/TrackMenu";
import {
  demoArtistAlbums,
  demoArtistDetail,
  demoArtistSongs,
  demoArtistTopSongs,
} from "../lib/demoM2";
import { isTauri } from "../lib/env";
import {
  formatDuration,
  isLosslessGrade,
  type AlbumSummary,
  type ArtistDetail,
  type ArtistSongsPage,
  type Track,
} from "../lib/models";
import {
  buildDownloadStatusMap,
  filterDownloadableTracks,
  getTrackDownloadStatus,
} from "../lib/trackActions";
import { useDownloadsStore } from "../stores/downloads";
import { useFollowStore } from "../stores/follow";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import styles from "./Artist.module.css";

interface ArtistProps {
  id: number;
  seedName?: string;
}

type ArtistTab = "top" | "songs" | "albums";

const ALL_PAGE_SIZE = 30;

function fallbackDetail(id: number, name?: string): ArtistDetail {
  return {
    id,
    name: name || "歌手",
    avatar_url: "/assets/default_cover.webp",
    cover_url: "/assets/default_cover.webp",
    brief_desc: "暂无简介。",
    alias: "",
    album_size: 0,
    music_size: 0,
    mv_size: 0,
    followed: false,
  };
}

export function Artist({ id, seedName }: ArtistProps) {
  const demoMode = useLibraryStore((s) => s.demoMode);
  const openArtist = useUiStore((s) => s.openArtist);
  const openAlbum = useUiStore((s) => s.openAlbum);
  const navigate = useUiStore((s) => s.navigate);
  const followedIds = useFollowStore((s) => s.artists.filter((a) => a.followed).map((a) => a.id).join(","));
  const setFollowedAction = useFollowStore((s) => s.setFollowed);

  const [detail, setDetail] = useState<ArtistDetail | null>(null);
  const [topSongs, setTopSongs] = useState<Track[]>([]);
  const [allSongs, setAllSongs] = useState<Track[]>([]);
  const [allTotal, setAllTotal] = useState(0);
  const [allMore, setAllMore] = useState(false);
  const [albums, setAlbums] = useState<AlbumSummary[]>([]);
  const [tab, setTab] = useState<ArtistTab>("top");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [selectedTrackId, setSelectedTrackId] = useState<number | null>(null);
  const reqIdRef = useRef(0);

  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const playing = usePlayerStore((s) => s.playing);
  const playQueue = usePlayerStore((s) => s.playQueue);
  const toggleLike = useLibraryStore((s) => s.toggleLike);
  const likedIds = useLibraryStore((s) => s.likedIds);
  const downloadTasks = useDownloadsStore((s) => s.tasks);
  const enqueue = useDownloadsStore((s) => s.enqueue);

  const followedSet = useMemo(
    () => new Set(followedIds.split(",").filter(Boolean).map(Number)),
    [followedIds]
  );
  const followed = followedSet.has(id) || (demoMode === false && Boolean(detail?.followed) && followedSet.size === 0);

  const load = useCallback(async () => {
    const seq = ++reqIdRef.current;
    setLoading(true);
    setNotice(null);
    setTab("top");
    if (isTauri()) {
      try {
        const [d, top, page, albumPage] = await Promise.all([
          invoke<ArtistDetail>("artist_detail", { id }),
          invoke<Track[]>("artist_top_songs", { id, limit: 50 }),
          invoke<ArtistSongsPage>("artist_songs", { id, limit: ALL_PAGE_SIZE, offset: 0, order: "time" }),
          invoke<{ albums: AlbumSummary[] }>("artist_albums", { id, limit: 30, offset: 0 }),
        ]);
        if (seq !== reqIdRef.current) return;
        setDetail(d);
        setTopSongs(top);
        setAllSongs(page.songs);
        setAllTotal(page.total);
        setAllMore(page.more);
        setAlbums(albumPage.albums);
      } catch (err) {
        if (seq !== reqIdRef.current) return;
        setNotice(typeof err === "string" ? err : "歌手主页加载失败，请检查网络连接");
        setDetail(fallbackDetail(id, seedName));
        setTopSongs([]);
        setAllSongs([]);
        setAllTotal(0);
        setAllMore(false);
        setAlbums([]);
      } finally {
        if (seq === reqIdRef.current) setLoading(false);
      }
      return;
    }
    // Browser preview fallback: local catalog.
    const d = demoArtistDetail(id);
    setDetail({
      ...d,
      name: seedName && seedName !== "未知歌手" && d.name === "未知歌手" ? seedName : d.name,
    });
    setTopSongs(demoArtistTopSongs(id, 50));
    const page = demoArtistSongs(id, ALL_PAGE_SIZE, 0);
    setAllSongs(page.songs);
    setAllTotal(page.total);
    setAllMore(page.more);
    setAlbums(demoArtistAlbums(id).albums);
    setLoading(false);
  }, [id, seedName]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadMoreSongs = async () => {
    if (loadingMore || !allMore) return;
    setLoadingMore(true);
    const offset = allSongs.length;
    try {
      if (isTauri()) {
        const page = await invoke<ArtistSongsPage>("artist_songs", {
          id,
          limit: ALL_PAGE_SIZE,
          offset,
          order: "time",
        });
        setAllSongs((prev) => [...prev, ...page.songs]);
        setAllTotal(page.total);
        setAllMore(page.more);
      } else {
        const page = demoArtistSongs(id, ALL_PAGE_SIZE, offset);
        setAllSongs((prev) => [...prev, ...page.songs]);
        setAllTotal(page.total);
        setAllMore(page.more);
      }
    } catch (err) {
      setNotice(typeof err === "string" ? err : "加载更多单曲失败");
    } finally {
      setLoadingMore(false);
    }
  };

  const toggleFollow = () => {
    if (!detail) return;
    const next = !followed;
    void setFollowedAction(
      {
        id: detail.id,
        name: detail.name,
        avatar_url: detail.avatar_url,
        alias: detail.alias,
        album_size: detail.album_size,
      },
      next
    );
    setDetail((prev) => (prev ? { ...prev, followed: next } : prev));
  };

  const playTop = () => {
    const list = tab === "songs" && allSongs.length > 0 ? allSongs : topSongs;
    if (list.length > 0) void playQueue(list, 0, "normal");
  };

  const activeList = tab === "songs" ? allSongs : topSongs;
  const displayDetail = detail ?? fallbackDetail(id, seedName);

  return (
    <div className={styles.wrap}>
      <div className={styles.topRow}>
        <button
          type="button"
          className={styles.backBtn}
          onClick={() => navigate("search")}
          title="返回综合搜索"
        >
          ← 返回
        </button>
        <span className={styles.crumb}>歌手主页 / {displayDetail.name}</span>
        <span className={styles.topBadge}>
          {!isTauri() && demoMode ? "演示曲库 · 本地预览" : "网易云歌手数据"}
        </span>
      </div>

      <section className={styles.hero}>
        <div className={styles.avatarFrame}>
          <img className={styles.avatar} src={displayDetail.avatar_url} alt={`${displayDetail.name} 头像`} />
        </div>
        <div className={styles.heroBody}>
          <div className={styles.eyebrow}>ARTIST · 歌手主页</div>
          <div className={styles.nameRow}>
            <h1 className={styles.name} title={displayDetail.name}>
              {displayDetail.name}
            </h1>
            {displayDetail.alias ? (
              <span className={styles.alias} title={displayDetail.alias}>
                {displayDetail.alias}
              </span>
            ) : null}
          </div>
          <p className={styles.brief} title={displayDetail.brief_desc}>
            {displayDetail.brief_desc}
          </p>
          <div className={styles.statsRow}>
            <span className={styles.statChip}>单曲 {displayDetail.music_size}</span>
            <span className={styles.statChip}>专辑 {displayDetail.album_size}</span>
            <span className={styles.statChip}>MV {displayDetail.mv_size}</span>
            <span className={styles.statChip} data-followed={followed ? "true" : "false"}>
              {followed ? "已收藏歌手" : "尚未收藏"}
            </span>
          </div>
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            className={styles.playBtn}
            disabled={topSongs.length === 0}
            onClick={playTop}
          >
            <span aria-hidden="true">▶</span>
            {tab === "songs" ? "播放全部单曲" : "播放热门 50 首"}
          </button>
          <button
            type="button"
            className={styles.followBtn}
            data-followed={followed ? "true" : "false"}
            aria-pressed={followed}
            onClick={toggleFollow}
          >
            {followed ? "♥ 已关注 · 点击取消" : "♡ 关注歌手"}
          </button>
          {tab !== "albums" && activeList.length > 0 ? (
            <button
              type="button"
              className={styles.followBtn}
              disabled={filterDownloadableTracks(activeList, downloadTasks).length === 0}
              title="将当前展示的歌手单曲批量加入下载队列"
              onClick={() => {
                const pending = filterDownloadableTracks(activeList, downloadTasks);
                if (pending.length > 0) void enqueue(pending);
              }}
            >
              ↓{" "}
              {filterDownloadableTracks(activeList, downloadTasks).length > 0
                ? `批量下载 (${filterDownloadableTracks(activeList, downloadTasks).length})`
                : "已全缓存 ✓"}
            </button>
          ) : null}
        </div>
      </section>

      <div className={styles.tabs} role="tablist" aria-label="歌手作品分类">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "top"}
          className={styles.tab}
          data-active={tab === "top" ? "true" : "false"}
          onClick={() => setTab("top")}
        >
          热门 50 首
          <span className={styles.tabCount}>{topSongs.length}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "songs"}
          className={styles.tab}
          data-active={tab === "songs" ? "true" : "false"}
          onClick={() => setTab("songs")}
        >
          全部单曲
          <span className={styles.tabCount}>{allTotal}</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "albums"}
          className={styles.tab}
          data-active={tab === "albums" ? "true" : "false"}
          onClick={() => setTab("albums")}
        >
          专辑
          <span className={styles.tabCount}>{albums.length}</span>
        </button>
        <span className={styles.tabNote}>
          {tab === "top"
            ? "按热度排序 · 取前 50 首"
            : tab === "songs"
              ? `分页加载 · 每页 ${ALL_PAGE_SIZE} 首`
              : "按发行时间倒序"}
        </span>
      </div>

      <section className={styles.panel} aria-live="polite">
        {loading ? (
          <div className={styles.empty}>正在载入歌手主页…</div>
        ) : tab === "albums" ? (
          albums.length === 0 ? (
            <div className={styles.empty}>该歌手暂无专辑数据。</div>
          ) : (
            <div className={styles.albumGrid}>
              {albums.map((album) => (
                <div
                  key={album.id}
                  className={styles.albumCard}
                  role="button"
                  tabIndex={0}
                  style={{ cursor: "pointer" }}
                  title={`查看专辑：${album.name}`}
                  onClick={() => openAlbum(album.id, album.name)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      openAlbum(album.id, album.name);
                    }
                  }}
                >
                  <div className={styles.albumCoverFrame}>
                    <img className={styles.albumCover} src={album.cover_url} alt="" />
                  </div>
                  <div className={styles.albumMeta}>
                    <span className={styles.albumName} title={album.name}>
                      {album.name}
                    </span>
                    <span className={styles.albumSub}>
                      {album.publish_time > 0 ? new Date(album.publish_time).getFullYear() : "—"} ·{" "}
                      {album.size} 首
                    </span>
                    <span className={styles.albumSub}>{album.company || "未知厂牌"}</span>
                  </div>
                </div>
              ))}
            </div>
          )
        ) : activeList.length === 0 ? (
          <div className={styles.empty}>暂无该歌手的单曲数据。</div>
        ) : (
          <>
            <div className={styles.listHead}>
              <span>#</span>
              <span>曲目 / 歌手</span>
              <span>专辑</span>
              <span className={styles.right}>音质</span>
              <span className={styles.right}>时长</span>
              <span />
              <span />
              <span />
            </div>
            <div className={styles.list}>
              {activeList.map((track, index) => {
                const active = track.id === currentTrackId;
                const selected = track.id === selectedTrackId;
                const gold = isLosslessGrade(track.quality_label);
                const dlState = getTrackDownloadStatus(
                  track.id,
                  buildDownloadStatusMap(downloadTasks)
                );
                const isLiked = likedIds.has(track.id);
                return (
                  <div
                    key={track.id}
                    className={styles.row}
                    data-active={active ? "true" : "false"}
                    data-selected={selected ? "true" : "false"}
                    tabIndex={0}
                    onClick={() => setSelectedTrackId(track.id)}
                    onDoubleClick={() => void playQueue(activeList, index, "normal")}
                    onContextMenu={(event) => {
                      openTrackMenuFromEvent(event, {
                        track,
                        source: "artist",
                        onPlay: () => void playQueue(activeList, index, "normal"),
                      });
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void playQueue(activeList, index, "normal");
                      }
                    }}
                  >
                    <span className={styles.idx}>
                      {active && playing ? (
                        <PlayingBars playing={playing} />
                      ) : (
                        String(index + 1).padStart(2, "0")
                      )}
                    </span>
                    <span className={styles.rowMain}>
                      <span className={styles.rowTitle} title={track.title}>
                        {track.title}
                      </span>
                      <span className={styles.rowSub} title={track.artist}>
                        <ArtistLinks track={track} />
                      </span>
                    </span>
                    <span className={styles.rowAlbum} title={track.album}>
                      <AlbumLink track={track} emptyText="—" />
                    </span>
                    <span className={styles.quality} data-gold={gold ? "true" : "false"}>
                      {track.quality_label}
                    </span>
                    <span className={styles.dur}>{formatDuration(track.duration_ms)}</span>
                    <button
                      type="button"
                      className={styles.dlBtn}
                      data-state={dlState}
                      aria-label={
                        dlState === "done"
                          ? `已缓存 ${track.title}`
                          : dlState === "active"
                            ? `正在下载 ${track.title}`
                            : `下载 ${track.title}`
                      }
                      title={
                        dlState === "done"
                          ? "已缓存离线（本地优先）"
                          : dlState === "active"
                            ? "下载队列进行中…"
                            : "加入离线下载队列（本地优先）"
                      }
                      onClick={(event) => {
                        event.stopPropagation();
                        if (dlState === "idle") void enqueue([track]);
                      }}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      {dlState === "done" ? "✓" : dlState === "active" ? "…" : "↓"}
                    </button>
                    <LongPressHeartButton
                      track={track}
                      liked={isLiked}
                      className={styles.heartBtn}
                      onToggle={(id) => void toggleLike(id)}
                    />
                    <button
                      type="button"
                      className={styles.moreBtn}
                      aria-label={`更多操作 ${track.title}`}
                      title="更多操作（右键菜单）"
                      onClick={(event) => {
                        openTrackMenuFromEvent(event, {
                          track,
                          source: "artist",
                          onPlay: () => void playQueue(activeList, index, "normal"),
                        });
                      }}
                      onDoubleClick={(event) => event.stopPropagation()}
                    >
                      ⋯
                    </button>
                  </div>
                );
              })}
            </div>
            {tab === "songs" && allMore ? (
              <div className={styles.moreRow}>
                <button
                  type="button"
                  className={styles.moreBtn}
                  disabled={loadingMore}
                  onClick={() => void loadMoreSongs()}
                >
                  {loadingMore ? "加载中…" : `加载更多（已显示 ${allSongs.length} / ${allTotal}）`}
                </button>
              </div>
            ) : null}
          </>
        )}
      </section>

      {notice ? (
        <div className={styles.notice}>
          <span>{notice}</span>
          {isTauri() ? (
            <button
              type="button"
              className={styles.noticeLink}
              onClick={() => void load()}
            >
              重新加载
            </button>
          ) : demoMode ? (
            <button
              type="button"
              className={styles.noticeLink}
              onClick={() => openArtist(1001, "HOYO-MiX")}
            >
              看看 HOYO-MiX
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
