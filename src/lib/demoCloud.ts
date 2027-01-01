import {
  COVER_BREEZE,
  COVER_DEEP_NIGHT,
  COVER_GARDEN,
  DEFAULT_COVER_URL,
  DEMO_TRACKS,
  demoCoverForAlbum,
} from "./demo";
import {
  formatBytes,
  type CloudMatchResult,
  type CloudPage,
  type CloudTrack,
  type CloudUploadState,
  type CloudUploadTask,
  type Track,
} from "./models";

// ---------------------------------------------------------------------------
// M3 demo cloud drive — mirrors the Rust api/cloud.rs contracts so the UI is
// fully interactive when logged out / running in a plain browser.
// ---------------------------------------------------------------------------

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** Total quota reported by demo /weapi/v1/user/cloud (60 GiB – matches NCM free tier). */
export const CLOUD_TOTAL_BYTES = 60 * GB;
/** Used bytes that belong to non-track files (covers, lyrics, temp) so the meter is realistic. */
export const CLOUD_USED_BASE_BYTES = 8 * GB + 420 * MB;
/** NOS chunk size used by both Rust (`nos_chunk_ranges`) and the demo uploader. */
export const CLOUD_NOS_CHUNK_SIZE = 4 * MB;
/** Demo heuristic: files ≤ 8 MiB hit MD5 instant upload; larger ones go through NOS chunks. */
export const DEMO_INSTANT_LIMIT_BYTES = 8 * MB;

const FONT_A = Date.UTC(2026, 11, 18, 9, 12);
const FONT_B = Date.UTC(2026, 11, 21, 20, 36);
const FONT_C = Date.UTC(2026, 11, 24, 16, 8);
const FONT_D = Date.UTC(2026, 11, 26, 23, 2);

function cloudTrack(partial: Partial<CloudTrack> & Pick<CloudTrack, "song_id" | "title" | "file_name" | "file_size">): CloudTrack {
  const fileType = partial.file_type ?? "flac";
  const bitrate = partial.bitrate ?? 999000;
  return {
    album_id: 0,
    artist: "",
    album: "",
    cover_url: DEFAULT_COVER_URL,
    duration_ms: 200000,
    matched_song_id: 0,
    added_at: FONT_A,
    uploaded: true,
    simple_song_id: partial.matched_song_id ?? 0,
    ...partial,
    file_type: fileType,
    bitrate,
    quality_label: partial.quality_label ?? cloudQualityLabel(bitrate, fileType),
  };
}

/** Mirror of `api/cloud.rs` `quality_label` derivation (ordered by strength). */
export function cloudQualityLabel(bitrate: number, fileType: string): string {
  if (bitrate >= 1_999_000) return "超清母带";
  if (bitrate >= 999_000) return "Hi-Res";
  const type = fileType.toLowerCase();
  if (type === "flac" || type === "ape" || type === "wav" || type === "alac" || type === "aiff") return "无损 FLAC";
  if (bitrate >= 320_000) return "极高";
  if (bitrate >= 192_000) return "较高";
  return "标准";
}

export function isLosslessCloudLabel(label: string): boolean {
  return label.includes("无损") || label.includes("Hi-Res") || label.includes("母带");
}

