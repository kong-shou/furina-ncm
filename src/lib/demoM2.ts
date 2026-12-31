import {
  COVER_BREEZE,
  COVER_DEEP_NIGHT,
  COVER_GARDEN,
  DEMO_PLAYLISTS,
  DEMO_TRACKS,
} from "./demo";
import type {
  AlbumDetail,
  AlbumPage,
  AlbumSummary,
  ArtistDetail,
  ArtistSongsPage,
  ArtistSummary,
  DownloadTask,
  FollowedUser,
  SearchKind,
  SearchResult,
  SuggestItem,
  Track,
} from "./models";
import { matchesAnyNormalizedField, matchesNormalizedQuery } from "./searchNormalize";

const COVER_DEFAULT = "/assets/default_cover.webp";

/** Album ids follow the order used by demo.ts (`7000 + index + 1`). */
export const DEMO_ALBUMS: AlbumSummary[] = [
  {
    id: 7001,
    name: "Fontaine OST",
    cover_url: COVER_DEFAULT,
    publish_time: 1694880000000,
    size: 24,
    company: "HOYO-MiX",
  },
  {
    id: 7002,
    name: "Furina Suite",
    cover_url: COVER_DEFAULT,
    publish_time: 1708992000000,
    size: 18,
    company: "HOYO-MiX",
  },
  {
    id: 7003,
    name: "Fontaine",
    cover_url: COVER_GARDEN,
    publish_time: 1701388800000,
    size: 16,
    company: "HOYO-MiX",
  },
  {
    id: 7004,
    name: "Fontaine · Aquabus",
    cover_url: COVER_GARDEN,
    publish_time: 1711929600000,
    size: 14,
    company: "HOYO-MiX",
  },
  {
    id: 7005,
    name: "Thalassa",
    cover_url: COVER_DEEP_NIGHT,
    publish_time: 1719792000000,
    size: 20,
    company: "HOYO-MiX",
  },
  {
    id: 7006,
    name: "Clair de Lune",
    cover_url: COVER_BREEZE,
    publish_time: 1727740800000,
    size: 12,
    company: "晨露工坊音乐社",
  },
];

/** Chinese keyword hints so demo search behaves naturally for 枫丹 / 深海 / 微风 etc. */
export const DEMO_ALBUM_KEYWORDS: Record<string, string> = {
  "Fontaine OST": "枫丹 水光 主城 轻涟 芙宁娜 原声",
  "Furina Suite": "芙宁娜 组曲 剧场 舞台 谢幕",
  Fontaine: "枫丹 庭院 午后 水景 花园",
  "Fontaine · Aquabus": "枫丹 巡轨船 水道 晴空 欧式",
  Thalassa: "深海 星夜 海洋 夜曲 蔚蓝",
  "Clair de Lune": "晨露 微风 月光 水线 海风",
};

export const DEMO_ARTISTS: ArtistSummary[] = [
  {
    id: 1001,
    name: "HOYO-MiX",
    avatar_url: COVER_DEFAULT,
    album_size: 6,
    alias: "米哈游音乐 · 枫丹水光作曲组",
    followed: true,
  },
  {
    id: 1002,
    name: "Cécilia Cara",
    avatar_url: COVER_GARDEN,
    album_size: 2,
    alias: "塞西莉亚·卡拉 · 舞台女声",
    followed: true,
  },
  {
    id: 1003,
    name: "宴宁",
    avatar_url: COVER_BREEZE,
    album_size: 2,
    alias: "Yanning · 芙宁娜声优",
    followed: false,
  },
  {
    id: 1004,
    name: "钱润玉",
    avatar_url: COVER_DEEP_NIGHT,
    album_size: 1,
    alias: "Qian Runyu · 清澈女声",
    followed: false,
  },
  {
    id: 1005,
    name: "晨露工坊音乐社",
    avatar_url: COVER_BREEZE,
    album_size: 1,
    alias: "Chenlu Workshop · 轻音乐企划",
    followed: true,
  },
  {
    id: 1006,
    name: "枫丹歌剧院合唱团",
    avatar_url: COVER_GARDEN,
    album_size: 2,
    alias: "Opéra Épiclèse · 欧庇克莱歌剧院",
    followed: true,
  },
];

export const DEMO_ARTIST_BRIEFS: Record<number, string> = {
  1001: "汇聚枫丹廷水光与剧场旋律的作曲团队，以交响与舞台人声记录提瓦特的水与公义。",
  1002: "来自枫丹舞台的女声，以清透而有张力的声线演绎轻涟、谢幕与水下星光。",
  1003: "以柔和明亮的音色活跃于游戏与舞台，声音清浅如同水线之上的微风。",
  1004: "清澈而克制的叙事女声，擅长在喧闹之后留下安静的回声。",
  1005: "专注晨露、微风与月光的轻音乐企划，用钢琴与弦乐描绘浅澜晨景。",
  1006: "欧庇克莱歌剧院的常驻合唱团，以宏阔的合声托起剧场与审判的舞台。",
};

