import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import {
  COMMENT_RESOURCE_LABEL,
  COMMENT_SORT_LABEL,
  commentFloor,
  commentList,
  commentResourceKey,
  emptyCommentPage,
  formatCommentTime,
  type CommentPage,
} from "./comments";

const samplePage: CommentPage = {
  totalCount: 1,
  hasMore: false,
  cursor: null,
  comments: [],
};

describe("comments lib · invoke 参数映射（camelCase JS → snake_case Rust）", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(samplePage);
  });

  it("commentList sends the camelCase payload and omits absent optional fields", async () => {
    const page = await commentList({ resourceKind: "song", resourceId: 186016, sort: "recommend" });
    expect(page).toBe(samplePage);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    const [cmd, payload] = invokeMock.mock.calls[0]!;
    expect(cmd).toBe("comment_list");
    expect(payload).toEqual({ resourceKind: "song", resourceId: 186016, sort: "recommend" });
    expect(Object.keys(payload)).toEqual(["resourceKind", "resourceId", "sort"]);
  });

  it("commentList omits null / undefined / empty cursor but forwards real values", async () => {
    await commentList({
      resourceKind: "playlist",
      resourceId: 42,
      sort: "latest",
      cursor: null,
      page: undefined,
      limit: undefined,
    });
    expect(invokeMock.mock.calls[0]![1]).toEqual({
      resourceKind: "playlist",
      resourceId: 42,
      sort: "latest",
    });

    await commentList({
      resourceKind: "album",
      resourceId: 7,
      sort: "hot",
      cursor: "",
      page: 0,
      limit: 0,
    });
    // page/limit are "present" numbers (0 is a value); empty cursor is dropped.
    expect(invokeMock.mock.calls[1]![1]).toEqual({
      resourceKind: "album",
      resourceId: 7,
      sort: "hot",
      page: 0,
      limit: 0,
    });

    await commentList({
      resourceKind: "song",
      resourceId: 1,
      sort: "hot",
      cursor: "cursor-2",
      page: 2,
      limit: 20,
    });
    expect(invokeMock.mock.calls[2]![1]).toEqual({
      resourceKind: "song",
      resourceId: 1,
      sort: "hot",
      cursor: "cursor-2",
      page: 2,
      limit: 20,
    });
  });

  it("commentFloor sends parentCommentId and optional pagination fields", async () => {
    await commentFloor({ resourceKind: "song", resourceId: 9, parentCommentId: 555 });
    const [cmd, payload] = invokeMock.mock.calls[0]!;
    expect(cmd).toBe("comment_floor");
    expect(payload).toEqual({ resourceKind: "song", resourceId: 9, parentCommentId: 555 });
    expect(Object.keys(payload)).toEqual(["resourceKind", "resourceId", "parentCommentId"]);

    await commentFloor({
      resourceKind: "album",
      resourceId: 3,
      parentCommentId: 777,
      cursor: "2",
      page: 2,
      limit: 10,
    });
    expect(invokeMock.mock.calls[1]![1]).toEqual({
      resourceKind: "album",
      resourceId: 3,
      parentCommentId: 777,
      cursor: "2",
      page: 2,
      limit: 10,
    });
  });

  it("propagates invoke rejections instead of swallowing them", async () => {
    invokeMock.mockRejectedValueOnce("评论接口返回错误 460");
    await expect(commentList({ resourceKind: "song", resourceId: 1, sort: "hot" })).rejects.toBe(
      "评论接口返回错误 460",
    );
    invokeMock.mockRejectedValueOnce(new Error("network down"));
    await expect(
      commentFloor({ resourceKind: "song", resourceId: 1, parentCommentId: 2 }),
    ).rejects.toThrow("network down");
  });

  it("exports the fixed label maps and resource key helper", () => {
    expect(COMMENT_RESOURCE_LABEL).toEqual({ song: "歌曲", playlist: "歌单", album: "专辑" });
    expect(COMMENT_SORT_LABEL).toEqual({ recommend: "推荐", hot: "热门", latest: "最新" });
    expect(commentResourceKey("song", 123)).toBe("song:123");
    expect(commentResourceKey("playlist", 45)).toBe("playlist:45");
    expect(commentResourceKey("album", 0)).toBe("album:0");
  });

  it("emptyCommentPage returns a fresh empty page every call", () => {
    const a = emptyCommentPage();
    const b = emptyCommentPage();
    expect(a).toEqual({ totalCount: 0, hasMore: false, cursor: null, comments: [] });
    expect(a).not.toBe(b);
    expect(a.comments).not.toBe(b.comments);
  });
});

