import type { Artist, LyricData, LyricLine, LyricWord, PlaylistSummary, Track } from "./models";

const DEFAULT_COVER = "/assets/default_cover.webp";
export const COVER_GARDEN = "/assets/cover_garden.webp";
export const COVER_DEEP_NIGHT = "/assets/cover_deep_night.webp";
export const COVER_BREEZE = "/assets/cover_breeze.webp";

/** Album → cover art mapping (4 curated Fontaine water-light covers). */
const ALBUM_COVER: Record<string, string> = {
  "Fontaine OST": DEFAULT_COVER,
  "Furina Suite": DEFAULT_COVER,
  Fontaine: COVER_GARDEN,
  "Fontaine · Aquabus": COVER_GARDEN,
  Thalassa: COVER_DEEP_NIGHT,
  "Clair de Lune": COVER_BREEZE,
};

export function demoCoverForAlbum(album: string): string {
  return ALBUM_COVER[album] ?? DEFAULT_COVER;
}

/** Split a display artist string ("HOYO-MiX / Cécilia Cara") into artist refs. */
export function demoArtistsFromString(artist: string): Artist[] {
  return artist
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((name) => ({
      id: demoArtistIdByName(name),
      name,
    }));
}

/** Stable synthetic artist id shared with the M2 demo catalog. */
export const DEMO_ARTIST_IDS: Record<string, number> = {
  "HOYO-MiX": 1001,
  "Cécilia Cara": 1002,
  宴宁: 1003,
  钱润玉: 1004,
  晨露工坊音乐社: 1005,
  枫丹歌剧院合唱团: 1006,
};

export function demoArtistIdByName(name: string): number {
  const known = DEMO_ARTIST_IDS[name];
  if (known) return known;
  let hash = 7;
  for (let i = 0; i < name.length; i += 1) hash = (hash * 31 + name.charCodeAt(i)) % 900000;
  return 500000 + hash;
}

function word(start: number, dur: number, text: string): LyricWord {
  return { start_ms: start, end_ms: start + dur, text };
}

function line(start: number, dur: number, words: LyricWord[], translation: string): LyricLine {
  const text = words
    .map((w) => w.text)
    .join("")
    .trimEnd();
  return {
    start_ms: start,
    end_ms: start + dur,
    text,
    words,
    translation,
  };
}

/** Word-level YRC demo lyrics (La Vaguelette excerpt). */
export const DEMO_YRC_LYRIC: LyricData = {
  source: "yrc",
  has_translation: true,
  lines: [
    line(
      800,
      4000,
      [
        word(800, 260, "Si "),
        word(1060, 280, "je "),
        word(1340, 360, "suis "),
        word(1700, 320, "un "),
        word(2020, 720, "souffle "),
        word(2740, 1400, "d'eau"),
      ],
      "若我化作一缕清澈水息"
    ),
    line(
      5400,
      4400,
      [
        word(5400, 300, "Ah, "),
        word(5700, 300, "si "),
        word(6000, 320, "je "),
        word(6320, 680, "pouvais "),
        word(7000, 760, "vivre "),
        word(7760, 560, "dans "),
        word(8320, 1200, "l'eau"),
      ],
      "啊，若我能自由栖于蔚蓝水中"
    ),
    line(
      10600,
      4200,
      [
        word(10600, 420, "Le "),
        word(11020, 760, "monde "),
        word(11780, 880, "serait-il "),
        word(12660, 500, "plus "),
        word(13160, 900, "beau "),
        word(14060, 420, "?"),
      ],
      "这世界是否会更温柔明朗？"
    ),
    line(
      15600,
      4400,
      [
        word(15600, 560, "Nous "),
        word(16160, 1160, "pardonneras-tu, "),
        word(17320, 340, "ô "),
        word(17660, 620, "chère "),
        word(18280, 1100, "eau "),
        word(19380, 420, "?"),
      ],
      "亲爱的水啊，你可愿宽恕我们？"
    ),
    line(
      20800,
      4400,
      [
        word(20800, 520, "Laisse "),
        word(21320, 300, "la "),
        word(21620, 1380, "vaguelette "),
        word(23000, 980, "emporter "),
        word(23980, 300, "la "),
        word(24280, 760, "peine"),
      ],
      "让轻柔的涟漪带走所有喧嚣"
    ),
  ],
};

