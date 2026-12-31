import {
  LOCAL_SCAN_ORIGIN,
  type DownloadTask,
  type DuplicateCandidate,
  type DuplicateGroup,
  type DuplicateReport,
  type LocalScanOutcome,
} from "./models";

/** Keyword-safe demo notice used when local folders cannot be scanned in browser preview. */
export const LOCAL_SCAN_DEMO_NOTICE =
  "演示模式不支持扫描本地音乐文件夹，请在桌面端选择本地目录使用。";
export const LOCAL_COVER_DEMO_NOTICE =
  "演示模式不支持读取本地封面图片，请在桌面端更换封面。";

export const DURATION_TOLERANCE_MS = 3000;
export const QUALITY_TIER_STANDARD = 1;
export const QUALITY_TIER_HIGH = 2;
export const QUALITY_TIER_LOSSLESS = 3;

const UNKNOWN_ARTISTS = new Set(["未知歌手", "unknown", "unknownartist"]);

/** True when a task was indexed from a user's local music folder. */
export function isLocalScanTask(task: Pick<DownloadTask, "origin"> | null | undefined): boolean {
  return task?.origin === LOCAL_SCAN_ORIGIN;
}

/** Human-readable one-line summary shown after a local folder scan. */
export function formatScanNotice(outcome: LocalScanOutcome): string {
  const parts: string[] = [];
  if (outcome.added > 0) parts.push(`新增 ${outcome.added} 首`);
  if (outcome.updated > 0) parts.push(`更新 ${outcome.updated} 首`);
  if (outcome.unchanged > 0) parts.push(`未变化 ${outcome.unchanged} 首`);
  if (outcome.missing > 0) parts.push(`移出失效 ${outcome.missing} 首`);
  if (outcome.skipped > 0) parts.push(`跳过 ${outcome.skipped} 项`);
  if (outcome.failed > 0) parts.push(`失败 ${outcome.failed} 项`);
  const dir = outcome.root || "所选目录";
  if (parts.length === 0) return `本地扫描完成（${dir}）：未发现可入库的音频文件`;
  return `本地扫描完成（${dir}）：${parts.join(" · ")}`;
}

const SCAN_STATUS_LABEL: Record<string, string> = {
  added: "新增",
  updated: "更新",
  missing: "移出失效",
  skipped: "跳过",
  failed: "失败",
};

/** Per-item detail lines for skipped / failed / missing entries. */
export function describeScanIssues(outcome: LocalScanOutcome, limit = 3): string[] {
  return outcome.items
    .filter((item) => item.status !== "added" && item.status !== "updated")
    .map((item) => {
      const label = SCAN_STATUS_LABEL[item.status] ?? item.status;
      const name = item.title || item.path || "未知文件";
      const reason = item.reason || "未知原因";
      return `${label}：${name}（${reason}）`;
    })
    .slice(0, Math.max(0, limit));
}

