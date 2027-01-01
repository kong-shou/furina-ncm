import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import type {
  CommentItem,
  CommentPage,
  CommentResourceKind,
  CommentSort,
} from "../lib/comments";
import {
  DEMO_COMMENT_TOTAL,
  createDemoCommentPage,
  createDemoFloorPage,
} from "../lib/demoComments";
import {
  commentsStoreInitialState,
  useCommentsStore,
  type CommentsState,
} from "./comments";

/* ------------------------------------------------------------------ */
/* Test helpers                                                        */
/* ------------------------------------------------------------------ */

function getState(): CommentsState {
  return useCommentsStore.getState();
}

/** `on=true` adds __TAURI_INTERNALS__; `on=false` keeps `window` but removes the marker. */
function setTauriEnv(on: boolean): void {
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  if (!g.window) g.window = {};
  if (on) g.window.__TAURI_INTERNALS__ = {};
  else delete g.window.__TAURI_INTERNALS__;
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function resetStore(): void {
  // Keep requestSeq monotonic across tests so a deferred left over from an
  // earlier test can never collide with a new generation.
  const seq = useCommentsStore.getState().requestSeq;
  useCommentsStore.setState({ ...commentsStoreInitialState, replies: {}, requestSeq: seq });
}

function makeComment(id: number, overrides: Partial<CommentItem> = {}): CommentItem {
  return {
    commentId: id,
    content: `演示评论 #${id} [大笑]`,
    time: 1_800_000_000_000 + id * 1000,
    timeStr: "2026-12-31 12:00",
    likedCount: id % 50,
    liked: false,
    replyCount: 0,
    ipLocation: "浙江",
    user: {
      userId: 10_000 + id,
      nickname: `听众${id}`,
      avatarUrl: "/assets/cover_breeze.webp",
      vipType: 0,
    },
    beReplied: [],
    ...overrides,
  };
}

function makeRange(startId: number, count: number): CommentItem[] {
  return Array.from({ length: count }, (_, i) => makeComment(startId + i));
}

function makePage(comments: CommentItem[], overrides: Partial<CommentPage> = {}): CommentPage {
  return { totalCount: comments.length, hasMore: false, cursor: null, comments, ...overrides };
}

const ids = (list: CommentItem[]): number[] => list.map((c) => c.commentId);

/** Tauri mock that serves the deterministic demo dataset for both commands. */
function serveDemoData(): void {
  invokeMock.mockImplementation((cmd: string, args: Record<string, unknown>) => {
    if (cmd === "comment_list") {
      return Promise.resolve(
        createDemoCommentPage(
          args.resourceKind as CommentResourceKind,
          args.resourceId as number,
          args.sort as CommentSort,
          (args.cursor as string | null | undefined) ?? null,
          args.limit as number | undefined,
        ),
      );
    }
    if (cmd === "comment_floor") {
      return Promise.resolve(
        createDemoFloorPage(
          args.parentCommentId as number,
          (args.cursor as string | null | undefined) ?? null,
          args.limit as number | undefined,
        ),
      );
    }
    return Promise.reject(new Error(`unexpected command: ${cmd}`));
  });
}

const callsOf = (cmd: string): unknown[][] =>
  invokeMock.mock.calls.filter((call) => call[0] === cmd);

beforeEach(() => {
  invokeMock.mockReset();
  invokeMock.mockRejectedValue(new Error("unexpected invoke call"));
  setTauriEnv(false);
  resetStore();
});

afterEach(() => {
  setTauriEnv(false);
  vi.useRealTimers();
});

/* ------------------------------------------------------------------ */
/* Initial state & demo mode                                           */
/* ------------------------------------------------------------------ */

describe("comments store · 初始状态", () => {
  it("commentsStoreInitialState matches the contract exactly", () => {
    expect(commentsStoreInitialState).toEqual({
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
    });
    expect(typeof useCommentsStore.getState().openDrawer).toBe("function");
    expect(typeof useCommentsStore.getState().reset).toBe("function");
  });
});

describe("comments store · demo 模式（无 __TAURI_INTERNALS__，不调用 invoke）", () => {
  it("openDrawer 加载首屏 10 条，loadMore 分两页追加到 23 条且去重", async () => {
    getState().openDrawer({
      resourceKind: "song",
      resourceId: 42,
      title: "晴天",
      subtitle: "周杰伦 · 叶惠美",
    });
    await flush();
    let s = getState();
    expect(s.drawerOpen).toBe(true);
    expect(s.resourceKind).toBe("song");
    expect(s.resourceId).toBe(42);
    expect(s.resourceTitle).toBe("晴天");
    expect(s.resourceSubtitle).toBe("周杰伦 · 叶惠美");
    expect(s.sort).toBe("recommend");
    expect(s.loading).toBe(false);
    expect(s.loadingMore).toBe(false);
    expect(s.error).toBeNull();
    expect(s.loadMoreError).toBeNull();
    expect(s.comments).toHaveLength(10);
    expect(s.totalCount).toBe(DEMO_COMMENT_TOTAL);
    expect(s.totalCount).toBeGreaterThan(10);
    expect(s.hasMore).toBe(true);
    expect(s.cursor).toBe("2");
    expect(ids(s.comments)).toEqual(ids(createDemoCommentPage("song", 42, "recommend").comments));
    expect(invokeMock).not.toHaveBeenCalled();

    await getState().loadMore();
    s = getState();
    expect(s.comments).toHaveLength(20);
    expect(new Set(ids(s.comments)).size).toBe(20);
    expect(s.totalCount).toBe(DEMO_COMMENT_TOTAL);
    expect(s.cursor).toBe("3");
    expect(s.hasMore).toBe(true);
    expect(s.loadingMore).toBe(false);
    expect(s.loadMoreError).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    await getState().loadMore();
    s = getState();
    expect(s.comments).toHaveLength(DEMO_COMMENT_TOTAL);
    expect(new Set(ids(s.comments)).size).toBe(DEMO_COMMENT_TOTAL);
    expect(s.hasMore).toBe(false);
    expect(s.cursor).toBeNull();
    expect(s.loadingMore).toBe(false);

    await getState().loadMore();
    expect(getState().comments).toHaveLength(DEMO_COMMENT_TOTAL);
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("setSort 重置列表与 replies 并按 hot / latest 换序；同排序为 no-op", async () => {
    await getState().setResource({ resourceKind: "album", resourceId: 9, title: "专辑" });
    const recIds = ids(getState().comments);
    expect(getState().sort).toBe("recommend");
    expect(getState().comments).toHaveLength(10);

    // Put a reply floor in the cache so we can prove setSort clears replies.
    const parent = getState().comments[0]!;
    await getState().toggleReplies(parent.commentId);
    expect(Object.keys(getState().replies)).toHaveLength(1);

    await getState().setSort("hot");
    let s = getState();
    expect(s.sort).toBe("hot");
    expect(s.replies).toEqual({});
    expect(s.comments).toHaveLength(10);
    expect(s.totalCount).toBe(DEMO_COMMENT_TOTAL);
    expect(s.cursor).toBe("2");
    expect(s.hasMore).toBe(true);
    expect(s.loading).toBe(false);
    expect(s.error).toBeNull();
    expect(ids(s.comments)).toEqual(ids(createDemoCommentPage("album", 9, "hot").comments));
    expect(ids(s.comments)).not.toEqual(recIds);
    for (let i = 1; i < s.comments.length; i += 1) {
      expect(s.comments[i - 1]!.likedCount).toBeGreaterThanOrEqual(s.comments[i]!.likedCount);
    }

    // Same sort → early return, nothing changes, no loading flip.
    await getState().setSort("hot");
    expect(getState().sort).toBe("hot");
    expect(getState().comments).toHaveLength(10);
    expect(getState().loading).toBe(false);

    await getState().setSort("latest");
    s = getState();
    expect(s.sort).toBe("latest");
    expect(ids(s.comments)).toEqual(ids(createDemoCommentPage("album", 9, "latest").comments));
    expect(ids(s.comments)).not.toEqual(recIds);
    for (let i = 1; i < s.comments.length; i += 1) {
      expect(s.comments[i - 1]!.time).toBeGreaterThanOrEqual(s.comments[i]!.time);
    }
    expect(s.loading).toBe(false);
    expect(s.error).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("setResource 切换资源时清空旧列表与 replies，并应用目标 sort", async () => {
    getState().openDrawer({ resourceKind: "song", resourceId: 1, title: "A" });
    await flush();
    const oldFirst = getState().comments[0]!.commentId;
    await getState().toggleReplies(oldFirst);
    expect(Object.keys(getState().replies)).toHaveLength(1);

    await getState().setResource({
      resourceKind: "playlist",
      resourceId: 5,
      title: "歌单 B",
      subtitle: "创建者 · 30 首",
      sort: "hot",
    });
    const s = getState();
    expect(s.drawerOpen).toBe(true); // setResource does not close the drawer
    expect(s.resourceKind).toBe("playlist");
    expect(s.resourceId).toBe(5);
    expect(s.resourceTitle).toBe("歌单 B");
    expect(s.resourceSubtitle).toBe("创建者 · 30 首");
    expect(s.sort).toBe("hot");
    expect(s.replies).toEqual({});
    expect(ids(s.comments)).toEqual(ids(createDemoCommentPage("playlist", 5, "hot").comments));
    expect(ids(s.comments)).not.toContain(oldFirst);
    expect(s.loading).toBe(false);
    expect(s.error).toBeNull();
    expect(invokeMock).not.toHaveBeenCalled();

    // sort omitted → keeps the current sort
    await getState().setResource({ resourceKind: "song", resourceId: 2, title: "C" });
    expect(getState().sort).toBe("hot");
    expect(getState().resourceTitle).toBe("C");
    expect(getState().resourceSubtitle).toBe("");
  });

  it("demo 模式楼层：展开 / 加载更多 / 折叠缓存全部离线完成", async () => {
    getState().openDrawer({ resourceKind: "song", resourceId: 42 });
    await flush();
    const many = getState().comments.find((c) => c.commentId % 5 === 3)!;
    const key = String(many.commentId);

    await getState().toggleReplies(many.commentId);
    let floor = getState().replies[key]!;
    expect(floor.expanded).toBe(true);
    expect(floor.loading).toBe(false);
    expect(floor.comments).toHaveLength(10);
    expect(floor.totalCount).toBe(12);
    expect(floor.hasMore).toBe(true);
    expect(floor.cursor).toBe("2");
    expect(floor.error).toBeNull();
    expect(floor.loadMoreError).toBeNull();

    await getState().loadMoreReplies(many.commentId);
    floor = getState().replies[key]!;
    expect(floor.comments).toHaveLength(12);
    expect(new Set(ids(floor.comments)).size).toBe(12);
    expect(floor.hasMore).toBe(false);
    expect(floor.cursor).toBeNull();
    expect(floor.loadingMore).toBe(false);

    await getState().loadMoreReplies(many.commentId); // exhausted → no-op
    expect(getState().replies[key]!.comments).toHaveLength(12);

    getState().collapseReplies(many.commentId);
    floor = getState().replies[key]!;
    expect(floor.expanded).toBe(false);
    expect(floor.comments).toHaveLength(12); // cache kept

    await getState().toggleReplies(many.commentId); // re-expand without refetch
    expect(getState().replies[key]!.expanded).toBe(true);
    expect(getState().replies[key]!.comments).toHaveLength(12);
    expect(invokeMock).not.toHaveBeenCalled();

    // empty floor ends loading with zero replies
    const empty = getState().comments.find((c) => c.commentId % 5 === 0)!;
    await getState().toggleReplies(empty.commentId);
    const emptyFloor = getState().replies[String(empty.commentId)]!;
    expect(emptyFloor.loading).toBe(false);
    expect(emptyFloor.expanded).toBe(true);
    expect(emptyFloor.comments).toEqual([]);
    expect(emptyFloor.totalCount).toBe(0);
    expect(emptyFloor.hasMore).toBe(false);
    expect(emptyFloor.cursor).toBeNull();
    expect(emptyFloor.error).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Tauri mode: request shape, races, errors                            */
/* ------------------------------------------------------------------ */

describe("comments store · Tauri 模式请求参数", () => {
  it("setResource/load 发送 comment_list：camelCase 参数、page 1、limit 20、不带 cursor；加载中 loadMore 为 no-op", async () => {
    setTauriEnv(true);
    const d = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(d.promise);
    const p = getState().setResource({ resourceKind: "song", resourceId: 10, title: "A" });

    let s = getState();
    expect(s.loading).toBe(true);
    expect(s.loadingMore).toBe(false);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls[0]).toEqual([
      "comment_list",
      { resourceKind: "song", resourceId: 10, sort: "recommend", page: 1, limit: 20 },
    ]);
    expect(Object.keys(invokeMock.mock.calls[0]![1] as object)).toEqual([
      "resourceKind",
      "resourceId",
      "sort",
      "page",
      "limit",
    ]);

    // While the first page is loading there is nothing to paginate.
    await getState().loadMore();
    expect(invokeMock).toHaveBeenCalledTimes(1);

    d.resolve(
      makePage([...makeRange(1, 10), ...makeRange(1, 10), ...makeRange(11, 10)], {
        totalCount: 40,
        hasMore: true,
        cursor: "c2",
      }),
    );
    await p;
    s = getState();
    expect(s.loading).toBe(false);
    expect(ids(s.comments)).toEqual(ids(makeRange(1, 20))); // duplicates removed, order kept
    expect(s.totalCount).toBe(40);
    expect(s.cursor).toBe("c2");
    expect(s.hasMore).toBe(true);
    expect(s.error).toBeNull();
  });

  it("切换到已有列表的不同资源也会在响应前清空旧列表", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1, title: "A" });
    expect(getState().comments).toHaveLength(20);

    const d = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(d.promise);
    const p = getState().setResource({ resourceKind: "song", resourceId: 2, title: "B" });
    const s = getState();
    expect(s.resourceId).toBe(2);
    expect(s.resourceTitle).toBe("B");
    expect(s.comments).toEqual([]);
    expect(s.totalCount).toBe(0);
    expect(s.cursor).toBeNull();
    expect(s.hasMore).toBe(false);
    expect(s.loading).toBe(true);
    expect(s.replies).toEqual({});

    d.resolve(makePage(makeRange(300, 20), { totalCount: 22, hasMore: true, cursor: "b2" }));
    await p;
    expect(ids(getState().comments)).toEqual(ids(makeRange(300, 20)));
    expect(getState().totalCount).toBe(22);
  });
});

describe("comments store · 竞态（请求代次）", () => {
  it("切歌竞态：A 慢、B 先返回，A 晚到不覆盖 B", async () => {
    setTauriEnv(true);
    const pending = new Map<number, Deferred<CommentPage>>();
    invokeMock.mockImplementation((cmd: string, args: { resourceId: number }) => {
      expect(cmd).toBe("comment_list");
      const d = deferred<CommentPage>();
      pending.set(args.resourceId, d);
      return d.promise;
    });

    const pA = getState().setResource({ resourceKind: "song", resourceId: 101, title: "A" });
    const pB = getState().setResource({ resourceKind: "song", resourceId: 202, title: "B" });
    expect([...pending.keys()]).toEqual([101, 202]);
    expect(getState().resourceId).toBe(202);
    expect(getState().comments).toEqual([]);
    expect(getState().loading).toBe(true);

    // Newer target resolves first.
    pending
      .get(202)!
      .resolve(makePage(makeRange(500, 20), { totalCount: 77, hasMore: true, cursor: "b2" }));
    await pB;
    let s = getState();
    expect(s.resourceId).toBe(202);
    expect(ids(s.comments)).toEqual(ids(makeRange(500, 20)));
    expect(s.totalCount).toBe(77);
    expect(s.cursor).toBe("b2");
    expect(s.hasMore).toBe(true);
    expect(s.loading).toBe(false);

    // Stale response for A arrives later and must change nothing.
    pending
      .get(101)!
      .resolve(makePage(makeRange(900, 20), { totalCount: 11, hasMore: false, cursor: null }));
    await pA;
    s = getState();
    expect(s.resourceId).toBe(202);
    expect(s.resourceTitle).toBe("B");
    expect(ids(s.comments)).toEqual(ids(makeRange(500, 20)));
    expect(s.totalCount).toBe(77);
    expect(s.cursor).toBe("b2");
    expect(s.hasMore).toBe(true);
    expect(s.loading).toBe(false);
    expect(s.error).toBeNull();
    expect(s.loadMoreError).toBeNull();
  });

  it("openDrawer 切歌竞态：B 先返回后 A 晚到不覆盖 B", async () => {
    setTauriEnv(true);
    const pending = new Map<number, Deferred<CommentPage>>();
    invokeMock.mockImplementation((_cmd: string, args: { resourceId: number }) => {
      const d = deferred<CommentPage>();
      pending.set(args.resourceId, d);
      return d.promise;
    });

    getState().openDrawer({ resourceKind: "playlist", resourceId: 11, title: "A" });
    getState().openDrawer({ resourceKind: "playlist", resourceId: 22, title: "B" });
    expect([...pending.keys()]).toEqual([11, 22]);

    pending
      .get(22)!
      .resolve(makePage(makeRange(220, 20), { totalCount: 44, hasMore: true, cursor: "b2" }));
    await flush();
    pending
      .get(11)!
      .resolve(makePage(makeRange(110, 20), { totalCount: 99, hasMore: false, cursor: null }));
    await flush();

    const s = getState();
    expect(s.drawerOpen).toBe(true);
    expect(s.resourceId).toBe(22);
    expect(s.resourceTitle).toBe("B");
    expect(ids(s.comments)).toEqual(ids(makeRange(220, 20)));
    expect(s.totalCount).toBe(44);
    expect(s.cursor).toBe("b2");
    expect(s.hasMore).toBe(true);
    expect(s.loading).toBe(false);
    expect(s.error).toBeNull();
  });

  it("切排序竞态：hot 请求晚于 latest 返回时不覆盖 latest；同排序不重复请求", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 30, hasMore: true, cursor: "r2" }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1, title: "R" });

    const dHot = deferred<CommentPage>();
    const dLatest = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(dHot.promise).mockReturnValueOnce(dLatest.promise);

    const pHot = getState().setSort("hot");
    let s = getState();
    expect(s.sort).toBe("hot");
    expect(s.comments).toEqual([]);
    expect(s.totalCount).toBe(0);
    expect(s.cursor).toBeNull();
    expect(s.hasMore).toBe(false);
    expect(s.loading).toBe(true);
    expect(s.replies).toEqual({});
    expect(s.error).toBeNull();
    expect((invokeMock.mock.calls.at(-1)![1] as { sort: string }).sort).toBe("hot");

    const pLatest = getState().setSort("latest");
    expect(getState().sort).toBe("latest");
    expect(getState().loading).toBe(true);
    expect((invokeMock.mock.calls.at(-1)![1] as { sort: string }).sort).toBe("latest");
    expect(callsOf("comment_list")).toHaveLength(3);

    dLatest.resolve(
      makePage(makeRange(300, 20), { totalCount: 60, hasMore: true, cursor: "l2" }),
    );
    await pLatest;
    dHot.resolve(makePage(makeRange(100, 20), { totalCount: 99, hasMore: false, cursor: null }));
    await pHot;

    s = getState();
    expect(s.sort).toBe("latest");
    expect(ids(s.comments)).toEqual(ids(makeRange(300, 20)));
    expect(s.totalCount).toBe(60);
    expect(s.cursor).toBe("l2");
    expect(s.hasMore).toBe(true);
    expect(s.loading).toBe(false);
    expect(s.error).toBeNull();

    const callsBefore = invokeMock.mock.calls.length;
    await getState().setSort("latest");
    expect(invokeMock.mock.calls.length).toBe(callsBefore);
    expect(s.loading).toBe(false);
  });

  it("切排序清空旧列表与 replies；旧排序的晚到响应不复活旧数据", async () => {
    setTauriEnv(true);
    serveDemoData();
    await getState().setResource({ resourceKind: "song", resourceId: 42, title: "R" });
    const firstId = getState().comments[0]!.commentId;
    await getState().toggleReplies(firstId);
    expect(Object.keys(getState().replies)).toHaveLength(1);

    // Intercept the next comment_list with a deferred so we can inspect the reset state.
    const d = deferred<CommentPage>();
    const demoImpl = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementationOnce((cmd: string, args: Record<string, unknown>) =>
      cmd === "comment_list" ? d.promise : demoImpl(cmd, args),
    );
    const pHot = getState().setSort("hot");
    const during = getState();
    expect(during.sort).toBe("hot");
    expect(during.comments).toEqual([]);
    expect(during.replies).toEqual({});
    expect(during.totalCount).toBe(0);
    expect(during.cursor).toBeNull();
    expect(during.hasMore).toBe(false);
    expect(during.loading).toBe(true);

    d.resolve(createDemoCommentPage("song", 42, "hot", null, 20));
    await pHot;
    const s = getState();
    expect(s.sort).toBe("hot");
    expect(s.loading).toBe(false);
    expect(ids(s.comments)).toEqual(
      ids(createDemoCommentPage("song", 42, "hot", null, 20).comments),
    );
    expect(s.replies).toEqual({});
    expect(s.error).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* loadMore                                                            */
/* ------------------------------------------------------------------ */

describe("comments store · loadMore 分页", () => {
  it("loadMore 发送 cursor + 估算 page；失败保留列表/hasMore/cursor 并给出 loadMoreError，重试成功后去重追加", async () => {
    setTauriEnv(true);
    const first = makeRange(1000, 20);
    invokeMock.mockResolvedValueOnce(
      makePage(first, { totalCount: 45, hasMore: true, cursor: "c2" }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1, title: "R" });

    invokeMock.mockRejectedValueOnce("网络开小差了，请稍后再试");
    await getState().loadMore();
    let s = getState();
    expect(s.comments).toHaveLength(20);
    expect(ids(s.comments)).toEqual(ids(first));
    expect(s.hasMore).toBe(true);
    expect(s.cursor).toBe("c2");
    expect(s.totalCount).toBe(45);
    expect(s.loadingMore).toBe(false);
    expect(s.loadMoreError).toBe("网络开小差了，请稍后再试");
    expect(s.error).toBeNull(); // first-page error slot untouched
    expect(invokeMock.mock.calls.at(-1)).toEqual([
      "comment_list",
      { resourceKind: "song", resourceId: 1, sort: "recommend", cursor: "c2", page: 2, limit: 20 },
    ]);

    // Retry succeeds. The page repeats ids 1015..1019 (already loaded), adds
    // 1020..1039, and repeats one id inside itself.
    const second = [...makeRange(1015, 5), ...makeRange(1020, 20)];
    second.splice(21, 0, second[0]!);
    invokeMock.mockResolvedValueOnce(
      makePage(second, { totalCount: 45, hasMore: false, cursor: null }),
    );
    await getState().loadMore();
    s = getState();
    expect(s.loadMoreError).toBeNull();
    expect(s.loadingMore).toBe(false);
    expect(s.error).toBeNull();
    expect(s.comments).toHaveLength(40);
    expect(new Set(ids(s.comments)).size).toBe(40);
    expect(ids(s.comments).slice(0, 20)).toEqual(ids(first));
    expect(ids(s.comments).slice(20)).toEqual(ids(makeRange(1020, 20)));
    expect(s.hasMore).toBe(false);
    expect(s.cursor).toBeNull();
    expect(s.totalCount).toBe(45);

    // Exhausted: further calls are no-ops.
    const callsBefore = invokeMock.mock.calls.length;
    await getState().loadMore();
    expect(invokeMock.mock.calls.length).toBe(callsBefore);
  });

  it("loadMore 的错误文案：Error.message 原样、空对象回退到默认提示", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 60, hasMore: true, cursor: "c2" }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1 });

    invokeMock.mockRejectedValueOnce(new Error("网关超时"));
    await getState().loadMore();
    let s = getState();
    expect(s.loadMoreError).toBe("网关超时");
    expect(s.loadingMore).toBe(false);
    expect(s.comments).toHaveLength(20);
    expect(s.hasMore).toBe(true);
    expect(s.cursor).toBe("c2");

    invokeMock.mockRejectedValueOnce({ code: 500 });
    await getState().loadMore();
    s = getState();
    expect(s.loadMoreError).toBe("加载更多评论失败");
    expect(s.loadingMore).toBe(false);
    expect(s.comments).toHaveLength(20);
    expect(s.hasMore).toBe(true);
    expect(s.cursor).toBe("c2");
    expect(s.error).toBeNull();

    // Success clears loadMoreError.
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(21, 20), { totalCount: 60, hasMore: true, cursor: "c3" }),
    );
    await getState().loadMore();
    s = getState();
    expect(s.loadMoreError).toBeNull();
    expect(s.comments).toHaveLength(40);
    expect(s.cursor).toBe("c3");
    expect(s.hasMore).toBe(true);
  });

  it("loadingMore 期间重复调用 loadMore 只发一次 invoke、只追加一次", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 60, hasMore: true, cursor: "c2" }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1 });
    invokeMock.mockClear();

    const d = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(d.promise);
    const p1 = getState().loadMore();
    expect(getState().loadingMore).toBe(true);
    expect(getState().loadMoreError).toBeNull();
    const p2 = getState().loadMore();
    const p3 = getState().loadMore();
    expect(getState().loadingMore).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    d.resolve(makePage(makeRange(21, 20), { totalCount: 60, hasMore: true, cursor: "c3" }));
    await Promise.all([p1, p2, p3]);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    const s = getState();
    expect(s.comments).toHaveLength(40);
    expect(new Set(ids(s.comments)).size).toBe(40);
    expect(s.cursor).toBe("c3");
    expect(s.hasMore).toBe(true);
    expect(s.loadingMore).toBe(false);
  });

  it("游标不前进（相同或为空）或本页无新增时 hasMore 归 false，避免死循环", async () => {
    setTauriEnv(true);

    // (1) same cursor even though backend still says hasMore
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 100, hasMore: true, cursor: "c2" }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1 });
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(21, 20), { totalCount: 100, hasMore: true, cursor: "c2" }),
    );
    await getState().loadMore();
    let s = getState();
    expect(s.comments).toHaveLength(40);
    expect(s.hasMore).toBe(false);
    let callsBefore = invokeMock.mock.calls.length;
    await getState().loadMore();
    expect(invokeMock.mock.calls.length).toBe(callsBefore);

    // (2) empty cursor with hasMore true → normalized to null, stop
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(100, 20), { totalCount: 100, hasMore: true, cursor: "c2" }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 2 });
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(120, 20), { totalCount: 100, hasMore: true, cursor: "" }),
    );
    await getState().loadMore();
    s = getState();
    expect(s.comments).toHaveLength(40);
    expect(s.cursor).toBeNull();
    expect(s.hasMore).toBe(false);
    callsBefore = invokeMock.mock.calls.length;
    await getState().loadMore();
    expect(invokeMock.mock.calls.length).toBe(callsBefore);

    // (3) page contains only already-seen ids → no growth, stop
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(200, 20), { totalCount: 100, hasMore: true, cursor: "c2" }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 3 });
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(200, 20), { totalCount: 100, hasMore: true, cursor: "c3" }),
    );
    await getState().loadMore();
    s = getState();
    expect(s.comments).toHaveLength(20);
    expect(s.cursor).toBe("c3");
    expect(s.hasMore).toBe(false);
    callsBefore = invokeMock.mock.calls.length;
    await getState().loadMore();
    expect(invokeMock.mock.calls.length).toBe(callsBefore);
  });

  it("loadMore 进行中切换资源：旧分页响应被丢弃，不污染新资源", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 60, hasMore: true, cursor: "c2" }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1, title: "A" });

    const dMore = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(dMore.promise);
    const pMore = getState().loadMore();
    expect(getState().loadingMore).toBe(true);

    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(500, 20), { totalCount: 21, hasMore: true, cursor: "b2" }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 2, title: "B" });
    // New resource's first page landed; the old loadMore now resolves with junk.
    dMore.resolve(makePage(makeRange(900, 20), { totalCount: 999, hasMore: true, cursor: "old3" }));
    await pMore;

    const s = getState();
    expect(s.resourceId).toBe(2);
    expect(ids(s.comments)).toEqual(ids(makeRange(500, 20)));
    expect(s.totalCount).toBe(21);
    expect(s.cursor).toBe("b2");
    expect(s.hasMore).toBe(true);
    expect(s.loadingMore).toBe(false);
    expect(s.loadMoreError).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* First page / refresh failures                                       */