export const DEMO_CLOUD_TRACKS: CloudTrack[] = [
  cloudTrack({
    song_id: 1900001,
    title: "La Vaguelette（轻涟）",
    artist: "HOYO-MiX / Cécilia Cara",
    album: "Fontaine OST",
    cover_url: DEFAULT_COVER_URL,
    duration_ms: 222000,
    file_name: "La_Vaguelette_Cloud_Master.flac",
    file_size: 34.6 * MB,
    bitrate: 999000,
    matched_song_id: 1,
    added_at: FONT_D,
  }),
  cloudTrack({
    song_id: 1900002,
    title: "Rondeau des fleurs et des rapières（花与剑的轮舞）",
    artist: "HOYO-MiX",
    album: "Fontaine",
    cover_url: COVER_GARDEN,
    duration_ms: 204000,
    file_name: "Rondeau_des_fleurs.flac",
    file_size: 41.2 * MB,
    bitrate: 740000,
    matched_song_id: 2,
    added_at: FONT_D - 3 * 3600_000,
  }),
  cloudTrack({
    song_id: 1900003,
    title: "Le spectacle doit continuer（演出仍将继续）",
    artist: "HOYO-MiX / 芙宁娜",
    album: "Furina Suite",
    cover_url: DEFAULT_COVER_URL,
    duration_ms: 255000,
    file_name: "Le_spectacle_doit_continuer.wav",
    file_size: 52.8 * MB,
    bitrate: 2116800,
    file_type: "wav",
    matched_song_id: 3,
    added_at: FONT_C,
  }),
  cloudTrack({
    song_id: 1900004,
    title: "夜色如歌（2026 现场录音）",
    artist: "芙宁娜翻唱团",
    album: "Live @ 枫丹歌剧院",
    cover_url: COVER_DEEP_NIGHT,
    duration_ms: 248000,
    file_name: "live_2026_night_recording.mp3",
    file_size: 9.8 * MB,
    bitrate: 320000,
    file_type: "mp3",
    added_at: FONT_C - 5 * 3600_000,
  }),
  cloudTrack({
    song_id: 1900005,
    title: "Valse des étoiles sous-marines",
    artist: "HOYO-MiX",
    album: "Thalassa",
    cover_url: COVER_DEEP_NIGHT,
    duration_ms: 199000,
    file_name: "Valse_des_etoiles.flac",
    file_size: 28.4 * MB,
    bitrate: 999000,
    matched_song_id: 4,
    added_at: FONT_B,
  }),
  cloudTrack({
    song_id: 1900006,
    title: "深海回响（Demo）",
    artist: "FurinaNCM",
    album: "未匹配录音",
    cover_url: COVER_DEEP_NIGHT,
    duration_ms: 172000,
    file_name: "deep_echo_demo.flac",
    file_size: 18.7 * MB,
    bitrate: 740000,
    file_type: "flac",
    added_at: FONT_B - 4 * 3600_000,
  }),
  cloudTrack({
    song_id: 1900007,
    title: "Lumière sur les eaux",
    artist: "HOYO-MiX",
    album: "Fontaine",
    cover_url: COVER_GARDEN,
    duration_ms: 204000,
    file_name: "Lumiere_sur_les_eaux.flac",
    file_size: 30.1 * MB,
    bitrate: 999000,
    matched_song_id: 5,
    added_at: FONT_A,
  }),
  cloudTrack({
    song_id: 1900008,
    title: "Goutte d'eau（水滴）",
    artist: "HOYO-MiX",
    album: "Clair de Lune",
    cover_url: COVER_BREEZE,
    duration_ms: 214000,
    file_name: "Goutte_d_eau.mp3",
    file_size: 8.6 * MB,
    bitrate: 320000,
    file_type: "mp3",
    added_at: FONT_A - 6 * 3600_000,
  }),
];

export function demoCloudUsedBytes(tracks: CloudTrack[]): number {
  return CLOUD_USED_BASE_BYTES + tracks.reduce((sum, t) => sum + Math.max(0, t.file_size), 0);
}

export function createDemoCloudPage(tracks: CloudTrack[] = DEMO_CLOUD_TRACKS): CloudPage {
  const list = tracks.map((t) => ({ ...t }));
  return {
    tracks: list,
    count: list.length,
    used_bytes: demoCloudUsedBytes(list),
    total_bytes: CLOUD_TOTAL_BYTES,
    has_more: false,
    limit: 30,
    offset: 0,
  };
}

export function cloudTrackToTrack(track: CloudTrack): Track {
  return {
    id: track.matched_song_id > 0 ? track.matched_song_id : track.song_id,
    title: track.title,
    artist: track.artist || "未知歌手",
    album: track.album || "音乐云盘",
    album_id: track.album_id > 0 ? track.album_id : undefined,
    cover_url: track.cover_url || DEFAULT_COVER_URL,
    duration_ms: track.duration_ms,
    quality_label: track.quality_label,
    liked: false,
  };
}

// ---------------------------------------------------------------------------
// Cloud library match (mirrors /weapi/cloud/match + song_detail completion)
// ---------------------------------------------------------------------------