/** Line-level LRC fallback demo (same timings, no word data). */
export const DEMO_LRC_LYRIC: LyricData = {
  source: "lrc",
  has_translation: true,
  lines: DEMO_YRC_LYRIC.lines.map((l) => ({
    ...l,
    words: [],
  })),
};

export function lyricForDemoTrack(trackId: number): LyricData {
  return trackId % 4 === 0 ? DEMO_LRC_LYRIC : DEMO_YRC_LYRIC;
}

const HANDCRAFTED_TRACKS: Array<Omit<Track, "cover_url">> = [
  {
    id: 1,
    title: "La Vaguelette（轻涟）",
    artist: "HOYO-MiX / Cécilia Cara",
    album: "Fontaine OST",
    duration_ms: 222000,
    quality_label: "Hi-Res",
    liked: true,
  },
  {
    id: 2,
    title: "Rondeau des fleurs et des rapières",
    artist: "HOYO-MiX",
    album: "Fontaine",
    duration_ms: 178000,
    quality_label: "无损 FLAC",
    liked: true,
  },
  {
    id: 3,
    title: "Le spectacle doit continuer",
    artist: "HOYO-MiX / Cécilia Cara",
    album: "Furina Suite",
    duration_ms: 255000,
    quality_label: "超清母带",
    liked: true,
  },
  {
    id: 4,
    title: "Valse des étoiles sous-marines",
    artist: "HOYO-MiX",
    album: "Thalassa",
    duration_ms: 199000,
    quality_label: "无损 FLAC",
    liked: false,
  },
];

const EXTRA_SEEDS: Array<[string, string, string, number, string]> = [
  ["Lumière sur les eaux", "Fontaine · Aquabus", "HOYO-MiX", 204000, "Hi-Res"],
  ["Les fontaines de la Cour", "Fontaine · Aquabus", "HOYO-MiX / 宴宁", 186000, "无损 FLAC"],
  ["Théâtre de l'Opéra Épiclèse", "Furina Suite", "HOYO-MiX", 241000, "超清母带"],
  ["Marée haute à la Cour de Fontaine", "Thalassa", "HOYO-MiX", 215000, "Hi-Res"],
  ["Hymne à la Justesse", "Fontaine", "HOYO-MiX / 钱润玉", 192000, "极高"],
  ["Les bulles du matin clair", "Clair de Lune", "晨露工坊音乐社", 167000, "标准"],
  ["Reflet du ciel bleu", "Clair de Lune", "晨露工坊音乐社", 173000, "极高"],
  ["Berceuse des profondeurs", "Thalassa", "HOYO-MiX", 228000, "无损 FLAC"],
  ["Menuet des gouttes d'or", "Furina Suite", "HOYO-MiX / Cécilia Cara", 209000, "Hi-Res"],
  ["Le palais sous les vagues", "Fontaine OST", "HOYO-MiX", 236000, "超清母带"],
  ["Douce écume du soir", "Clair de Lune", "晨露工坊音乐社", 161000, "标准"],
  ["Aria pour une archonte", "Furina Suite", "HOYO-MiX / Cécilia Cara", 248000, "Hi-Res"],
  ["Le marchand de souvenirs", "Fontaine", "HOYO-MiX", 188000, "极高"],
  ["Danse des alizés", "Thalassa", "HOYO-MiX", 197000, "无损 FLAC"],
  ["Ombres bleues sur le quai", "Fontaine · Aquabus", "HOYO-MiX", 181000, "极高"],
  ["La couronne de perles", "Furina Suite", "HOYO-MiX", 231000, "超清母带"],
  ["Petite sirène du crépuscule", "Clair de Lune", "晨露工坊音乐社", 175000, "标准"],
  ["Crépuscule sur le lac", "Thalassa", "HOYO-MiX / 宴宁", 213000, "Hi-Res"],
  ["Le serment des sept eaux", "Fontaine OST", "HOYO-MiX", 244000, "超清母带"],
  ["Vent léger de la berge", "Clair de Lune", "晨露工坊音乐社", 159000, "标准"],
  ["Rêverie d'une goutte d'eau", "Thalassa", "HOYO-MiX", 224000, "无损 FLAC"],
  ["Les lumières de la ville basse", "Fontaine · Aquabus", "HOYO-MiX", 190000, "极高"],
  ["Chanson pour la pluie fine", "Clair de Lune", "晨露工坊音乐社", 172000, "极高"],
  ["Écho du grand théâtre", "Furina Suite", "HOYO-MiX / Cécilia Cara", 252000, "Hi-Res"],
  ["Source claire, cœur léger", "Fontaine", "HOYO-MiX / 钱润玉", 183000, "无损 FLAC"],
  ["Nocturne des vagues argentées", "Thalassa", "HOYO-MiX", 239000, "超清母带"],
  ["Le petit bateau de papier", "Clair de Lune", "晨露工坊音乐社", 164000, "标准"],
  ["Palais d'eau et de lumière", "Fontaine OST", "HOYO-MiX", 218000, "Hi-Res"],
  ["Mélodie des coquillages", "Thalassa", "HOYO-MiX / 宴宁", 206000, "无损 FLAC"],
  ["Soleil d'hiver à Fontaine", "Fontaine · Aquabus", "HOYO-MiX", 194000, "极高"],
  ["La valse des masques", "Furina Suite", "HOYO-MiX", 227000, "超清母带"],
  ["Brise du matin bleu", "Clair de Lune", "晨露工坊音乐社", 158000, "标准"],
  ["Fontaine endormie", "Fontaine OST", "HOYO-MiX", 233000, "无损 FLAC"],
  ["Le chant de la pluie d'été", "Thalassa", "HOYO-MiX / Cécilia Cara", 211000, "Hi-Res"],
  ["Perles de lumière", "Fontaine · Aquabus", "HOYO-MiX", 176000, "极高"],
  ["Adieu, douce vaguelette", "Furina Suite", "HOYO-MiX / Cécilia Cara", 246000, "超清母带"],
];