export const DEMO_FOLLOWED_USER_SEED: FollowedUser[] = [
  {
    user_id: 81001,
    nickname: "芙芙今天也在审判",
    avatar_url: COVER_DEFAULT,
    signature: "把每一天都过成舞台上的谢幕。",
  },
  {
    user_id: 81002,
    nickname: "欧庇克莱歌剧院",
    avatar_url: COVER_GARDEN,
    signature: "歌剧与正义，永不落幕。",
  },
  {
    user_id: 81003,
    nickname: "枫丹廷气象员",
    avatar_url: COVER_BREEZE,
    signature: "今日水线 20cm，宜上浮听风。",
  },
  {
    user_id: 81004,
    nickname: "露景泉的猫",
    avatar_url: COVER_DEEP_NIGHT,
    signature: "只在星夜深海出没的听众。",
  },
];

export const DEMO_SEARCH_HOT = [
  "枫丹",
  "La Vaguelette",
  "HOYO-MiX",
  "深海星光夜曲",
  "Thalassa",
  "水线之上的微风",
  "晨露工坊音乐社",
];

function trackMatchesKeyword(track: Track, q: string): boolean {
  if (!q) return false;
  return matchesAnyNormalizedField(
    [track.title, track.artist, track.album, DEMO_ALBUM_KEYWORDS[track.album] ?? ""],
    q
  );
}

function artistMatchesKeyword(artist: ArtistSummary, q: string): boolean {
  if (!q) return false;
  return matchesAnyNormalizedField([artist.name, artist.alias], q);
}

function albumMatchesKeyword(album: AlbumSummary, q: string): boolean {
  if (!q) return false;
  return matchesAnyNormalizedField(
    [album.name, DEMO_ALBUM_KEYWORDS[album.name] ?? "", album.company],
    q
  );
}

function playlistMatchesKeyword(pl: (typeof DEMO_PLAYLISTS)[number], q: string): boolean {
  if (!q) return false;
  return matchesAnyNormalizedField([pl.name, pl.creator, pl.description], q);
}

function followedFlags(artist: ArtistSummary, overrides?: Record<number, boolean>): ArtistSummary {
  const flag = overrides?.[artist.id];
  return flag === undefined ? artist : { ...artist, followed: flag };
}

export function demoArtistSummary(id: number, overrides?: Record<number, boolean>): ArtistSummary | null {
  const found = DEMO_ARTISTS.find((a) => a.id === id);
  return found ? followedFlags(found, overrides) : null;
}

export function demoArtistDetail(id: number, overrides?: Record<number, boolean>): ArtistDetail {
  const base = demoArtistSummary(id, overrides) ?? {
    id,
    name: "未知歌手",
    avatar_url: COVER_DEFAULT,
    album_size: 0,
    alias: "",
    followed: false,
  };
  const songs = demoArtistAllSongs(base.id);
  const albums = demoArtistAlbums(base.id).albums;
  return {
    id: base.id,
    name: base.name,
    avatar_url: base.avatar_url,
    cover_url: base.avatar_url,
    brief_desc: DEMO_ARTIST_BRIEFS[base.id] ?? "暂无简介，登录网易云音乐后可同步完整歌手资料。",
    alias: base.alias,
    album_size: albums.length,
    music_size: songs.length,
    mv_size: base.id === 1001 ? 12 : base.id === 1006 ? 3 : 1,
    followed: base.followed,
  };
}

/** All demo songs attributed to an artist (falls back to a curated slice for chorus-only artists). */
export function demoArtistAllSongs(id: number): Track[] {
  const direct = DEMO_TRACKS.filter((t) => (t.artists ?? []).some((a) => a.id === id));
  if (direct.length > 0) return direct;
  if (id === 1006) {
    return DEMO_TRACKS.filter(
      (t) => t.album === "Furina Suite" || t.album === "Fontaine OST"
    );
  }
  if (id === 1003) {
    return DEMO_TRACKS.filter((t) => t.artist.includes("宴宁"));
  }
  return [];
}

export function demoArtistTopSongs(id: number, limit = 50): Track[] {
  return demoArtistAllSongs(id).slice(0, Math.max(0, limit));
}

