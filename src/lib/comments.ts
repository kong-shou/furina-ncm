import { invoke } from "@tauri-apps/api/core";

/**
 * Comment resource kinds. Values mirror the Rust `CommentResourceKind` enum
 * (serde snake_case): "song" | "playlist" | "album".
 */
export type CommentResourceKind = "song" | "playlist" | "album";

/** Sort tabs. Values mirror the Rust `CommentSort` enum (serde lowercase). */
export type CommentSort = "recommend" | "hot" | "latest";

/**
 * Author info. Field names are the exact camelCase names produced by the Rust
 * side (`#[serde(rename_all = "camelCase")]`); do NOT rename them.
 */
export interface CommentUser {
  userId: number;
  nickname: string;
  avatarUrl: string;
  vipType: number;
}

/** A quoted comment inside `beReplied`. `deleted` marks a removed original. */
export interface CommentBeReplied {
  commentId: number;
  userId: number;
  nickname: string;
  content: string;
  deleted: boolean;
}

export interface CommentItem {
  commentId: number;
  content: string;
  /** Milliseconds since epoch. */
  time: number;
  /** Human readable text produced by the backend; not used for pagination. */
  timeStr: string;
  likedCount: number;
  liked: boolean;
  replyCount: number;
  ipLocation: string;
  user: CommentUser;
  beReplied: CommentBeReplied[];
}

export interface CommentPage {
  totalCount: number;
  hasMore: boolean;
  /** Opaque cursor for the next page; null when there is no next page. */
  cursor: string | null;
  comments: CommentItem[];
}

export interface CommentListArgs {
  resourceKind: CommentResourceKind;
  resourceId: number;
  sort: CommentSort;
  cursor?: string | null;
  page?: number;
  limit?: number;
}

export interface CommentFloorArgs {
  resourceKind: CommentResourceKind;
  resourceId: number;
  parentCommentId: number;
  cursor?: string | null;
  page?: number;
  limit?: number;
}

export const COMMENT_RESOURCE_LABEL: Record<CommentResourceKind, string> = {
  song: "歌曲",
  playlist: "歌单",
  album: "专辑",
};

export const COMMENT_SORT_LABEL: Record<CommentSort, string> = {
  recommend: "推荐",
  hot: "热门",
  latest: "最新",
};

/** Tauri v2 maps camelCase JS keys to snake_case Rust parameters. */
function hasValue(value: string | number | null | undefined): value is string | number {
  return value !== undefined && value !== null && value !== "";
}

/**
 * Read-only comment list. Optional arguments that are undefined, null or an
 * empty cursor are omitted from the payload entirely (never sent as null).
 */
export async function commentList(args: CommentListArgs): Promise<CommentPage> {
  const payload: Record<string, unknown> = {
    resourceKind: args.resourceKind,
    resourceId: args.resourceId,
    sort: args.sort,
  };
  if (hasValue(args.cursor)) payload.cursor = args.cursor;
  if (hasValue(args.page)) payload.page = args.page;
  if (hasValue(args.limit)) payload.limit = args.limit;
  return invoke<CommentPage>("comment_list", payload);
}

/** Read-only floor (replies of one top-level comment). */
export async function commentFloor(args: CommentFloorArgs): Promise<CommentPage> {
  const payload: Record<string, unknown> = {
    resourceKind: args.resourceKind,
    resourceId: args.resourceId,
    parentCommentId: args.parentCommentId,
  };
  if (hasValue(args.cursor)) payload.cursor = args.cursor;
  if (hasValue(args.page)) payload.page = args.page;
  if (hasValue(args.limit)) payload.limit = args.limit;
  return invoke<CommentPage>("comment_floor", payload);
}

/** A fresh empty page (new object every call, safe to mutate by callers). */
export function emptyCommentPage(): CommentPage {
  return { totalCount: 0, hasMore: false, cursor: null, comments: [] };
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/**
 * Pure local-time formatter (never reads the clock when `nowMs` is given):
 * - timeMs <= 0 / not finite → ""
 * - same calendar day   → "HH:mm"
 * - previous day        → "昨天 HH:mm"
 * - same calendar year  → "MM-DD HH:mm"
 * - other year          → "YYYY-MM-DD HH:mm"
 */
export function formatCommentTime(timeMs: number, nowMs?: number): string {
  if (!Number.isFinite(timeMs) || timeMs <= 0) return "";
  const now =
    typeof nowMs === "number" && Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now();
  const date = new Date(timeMs);
  const nowDate = new Date(now);
  if (Number.isNaN(date.getTime()) || Number.isNaN(nowDate.getTime())) return "";

  const hm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const startOfDay = (d: Date): number =>
    new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  // Math.round keeps the day difference stable across 23h/25h DST days.
  const diffDays = Math.round((startOfDay(nowDate) - startOfDay(date)) / 86_400_000);

  if (diffDays === 0) return hm;
  if (diffDays === 1) return `昨天 ${hm}`;

  const monthDay = `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  if (date.getFullYear() === nowDate.getFullYear()) return `${monthDay} ${hm}`;
  return `${date.getFullYear()}-${monthDay} ${hm}`;
}

/** Stable cache key for a resource: `${kind}:${id}`. */
export function commentResourceKey(kind: CommentResourceKind, id: number): string {
  return `${kind}:${id}`;
}
