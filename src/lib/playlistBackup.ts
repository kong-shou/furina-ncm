import type {
  ImportedBackupTrack,
  ImportedPlaylistBackup,
  Track,
} from "./models";

export const BACKUP_VERSION = 1;
export const MAX_BACKUP_TRACKS = 5000;
export const BACKUP_KIND_NETEASE = "netease";

const FURINA_TRACK_PREFIX = "furina://track/";
const EXPORTED_AT_PREFIX = "#FURINA-EXPORTED-AT:";
const PLAYLIST_PREFIX = "#PLAYLIST:";
const EXTINF_PREFIX = "#EXTINF:";

export type BackupFormat = "json" | "m3u8";

/** Track shape accepted by the serializer (Track / demo task / test fixtures). */
export interface BackupTrackInput {
  id: number;
  title: string;
  artist?: string;
  album?: string;
  duration_ms?: number;
  quality_label?: string;
  path?: string | null;
}

export interface PlaylistBackupTrack {
  id: number;
  title: string;
  artist: string;
  album: string;
  duration_ms: number;
  quality_label: string;
  path?: string;
}

export interface PlaylistBackupFile {
  version: number;
  playlist_name: string;
  exported_at: string;
  tracks: PlaylistBackupTrack[];
}

export interface ParsedBackup {
  format: BackupFormat;
  backup: PlaylistBackupFile;
  skipped: number;
}

