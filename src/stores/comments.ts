import { create } from "zustand";
import {
  commentFloor,
  commentList,
  type CommentItem,
  type CommentPage,
  type CommentResourceKind,
  type CommentSort,
} from "../lib/comments";
import { createDemoCommentPage, createDemoFloorPage } from "../lib/demoComments";
import { isTauri } from "../lib/env";

/** Page size for real Tauri reads (`comment_list` / `comment_floor`). */
const API_PAGE_SIZE = 20;
/** Demo top-level page size: demo data pages 10 per screen. */
const DEMO_PAGE_SIZE = 10;
/** Floor page size in both modes. */
const FLOOR_PAGE_SIZE = 10;

export interface ReplyFloorState {
  commentId: number;
  comments: CommentItem[];
  totalCount: number;
  cursor: string | null;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  expanded: boolean;
  error: string | null;
  loadMoreError: string | null;
}

export interface CommentsTarget {
  resourceKind: CommentResourceKind;
  resourceId: number;
  title?: string;
  subtitle?: string;
  /** Sort to apply; when omitted `openDrawer` uses "recommend" and `setResource` keeps the current sort. */
  sort?: CommentSort;
}

export interface CommentsDataState {
  drawerOpen: boolean;
  resourceKind: CommentResourceKind;
  resourceId: number;
  resourceTitle: string;
  resourceSubtitle: string;
  sort: CommentSort;
  comments: CommentItem[];
  totalCount: number;
  cursor: string | null;
  hasMore: boolean;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  loadMoreError: string | null;
  /** Monotonic request generation: any change invalidates in-flight responses. */
  requestSeq: number;
  replies: Record<string, ReplyFloorState>;
}

export interface CommentsActions {
  openDrawer: (target: CommentsTarget) => void;
  closeDrawer: () => void;
  setResource: (target: CommentsTarget) => Promise<void>;
  setSort: (sort: CommentSort) => Promise<void>;
  load: () => Promise<void>;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  toggleReplies: (commentId: number) => Promise<void>;
  loadMoreReplies: (commentId: number) => Promise<void>;
  collapseReplies: (commentId: number) => void;
  reset: () => void;
}

export interface CommentsState extends CommentsDataState, CommentsActions {}

/** Data-only initial state. `requestSeq` is the only field `reset` does not restore literally (it keeps increasing). */
export const commentsStoreInitialState: CommentsDataState = {
  drawerOpen: false,
  resourceKind: "song",
  resourceId: 0,
  resourceTitle: "",
  resourceSubtitle: "",
  sort: "recommend",
  comments: [],
  totalCount: 0,
  cursor: null,
  hasMore: false,
  loading: false,
  loadingMore: false,
  error: null,
  loadMoreError: null,
  requestSeq: 0,
  replies: {},
};

function errorText(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

/** Defensive normalization: a malformed payload is an error, never a silent "no comments". */
function normalizePage(raw: CommentPage): CommentPage {
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.comments)) {
    throw new Error("评论数据格式异常");
  }
  const cursor = typeof raw.cursor === "string" && raw.cursor.length > 0 ? raw.cursor : null;
  const totalCount =
    typeof raw.totalCount === "number" && Number.isFinite(raw.totalCount) && raw.totalCount >= 0
      ? raw.totalCount
      : raw.comments.length;
  return { totalCount, hasMore: raw.hasMore === true, cursor, comments: raw.comments };
}

/** Keep the first occurrence of each commentId, preserving order. */
function dedupeComments(list: CommentItem[]): CommentItem[] {
  const seen = new Set<number>();
  const out: CommentItem[] = [];
  for (const item of list) {
    if (!item || typeof item.commentId !== "number") continue;
    if (seen.has(item.commentId)) continue;
    seen.add(item.commentId);
    out.push(item);
  }
  return out;
}