describe("comments lib · formatCommentTime（纯函数，本地时间）", () => {
  // Local-time constructors keep the assertions valid in any machine timezone.
  const now = new Date(2026, 11, 31, 12, 0, 0).getTime();

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns an empty string for non-positive or invalid timestamps", () => {
    expect(formatCommentTime(0, now)).toBe("");
    expect(formatCommentTime(-1, now)).toBe("");
    expect(formatCommentTime(Number.NaN, now)).toBe("");
    expect(formatCommentTime(Number.POSITIVE_INFINITY, now)).toBe("");
  });

  it("formats the same calendar day as HH:mm", () => {
    expect(formatCommentTime(new Date(2026, 11, 31, 0, 0, 0).getTime(), now)).toBe("00:00");
    expect(formatCommentTime(new Date(2026, 11, 31, 9, 5, 0).getTime(), now)).toBe("09:05");
    expect(formatCommentTime(new Date(2026, 11, 31, 23, 59, 59).getTime(), now)).toBe("23:59");
  });

  it("formats the previous calendar day as 昨天 HH:mm", () => {
    expect(formatCommentTime(new Date(2026, 11, 30, 23, 59, 0).getTime(), now)).toBe("昨天 23:59");
    expect(formatCommentTime(new Date(2026, 11, 30, 0, 0, 0).getTime(), now)).toBe("昨天 00:00");
  });

  it("formats earlier days of the same year as MM-DD HH:mm", () => {
    expect(formatCommentTime(new Date(2026, 11, 29, 23, 59, 0).getTime(), now)).toBe("12-29 23:59");
    expect(formatCommentTime(new Date(2026, 2, 5, 8, 7, 0).getTime(), now)).toBe("03-05 08:07");
    expect(formatCommentTime(new Date(2026, 0, 1, 0, 0, 0).getTime(), now)).toBe("01-01 00:00");
  });

  it("formats days from another year as YYYY-MM-DD HH:mm", () => {
    expect(formatCommentTime(new Date(2025, 11, 31, 23, 59, 0).getTime(), now)).toBe(
      "2025-12-31 23:59",
    );
    expect(formatCommentTime(new Date(2024, 1, 29, 6, 30, 0).getTime(), now)).toBe(
      "2024-02-29 06:30",
    );
  });

  it("pads to two digits and handles month boundaries", () => {
    const mar1 = new Date(2026, 2, 1, 0, 5, 0).getTime();
    expect(formatCommentTime(mar1, new Date(2026, 2, 2, 9, 0, 0).getTime())).toBe("昨天 00:05");
    expect(formatCommentTime(mar1, new Date(2026, 2, 1, 23, 0, 0).getTime())).toBe("00:05");
    expect(formatCommentTime(mar1, new Date(2026, 2, 3, 9, 0, 0).getTime())).toBe("03-01 00:05");
    // A timestamp later than "now" is never labelled 昨天; it falls back to the date form.
    expect(formatCommentTime(mar1, new Date(2026, 1, 28, 23, 0, 0).getTime())).toBe("03-01 00:05");
  });

  it("uses the current clock when nowMs is omitted", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 31, 12, 0, 0));
    expect(formatCommentTime(new Date(2026, 11, 31, 9, 5, 0).getTime())).toBe("09:05");
    expect(formatCommentTime(new Date(2026, 11, 30, 22, 0, 0).getTime())).toBe("昨天 22:00");
    expect(formatCommentTime(new Date(2026, 5, 1, 7, 8, 0).getTime())).toBe("06-01 07:08");
    expect(formatCommentTime(new Date(2025, 5, 1, 7, 8, 0).getTime())).toBe("2025-06-01 07:08");
  });
});