function sanitizeInline(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

/** Local ISO-8601 timestamp with timezone offset, e.g. `2026-12-30T10:00:00+08:00`. */
export function formatExportedAt(date = new Date()): string {
  const pad = (n: number) => String(Math.abs(n)).padStart(2, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(Math.abs(offsetMin) / 60))}:${pad(Math.abs(offsetMin) % 60)}`
  );
}

/** File-name-safe stem for default backup names (mirrors Rust `safe_export_file_stem`). */
export function safeBackupFileStem(name: string): string {
  const cleaned = Array.from(name.trim())
    .map((ch) => (/[<>:"/\\|?*]/.test(ch) || ch.charCodeAt(0) < 32 ? "_" : ch))
    .slice(0, 60)
    .join("");
  const trimmed = cleaned.replace(/^[.\s]+|[.\s]+$/g, "");
  return trimmed || "playlist";
}

export function defaultBackupFileName(name: string, format: BackupFormat): string {
  const stem = safeBackupFileStem(name);
  return format === "json" ? `${stem}.furina-backup.json` : `${stem}.m3u8`;
}

function normalizeTracks(tracks: BackupTrackInput[]): PlaylistBackupTrack[] {
  return tracks.map((track) => {
    const rawArtist = (track.artist ?? "").trim();
    const path = (track.path ?? "").trim();
    const out: PlaylistBackupTrack = {
      id: track.id,
      title: (track.title ?? "").trim(),
      artist: rawArtist || "未知歌手",
      album: (track.album ?? "").trim(),
      duration_ms: Math.max(0, Math.round(track.duration_ms ?? 0)),
      quality_label: (track.quality_label ?? "").trim(),
    };
    if (path) out.path = path;
    return out;
  });
}

/** Serialize a playlist as a structured JSON backup document. */
export function serializePlaylistBackupJson(
  playlistName: string,
  tracks: BackupTrackInput[],
  exportedAt = formatExportedAt()
): string {
  const name = sanitizeInline(playlistName) || "未命名歌单";
  const doc: PlaylistBackupFile = {
    version: BACKUP_VERSION,
    playlist_name: name,
    exported_at: sanitizeInline(exportedAt),
    tracks: normalizeTracks(tracks),
  };
  return JSON.stringify(doc, null, 2);
}

/** Serialize a playlist as a standard `#EXTM3U` (`.m3u8`) document. */
export function serializePlaylistBackupM3u8(
  playlistName: string,
  tracks: BackupTrackInput[],
  exportedAt = formatExportedAt()
): string {
  const lines: string[] = ["#EXTM3U"];
  const name = sanitizeInline(playlistName);
  if (name) lines.push(`${PLAYLIST_PREFIX}${name}`);
  const exported = sanitizeInline(exportedAt);
  if (exported) lines.push(`${EXPORTED_AT_PREFIX}${exported}`);
  for (const track of normalizeTracks(tracks)) {
    const title = sanitizeInline(track.title);
    const artist = sanitizeInline(track.artist);
    const display =
      !artist || (artist === "未知歌手" && title.startsWith(artist))
        ? title
        : `${artist} - ${title}`;
    lines.push(`#EXTINF:${Math.floor(track.duration_ms / 1000)},${display}`);
    lines.push(track.path ? sanitizeInline(track.path) : `${FURINA_TRACK_PREFIX}${track.id}`);
  }
  return `${lines.join("\n")}\n`;
}

function cleanTrack(raw: Partial<PlaylistBackupTrack> | null | undefined): PlaylistBackupTrack | null {
  if (!raw || typeof raw !== "object") return null;
  const id = Number.isFinite(Number(raw.id)) ? Math.max(0, Math.trunc(Number(raw.id))) : 0;
  const title = sanitizeInline(String(raw.title ?? ""));
  const artistRaw = sanitizeInline(String(raw.artist ?? ""));
  const album = sanitizeInline(String(raw.album ?? ""));
  const qualityLabel = sanitizeInline(String(raw.quality_label ?? ""));
  const durationMs = Number.isFinite(Number(raw.duration_ms))
    ? Math.max(0, Math.round(Number(raw.duration_ms)))
    : 0;
  const path = typeof raw.path === "string" && raw.path.trim() ? raw.path.trim() : undefined;
  if (!title && id === 0 && !path) return null;
  let finalTitle = title;
  if (!finalTitle) {
    const base = (path ?? "").split(/[/\\]/).pop() ?? "";
    const stem = base.replace(/\.[^.]+$/, "").trim();
    finalTitle = stem || `曲目 #${id}`;
  }
  const out: PlaylistBackupTrack = {
    id,
    title: finalTitle,
    artist: artistRaw || "未知歌手",
    album,
    duration_ms: durationMs,
    quality_label: qualityLabel,
  };
  if (path) out.path = path;
  return out;
}

/** Parse a JSON backup document produced by `serializePlaylistBackupJson` (or Rust). */
export function parsePlaylistBackupJson(raw: string): ParsedBackup {
  const text = raw.replace(/^\uFEFF/, "").trim();
  if (!text) throw new Error("备份文件为空");
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    const reason = err instanceof Error ? err.message : "格式错误";
    throw new Error(`解析 JSON 备份失败：${reason}`);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error("解析 JSON 备份失败：根节点必须为对象");
  }
  const obj = doc as Record<string, unknown>;
  const version = Number(obj.version);
  if (!Number.isFinite(version)) throw new Error("解析 JSON 备份失败：缺少 version 字段");
  if (version !== BACKUP_VERSION) {
    throw new Error(`不支持的备份版本：${version}（当前仅支持版本 ${BACKUP_VERSION}）`);
  }
  const rawTracks = Array.isArray(obj.tracks) ? obj.tracks : [];
  let skipped = 0;
  const tracks: PlaylistBackupTrack[] = [];
  for (const item of rawTracks) {
    const cleaned = cleanTrack(item as Partial<PlaylistBackupTrack>);
    if (cleaned) tracks.push(cleaned);
    else skipped += 1;
  }
  if (tracks.length > MAX_BACKUP_TRACKS) {
    skipped += tracks.length - MAX_BACKUP_TRACKS;
    tracks.length = MAX_BACKUP_TRACKS;
  }
  const name = sanitizeInline(String(obj.playlist_name ?? ""));
  return {
    format: "json",
    backup: {
      version: BACKUP_VERSION,
      playlist_name: name || "未命名歌单",
      exported_at: sanitizeInline(String(obj.exported_at ?? "")),
      tracks,
    },
    skipped,
  };
}