/* ------------------------------------------------------------------ */

describe("comments store · 首屏与刷新失败", () => {
  it("首次加载失败：error 非空、comments 为空（不伪装成无评论），重试成功后清错", async () => {
    setTauriEnv(true);
    invokeMock.mockRejectedValueOnce("评论接口返回错误 460");
    await getState().setResource({ resourceKind: "song", resourceId: 8, title: "失败" });
    let s = getState();
    expect(s.loading).toBe(false);
    expect(s.loadingMore).toBe(false);
    expect(s.error).toBe("评论接口返回错误 460");
    expect(s.comments).toEqual([]);
    expect(s.totalCount).toBe(0);
    expect(s.hasMore).toBe(false);
    expect(s.cursor).toBeNull();

    // Non-Error / non-string rejection → readable fallback, still an error.
    invokeMock.mockRejectedValueOnce({ code: 500 });
    await getState().refresh();
    s = getState();
    expect(s.error).toBe("加载评论失败");
    expect(s.loading).toBe(false);
    expect(s.comments).toEqual([]);

    // Error instance → message preserved.
    invokeMock.mockRejectedValueOnce(new Error("请求被取消"));
    await getState().refresh();
    expect(getState().error).toBe("请求被取消");
    expect(getState().comments).toEqual([]);

    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    await getState().refresh();
    s = getState();
    expect(s.error).toBeNull();
    expect(s.loading).toBe(false);
    expect(ids(s.comments)).toEqual(ids(makeRange(1, 20)));
    expect(s.totalCount).toBe(20);
    expect(s.hasMore).toBe(false);
  });

  it("refresh 保留旧列表直到新数据返回；刷新失败不清空已有 comments 与分页状态", async () => {
    setTauriEnv(true);
    const old = makeRange(1, 20);
    invokeMock.mockResolvedValueOnce(
      makePage(old, { totalCount: 30, hasMore: true, cursor: "c2" }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1 });

    const d = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(d.promise);
    const p = getState().refresh();
    let s = getState();
    expect(s.loading).toBe(true);
    expect(ids(s.comments)).toEqual(ids(old)); // old list still visible
    expect(s.cursor).toBe("c2"); // old cursor kept until the new page lands
    expect(s.hasMore).toBe(true);
    expect(s.totalCount).toBe(30);
    // loadMore is blocked while the refresh is in flight.
    const callsBefore = invokeMock.mock.calls.length;
    await getState().loadMore();
    expect(invokeMock.mock.calls.length).toBe(callsBefore);

    d.resolve(makePage(makeRange(200, 20), { totalCount: 21, hasMore: true, cursor: "n2" }));
    await p;
    s = getState();
    expect(s.loading).toBe(false);
    expect(ids(s.comments)).toEqual(ids(makeRange(200, 20)));
    expect(s.totalCount).toBe(21);
    expect(s.cursor).toBe("n2");
    expect(s.hasMore).toBe(true);
    expect(s.error).toBeNull();

    // Refresh fails → old list, cursor and hasMore survive; error is exposed.
    invokeMock.mockRejectedValueOnce(new Error("刷新超时"));
    await getState().refresh();
    s = getState();
    expect(s.error).toBe("刷新超时");
    expect(s.loading).toBe(false);
    expect(ids(s.comments)).toEqual(ids(makeRange(200, 20)));
    expect(s.totalCount).toBe(21);
    expect(s.cursor).toBe("n2");
    expect(s.hasMore).toBe(true);
  });

  it("畸形响应（缺少 comments 数组）按失败处理，不当作空评论", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce({ totalCount: 5, hasMore: false, cursor: null } as never);
    await getState().setResource({ resourceKind: "song", resourceId: 1 });
    const s = getState();
    expect(s.loading).toBe(false);
    expect(s.error).toBe("评论数据格式异常");
    expect(s.comments).toEqual([]);
    expect(s.totalCount).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* Floors in Tauri mode                                                */
/* ------------------------------------------------------------------ */

describe("comments store · Tauri 模式楼层", () => {
  it("展开 / 加载更多 / 折叠缓存 / 空楼层，且请求参数正确", async () => {
    setTauriEnv(true);
    serveDemoData();
    await getState().setResource({ resourceKind: "song", resourceId: 42, title: "R" });
    let s = getState();
    expect(s.comments).toHaveLength(20); // Tauri first page uses limit 20
    const empty = s.comments.find((c) => c.commentId % 5 === 0)!;
    const single = s.comments.find((c) => c.commentId % 5 === 1)!;
    const many = s.comments.find((c) => c.commentId % 5 === 3)!;
    const five = s.comments.find((c) => c.commentId % 5 === 4)!;
    expect([empty, single, many, five].every(Boolean)).toBe(true);

    // --- empty floor ---
    await getState().toggleReplies(empty.commentId);
    s = getState();
    let floor = s.replies[String(empty.commentId)]!;
    expect(floor).toEqual({
      commentId: empty.commentId,
      comments: [],
      totalCount: 0,
      cursor: null,
      hasMore: false,
      loading: false,
      loadingMore: false,
      expanded: true,
      error: null,
      loadMoreError: null,
    });
    expect(callsOf("comment_floor").at(-1)).toEqual([
      "comment_floor",
      { resourceKind: "song", resourceId: 42, parentCommentId: empty.commentId, page: 1, limit: 10 },
    ]);

    // --- collapse keeps cache; re-expand reuses it without invoke ---
    const invokesBefore = invokeMock.mock.calls.length;
    await getState().toggleReplies(empty.commentId);
    expect(getState().replies[String(empty.commentId)]!.expanded).toBe(false);
    expect(getState().replies[String(empty.commentId)]!.comments).toEqual([]);
    await getState().toggleReplies(empty.commentId);
    floor = getState().replies[String(empty.commentId)]!;
    expect(floor.expanded).toBe(true);
    expect(floor.loading).toBe(false);
    expect(invokeMock.mock.calls.length).toBe(invokesBefore);

    // --- single reply ---
    await getState().toggleReplies(single.commentId);
    floor = getState().replies[String(single.commentId)]!;
    expect(floor.comments).toHaveLength(1);
    expect(floor.totalCount).toBe(1);
    expect(floor.hasMore).toBe(false);
    expect(floor.cursor).toBeNull();
    expect(floor.error).toBeNull();

    // --- 5 replies on one page ---
    await getState().toggleReplies(five.commentId);
    floor = getState().replies[String(five.commentId)]!;
    expect(floor.comments).toHaveLength(5);
    expect(floor.hasMore).toBe(false);

    // --- 12 replies → 10 + 2 ---
    const key = String(many.commentId);
    await getState().toggleReplies(many.commentId);
    floor = getState().replies[key]!;
    expect(floor.expanded).toBe(true);
    expect(floor.loading).toBe(false);
    expect(floor.loadingMore).toBe(false);
    expect(floor.comments).toHaveLength(10);
    expect(floor.totalCount).toBe(12);
    expect(floor.hasMore).toBe(true);
    expect(floor.cursor).toBe("2");
    expect(floor.error).toBeNull();

    await getState().loadMoreReplies(many.commentId);
    floor = getState().replies[key]!;
    expect(floor.comments).toHaveLength(12);
    expect(new Set(ids(floor.comments)).size).toBe(12);
    expect(floor.hasMore).toBe(false);
    expect(floor.cursor).toBeNull();
    expect(floor.loadingMore).toBe(false);
    expect(floor.loadMoreError).toBeNull();
    expect(floor.totalCount).toBe(12);
    expect(callsOf("comment_floor").at(-1)).toEqual([
      "comment_floor",
      {
        resourceKind: "song",
        resourceId: 42,
        parentCommentId: many.commentId,
        cursor: "2",
        page: 2,
        limit: 10,
      },
    ]);

    // Exhausted floor: further loadMoreReplies is a no-op.
    const callsBefore = invokeMock.mock.calls.length;
    await getState().loadMoreReplies(many.commentId);
    expect(invokeMock.mock.calls.length).toBe(callsBefore);

    // Collapse clears loadMoreError, keeps replies cached.
    await getState().collapseReplies(many.commentId);
    floor = getState().replies[key]!;
    expect(floor.expanded).toBe(false);
    expect(floor.loadMoreError).toBeNull();
    expect(floor.comments).toHaveLength(12);

    // Unknown floor → no-op.
    await getState().loadMoreReplies(123_456_789);
    expect(getState().replies["123456789"]).toBeUndefined();
    getState().collapseReplies(123_456_789); // must not throw
    expect(getState().replies["123456789"]).toBeUndefined();
  });

  it("楼层首屏失败：loading 结束、error 可读；折叠后再次展开重试成功", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1 });
    const parentId = 5;
    const key = String(parentId);

    invokeMock.mockRejectedValueOnce("楼层接口限流 460");
    await getState().toggleReplies(parentId);
    let floor = getState().replies[key]!;
    expect(floor.loading).toBe(false);
    expect(floor.error).toBe("楼层接口限流 460");
    expect(floor.expanded).toBe(true);
    expect(floor.comments).toEqual([]);
    expect(floor.hasMore).toBe(false);

    // error state is expanded → first toggle collapses, second retries.
    await getState().toggleReplies(parentId);
    expect(getState().replies[key]!.expanded).toBe(false);
    invokeMock.mockRejectedValueOnce({ code: 500 });
    await getState().toggleReplies(parentId);
    floor = getState().replies[key]!;
    expect(floor.loading).toBe(false);
    expect(floor.error).toBe("加载回复失败");
    expect(floor.expanded).toBe(true);
    expect(floor.comments).toEqual([]);

    await getState().toggleReplies(parentId); // collapse
    invokeMock.mockResolvedValueOnce(
      makePage([makeComment(parentId * 100 + 1), makeComment(parentId * 100 + 2)], {
        totalCount: 2,
        hasMore: false,
        cursor: null,
      }),
    );
    await getState().toggleReplies(parentId);
    floor = getState().replies[key]!;
    expect(floor.loading).toBe(false);
    expect(floor.error).toBeNull();
    expect(floor.expanded).toBe(true);
    expect(floor.comments).toHaveLength(2);
    expect(floor.totalCount).toBe(2);
    expect(floor.hasMore).toBe(false);
    expect(floor.cursor).toBeNull();
  });

  it("楼层 loading 期间重复 toggle 不重复请求；加载中折叠后结果仍进缓存但保持折叠", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1 });
    const key = "7";
    const d = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(d.promise);

    const p1 = getState().toggleReplies(7);
    expect(getState().replies[key]!.loading).toBe(true);
    expect(getState().replies[key]!.expanded).toBe(true);
    expect(callsOf("comment_floor")).toHaveLength(1);

    const p2 = getState().toggleReplies(7); // already loading → just keep it expanded
    expect(callsOf("comment_floor")).toHaveLength(1);
    await p2;

    // Collapse while the first page is still in flight.
    getState().collapseReplies(7);
    expect(getState().replies[key]!.expanded).toBe(false);
    expect(getState().replies[key]!.loading).toBe(true);

    d.resolve(makePage(makeRange(701, 10), { totalCount: 12, hasMore: true, cursor: "2" }));
    await p1;
    const floor = getState().replies[key]!;
    expect(floor.loading).toBe(false);
    expect(floor.expanded).toBe(false); // user collapsed: stays collapsed
    expect(floor.comments).toHaveLength(10);
    expect(floor.hasMore).toBe(true);
    expect(floor.cursor).toBe("2");
    expect(callsOf("comment_floor")).toHaveLength(1);

    // Re-expand serves the cache, no new invoke.
    await getState().toggleReplies(7);
    expect(getState().replies[key]!.expanded).toBe(true);
    expect(callsOf("comment_floor")).toHaveLength(1);
  });

  it("loadMoreReplies 失败保留已加载回复/hasMore/cursor，重试成功追加；重复调用只发一次", async () => {
    setTauriEnv(true);
    serveDemoData();
    await getState().setResource({ resourceKind: "song", resourceId: 42 });
    const many = getState().comments.find((c) => c.commentId % 5 === 3)!;
    const key = String(many.commentId);
    await getState().toggleReplies(many.commentId);

    invokeMock.mockRejectedValueOnce("楼层加载超时");
    await getState().loadMoreReplies(many.commentId);
    let floor = getState().replies[key]!;
    expect(floor.loadingMore).toBe(false);
    expect(floor.loadMoreError).toBe("楼层加载超时");
    expect(floor.error).toBeNull();
    expect(floor.comments).toHaveLength(10);
    expect(floor.hasMore).toBe(true);
    expect(floor.cursor).toBe("2");
    expect(floor.expanded).toBe(true);
    expect(floor.totalCount).toBe(12);

    invokeMock.mockRejectedValueOnce({});
    await getState().loadMoreReplies(many.commentId);
    floor = getState().replies[key]!;
    expect(floor.loadMoreError).toBe("加载更多回复失败");
    expect(floor.comments).toHaveLength(10);
    expect(floor.hasMore).toBe(true);

    // Manual deferred retry: while loadingMore, a duplicate call is a no-op.
    const d = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(d.promise);
    const callsBefore = invokeMock.mock.calls.length;
    const p1 = getState().loadMoreReplies(many.commentId);
    expect(getState().replies[key]!.loadingMore).toBe(true);
    expect(getState().replies[key]!.loadMoreError).toBeNull();
    const p2 = getState().loadMoreReplies(many.commentId);
    expect(invokeMock.mock.calls.length).toBe(callsBefore + 1);
    d.resolve(createDemoFloorPage(many.commentId, "2", 10));
    await Promise.all([p1, p2]);
    expect(invokeMock.mock.calls.length).toBe(callsBefore + 1);
    floor = getState().replies[key]!;
    expect(floor.loadingMore).toBe(false);
    expect(floor.loadMoreError).toBeNull();
    expect(floor.comments).toHaveLength(12);
    expect(new Set(ids(floor.comments)).size).toBe(12);
    expect(floor.hasMore).toBe(false);
    expect(floor.cursor).toBeNull();
  });

  it("楼层翻页游标不前进（相同或空）或无新增时 hasMore 归 false", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1 });

    // (1) same cursor, backend still says hasMore
    const parentA = 5;
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(501, 10), { totalCount: 30, hasMore: true, cursor: "2" }),
    );
    await getState().toggleReplies(parentA);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(511, 10), { totalCount: 30, hasMore: true, cursor: "2" }),
    );
    await getState().loadMoreReplies(parentA);
    let floor = getState().replies[String(parentA)]!;
    expect(floor.comments).toHaveLength(20);
    expect(floor.hasMore).toBe(false);
    let callsBefore = invokeMock.mock.calls.length;
    await getState().loadMoreReplies(parentA);
    expect(invokeMock.mock.calls.length).toBe(callsBefore);

    // (2) empty cursor with hasMore true → stop, cursor null
    const parentB = 6;
    invokeMock.mockResolvedValueOnce(
      makePage([], { totalCount: 30, hasMore: true, cursor: "" }),
    );
    await getState().toggleReplies(parentB);
    floor = getState().replies[String(parentB)]!;
    expect(floor.comments).toEqual([]);
    expect(floor.cursor).toBeNull();
    expect(floor.hasMore).toBe(false);
    expect(floor.loading).toBe(false);

    // (3) page with only duplicates → no growth, stop
    const parentC = 7;
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(701, 5), { totalCount: 30, hasMore: true, cursor: "2" }),
    );
    await getState().toggleReplies(parentC);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(701, 5), { totalCount: 30, hasMore: true, cursor: "3" }),
    );
    await getState().loadMoreReplies(parentC);
    floor = getState().replies[String(parentC)]!;
    expect(floor.comments).toHaveLength(5);
    expect(floor.cursor).toBe("3");
    expect(floor.hasMore).toBe(false);
    callsBefore = invokeMock.mock.calls.length;
    await getState().loadMoreReplies(parentC);
    expect(invokeMock.mock.calls.length).toBe(callsBefore);
  });

  it("首屏楼层 hasMore=true 但该页为空 → hasMore 归 false，loading 结束", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1 });
    invokeMock.mockResolvedValueOnce(
      makePage([], { totalCount: 5, hasMore: true, cursor: "2" }),
    );
    await getState().toggleReplies(9);
    const floor = getState().replies["9"]!;
    expect(floor.loading).toBe(false);
    expect(floor.comments).toEqual([]);
    expect(floor.totalCount).toBe(5);
    expect(floor.hasMore).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* Resource switch / refresh interplay with floors                     */