export function demoArtistSongs(id: number, limit = 50, offset = 0): ArtistSongsPage {
  const all = demoArtistAllSongs(id);
  const songs = all.slice(offset, offset + limit);
  return { songs, total: all.length, more: offset + songs.length < all.length };
}

export function demoArtistAlbums(id: number): AlbumPage {
  const songs = demoArtistAllSongs(id);
  const albumNames = new Set(songs.map((t) => t.album));
  let albums = DEMO_ALBUMS.filter((a) => albumNames.has(a.name));
  if (albums.length === 0) albums = DEMO_ALBUMS.slice(0, 2);
  return { albums, more: false, total: albums.length };
}

export function demoSearch(
  keyword: string,
  kind: SearchKind = "song",
  limit = 20,
  offset = 0
): SearchResult {
  const q = keyword.trim();
  const songs = q ? DEMO_TRACKS.filter((t) => trackMatchesKeyword(t, q)) : [];
  const artists = q ? DEMO_ARTISTS.filter((a) => artistMatchesKeyword(a, q)) : [];
  const albums = q ? DEMO_ALBUMS.filter((a) => albumMatchesKeyword(a, q)) : [];
  const playlists = q ? DEMO_PLAYLISTS.filter((p) => playlistMatchesKeyword(p, q)) : [];

  const end = offset + limit;
  const songSlice = kind === "song" ? songs.slice(offset, end) : [];
  const artistSlice = kind === "artist" ? artists.slice(offset, end) : [];
  const albumSlice = kind === "album" ? albums.slice(offset, end) : [];
  const playlistSlice = kind === "playlist" ? playlists.slice(offset, end) : [];

  return {
    keyword: keyword.trim(),
    kind,
    songs: songSlice,
    artists: artistSlice,
    albums: albumSlice,
    playlists: playlistSlice,
    song_count: songs.length,
    artist_count: artists.length,
    album_count: albums.length,
    playlist_count: playlists.length,
    has_more: end < songs.length && kind === "song"
      ? true
      : kind === "artist"
        ? end < artists.length
        : kind === "album"
          ? end < albums.length
          : kind === "playlist"
            ? end < playlists.length
            : false,
  };
}

export function demoCounts(keyword: string): {
  song: number;
  artist: number;
  album: number;
  playlist: number;
} {
  const full = demoSearch(keyword, "song", 1, 0);
  return {
    song: full.song_count,
    artist: full.artist_count,
    album: full.album_count,
    playlist: full.playlist_count,
  };
}

export function demoSuggest(keyword: string): SuggestItem[] {
  const q = keyword.trim();
  if (!q) return [];
  const items: SuggestItem[] = [];
  const seen = new Set<string>();
  const push = (kw: string, kind: SuggestItem["kind"]) => {
    const key = `${kind}:${kw.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push({ keyword: kw, kind });
  };

  for (const hot of DEMO_SEARCH_HOT) {
    if (matchesNormalizedQuery(hot, q)) push(hot, "keyword");
  }
  for (const pl of DEMO_PLAYLISTS) {
    if (matchesNormalizedQuery(pl.name, q)) push(pl.name, "keyword");
  }
  for (const artist of DEMO_ARTISTS) {
    if (artistMatchesKeyword(artist, q)) push(artist.name, "artist");
  }
  for (const track of DEMO_TRACKS) {
    if (matchesNormalizedQuery(track.title, q)) push(track.title, "song");
  }
  for (const album of DEMO_ALBUMS) {
    if (albumMatchesKeyword(album, q)) push(album.name, "keyword");
  }
  return items.slice(0, 8);
}

/**
 * Resolve demo / local fallback album detail by `albumId` or `seedName`.
 * Merges matching tracks from the caller's live local pool first, then falls back
 * to `DEMO_TRACKS` when running in preview or when matching demo albums.
 */
export function demoAlbumDetail(
  albumId: number,
  seedName = "",
  localTracks: readonly Track[] = []
): AlbumDetail {
  const cleanSeed = seedName.trim();
  const matchedDemoAlbum =
    DEMO_ALBUMS.find((a) => albumId > 0 && a.id === albumId) ??
    (cleanSeed
      ? DEMO_ALBUMS.find((a) => a.name.toLowerCase() === cleanSeed.toLowerCase())
      : undefined);

  const targetName = matchedDemoAlbum?.name ?? cleanSeed;
  const targetNameLower = targetName.toLowerCase();

  const matchesTrack = (t: Track) => {
    if (albumId > 0 && t.album_id === albumId) return true;
    if (targetNameLower && t.album.trim().toLowerCase() === targetNameLower) return true;
    return false;
  };

  const trackMap = new Map<number, Track>();
  const seenTitles = new Set<string>();
  const pushUnique = (t: Track) => {
    if (!matchesTrack(t) || trackMap.has(t.id)) return;
    const titleKey = t.title.trim().toLowerCase();
    if (titleKey && seenTitles.has(titleKey)) return;
    trackMap.set(t.id, t);
    if (titleKey) seenTitles.add(titleKey);
  };
  for (const t of localTracks) {
    pushUnique(t);
  }
  if (trackMap.size === 0 || matchedDemoAlbum) {
    for (const t of DEMO_TRACKS) {
      pushUnique(t);
    }
  }

  const tracks = Array.from(trackMap.values());
  const first = tracks[0];
  const artists = first?.artists && first.artists.length > 0 ? first.artists : undefined;
  const artist =
    first?.artist ??
    matchedDemoAlbum?.company ??
    "未知歌手";

  return {
    id: matchedDemoAlbum?.id ?? (albumId > 0 ? albumId : 0),
    name: targetName || first?.album || (albumId > 0 ? `专辑 #${albumId}` : "专辑详情"),
    cover_url: matchedDemoAlbum?.cover_url ?? first?.cover_url ?? COVER_DEFAULT,
    artist,
    artists,
    publish_time: matchedDemoAlbum?.publish_time ?? 0,
    size: matchedDemoAlbum ? Math.max(matchedDemoAlbum.size, tracks.length) : tracks.length,
    company: matchedDemoAlbum?.company ?? "",
    description: matchedDemoAlbum
      ? `${matchedDemoAlbum.name} · 枫丹水光精选专辑（收录 ${Math.max(matchedDemoAlbum.size, tracks.length)} 首曲目）。`
      : "",
    tracks,
  };
}