/** Append items not seen in `base`, also de-duplicating within the incoming page. */
function appendUnique(base: CommentItem[], incoming: CommentItem[]): CommentItem[] {
  const seen = new Set<number>();
  for (const item of base) seen.add(item.commentId);
  const merged = [...base];
  for (const item of incoming) {
    if (!item || typeof item.commentId !== "number") continue;
    if (seen.has(item.commentId)) continue;
    seen.add(item.commentId);
    merged.push(item);
  }
  return merged;
}

/** Drop cached floors whose top-level parent is no longer in the list; keep the rest. */
function pruneReplies(
  replies: Record<string, ReplyFloorState>,
  comments: CommentItem[],
): Record<string, ReplyFloorState> {
  const alive = new Set<string>();
  for (const item of comments) alive.add(String(item.commentId));
  let changed = false;
  const next: Record<string, ReplyFloorState> = {};
  for (const [key, floor] of Object.entries(replies)) {
    if (alive.has(key)) next[key] = floor;
    else changed = true;
  }
  return changed ? next : replies;
}

export const useCommentsStore = create<CommentsState>((set, get) => ({
  ...commentsStoreInitialState,
  replies: {},

  /**
   * Open the drawer for a target. If the same resource + sort already has data
   * (or a load in flight) the cached list is reused; otherwise the list is
   * cleared and `load()` is fired (fire-and-forget).
   */
  openDrawer: (target) => {
    const sort = target.sort ?? "recommend";
    const s = get();
    const sameTarget =
      s.resourceKind === target.resourceKind && s.resourceId === target.resourceId && s.sort === sort;
    const hasData = s.comments.length > 0 || s.loading || s.loadingMore;
    if (sameTarget && hasData) {
      set({
        drawerOpen: true,
        resourceTitle: target.title ?? s.resourceTitle,
        resourceSubtitle: target.subtitle ?? s.resourceSubtitle,
      });
      return;
    }
    set({
      drawerOpen: true,
      resourceKind: target.resourceKind,
      resourceId: target.resourceId,
      resourceTitle: target.title ?? "",
      resourceSubtitle: target.subtitle ?? "",
      sort,
      comments: [],
      totalCount: 0,
      cursor: null,
      hasMore: false,
      loading: false,
      loadingMore: false,
      error: null,
      loadMoreError: null,
      replies: {},
    });
    void get().load();
  },

  /**
   * Close the drawer, keeping loaded comments and completed floors for a quick
   * reopen. In-flight requests are invalidated (seq++), and floors that never
   * finished their first page are dropped so the next expand retries cleanly.
   */
  closeDrawer: () => {
    const s = get();
    const replies: Record<string, ReplyFloorState> = {};
    for (const [key, floor] of Object.entries(s.replies)) {
      if (floor.loading) continue;
      replies[key] = floor.loadingMore ? { ...floor, loadingMore: false } : floor;
    }
    set({
      drawerOpen: false,
      requestSeq: s.requestSeq + 1,
      loading: false,
      loadingMore: false,
      replies,
    });
  },

  /**
   * Switch resource. Clears the current list/replies immediately, bumps the
   * generation so old responses are dropped, then loads page 1.
   */
  setResource: async (target) => {
    const prev = get();
    set({
      resourceKind: target.resourceKind,
      resourceId: target.resourceId,
      resourceTitle: target.title ?? "",
      resourceSubtitle: target.subtitle ?? "",
      sort: target.sort ?? prev.sort,
      comments: [],
      totalCount: 0,
      cursor: null,
      hasMore: false,
      loading: false,
      loadingMore: false,
      error: null,
      loadMoreError: null,
      replies: {},
      requestSeq: prev.requestSeq + 1,
    });
    await get().load();
  },

  /**
   * Switch sort tab. No-op when unchanged; otherwise the list and replies are
   * cleared, `loading` turns on, the generation bumps and page 1 is fetched.
   */
  setSort: async (sort) => {
    const prev = get();
    if (sort === prev.sort) return;
    set({
      sort,
      comments: [],
      totalCount: 0,
      cursor: null,
      hasMore: false,
      loading: true,
      loadingMore: false,
      error: null,
      loadMoreError: null,
      replies: {},
      requestSeq: prev.requestSeq + 1,
    });
    await get().load();
  },

  /**
   * Load page 1. Existing comments stay visible until the response arrives
   * (refresh does not flash empty). On failure the old list is kept and
   * `error` is set; on success `replies` is pruned to surviving parents.
   */
  load: async () => {
    const seq = get().requestSeq + 1;
    set({ requestSeq: seq, loading: true, loadingMore: false, error: null, loadMoreError: null });
    const { resourceKind, resourceId, sort } = get();
    try {
      const raw = isTauri()
        ? await commentList({
            resourceKind,
            resourceId,
            sort,
            cursor: null,
            page: 1,
            limit: API_PAGE_SIZE,
          })
        : createDemoCommentPage(resourceKind, resourceId, sort, null, DEMO_PAGE_SIZE);
      const page = normalizePage(raw);
      if (get().requestSeq !== seq) return;
      const comments = dedupeComments(page.comments);
      set({
        comments,
        totalCount: page.totalCount,
        cursor: page.cursor,
        hasMore: page.hasMore && comments.length > 0,
        loading: false,
        loadingMore: false,
        error: null,
        loadMoreError: null,
        replies: pruneReplies(get().replies, comments),
      });
    } catch (err) {
      if (get().requestSeq !== seq) return;
      set({ loading: false, loadingMore: false, error: errorText(err, "加载评论失败") });
    }
  },

  /** Re-fetch page 1 while keeping the current list visible. */
  refresh: async () => {
    await get().load();
  },

  /**
   * Append the next page using the opaque cursor. Never bumps the generation:
   * it only writes while the generation it started in is still current.
   * Failure keeps comments/cursor/hasMore and exposes `loadMoreError`.
   */
  loadMore: async () => {
    const s = get();
    if (!s.hasMore || s.loading || s.loadingMore || !s.cursor) return;
    const seq = s.requestSeq;
    const { resourceKind, resourceId, sort, cursor } = s;
    const tauri = isTauri();
    const pageSize = tauri ? API_PAGE_SIZE : DEMO_PAGE_SIZE;
    set({ loadingMore: true, loadMoreError: null });
    try {
      const raw = tauri
        ? await commentList({
            resourceKind,
            resourceId,
            sort,
            cursor,
            page: Math.floor(s.comments.length / pageSize) + 1,
            limit: pageSize,
          })
        : createDemoCommentPage(resourceKind, resourceId, sort, cursor, pageSize);
      const page = normalizePage(raw);
      if (get().requestSeq !== seq) return;
      const cur = get();
      const merged = appendUnique(cur.comments, page.comments);
      const added = merged.length - cur.comments.length;
      const nextCursor = page.cursor;
      const hasMore = page.hasMore && added > 0 && nextCursor !== null && nextCursor !== cursor;
      set({
        comments: merged,
        totalCount: page.totalCount,
        cursor: nextCursor,
        hasMore,
        loadingMore: false,
        loadMoreError: null,
      });
    } catch (err) {
      if (get().requestSeq !== seq) return;
      set({ loadingMore: false, loadMoreError: errorText(err, "加载更多评论失败") });
    }
  },

  /**
   * Expand / collapse the reply floor of a top-level comment. Expanding loads
   * page 1 lazily (demo or Tauri); collapsing keeps the cached floor.
   */
  toggleReplies: async (commentId) => {
    const key = String(commentId);
    const s = get();
    const existing = s.replies[key];
    if (existing?.expanded) {
      set({ replies: { ...s.replies, [key]: { ...existing, expanded: false } } });
      return;
    }
    if (
      existing &&
      (existing.loading ||
        existing.comments.length > 0 ||
        (!existing.hasMore && existing.error === null))
    ) {
      set({ replies: { ...s.replies, [key]: { ...existing, expanded: true } } });
      return;
    }
    const seq = s.requestSeq;
    const floor: ReplyFloorState = {
      commentId,
      comments: [],
      totalCount: 0,
      cursor: null,
      hasMore: false,
      loading: true,
      loadingMore: false,
      expanded: true,
      error: null,
      loadMoreError: null,
    };
    set({ replies: { ...get().replies, [key]: floor } });
    try {
      const raw = isTauri()
        ? await commentFloor({
            resourceKind: s.resourceKind,
            resourceId: s.resourceId,
            parentCommentId: commentId,
            cursor: null,
            page: 1,
            limit: FLOOR_PAGE_SIZE,
          })
        : createDemoFloorPage(commentId, null, FLOOR_PAGE_SIZE);
      const page = normalizePage(raw);
      if (get().requestSeq !== seq) return;
      const current = get().replies[key];
      if (!current) return;
      const comments = dedupeComments(page.comments);
      set({
        replies: {
          ...get().replies,
          [key]: {
            ...current,
            comments,
            totalCount: page.totalCount,
            cursor: page.cursor,
            hasMore: page.hasMore && comments.length > 0,
            loading: false,
            loadingMore: false,
            error: null,
            loadMoreError: null,
          },
        },
      });
    } catch (err) {
      if (get().requestSeq !== seq) return;
      const current = get().replies[key];
      if (!current) return;
      set({
        replies: {
          ...get().replies,
          [key]: {
            ...current,
            loading: false,
            loadingMore: false,
            error: errorText(err, "加载回复失败"),
          },
        },
      });
    }
  },

  /**
   * Append the next page of a floor. Failure keeps the loaded replies and
   * `hasMore`; `loadMoreError` carries the message for a retry button.
   */
  loadMoreReplies: async (commentId) => {
    const key = String(commentId);
    const s = get();
    const floor = s.replies[key];
    if (!floor || !floor.hasMore || floor.loading || floor.loadingMore) return;
    const seq = s.requestSeq;
    const cursor = floor.cursor;
    if (!cursor) {
      // hasMore=true without a usable cursor can never advance: stop honestly.
      set({ replies: { ...get().replies, [key]: { ...floor, hasMore: false } } });
      return;
    }
    const { resourceKind, resourceId } = s;
    set({ replies: { ...get().replies, [key]: { ...floor, loadingMore: true, loadMoreError: null } } });
    try {
      const raw = isTauri()
        ? await commentFloor({
            resourceKind,
            resourceId,
            parentCommentId: commentId,
            cursor,
            page: Math.floor(floor.comments.length / FLOOR_PAGE_SIZE) + 1,
            limit: FLOOR_PAGE_SIZE,
          })
        : createDemoFloorPage(commentId, cursor, FLOOR_PAGE_SIZE);
      const page = normalizePage(raw);
      if (get().requestSeq !== seq) return;
      const current = get().replies[key];
      if (!current) return;
      const merged = appendUnique(current.comments, page.comments);
      const added = merged.length - current.comments.length;
      const nextCursor = page.cursor;
      const hasMore = page.hasMore && added > 0 && nextCursor !== null && nextCursor !== cursor;
      set({
        replies: {
          ...get().replies,
          [key]: {
            ...current,
            comments: merged,
            totalCount: page.totalCount,
            cursor: nextCursor,
            hasMore,
            loadingMore: false,
            loadMoreError: null,
          },
        },
      });
    } catch (err) {
      if (get().requestSeq !== seq) return;
      const current = get().replies[key];
      if (!current) return;
      set({
        replies: {
          ...get().replies,
          [key]: {
            ...current,
            loadingMore: false,
            loadMoreError: errorText(err, "加载更多回复失败"),
          },
        },
      });
    }
  },

  /** Collapse a floor, keeping its cached replies. */
  collapseReplies: (commentId) => {
    const key = String(commentId);
    const current = get().replies[key];
    if (!current) return;
    set({
      replies: { ...get().replies, [key]: { ...current, expanded: false, loadMoreError: null } },
    });
  },

  /**
   * Reset every data field to its initial value (used on logout / account
   * switch). `requestSeq` keeps increasing instead of returning to 0 so any
   * in-flight response from before the reset is still discarded.
   */
  reset: () => {
    set({ ...commentsStoreInitialState, replies: {}, requestSeq: get().requestSeq + 1 });
  },
}));