/* ------------------------------------------------------------------ */

describe("comments store · 切歌与楼层缓存", () => {
  it("切歌清空 replies；旧资源的楼层晚到被丢弃", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1, title: "A" });

    const oldFloor = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(oldFloor.promise);
    const pFloor = getState().toggleReplies(1);
    expect(getState().replies["1"]!.loading).toBe(true);

    const dListB = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(dListB.promise);
    const pB = getState().setResource({ resourceKind: "song", resourceId: 2, title: "B" });
    let s = getState();
    expect(s.resourceId).toBe(2);
    expect(s.comments).toEqual([]);
    expect(s.replies).toEqual({});
    expect(s.loading).toBe(true);

    // Late floor response for A resolves while B is still loading → dropped.
    oldFloor.resolve(makePage(makeRange(200, 10), { totalCount: 12, hasMore: true, cursor: "2" }));
    await pFloor;
    expect(getState().replies).toEqual({});

    const pageB = makeRange(500, 20);
    dListB.resolve(makePage(pageB, { totalCount: 25, hasMore: true, cursor: "b2" }));
    await pB;
    s = getState();
    expect(s.resourceId).toBe(2);
    expect(s.resourceTitle).toBe("B");
    expect(ids(s.comments)).toEqual(ids(pageB));
    expect(s.totalCount).toBe(25);
    expect(s.cursor).toBe("b2");
    expect(s.hasMore).toBe(true);
    expect(s.replies).toEqual({});
    expect(s.error).toBeNull();
    expect(s.loadingMore).toBe(false);
  });

  it("楼层 loadMoreReplies 进行中切歌：旧响应被丢弃", async () => {
    setTauriEnv(true);
    serveDemoData();
    await getState().setResource({ resourceKind: "song", resourceId: 42 });
    const many = getState().comments.find((c) => c.commentId % 5 === 3)!;
    await getState().toggleReplies(many.commentId);

    const dMore = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(dMore.promise);
    const pMore = getState().loadMoreReplies(many.commentId);
    expect(getState().replies[String(many.commentId)]!.loadingMore).toBe(true);

    await getState().setResource({ resourceKind: "song", resourceId: 43 });
    dMore.resolve(createDemoFloorPage(many.commentId, "2", 10));
    await pMore;
    expect(getState().replies).toEqual({});
    expect(getState().resourceId).toBe(43);
    expect(getState().comments).toHaveLength(20);
  });

  it("refresh 成功后保留仍存在的父评论楼层缓存，清理已消失父评论的楼层", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1 });

    invokeMock.mockResolvedValueOnce(
      makePage([makeComment(101), makeComment(102)], { totalCount: 2, hasMore: false, cursor: null }),
    );
    await getState().toggleReplies(1);
    invokeMock.mockResolvedValueOnce(
      makePage([makeComment(301)], { totalCount: 1, hasMore: false, cursor: null }),
    );
    await getState().toggleReplies(3);
    expect(Object.keys(getState().replies).sort()).toEqual(["1", "3"]);

    // Refresh: comment 3 disappeared, the rest (including 1) still there.
    const refreshed = makeRange(1, 20).filter((c) => c.commentId !== 3);
    invokeMock.mockResolvedValueOnce(
      makePage(refreshed, { totalCount: refreshed.length, hasMore: false, cursor: null }),
    );
    await getState().refresh();
    const s = getState();
    expect(Object.keys(s.replies)).toEqual(["1"]);
    expect(s.replies["1"]!.comments).toHaveLength(2);
    expect(s.replies["1"]!.expanded).toBe(true);
    expect(s.replies["3"]).toBeUndefined();
    expect(ids(s.comments)).toEqual(ids(refreshed));
    expect(s.error).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* closeDrawer / reset                                                 */