export function demoMatchCandidates(query: string): Track[] {
  const q = query.trim().toLowerCase().replace(/^#/, "");
  if (!q) return DEMO_TRACKS.slice(0, 6);
  const numeric = /^\d+$/.test(q) ? Number(q) : NaN;
  const hits = DEMO_TRACKS.filter(
    (t) =>
      t.id === numeric ||
      t.title.toLowerCase().includes(q) ||
      t.artist.toLowerCase().includes(q) ||
      t.album.toLowerCase().includes(q)
  );
  // A numeric ID with no exact hit keeps the default candidate list visible so the
  // user can still pick an official track after a typo.
  if (hits.length === 0 && Number.isFinite(numeric)) return DEMO_TRACKS.slice(0, 6);
  return hits.slice(0, 6);
}

export function demoCloudMatch(track: CloudTrack, targetSongId: number): CloudMatchResult {
  if (!Number.isInteger(targetSongId) || targetSongId <= 0) {
    return {
      cloud_song_id: track.song_id,
      matched_song_id: 0,
      matched: false,
      message: "请输入有效的官方曲目 ID（正整数）",
      track: null,
    };
  }
  const target = DEMO_TRACKS.find((t) => t.id === targetSongId);
  if (!target) {
    return {
      cloud_song_id: track.song_id,
      matched_song_id: 0,
      matched: false,
      message: `未找到官方曲目 #${targetSongId}，请检查 ID 或从候选中选择`,
      track: null,
    };
  }
  return {
    cloud_song_id: track.song_id,
    matched_song_id: target.id,
    matched: true,
    message: `已匹配官方曲目 #${target.id}「${target.title}」，封面与歌词将随官方曲库同步`,
    track: target,
  };
}

export function applyCloudMatch(track: CloudTrack, result: CloudMatchResult): CloudTrack {
  if (!result.matched) return track;
  if (!result.track) {
    // 匹配事实已成立但官方详情补全失败：仍绑定 id，文件标签与已有官方标签保持原样。
    return {
      ...track,
      matched_song_id: result.matched_song_id,
      simple_song_id: result.matched_song_id,
      catalog_quality_label: track.catalog_quality_label,
    };
  }
  const official = result.track;
  return {
    ...track,
    matched_song_id: official.id,
    simple_song_id: official.id,
    title: official.title || track.title,
    artist: official.artist || track.artist,
    album: official.album || track.album,
    album_id: official.album_id ?? track.album_id,
    cover_url: official.cover_url || track.cover_url,
    duration_ms: official.duration_ms > 0 ? official.duration_ms : track.duration_ms,
    // 云盘文件原始音质标签永远保留；官方曲库标签单独存放。
    catalog_quality_label: official.quality_label || track.catalog_quality_label,
  };
}

// ---------------------------------------------------------------------------
// Cloud upload queue (mirrors api/cloud.rs CloudUploadCore state machine)
// ---------------------------------------------------------------------------

export const CLOUD_UPLOAD_STATE_LABEL: Record<CloudUploadState, string> = {
  queued: "排队中",
  hashing: "计算 MD5",
  checking: "秒传校验",
  uploading: "分片上传",
  publishing: "发布入库",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

const ACTIVE_CLOUD_STATES = new Set<CloudUploadState>([
  "queued",
  "hashing",
  "checking",
  "uploading",
  "publishing",
]);

export function isActiveCloudUpload(task: CloudUploadTask): boolean {
  return ACTIVE_CLOUD_STATES.has(task.state);
}

export function hasActiveCloudUploads(tasks: CloudUploadTask[]): boolean {
  return tasks.some(isActiveCloudUpload);
}

export function cloudUploadModeLabel(mode: string): string {
  if (mode === "instant") return "MD5 秒传";
  if (mode === "nos") return "NOS 分片";
  return "待校验";
}

export function demoTotalChunks(fileSize: number): number {
  if (fileSize <= 0) return 1;
  return Math.max(1, Math.ceil(fileSize / CLOUD_NOS_CHUNK_SIZE));
}

/** Demo heuristic standing in for /cloud/upload/check: small files hit instant upload. */
export function demoUploadModeFor(task: Pick<CloudUploadTask, "file_size">): "instant" | "nos" {
  return task.file_size > 0 && task.file_size <= DEMO_INSTANT_LIMIT_BYTES ? "instant" : "nos";
}

/** Deterministic 32-hex "MD5" so the demo UI can display a realistic digest. */
export function demoMd5For(task: Pick<CloudUploadTask, "id" | "file_name" | "file_size">): string {
  const seed = `${task.id}|${task.file_name}|${task.file_size}`;
  let h = 0x811c9dc5;
  let out = "";
  for (let round = 0; round < 32; round++) {
    for (let i = 0; i < seed.length; i++) {
      h = Math.imul(h ^ seed.charCodeAt(i), 0x01000193) >>> 0;
    }
    h = (h + Math.imul(round + 1, 0x9e3779b1)) >>> 0;
    out += "0123456789abcdef"[h & 0xf];
  }
  return out;
}

function makeTask(partial: Partial<CloudUploadTask> & Pick<CloudUploadTask, "id" | "title" | "file_name" | "file_size">): CloudUploadTask {
  const fileType = partial.file_type ?? partial.file_name.split(".").pop()?.toLowerCase() ?? "flac";
  const total = partial.total_bytes ?? partial.file_size;
  return {
    path: `C:\\Users\\Furina\\Music\\${partial.file_name}`,
    artist: "未知歌手",
    album: "",
    md5: "",
    bitrate: 999000,
    duration_ms: 210000,
    state: "queued",
    progress: 0,
    uploaded_bytes: 0,
    total_bytes: total,
    uploaded_chunks: 0,
    mode: "",
    song_id: 0,
    error: null,
    updated_at: FONT_D,
    ...partial,
    file_type: fileType,
    total_chunks: partial.total_chunks ?? demoTotalChunks(total),
  };
}

/** Initial demo queue: one in-flight NOS chunk upload, one queued, one failed, one instant-uploaded. */
export function createDemoCloudUploads(now = Date.now()): CloudUploadTask[] {
  const inFlightSize = Math.round(41.2 * MB);
  const inFlightProgress = 0.46;
  const failedSize = Math.round(19.4 * MB);
  return [
    makeTask({
      id: "demo-upload-1",
      title: "Théâtre de l'Opéra Épiclèse",
      artist: "HOYO-MiX",
      album: "Furina Suite",
      file_name: "Theatre_de_l_Opera_Epiclise.flac",
      file_size: inFlightSize,
      bitrate: 999000,
      duration_ms: 236000,
      state: "uploading",
      mode: "nos",
      progress: inFlightProgress,
      uploaded_bytes: Math.round(inFlightSize * inFlightProgress),
      uploaded_chunks: Math.ceil(inFlightProgress * demoTotalChunks(inFlightSize)),
      total_chunks: demoTotalChunks(inFlightSize),
      md5: demoMd5For({ id: "demo-upload-1", file_name: "Theatre_de_l_Opera_Epiclise.flac", file_size: inFlightSize }),
      updated_at: now - 1400,
    }),
    makeTask({
      id: "demo-upload-2",
      title: "Goutte d'eau（Hi-Res）",
      artist: "HOYO-MiX",
      album: "Clair de Lune",
      file_name: "Goutte_d_eau_HiRes.flac",
      file_size: Math.round(26.8 * MB),
      bitrate: 999000,
      duration_ms: 214000,
      state: "queued",
      md5: "",
      updated_at: now - 700,
    }),
    makeTask({
      id: "demo-upload-3",
      title: "Deep Night Echo",
      artist: "FurinaNCM",
      album: "深海回响",
      file_name: "Deep_Night_Echo.flac",
      file_size: failedSize,
      bitrate: 999000,
      duration_ms: 188000,
      state: "failed",
      mode: "nos",
      progress: 0.62,
      uploaded_bytes: Math.round(failedSize * 0.62),
      uploaded_chunks: 3,
      total_chunks: demoTotalChunks(failedSize),
      md5: demoMd5For({ id: "demo-upload-3", file_name: "Deep_Night_Echo.flac", file_size: failedSize }),
      error: "NOS 分片上传失败：HTTP 503（第 4/5 片），可重试",
      updated_at: now - 5200,
    }),
    makeTask({
      id: "demo-upload-4",
      title: "La Vaguelette（轻涟）",
      artist: "HOYO-MiX / Cécilia Cara",
      album: "Fontaine OST",
      file_name: "La_Vaguelette_Instant.flac",
      file_size: Math.round(6.2 * MB),
      bitrate: 999000,
      duration_ms: 222000,
      state: "done",
      mode: "instant",
      progress: 1,
      uploaded_bytes: Math.round(6.2 * MB),
      uploaded_chunks: 2,
      total_chunks: 2,
      song_id: 1900001,
      md5: demoMd5For({ id: "demo-upload-4", file_name: "La_Vaguelette_Instant.flac", file_size: Math.round(6.2 * MB) }),
      updated_at: now - 9100,
    }),
  ];
}

export interface DemoUploadAdvanceResult {
  tasks: CloudUploadTask[];
  /** Tasks that transitioned to `done` during this tick (caller appends them to the track list). */
  completed: CloudUploadTask[];
}

/**
 * Pure demo upload state machine tick:
 * queued → hashing → checking → (instant ? publishing : uploading → publishing) → done.
 * Only one task runs at a time (serial FIFO, newest enqueued at index 0 → pick from the tail).
 */
export function advanceDemoUploads(tasks: CloudUploadTask[], now = Date.now()): DemoUploadAdvanceResult {
  const busy = tasks.some(
    (t) => t.state === "hashing" || t.state === "checking" || t.state === "uploading" || t.state === "publishing"
  );
  let changed = false;
  const completed: CloudUploadTask[] = [];

  const next = tasks.map((t): CloudUploadTask => {
    switch (t.state) {
      case "hashing": {
        changed = true;
        const progress = Math.min(0.14, t.progress + 0.05);
        if (progress >= 0.14) {
          return { ...t, state: "checking", progress: 0.16, md5: t.md5 || demoMd5For(t), updated_at: now };
        }
        return { ...t, progress, updated_at: now };
      }
      case "checking": {
        changed = true;
        if (t.progress < 0.24) {
          return { ...t, progress: 0.24, updated_at: now };
        }
        const mode = demoUploadModeFor(t);
        if (mode === "instant") {
          return {
            ...t,
            mode,
            state: "publishing",
            progress: 0.74,
            uploaded_bytes: t.total_bytes,
            uploaded_chunks: t.total_chunks,
            updated_at: now,
          };
        }
        return {
          ...t,
          mode,
          state: "uploading",
          progress: 0.18,
          uploaded_bytes: Math.round(t.total_bytes * 0.18),
          uploaded_chunks: Math.max(1, Math.ceil(0.18 * t.total_chunks)),
          updated_at: now,
        };
      }
      case "uploading": {
        changed = true;
        const progress = Math.min(0.9, t.progress + 0.18);
        const uploadedChunks = Math.min(t.total_chunks, Math.max(1, Math.ceil(progress * t.total_chunks)));
        if (progress >= 0.9) {
          return {
            ...t,
            state: "publishing",
            progress: 0.92,
            uploaded_bytes: t.total_bytes,
            uploaded_chunks: t.total_chunks,
            updated_at: now,
          };
        }
        return {
          ...t,
          progress,
          uploaded_bytes: Math.round(t.total_bytes * progress),
          uploaded_chunks: uploadedChunks,
          updated_at: now,
        };
      }
      case "publishing": {
        changed = true;
        if (t.progress < 0.96) {
          return { ...t, progress: 0.96, updated_at: now };
        }
        const done: CloudUploadTask = {
          ...t,
          state: "done",
          progress: 1,
          uploaded_bytes: t.total_bytes,
          uploaded_chunks: t.total_chunks,
          song_id: t.song_id || demoPublishedSongId(t),
          error: null,
          updated_at: now,
        };
        completed.push(done);
        return done;
      }
      default:
        return t;
    }
  });

  if (!busy) {
    for (let i = next.length - 1; i >= 0; i--) {
      const candidate = next[i]!;
      if (candidate.state === "queued") {
        changed = true;
        next[i] = {
          ...candidate,
          state: "hashing",
          progress: 0.04,
          error: null,
          updated_at: now,
        };
        break;
      }
    }
  }

  return { tasks: changed ? next : tasks, completed };
}

function demoPublishedSongId(task: CloudUploadTask): number {
  let hash = 0;
  for (let i = 0; i < task.id.length; i++) hash = (Math.imul(hash, 31) + task.id.charCodeAt(i)) >>> 0;
  return 1960000 + (hash % 8999);
}

export function demoCloudTrackFromUpload(task: CloudUploadTask): CloudTrack {
  return cloudTrack({
    song_id: task.song_id || demoPublishedSongId(task),
    title: task.title,
    artist: task.artist,
    album: task.album,
    cover_url: demoCoverForAlbum(task.album),
    duration_ms: task.duration_ms,
    file_name: task.file_name,
    file_size: task.total_bytes,
    bitrate: task.bitrate,
    file_type: task.file_type,
    added_at: task.updated_at,
  });
}

export interface DemoUploadSample {
  title: string;
  artist: string;
  album: string;
  file_name: string;
  file_type: string;
  file_size: number;
  bitrate: number;
  duration_ms: number;
}

/** Cycled by the browser "upload local audio" demo button (small → instant, large → NOS chunks). */
export const DEMO_UPLOAD_SAMPLES: DemoUploadSample[] = [
  {
    title: "La Vaguelette（轻涟）· 单曲",
    artist: "HOYO-MiX / Cécilia Cara",
    album: "Fontaine OST",
    file_name: "La_Vaguelette_Single.flac",
    file_type: "flac",
    file_size: Math.round(5.4 * MB),
    bitrate: 999000,
    duration_ms: 222000,
  },
  {
    title: "Fontaine Suite（清晨版）",
    artist: "晨露工坊音乐社",
    album: "Fontaine",
    file_name: "Fontaine_Suite_Morning.flac",
    file_type: "flac",
    file_size: Math.round(33.6 * MB),
    bitrate: 999000,
    duration_ms: 268000,
  },
  {
    title: "星夜回响（Piano）",
    artist: "芙宁娜",
    album: "Clair de Lune",
    file_name: "星夜回响_Piano.mp3",
    file_type: "mp3",
    file_size: Math.round(7.8 * MB),
    bitrate: 320000,
    duration_ms: 236000,
  },
  {
    title: "水线之上（Live Session）",
    artist: "FurinaNCM 编辑部",
    album: "Thalassa",
    file_name: "Above_the_Waterline_Live.flac",
    file_type: "flac",
    file_size: Math.round(27.4 * MB),
    bitrate: 740000,
    duration_ms: 251000,
  },
];

export function createDemoUploadTask(sample: DemoUploadSample, seq: number, now = Date.now()): CloudUploadTask {
  const fileSize = sample.file_size;
  return makeTask({
    id: `demo-sample-${now}-${seq}`,
    title: sample.title,
    artist: sample.artist,
    album: sample.album,
    file_name: sample.file_name,
    file_type: sample.file_type,
    file_size: fileSize,
    bitrate: sample.bitrate,
    duration_ms: sample.duration_ms,
    state: "queued",
    mode: "",
    md5: "",
    updated_at: now,
  });
}

export function cloudUploadStatusLine(task: CloudUploadTask): string {
  const pct = Math.round(Math.min(1, Math.max(0, task.progress)) * 100);
  const bytes = `${formatBytes(Math.min(task.uploaded_bytes, task.total_bytes))} / ${formatBytes(task.total_bytes)}`;
  if (task.state === "uploading") {
    return `${pct}% · ${bytes} · 分片 ${task.uploaded_chunks}/${task.total_chunks}`;
  }
  if (task.state === "done" && task.mode === "instant") {
    return `100% · ${formatBytes(task.total_bytes)} · 秒传命中，未消耗上行流量`;
  }
  if (task.state === "failed") {
    return task.error ?? `上传失败（已传 ${task.uploaded_chunks}/${task.total_chunks} 片）`;
  }
  if (task.state === "cancelled") {
    return `已取消 · ${bytes}`;
  }
  if (task.state === "publishing") {
    return `100% · ${bytes} · 发布入库`;
  }
  if (task.state === "checking") {
    return `MD5 ${task.md5.slice(0, 8)}…${task.md5.slice(-4)} · 秒传校验中`;
  }
  if (task.state === "hashing") {
    return `${pct}% · 正在用 lofty 读取标签并计算 MD5`;
  }
  return `等待串行队列 · ${formatBytes(task.total_bytes)} · ${task.total_chunks} 片`;
}

export function demoUploadTaskToTrack(task: CloudUploadTask): Track {
  return cloudTrackToTrack(demoCloudTrackFromUpload(task));
}