/** Remove bracket annotations such as `(Live)`, `（伴奏）`, `[Remastered]`, `【Piano】`. */
function stripBrackets(input: string): string {
  let out = "";
  let depth = 0;
  for (const ch of input) {
    if ("(（[【{「『".includes(ch)) {
      depth += 1;
    } else if (")）]】}」』".includes(ch)) {
      if (depth > 0) depth -= 1;
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

function keepAlnumLower(input: string): string {
  return Array.from(input.toLowerCase())
    .filter((ch) => /[\p{L}\p{N}]/u.test(ch))
    .join("");
}

/** Normalize a song title for duplicate comparison (brackets / feat. / case / punctuation). */
export function normalizeDedupeTitle(title: string): string {
  const stripped = stripBrackets(title);
  const lower = stripped.toLowerCase();
  let core = lower;
  for (const marker of [" feat.", " feat ", " featuring ", " ft.", " ft "]) {
    const pos = core.indexOf(marker);
    if (pos >= 0) core = core.slice(0, pos);
  }
  const normalized = keepAlnumLower(core);
  if (normalized) return normalized;
  const fallback = keepAlnumLower(stripped);
  return fallback || keepAlnumLower(title);
}

/** Normalize the primary artist credit for duplicate comparison. */
export function normalizeDedupeArtist(artist: string): string {
  const stripped = stripBrackets(artist);
  const primary = stripped.split(/[/、&,，;；·]/)[0] ?? stripped;
  const normalized = keepAlnumLower(primary);
  return UNKNOWN_ARTISTS.has(normalized) ? "" : normalized;
}

/** 3 = lossless FLAC/WAV, 2 = high bitrate / lossy high tier, 1 = standard. */
export function qualityTier(qualityLabel: string, path: string): number {
  const ext = (path.split(/[./\\]/).pop() ?? "").toLowerCase();
  const q = qualityLabel.toLowerCase();
  if (
    ext === "flac" ||
    ext === "wav" ||
    q.includes("无损") ||
    q.includes("flac") ||
    q.includes("wav") ||
    q.includes("hi-res") ||
    q.includes("hires") ||
    q.includes("母带")
  ) {
    return QUALITY_TIER_LOSSLESS;
  }
  if (
    q.includes("高码率") ||
    q.includes("极高") ||
    ext === "m4a" ||
    ext === "ogg" ||
    ext === "opus" ||
    q.includes("320") ||
    q.includes("256")
  ) {
    return QUALITY_TIER_HIGH;
  }
  return QUALITY_TIER_STANDARD;
}

export function qualityScore(qualityLabel: string, path: string, bytes: number): number {
  return qualityTier(qualityLabel, path) * 1_000_000_000_000 + Math.min(bytes, 999_999_999_999);
}

export interface DuplicateInput {
  track_id: number;
  title: string;
  artist: string;
  album: string;
  path: string;
  quality: string;
  bytes: number;
  duration_ms: number;
  origin: string;
}

/** Pure duplicate grouping + quality recommendation (demo mode / unit tests). */
export function findDuplicateGroups(inputs: DuplicateInput[]): DuplicateReport {
  const buckets = new Map<string, number[]>();
  const normTitles: string[] = [];
  const normArtists: string[] = [];
  inputs.forEach((input, idx) => {
    const nt = normalizeDedupeTitle(input.title);
    const na = normalizeDedupeArtist(input.artist);
    normTitles.push(nt);
    normArtists.push(na);
    if (!nt) return;
    const list = buckets.get(nt);
    if (list) list.push(idx);
    else buckets.set(nt, [idx]);
  });

  const groups: DuplicateGroup[] = [];
  let duplicateCount = 0;
  for (const [titleKey, members] of buckets) {
    if (members.length < 2) continue;
    const parent = members.map((_, i) => i);
    const find = (x: number): number => {
      let cur = x;
      while (parent[cur] !== cur) {
        parent[cur] = parent[parent[cur]!]!;
        cur = parent[cur]!;
      }
      return cur;
    };
    const union = (a: number, b: number) => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };
    for (let i = 0; i < members.length; i += 1) {
      for (let j = i + 1; j < members.length; j += 1) {
        const a = members[i]!;
        const b = members[j]!;
        const sameArtist = normArtists[a] !== "" && normArtists[a] === normArtists[b];
        const da = inputs[a]!.duration_ms;
        const db = inputs[b]!.duration_ms;
        const closeDuration = da > 0 && db > 0 && Math.abs(da - db) <= DURATION_TOLERANCE_MS;
        if (sameArtist || closeDuration) union(i, j);
      }
    }
    const clusters = new Map<number, number[]>();
    members.forEach((member, i) => {
      const root = find(i);
      const arr = clusters.get(root);
      if (arr) arr.push(member);
      else clusters.set(root, [member]);
    });
    for (const cluster of clusters.values()) {
      if (cluster.length < 2) continue;
      const firstArtist = normArtists[cluster[0]!];
      const sameKnownArtist =
        firstArtist !== "" && cluster.every((i) => normArtists[i] === firstArtist);
      const durations = cluster.map((i) => inputs[i]!.duration_ms);
      const allDurClose =
        durations.every((d) => d > 0) &&
        Math.max(...durations) - Math.min(...durations) <= DURATION_TOLERANCE_MS;
      const reason = sameKnownArtist ? "同名同歌手" : allDurClose ? "同名且时长相近" : "同名曲目";
      const candidates: DuplicateCandidate[] = cluster
        .map((i) => {
          const input = inputs[i]!;
          const tier = qualityTier(input.quality, input.path);
          return {
            track_id: input.track_id,
            title: input.title,
            artist: input.artist,
            album: input.album,
            path: input.path,
            quality: input.quality,
            bytes: input.bytes,
            duration_ms: input.duration_ms,
            origin: input.origin,
            is_local_scan: input.origin === LOCAL_SCAN_ORIGIN,
            tier,
            score: qualityScore(input.quality, input.path, input.bytes),
            recommended: false,
          };
        })
        .sort((a, b) => b.score - a.score || b.bytes - a.bytes || a.track_id - b.track_id);
      const best = candidates[0]!;
      best.recommended = true;
      duplicateCount += candidates.length - 1;
      groups.push({
        key: titleKey,
        title: inputs[cluster[0]!]!.title.trim(),
        reason,
        recommended_track_id: best.track_id,
        tracks: candidates,
      });
    }
  }
  groups.sort((a, b) => a.key.localeCompare(b.key));
  return {
    scanned: inputs.length,
    group_count: groups.length,
    duplicate_count: duplicateCount,
    groups,
  };
}

/** Build a duplicate report from demo download tasks (no filesystem probing). */
export function buildDemoDuplicateReport(tasks: DownloadTask[]): DuplicateReport {
  const inputs: DuplicateInput[] = tasks
    .filter((task) => task.state === "done")
    .map((task) => ({
      track_id: task.track_id,
      title: task.title,
      artist: task.artist,
      album: task.album,
      path: task.path,
      quality: task.quality,
      bytes: task.bytes,
      duration_ms: 0,
      origin: task.origin ?? "",
    }));
  return findDuplicateGroups(inputs);
}

export interface RemovalPlan {
  total: number;
  localScanCount: number;
  cacheCount: number;
}

/** Split selected task ids into local-scan (file kept) vs app cache (file deleted). */
export function summarizeRemovalPlan(tasks: DownloadTask[], trackIds: number[]): RemovalPlan {
  const wanted = new Set(trackIds);
  const selected = tasks.filter((task) => wanted.has(task.track_id));
  const localScanCount = selected.filter(isLocalScanTask).length;
  return {
    total: selected.length,
    localScanCount,
    cacheCount: selected.length - localScanCount,
  };
}

export interface RemovalResult {
  localScanRemoved: number;
  cacheRemoved: number;
  failed: number;
}

/** One-line summary distinguishing index removal from cache deletion. */
export function formatRemovalSummary(result: RemovalResult): string {
  const parts: string[] = [];
  if (result.localScanRemoved > 0) {
    parts.push(`移出本地索引 ${result.localScanRemoved} 首（已保留原音乐文件）`);
  }
  if (result.cacheRemoved > 0) {
    parts.push(`删除下载缓存 ${result.cacheRemoved} 首`);
  }
  if (result.failed > 0) parts.push(`失败 ${result.failed} 首`);
  if (parts.length === 0) return "未移除任何曲目";
  return `已处理：${parts.join(" · ")}`;
}

export interface TagEditInput {
  title: string;
  artist: string;
  album: string;
}

/** Trim tag inputs and apply the same fallbacks as the Rust tag writer. */
export function normalizeTagEditInput(
  title: string,
  artist: string,
  album: string
): TagEditInput | { error: string } {
  const cleanTitle = title.trim();
  if (!cleanTitle) return { error: "歌名不能为空" };
  const cleanArtist = artist.trim();
  return {
    title: cleanTitle,
    artist: cleanArtist || "未知歌手",
    album: album.trim(),
  };
}

/** Short label for cover metadata in the tag editor. */
export function formatCoverMeta(mime: string, bytes: number): string {
  if (!mime) return "无封面";
  const kb = bytes / 1024;
  const size = kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(kb))} KB`;
  const kind = mime.replace("image/", "").toUpperCase();
  return `${kind} · ${size}`;
}

/** Default checked ids in the duplicates dialog: every non-recommended copy. */
export function defaultDuplicateSelection(report: DuplicateReport): number[] {
  const ids: number[] = [];
  for (const group of report.groups) {
    for (const track of group.tracks) {
      if (!track.recommended) ids.push(track.track_id);
    }
  }
  return ids;
}

/** Count selected ids by storage kind, based on the duplicate report candidates. */
export function summarizeDuplicateSelection(
  report: DuplicateReport,
  selectedIds: number[]
): { count: number; localScanCount: number; cacheCount: number } {
  const wanted = new Set(selectedIds);
  let localScanCount = 0;
  let cacheCount = 0;
  for (const group of report.groups) {
    for (const track of group.tracks) {
      if (!wanted.has(track.track_id)) continue;
      if (track.is_local_scan) localScanCount += 1;
      else cacheCount += 1;
    }
  }
  return { count: localScanCount + cacheCount, localScanCount, cacheCount };
}

/** Label for imported backup track origin badges (shared by modal / tests). */
export function backupKindLabel(kind: string): string {
  switch (kind) {
    case "netease":
      return "网易云曲目";
    case "offline":
      return "离线缓存";
    case "local_library":
      return "本地曲库";
    case "local_path":
      return "本地路径";
    case "missing":
      return "不可用";
    default:
      return kind;
  }
}