/* ------------------------------------------------------------------ */

describe("comments store · closeDrawer 与 reset", () => {
  it("closeDrawer 保留已加载数据与完成楼层；在飞列表与楼层请求被丢弃；重开同目标不重复请求", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 1, title: "A" });

    invokeMock.mockResolvedValueOnce(
      makePage([makeComment(201)], { totalCount: 1, hasMore: false, cursor: null }),
    );
    await getState().toggleReplies(2);
    expect(getState().replies["2"]!.comments).toHaveLength(1);

    // In-flight floor (comment 5) + in-flight refresh.
    const dFloor = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(dFloor.promise);
    const pFloor = getState().toggleReplies(5);
    expect(getState().replies["5"]!.loading).toBe(true);
    const dRefresh = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(dRefresh.promise);
    const pRefresh = getState().refresh();
    expect(getState().loading).toBe(true);

    getState().closeDrawer();
    let s = getState();
    expect(s.drawerOpen).toBe(false);
    expect(s.loading).toBe(false);
    expect(s.loadingMore).toBe(false);
    expect(s.comments).toHaveLength(20); // cached list kept for reopen
    expect(s.totalCount).toBe(20);
    expect(s.replies["5"]).toBeUndefined(); // unfinished floor dropped
    expect(s.replies["2"]!.comments).toHaveLength(1); // finished floor kept

    dFloor.resolve(makePage([makeComment(501)], { totalCount: 1, hasMore: false, cursor: null }));
    dRefresh.resolve(makePage(makeRange(700, 20), { totalCount: 99, hasMore: true, cursor: "z2" }));
    await Promise.all([pFloor, pRefresh]);
    s = getState();
    expect(s.drawerOpen).toBe(false);
    expect(ids(s.comments)).toEqual(ids(makeRange(1, 20)));
    expect(s.totalCount).toBe(20);
    expect(s.cursor).toBeNull();
    expect(s.hasMore).toBe(false);
    expect(s.replies["5"]).toBeUndefined();
    expect(s.replies["2"]!.comments).toHaveLength(1);
    expect(s.error).toBeNull();
    expect(s.loading).toBe(false);

    // Reopen same target → cached data reused, no new invoke.
    const callsBefore = invokeMock.mock.calls.length;
    getState().openDrawer({ resourceKind: "song", resourceId: 1, title: "A" });
    s = getState();
    expect(s.drawerOpen).toBe(true);
    expect(invokeMock.mock.calls.length).toBe(callsBefore);
    expect(s.comments).toHaveLength(20);

    // The dropped unfinished floor retries cleanly on next expand.
    invokeMock.mockResolvedValueOnce(
      makePage([makeComment(501)], { totalCount: 1, hasMore: false, cursor: null }),
    );
    await getState().toggleReplies(5);
    s = getState();
    expect(s.replies["5"]!.loading).toBe(false);
    expect(s.replies["5"]!.expanded).toBe(true);
    expect(s.replies["5"]!.comments).toHaveLength(1);
    expect(s.replies["5"]!.error).toBeNull();
  });

  it("closeDrawer 时在飞的楼层 loadMore 标记被清除但缓存保留", async () => {
    setTauriEnv(true);
    serveDemoData();
    await getState().setResource({ resourceKind: "song", resourceId: 42 });
    const many = getState().comments.find((c) => c.commentId % 5 === 3)!;
    const key = String(many.commentId);
    await getState().toggleReplies(many.commentId);

    const dMore = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(dMore.promise);
    const pMore = getState().loadMoreReplies(many.commentId);
    expect(getState().replies[key]!.loadingMore).toBe(true);

    getState().closeDrawer();
    let floor = getState().replies[key]!;
    expect(floor.loadingMore).toBe(false);
    expect(floor.comments).toHaveLength(10);
    expect(floor.hasMore).toBe(true);
    expect(floor.cursor).toBe("2");
    expect(floor.expanded).toBe(true);

    dMore.resolve(makePage(makeRange(900, 2), { totalCount: 12, hasMore: false, cursor: null }));
    await pMore;
    floor = getState().replies[key]!;
    expect(floor.comments).toHaveLength(10); // late page discarded
    expect(floor.hasMore).toBe(true);
    expect(floor.cursor).toBe("2");
    expect(floor.loadingMore).toBe(false);
  });

  it("reset 恢复初始数据、清空 replies 并让在飞列表/楼层请求全部失效", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 21, hasMore: true, cursor: "c2" }),
    );
    await getState().setResource({
      resourceKind: "album",
      resourceId: 9,
      title: "T",
      subtitle: "S",
      sort: "latest",
    });
    invokeMock.mockResolvedValueOnce(
      makePage([makeComment(201)], { totalCount: 1, hasMore: false, cursor: null }),
    );
    await getState().toggleReplies(1);
    expect(Object.keys(getState().replies)).toHaveLength(1);

    const dList = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(dList.promise);
    const pList = getState().refresh();
    const dFloor = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(dFloor.promise);
    const pFloor = getState().toggleReplies(2);
    const seqBefore = getState().requestSeq;

    getState().reset();
    let s = getState();
    expect(s.drawerOpen).toBe(false);
    expect(s.resourceKind).toBe("song");
    expect(s.resourceId).toBe(0);
    expect(s.resourceTitle).toBe("");
    expect(s.resourceSubtitle).toBe("");
    expect(s.sort).toBe("recommend");
    expect(s.comments).toEqual([]);
    expect(s.totalCount).toBe(0);
    expect(s.cursor).toBeNull();
    expect(s.hasMore).toBe(false);
    expect(s.loading).toBe(false);
    expect(s.loadingMore).toBe(false);
    expect(s.error).toBeNull();
    expect(s.loadMoreError).toBeNull();
    expect(s.replies).toEqual({});
    expect(s.requestSeq).toBe(seqBefore + 1);

    dList.resolve(makePage(makeRange(300, 20), { totalCount: 20, hasMore: false, cursor: null }));
    dFloor.resolve(makePage([makeComment(201)], { totalCount: 1, hasMore: false, cursor: null }));
    await Promise.all([pList, pFloor]);
    s = getState();
    expect(s.comments).toEqual([]);
    expect(s.totalCount).toBe(0);
    expect(s.cursor).toBeNull();
    expect(s.hasMore).toBe(false);
    expect(s.resourceKind).toBe("song");
    expect(s.resourceId).toBe(0);
    expect(s.sort).toBe("recommend");
    expect(s.replies).toEqual({});
    expect(s.error).toBeNull();
    expect(s.loading).toBe(false);
    expect(s.requestSeq).toBe(seqBefore + 1);

    // After reset a new load still works and is not blocked by the old generation.
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    await getState().setResource({ resourceKind: "song", resourceId: 3, title: "新资源" });
    s = getState();
    expect(s.resourceId).toBe(3);
    expect(s.resourceTitle).toBe("新资源");
    expect(s.comments).toHaveLength(20);
    expect(s.error).toBeNull();
  });

  it("reset 后再次 openDrawer 正常加载（demo 模式）", async () => {
    getState().openDrawer({ resourceKind: "song", resourceId: 42, title: "晴天" });
    await flush();
    expect(getState().comments).toHaveLength(10);
    const oldSeq = getState().requestSeq;

    getState().reset();
    expect(getState().drawerOpen).toBe(false);
    expect(getState().comments).toEqual([]);
    expect(getState().requestSeq).toBe(oldSeq + 1);

    getState().openDrawer({ resourceKind: "song", resourceId: 42, title: "晴天" });
    await flush();
    const s = getState();
    expect(s.drawerOpen).toBe(true);
    expect(s.resourceTitle).toBe("晴天");
    expect(s.comments).toHaveLength(10);
    expect(s.totalCount).toBe(DEMO_COMMENT_TOTAL);
    expect(s.requestSeq).toBeGreaterThan(oldSeq + 1);
  });
});

