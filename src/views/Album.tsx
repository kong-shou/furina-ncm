import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ArtistLinks } from "../components/ArtistLinks";
import { demoAlbumDetail } from "../lib/demoM2";
import { isTauri } from "../lib/env";
import {
  formatDuration,
  isLosslessGrade,
  type AlbumDetail,
  type Artist,
  type Track,
} from "../lib/models";
import {
  buildDownloadStatusMap,
  filterDownloadableTracks,
  getTrackDownloadStatus,
} from "../lib/trackActions";
import { useDownloadsStore } from "../stores/downloads";
import { useHistoryStore } from "../stores/history";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import styles from "./Album.module.css";

interface AlbumProps {
  id: number;
  seedName?: string;
}

interface RawAlbumPayload {
  id?: number;
  name?: string;
  cover_url?: string;
  artist?: string;
  artists?: Artist[];
  publish_time?: number;
  size?: number;
  company?: string;
  description?: string;
  sub_type?: string;
  tracks?: Track[];
  songs?: Track[];
  album?: {
    id?: number;
    name?: string;
    cover_url?: string;
    artist?: string;
    artists?: Artist[];
    publish_time?: number;
    size?: number;
    company?: string;
    description?: string;
    sub_type?: string;
  };
}

function collectLocalTrackPool(): Track[] {
  const lib = useLibraryStore.getState();
  const player = usePlayerStore.getState();
  const hist = useHistoryStore.getState();
  const map = new Map<number, Track>();
  const push = (list: readonly Track[]) => {
    for (const t of list) {
      if (t && t.id > 0 && !map.has(t.id)) {
        map.set(t.id, t);
      }
    }
  };
  if (player.currentTrack.id > 0) push([player.currentTrack]);
  push(player.queue);
  push(lib.playlistTracks);
  push(lib.likedTracks);
  push(lib.dailyTracks);
  push(hist.cloudEntries.map((e) => e.track));
  push(hist.localEntries.map((e) => e.track));
  return Array.from(map.values());
}

function normalizeAlbumResponse(
  raw: RawAlbumPayload | null | undefined,
  fallbackId: number,
  seedName?: string
): AlbumDetail | null {
  if (!raw || typeof raw !== "object") return null;
  const meta = raw.album ?? raw;
  const rawTracks = Array.isArray(raw.tracks)
    ? raw.tracks
    : Array.isArray(raw.songs)
      ? raw.songs
      : [];
  const name = String(meta.name ?? seedName ?? "").trim();
  if (!name && rawTracks.length === 0) return null;
  const firstTrack = rawTracks[0];
  const artists =
    Array.isArray(meta.artists) && meta.artists.length > 0
      ? meta.artists
      : firstTrack?.artists;
  const artist =
    String(meta.artist ?? "").trim() ||
    artists?.map((a) => a.name).join(" / ") ||
    firstTrack?.artist ||
    "未知歌手";
  return {
    id: Number(meta.id) || fallbackId,
    name: name || `专辑 #${fallbackId}`,
    cover_url: meta.cover_url || firstTrack?.cover_url || "/assets/default_cover.webp",
    artist,
    artists,
    publish_time: Number(meta.publish_time) || 0,
    size: Number(meta.size) || rawTracks.length,
    company: String(meta.company ?? "").trim(),
    description: String(meta.description ?? "").trim(),
    sub_type: meta.sub_type ? String(meta.sub_type).trim() : undefined,
    tracks: rawTracks,
  };
}