/** Estimated download size for a demo track at a given quality level. */
export function estimateTrackBytes(durationMs: number, quality: string): number {
  const kbpsByQuality: Record<string, number> = {
    standard: 128,
    exhigh: 320,
    lossless: 900,
    hires: 1700,
    jymaster: 2400,
  };
  const kbps = kbpsByQuality[quality] ?? 320;
  return Math.round((durationMs / 1000) * (kbps * 1000 / 8));
}

function makePath(title: string, quality: string): string {
  const safeTitle = title.replace(/[\\/:*?"<>|]/g, "_");
  const ext = quality === "standard" || quality === "exhigh" ? "mp3" : "flac";
  return `C:\\Users\\Furina\\Music\\FurinaNCM\\${safeTitle}.${ext}`;
}

function buildDemoDownload(
  track: Track,
  state: DownloadTask["state"],
  progress: number,
  extra?: Partial<DownloadTask>
): DownloadTask {
  const level =
    track.quality_label === "超清母带"
      ? "jymaster"
      : track.quality_label === "Hi-Res"
        ? "hires"
        : track.quality_label.startsWith("无损")
          ? "lossless"
          : track.quality_label === "极高"
            ? "exhigh"
            : "standard";
  const total = estimateTrackBytes(track.duration_ms, level);
  const done = state === "done";
  return {
    track_id: track.id,
    title: track.title,
    artist: track.artist,
    album: track.album,
    cover_url: track.cover_url ?? COVER_DEFAULT,
    quality: track.quality_label,
    state,
    progress: done ? 1 : progress,
    bytes: done ? total : Math.round(total * progress),
    total_bytes: total,
    path: done ? makePath(track.title, level === "standard" || level === "exhigh" ? "mp3" : "flac") : "",
    error: null,
    local_priority: done,
    updated_at: Date.now() - track.id * 60000,
    ...extra,
  };
}

/** Initial demo download queue + offline library shown before any real IPC data arrives. */
export function createDemoDownloads(now = Date.now()): DownloadTask[] {
  const t = (id: number) => DEMO_TRACKS.find((x) => x.id === id);
  const rows: DownloadTask[] = [];
  const doneIds = [2, 3, 5, 13];
  for (const id of doneIds) {
    const track = t(id);
    if (track) rows.push({ ...buildDemoDownload(track, "done", 1), updated_at: now - id * 120000 });
  }
  const running = t(4);
  if (running) {
    rows.push({
      ...buildDemoDownload(running, "running", 0.62),
      updated_at: now - 15000,
    });
  }
  const queued = t(8);
  if (queued) {
    rows.push({ ...buildDemoDownload(queued, "queued", 0), updated_at: now - 8000 });
  }
  const failed = t(22);
  if (failed) {
    rows.push({
      ...buildDemoDownload(failed, "failed", 0.24),
      error: "请求超时：下载流中断，可重试",
      updated_at: now - 300000,
    });
  }
  return rows;
}