function displayToArtistTitle(display: string): { artist: string; title: string } {
  const trimmed = display.trim();
  const split = trimmed.indexOf(" - ");
  if (split > 0) {
    const artist = trimmed.slice(0, split).trim();
    const title = trimmed.slice(split + 3).trim();
    if (artist && title) return { artist, title };
  }
  return { artist: "", title: trimmed };
}

function looksLikePathLine(line: string): boolean {
  if (line.includes("\\") || line.includes("/") || line.includes(":")) return true;
  const dot = line.lastIndexOf(".");
  if (dot <= 0) return false;
  const ext = line.slice(dot + 1);
  return ext.length >= 1 && ext.length <= 5 && /^[a-zA-Z0-9]+$/.test(ext);
}

/** Parse an M3U / M3U8 playlist (standard #EXTINF entries + `furina://track/<id>` URIs). */
export function parsePlaylistBackupM3u8(raw: string, fallbackName = ""): ParsedBackup {
  const text = raw.replace(/^\uFEFF/, "");
  if (!text.trim()) throw new Error("备份文件为空");
  let playlistName = sanitizeInline(fallbackName);
  let exportedAt = "";
  const tracks: PlaylistBackupTrack[] = [];
  let skipped = 0;
  let pending: { durationMs: number; display: string } | null = null;
  let seenExtm3u = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith(EXTINF_PREFIX)) {
      if (pending) skipped += 1;
      const rest = line.slice(EXTINF_PREFIX.length);
      const comma = rest.indexOf(",");
      const durPart = comma >= 0 ? rest.slice(0, comma) : rest;
      const display = comma >= 0 ? rest.slice(comma + 1) : "";
      const seconds = Number.parseInt(durPart.trim(), 10);
      pending = {
        durationMs: Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0,
        display: sanitizeInline(display),
      };
      continue;
    }
    if (line.toUpperCase() === "#EXTM3U") {
      seenExtm3u = true;
      continue;
    }
    if (line.startsWith(PLAYLIST_PREFIX)) {
      const name = sanitizeInline(line.slice(PLAYLIST_PREFIX.length));
      if (name) playlistName = name;
      continue;
    }
    if (line.startsWith(EXPORTED_AT_PREFIX)) {
      exportedAt = sanitizeInline(line.slice(EXPORTED_AT_PREFIX.length));
      continue;
    }
    if (line.startsWith("#")) continue;

    const hadPending = pending !== null;
    const { durationMs, display } = pending ?? { durationMs: 0, display: "" };
    pending = null;
    if (line.startsWith(FURINA_TRACK_PREFIX)) {
      const idText = line.slice(FURINA_TRACK_PREFIX.length).trim();
      const id = /^\d+$/.test(idText) ? Number.parseInt(idText, 10) : 0;
      if (id > 0) {
        const { artist, title } = displayToArtistTitle(display);
        tracks.push({
          id,
          title: title || `曲目 #${id}`,
          artist: artist || "未知歌手",
          album: "",
          duration_ms: durationMs,
          quality_label: "",
        });
      } else {
        skipped += 1;
      }
      continue;
    }
    if (!hadPending && !looksLikePathLine(line)) continue;
    const { artist, title } = displayToArtistTitle(display);
    const base = line.split(/[/\\]/).pop() ?? "";
    const stem = base.replace(/\.[^.]+$/, "").trim();
    tracks.push({
      id: 0,
      title: title || stem || "未知曲目",
      artist: artist || "未知歌手",
      album: "",
      duration_ms: durationMs,
      quality_label: "",
      path: line,
    });
    if (tracks.length > MAX_BACKUP_TRACKS) {
      skipped += 1;
      tracks.length = MAX_BACKUP_TRACKS;
    }
  }
  if (pending) skipped += 1;
  if (!seenExtm3u && tracks.length === 0) {
    throw new Error("未在 M3U8 文件中找到可导入的曲目");
  }
  return {
    format: "m3u8",
    backup: {
      version: BACKUP_VERSION,
      playlist_name: playlistName || "未命名歌单",
      exported_at: exportedAt,
      tracks,
    },
    skipped,
  };
}