function formatPublishDate(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function Album({ id, seedName }: AlbumProps) {
  const goBack = useUiStore((s) => s.goBack);
  const historyIndex = useUiStore((s) => s.historyIndex);
  const navigate = useUiStore((s) => s.navigate);

  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const playing = usePlayerStore((s) => s.playing);
  const playQueue = usePlayerStore((s) => s.playQueue);
  const likedIds = useLibraryStore((s) => s.likedIds);
  const toggleLike = useLibraryStore((s) => s.toggleLike);
  const downloadTasks = useDownloadsStore((s) => s.tasks);
  const enqueue = useDownloadsStore((s) => s.enqueue);

  const [detail, setDetail] = useState<AlbumDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [fallbackMode, setFallbackMode] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [descExpanded, setDescExpanded] = useState(false);
  const [selectedTrackId, setSelectedTrackId] = useState<number | null>(null);
  const reqIdRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqIdRef.current;
    setLoading(true);
    setNotice(null);
    setFallbackMode(false);
    setDescExpanded(false);

    if (isTauri() && id > 0) {
      try {
        const raw = await invoke<RawAlbumPayload>("get_album_detail", { albumId: id });
        if (seq !== reqIdRef.current) return;
        const normalized = normalizeAlbumResponse(raw, id, seedName);
        if (normalized) {
          setDetail(normalized);
          setLoading(false);
          return;
        }
      } catch {
        // Backend endpoint may still be loading or unavailable; fall back cleanly below.
      }
      if (seq !== reqIdRef.current) return;
    }

    const localFallback = demoAlbumDetail(id, seedName, collectLocalTrackPool());
    if (seq !== reqIdRef.current) return;
    setDetail(localFallback);
    if (isTauri()) {
      setFallbackMode(true);
      if (localFallback.tracks.length === 0) {
        setNotice("暂未获取到完整专辑曲目，已保留本地回退视图");
      }
    }
    setLoading(false);
  }, [id, seedName]);

  useEffect(() => {
    void load();
  }, [load]);

  const tracks = useMemo(() => {
    const list = detail?.tracks ?? [];
    if (likedIds.size === 0) return list;
    return list.map((t) => (likedIds.has(t.id) ? { ...t, liked: true } : t));
  }, [detail?.tracks, likedIds]);

  const downloadStatusMap = useMemo(
    () => buildDownloadStatusMap(downloadTasks),
    [downloadTasks]
  );
  const downloadableTracks = useMemo(
    () => filterDownloadableTracks(tracks, downloadTasks),
    [tracks, downloadTasks]
  );

  const displayName = detail?.name || seedName || (id > 0 ? `专辑 #${id}` : "专辑详情");
  const coverUrl = detail?.cover_url || "/assets/default_cover.webp";
  const publishText = detail ? formatPublishDate(detail.publish_time) : "";
  const description = detail?.description?.trim() ?? "";
  const hasLongDesc = description.length > 96;

  const handleBack = () => {
    if (historyIndex > 0) goBack();
    else navigate("daily");
  };

  const handlePlayAll = () => {
    if (tracks.length > 0) void playQueue(tracks, 0, "normal");
  };

  return (
    <div className={styles.wrap}>
      <div className={styles.topRow}>
        <button type="button" className={styles.backBtn} onClick={handleBack} title="返回上一页">
          ← 返回
        </button>
        <span className={styles.crumb} title={displayName}>
          专辑详情 · {displayName}
        </span>
        <span className={styles.topBadge}>
          {!isTauri()
            ? "演示曲库"
            : fallbackMode
              ? "本地曲库匹配"
              : "云端专辑"}
        </span>
      </div>

      <section className={styles.hero}>
        <div className={styles.coverFrame}>
          <img className={styles.cover} src={coverUrl} alt={displayName} />
        </div>
        <div className={styles.heroBody}>
          <div className={styles.eyebrow}>
            ALBUM · {detail?.sub_type || "专辑"}
          </div>
          <h1 className={styles.name} title={displayName}>
            {displayName}
          </h1>
          <div className={styles.artistRow}>
            <span className={styles.artistPrefix}>歌手</span>
            <ArtistLinks
              artist={detail?.artist}
              artists={detail?.artists}
              className={styles.artistLinks}
              emptyText="未知歌手"
            />
          </div>
          <div className={styles.stats}>
            <span>{Math.max(detail?.size ?? 0, tracks.length)} 首曲目</span>
            {publishText ? <span>发行 · {publishText}</span> : null}
            {detail?.company ? <span>{detail.company}</span> : null}
          </div>
          {description ? (
            <div className={styles.descWrap}>
              <p className={styles.desc} data-expanded={descExpanded ? "true" : "false"}>
                {description}
              </p>
              {hasLongDesc ? (
                <button
                  type="button"
                  className={styles.descToggle}
                  onClick={() => setDescExpanded((v) => !v)}
                >
                  {descExpanded ? "收起简介" : "展开简介"}
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
        <div className={styles.heroActions}>
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={tracks.length === 0}
            onClick={handlePlayAll}
          >
            ▶ 播放全部
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={downloadableTracks.length === 0}
            title="将本专辑未缓存曲目批量加入离线下载队列"
            onClick={() => void enqueue(downloadableTracks)}
          >
            {downloadableTracks.length > 0
              ? `↓ 下载全部 (${downloadableTracks.length})`
              : "已全部缓存"}
          </button>
        </div>
      </section>

      <section className={styles.panel} aria-live="polite">
        {loading ? (
          <div className={styles.empty}>正在载入专辑曲目…</div>
        ) : tracks.length === 0 ? (
          <div className={styles.empty}>
            <span>当前未检索到该专辑的曲目列表。</span>
            {isTauri() ? (
              <button
                type="button"
                className={styles.retryBtn}
                onClick={() => void load()}
              >
                重新加载
              </button>
            ) : null}
          </div>
        ) : (
          <>
            <div className={styles.listHead}>
              <span>#</span>
              <span>曲目 / 歌手</span>
              <span className={styles.right}>音质</span>
              <span className={styles.right}>时长</span>
              <span />
              <span />
            </div>
            <div className={styles.list}>
              {tracks.map((track, index) => {
                const active = track.id === currentTrackId;
                const selected = track.id === selectedTrackId;
                const gold = isLosslessGrade(track.quality_label);
                const dlState = getTrackDownloadStatus(track.id, downloadStatusMap);
                return (
                  <div
                    key={`${track.id}-${index}`}
                    className={styles.row}
                    data-active={active ? "true" : "false"}
                    data-selected={selected ? "true" : "false"}
                    tabIndex={0}
                    onClick={() => setSelectedTrackId(track.id)}
                    onDoubleClick={() => void playQueue(tracks, index, "normal")}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void playQueue(tracks, index, "normal");
                      }
                    }}
                  >
                    <span className={styles.idx}>
                      <span className={styles.idxNum}>
                        {active && playing ? (
                          <span className={styles.eq} aria-hidden="true">
                            <i />
                            <i />
                            <i />
                          </span>
                        ) : (
                          String(index + 1).padStart(2, "0")
                        )}
                      </span>
                      <button
                        type="button"
                        className={styles.rowPlayBtn}
                        aria-label={`播放 ${track.title}`}
                        title="播放"
                        onClick={(event) => {
                          event.stopPropagation();
                          void playQueue(tracks, index, "normal");
                        }}
                      >
                        ▶
                      </button>
                    </span>
                    <span className={styles.rowMain}>
                      <span className={styles.rowTitle} title={track.title}>
                        {track.title}
                      </span>
                      <span className={styles.rowSub} title={track.artist}>
                        <ArtistLinks track={track} />
                      </span>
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
                    >
                      {dlState === "done" ? "✓" : dlState === "active" ? "…" : "↓"}
                    </button>
                    <button
                      type="button"
                      className={styles.heartBtn}
                      data-liked={track.liked ? "true" : "false"}
                      aria-label={track.liked ? "取消喜欢" : "喜欢"}
                      aria-pressed={track.liked}
                      onClick={(event) => {
                        event.stopPropagation();
                        void toggleLike(track.id);
                      }}
                    >
                      {track.liked ? "♥" : "♡"}
                    </button>
                  </div>
                );
              })}
            </div>
          </>
        )}
      </section>

      {notice ? (
        <div className={styles.notice}>
          <span>{notice}</span>
          {isTauri() ? (
            <button type="button" className={styles.noticeLink} onClick={() => void load()}>
              重试
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