/* ------------------------------------------------------------------ */
/* openDrawer dedupe & retry (Tauri)                                   */
/* ------------------------------------------------------------------ */

describe("comments store · openDrawer（Tauri 模式）", () => {
  it("同目标加载中/已有数据不重复请求；不同目标清空并加载；失败后同目标重开会重试", async () => {
    setTauriEnv(true);
    const d1 = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(d1.promise);
    getState().openDrawer({
      resourceKind: "song",
      resourceId: 7,
      title: "七里香",
      subtitle: "周杰伦 · 七里香",
    });
    let s = getState();
    expect(s.drawerOpen).toBe(true);
    expect(s.resourceKind).toBe("song");
    expect(s.resourceId).toBe(7);
    expect(s.resourceTitle).toBe("七里香");
    expect(s.resourceSubtitle).toBe("周杰伦 · 七里香");
    expect(s.sort).toBe("recommend");
    expect(s.loading).toBe(true);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock.mock.calls[0]).toEqual([
      "comment_list",
      { resourceKind: "song", resourceId: 7, sort: "recommend", page: 1, limit: 20 },
    ]);

    // Same target while loading → no second request, title kept when omitted.
    getState().openDrawer({ resourceKind: "song", resourceId: 7 });
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(getState().resourceTitle).toBe("七里香");
    expect(getState().resourceSubtitle).toBe("周杰伦 · 七里香");

    d1.resolve(makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }));
    await flush();
    expect(getState().comments).toHaveLength(20);
    expect(getState().loading).toBe(false);

    // Same target with data after close → reopen from cache, no request.
    getState().closeDrawer();
    getState().openDrawer({ resourceKind: "song", resourceId: 7, title: "七里香" });
    s = getState();
    expect(s.drawerOpen).toBe(true);
    expect(s.comments).toHaveLength(20);
    expect(invokeMock).toHaveBeenCalledTimes(1);

    // Different target → list cleared immediately, exactly one new request.
    const d2 = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(d2.promise);
    getState().openDrawer({ resourceKind: "album", resourceId: 3, title: "专辑" });
    s = getState();
    expect(s.resourceKind).toBe("album");
    expect(s.resourceId).toBe(3);
    expect(s.resourceTitle).toBe("专辑");
    expect(s.resourceSubtitle).toBe("");
    expect(s.comments).toEqual([]);
    expect(s.totalCount).toBe(0);
    expect(s.cursor).toBeNull();
    expect(s.hasMore).toBe(false);
    expect(s.loading).toBe(true);
    expect(s.replies).toEqual({});
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(invokeMock.mock.calls[1]![1]).toEqual({
      resourceKind: "album",
      resourceId: 3,
      sort: "recommend",
      page: 1,
      limit: 20,
    });

    d2.reject("服务繁忙");
    await flush();
    s = getState();
    expect(s.loading).toBe(false);
    expect(s.error).toBe("服务繁忙");
    expect(s.comments).toEqual([]);
    expect(s.loadingMore).toBe(false);

    // Same target after a failed first load → retries (no cached data).
    const d3 = deferred<CommentPage>();
    invokeMock.mockReturnValueOnce(d3.promise);
    getState().openDrawer({ resourceKind: "album", resourceId: 3, title: "专辑" });
    expect(invokeMock).toHaveBeenCalledTimes(3);
    s = getState();
    expect(s.error).toBeNull();
    expect(s.loading).toBe(true);
    d3.resolve(makePage(makeRange(9, 20), { totalCount: 20, hasMore: false, cursor: null }));
    await flush();
    s = getState();
    expect(s.error).toBeNull();
    expect(s.loading).toBe(false);
    expect(s.comments).toHaveLength(20);
  });

  it("target.sort 显式指定时按该排序请求；省略时默认 recommend", async () => {
    setTauriEnv(true);
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(1, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    getState().openDrawer({ resourceKind: "song", resourceId: 1, sort: "latest", title: "L" });
    expect(getState().sort).toBe("latest");
    expect(invokeMock.mock.calls[0]![1]).toEqual({
      resourceKind: "song",
      resourceId: 1,
      sort: "latest",
      page: 1,
      limit: 20,
    });
    await flush();

    // Different sort for the same resource is a different target → reload.
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(100, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    getState().openDrawer({ resourceKind: "song", resourceId: 1, sort: "hot", title: "H" });
    expect(getState().sort).toBe("hot");
    expect(getState().comments).toEqual([]);
    expect(invokeMock).toHaveBeenCalledTimes(2);
    expect(invokeMock.mock.calls[1]![1]).toEqual({
      resourceKind: "song",
      resourceId: 1,
      sort: "hot",
      page: 1,
      limit: 20,
    });
    await flush();

    // Same resource, sort omitted → treated as recommend → different from "hot" → reload.
    invokeMock.mockResolvedValueOnce(
      makePage(makeRange(200, 20), { totalCount: 20, hasMore: false, cursor: null }),
    );
    getState().openDrawer({ resourceKind: "song", resourceId: 1, title: "R" });
    expect(getState().sort).toBe("recommend");
    expect(invokeMock).toHaveBeenCalledTimes(3);
    await flush();
    expect(ids(getState().comments)).toEqual(ids(makeRange(200, 20)));
  });
});