export const DEMO_TRACKS: Track[] = [
  ...HANDCRAFTED_TRACKS.map((t) => ({
    ...t,
    cover_url: demoCoverForAlbum(t.album),
    artists: demoArtistsFromString(t.artist),
  })),
  ...EXTRA_SEEDS.map(([title, album, artist, duration, quality], idx) => ({
    id: idx + 5,
    title,
    artist,
    artists: demoArtistsFromString(artist),
    album,
    album_id: 7000 + (Object.keys(ALBUM_COVER).indexOf(album) + 1),
    cover_url: demoCoverForAlbum(album),
    duration_ms: duration,
    quality_label: quality,
    liked: idx % 5 === 0 || idx % 7 === 0,
  })),
];

export const DEMO_LIKED_TRACKS: Track[] = DEMO_TRACKS.filter((t) => t.liked);

export const DEMO_PLAYLISTS: PlaylistSummary[] = [
  {
    id: 9001,
    name: "我喜欢的音乐",
    cover_url: DEFAULT_COVER,
    track_count: DEMO_LIKED_TRACKS.length,
    creator: "芙宁娜",
    description: "收藏在浅澜深处的旋律 · 演示曲库",
    subscribed: false,
  },
  {
    id: 9002,
    name: "枫丹庭院的午后",
    cover_url: COVER_GARDEN,
    track_count: 16,
    creator: "芙宁娜",
    description: "阳光穿过喷泉的水雾，在走廊上留下细碎光斑。",
    subscribed: false,
  },
  {
    id: 9003,
    name: "深海星光夜曲",
    cover_url: COVER_DEEP_NIGHT,
    track_count: 18,
    creator: "FurinaNCM 编辑部",
    description: "潜入星夜深海，只听见水波与歌声缓缓流淌。",
    subscribed: true,
  },
  {
    id: 9004,
    name: "水线之上的微风",
    cover_url: COVER_BREEZE,
    track_count: 16,
    creator: "FurinaNCM 编辑部",
    description: "在 20% 水线之上吹风，清透的晴空与浪花。",
    subscribed: true,
  },
];

export function demoPlaylistTracks(id: number): Track[] {
  switch (id) {
    case 9001:
      return DEMO_LIKED_TRACKS;
    case 9002:
      return DEMO_TRACKS.slice(0, 16);
    case 9003:
      return DEMO_TRACKS.slice(16, 34);
    case 9004:
      return DEMO_TRACKS.slice(24, 40);
    default:
      return DEMO_TRACKS;
  }
}

export const DEMO_DAILY_TRACKS: Track[] = DEMO_TRACKS.slice(0, 12);
export const DEFAULT_COVER_URL = DEFAULT_COVER;