/** Detect format by file extension first, then content sniffing. */
export function parsePlaylistBackupText(raw: string, fileName: string): ParsedBackup {
  const lower = fileName.trim().toLowerCase();
  const isJsonExt = lower.endsWith(".json");
  const isM3uExt = lower.endsWith(".m3u8") || lower.endsWith(".m3u");
  const trimmed = raw.replace(/^\uFEFF/, "").trimStart();
  if (isJsonExt || (!isM3uExt && trimmed.startsWith("{"))) {
    return parsePlaylistBackupJson(raw);
  }
  const fallbackName = lower.replace(/^.*[/\\]/, "").replace(/\.(m3u8?|json)$/i, "");
  return parsePlaylistBackupM3u8(raw, fallbackName);
}

/** Build the browser-demo preview from a parsed backup (no filesystem access). */
export function buildImportedPreview(
  parsed: ParsedBackup,
  sourcePath = ""
): ImportedPlaylistBackup {
  const warnings: string[] = [];
  let skipped = parsed.skipped;
  const tracks: ImportedBackupTrack[] = [];
  for (const track of parsed.backup.tracks) {
    if (track.id > 0 && !track.path) {
      tracks.push({
        id: track.id,
        resolved_track_id: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album,
        duration_ms: track.duration_ms,
        quality_label: track.quality_label,
        path: "",
        kind: BACKUP_KIND_NETEASE,
        playable: true,
      });
      continue;
    }
    if (track.path) {
      if (track.id > 0) {
        tracks.push({
          id: track.id,
          resolved_track_id: track.id,
          title: track.title,
          artist: track.artist,
          album: track.album,
          duration_ms: track.duration_ms,
          quality_label: track.quality_label,
          path: track.path,
          kind: BACKUP_KIND_NETEASE,
          playable: true,
        });
      } else {
        tracks.push({
          id: 0,
          resolved_track_id: 0,
          title: track.title,
          artist: track.artist,
          album: track.album,
          duration_ms: track.duration_ms,
          quality_label: track.quality_label,
          path: track.path,
          kind: "local_path",
          playable: false,
        });
        warnings.push(`演示模式不会登记本地路径曲目：${track.path}`);
      }
      continue;
    }
    skipped += 1;
    warnings.push(`曲目缺少可用 ID 或本地路径：${track.title}`);
  }
  return {
    format: parsed.format,
    source_path: sourcePath,
    playlist_name: parsed.backup.playlist_name,
    exported_at: parsed.backup.exported_at,
    version: parsed.backup.version,
    tracks,
    skipped,
    warnings,
    registered_local: 0,
  };
}

/** Convert playable imported tracks into player `Track` objects. */
export function importedToPlayableTracks(preview: ImportedPlaylistBackup): Track[] {
  return preview.tracks
    .filter((t) => t.playable && t.resolved_track_id > 0)
    .map((t) => ({
      id: t.resolved_track_id,
      title: t.title,
      artist: t.artist,
      artists: [],
      album: t.album,
      album_id: 0,
      cover_url: "",
      duration_ms: t.duration_ms,
      quality_label: t.quality_label,
      liked: false,
      fee: 0,
    }));
}

/** One-line summary of an imported backup preview. */
export function formatImportSummary(preview: ImportedPlaylistBackup): string {
  const playable = preview.tracks.filter((t) => t.playable).length;
  const parts = [`共 ${preview.tracks.length} 首`, `可播放 ${playable} 首`];
  if (preview.skipped > 0) parts.push(`跳过 ${preview.skipped} 首`);
  if (preview.registered_local > 0) parts.push(`登记本地曲目 ${preview.registered_local} 首`);
  return parts.join(" · ");
}

/** Trigger a browser download for demo-mode exports; returns false outside DOM. */
export function downloadTextInBrowser(fileName: string, content: string, mime: string): boolean {
  if (
    typeof document === "undefined" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return false;
  }
  try {
    const blob = new Blob([content], { type: `${mime};charset=utf-8` });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.style.display = "none";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    return true;
  } catch {
    return false;
  }
}