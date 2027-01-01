import { describe, expect, it } from "vitest";
import {
  COMMENT_RESOURCE_LABEL,
  formatCommentTime,
  type CommentItem,
  type CommentPage,
  type CommentResourceKind,
  type CommentSort,
} from "./comments";
import {
  DEMO_COMMENT_NOW_MS,
  DEMO_COMMENT_PAGE_SIZE,
  DEMO_COMMENT_TOTAL,
  DEMO_FLOOR_REPLY_COUNTS,
  createDemoCommentPage,
  createDemoFloorPage,
  demoCommentTotalFor,
  demoFloorCountFor,
} from "./demoComments";

const KINDS: CommentResourceKind[] = ["song", "playlist", "album"];
const SORTS: CommentSort[] = ["recommend", "hot", "latest"];

function collect(
  kind: CommentResourceKind,
  resourceId: number,
  sort: CommentSort,
): CommentItem[] {
  const all: CommentItem[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 20; guard += 1) {
    const page = createDemoCommentPage(kind, resourceId, sort, cursor);
    all.push(...page.comments);
    if (!page.hasMore) break;
    cursor = page.cursor;
  }
  return all;
}

function excerptPrefix(content: string): string {
  return content.replace(/\s+/g, " ").trim().replace(/…$/, "");
}

function flatten(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

describe("demoComments · 顶层评论分页", () => {
  it("exports a total of at least 23 and pages 10 / 10 / 3 with accurate hasMore and cursor", () => {
    expect(DEMO_COMMENT_TOTAL).toBeGreaterThanOrEqual(23);
    expect(DEMO_COMMENT_PAGE_SIZE).toBe(10);
    expect(demoCommentTotalFor("song", 1)).toBe(DEMO_COMMENT_TOTAL);

    for (const kind of KINDS) {
      for (const resourceId of [0, 1, 42, 186016, 999_999_937]) {
        const p1 = createDemoCommentPage(kind, resourceId, "recommend");
        expect(p1.comments).toHaveLength(10);
        expect(p1.totalCount).toBe(DEMO_COMMENT_TOTAL);
        expect(p1.hasMore).toBe(true);
        expect(p1.cursor).toBe("2");

        const p2 = createDemoCommentPage(kind, resourceId, "recommend", p1.cursor);
        expect(p2.comments).toHaveLength(10);
        expect(p2.totalCount).toBe(DEMO_COMMENT_TOTAL);
        expect(p2.hasMore).toBe(true);
        expect(p2.cursor).toBe("3");

        const p3 = createDemoCommentPage(kind, resourceId, "recommend", p2.cursor);
        expect(p3.comments).toHaveLength(DEMO_COMMENT_TOTAL - 20);
        expect(p3.totalCount).toBe(DEMO_COMMENT_TOTAL);
        expect(p3.hasMore).toBe(false);
        expect(p3.cursor).toBeNull();

        const ids = [...p1.comments, ...p2.comments, ...p3.comments].map((c) => c.commentId);
        expect(new Set(ids).size).toBe(DEMO_COMMENT_TOTAL);
      }
    }
  });

  it("treats null, undefined and cursor \"1\" as the first page", () => {
    const first = createDemoCommentPage("song", 7, "recommend");
    expect(createDemoCommentPage("song", 7, "recommend", null)).toEqual(first);
    expect(createDemoCommentPage("song", 7, "recommend", undefined)).toEqual(first);
    expect(createDemoCommentPage("song", 7, "recommend", "1")).toEqual(first);
    expect(createDemoCommentPage("song", 7, "recommend", "01")).toEqual(first);
  });

  it("honours a custom limit and stops on out-of-range cursors", () => {
    const p1 = createDemoCommentPage("song", 7, "hot", null, 20);
    expect(p1.comments).toHaveLength(20);
    expect(p1.cursor).toBe("2");
    expect(p1.hasMore).toBe(true);
    const p2 = createDemoCommentPage("song", 7, "hot", p1.cursor, 20);
    expect(p2.comments).toHaveLength(DEMO_COMMENT_TOTAL - 20);
    expect(p2.hasMore).toBe(false);
    expect(p2.cursor).toBeNull();

    const beyond = createDemoCommentPage("song", 7, "recommend", "9");
    expect(beyond).toEqual({
      totalCount: DEMO_COMMENT_TOTAL,
      hasMore: false,
      cursor: null,
      comments: [],
    });
  });

  it("is deterministic: repeated calls deep-equal", () => {
    expect(createDemoCommentPage("album", 31, "latest", "2")).toEqual(
      createDemoCommentPage("album", 31, "latest", "2"),
    );
    expect(createDemoFloorPage(100_000_003, "2")).toEqual(createDemoFloorPage(100_000_003, "2"));
  });
});

describe("demoComments · 排序", () => {
  it("recommend / hot / latest return different, complete, stable orders", () => {
    for (const kind of KINDS) {
      const rec = collect(kind, 186_016, "recommend");
      const hot = collect(kind, 186_016, "hot");
      const latest = collect(kind, 186_016, "latest");
      expect(rec).toHaveLength(DEMO_COMMENT_TOTAL);
      expect(hot).toHaveLength(DEMO_COMMENT_TOTAL);
      expect(latest).toHaveLength(DEMO_COMMENT_TOTAL);

      const recIds = rec.map((c) => c.commentId);
      const hotIds = hot.map((c) => c.commentId);
      const latestIds = latest.map((c) => c.commentId);
      expect(new Set(recIds).size).toBe(DEMO_COMMENT_TOTAL);
      expect(new Set(hotIds)).toEqual(new Set(recIds));
      expect(new Set(latestIds)).toEqual(new Set(recIds));
      expect(hotIds).not.toEqual(recIds);
      expect(latestIds).not.toEqual(recIds);

      // recommend: fixed demo order (ascending generated id).
      expect(recIds).toEqual([...recIds].sort((a, b) => a - b));

      // hot: likedCount descending, ties broken by commentId ascending.
      for (let i = 1; i < hot.length; i += 1) {
        const prev = hot[i - 1]!;
        const cur = hot[i]!;
        expect(prev.likedCount).toBeGreaterThanOrEqual(cur.likedCount);
        if (prev.likedCount === cur.likedCount) {
          expect(prev.commentId).toBeLessThan(cur.commentId);
        }
      }

      // latest: time descending, ties broken by commentId ascending.
      for (let i = 1; i < latest.length; i += 1) {
        const prev = latest[i - 1]!;
        const cur = latest[i]!;
        expect(prev.time).toBeGreaterThanOrEqual(cur.time);
        if (prev.time === cur.time) expect(prev.commentId).toBeLessThan(cur.commentId);
      }

      // stable across calls
      expect(collect(kind, 186_016, "hot").map((c) => c.commentId)).toEqual(hotIds);
      expect(collect(kind, 186_016, "latest").map((c) => c.commentId)).toEqual(latestIds);
    }
  });

  it("hot first page really is the ten most-liked comments of the resource", () => {
    const all = collect("song", 42, "recommend");
    const expected = [...all]
      .sort((a, b) => b.likedCount - a.likedCount || a.commentId - b.commentId)
      .slice(0, 10)
      .map((c) => c.commentId);
    const hot = createDemoCommentPage("song", 42, "hot");
    expect(hot.comments.map((c) => c.commentId)).toEqual(expected);
    expect(hot.comments[0]!.likedCount).toBeGreaterThanOrEqual(hot.comments[1]!.likedCount);
  });

  it("latest first page is ordered by descending time", () => {
    const all = collect("playlist", 7, "recommend");
    const expected = [...all]
      .sort((a, b) => b.time - a.time || a.commentId - b.commentId)
      .slice(0, 10)
      .map((c) => c.commentId);
    const latest = createDemoCommentPage("playlist", 7, "latest");
    expect(latest.comments.map((c) => c.commentId)).toEqual(expected);
    for (let i = 1; i < latest.comments.length; i += 1) {
      expect(latest.comments[i - 1]!.time).toBeGreaterThanOrEqual(latest.comments[i]!.time);
    }
  });

  it("sort tabs share the same totalCount and every sort pages cleanly", () => {
    for (const sort of SORTS) {
      const p1 = createDemoCommentPage("album", 88, sort);
      const p2 = createDemoCommentPage("album", 88, sort, p1.cursor);
      const p3 = createDemoCommentPage("album", 88, sort, p2.cursor);
      expect(p1.totalCount).toBe(DEMO_COMMENT_TOTAL);
      expect(p3.totalCount).toBe(DEMO_COMMENT_TOTAL);
      expect(p1.comments).toHaveLength(10);
      expect(p2.comments).toHaveLength(10);
      expect(p3.comments).toHaveLength(DEMO_COMMENT_TOTAL - 20);
      expect(p3.hasMore).toBe(false);
    }
  });
});

describe("demoComments · 字段完整性与内容", () => {
  it("every comment has the complete Rust-camelCase field set with valid values", () => {
    for (const kind of KINDS) {
      for (const sort of SORTS) {
        for (const c of collect(kind, 42, sort)) {
          expect(Object.keys(c).sort()).toEqual([
            "beReplied",
            "commentId",
            "content",
            "ipLocation",
            "liked",
            "likedCount",
            "replyCount",
            "time",
            "timeStr",
            "user",
          ]);
          expect(Number.isSafeInteger(c.commentId)).toBe(true);
          expect(c.commentId).toBeGreaterThan(0);
          expect(c.commentId).toBeLessThan(1_000_000_000);
          expect(typeof c.content).toBe("string");
          expect(c.content.length).toBeGreaterThan(0);
          expect(Number.isSafeInteger(c.time)).toBe(true);
          expect(c.time).toBeGreaterThan(0);
          expect(c.time).toBeLessThan(DEMO_COMMENT_NOW_MS);
          expect(c.timeStr).toBe(formatCommentTime(c.time, DEMO_COMMENT_NOW_MS));
          expect(c.timeStr.length).toBeGreaterThan(0);
          expect(Number.isInteger(c.likedCount)).toBe(true);
          expect(c.likedCount).toBeGreaterThanOrEqual(0);
          expect(c.liked).toBe(false);
          expect(c.replyCount).toBe(demoFloorCountFor(c.commentId));
          expect(typeof c.ipLocation).toBe("string");
          expect(c.ipLocation.length).toBeGreaterThan(0);
          expect(Array.isArray(c.beReplied)).toBe(true);

          expect(Object.keys(c.user).sort()).toEqual([
            "avatarUrl",
            "nickname",
            "userId",
            "vipType",
          ]);
          expect(Number.isSafeInteger(c.user.userId)).toBe(true);
          expect(c.user.userId).toBeGreaterThan(0);
          expect(c.user.nickname.trim().length).toBeGreaterThan(0);
          expect(c.user.avatarUrl.startsWith("/assets/")).toBe(true);
          expect(c.user.avatarUrl.endsWith(".webp")).toBe(true);
          expect(Number.isInteger(c.user.vipType)).toBe(true);
          expect(c.user.vipType).toBeGreaterThanOrEqual(0);
        }
      }
    }
  });

  it("keeps [emoji] placeholders verbatim and includes multiline, long and unicode content", () => {
    for (const kind of KINDS) {
      const all = collect(kind, 42, "recommend");
      const joined = all.map((c) => c.content).join("\n");
      // Every resource's 23-entry window covers at least one of each marker.
      expect(joined).toContain("[大笑]");
      expect(joined).toContain("[大哭]");
      expect(joined).toContain("[流泪]");
      expect(joined).toContain("[捂脸]");
      expect(joined).toContain("[喜欢]");
      expect(all.some((c) => c.content.includes("\n"))).toBe(true);
      expect(all.some((c) => c.content.length > 60)).toBe(true);
      expect(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(joined)).toBe(true);
      // No HTML-ish payload sneakily injected: plain text only.
      expect(all.every((c) => !/<script/i.test(c.content))).toBe(true);
    }
  });

  it("rotates content and nicknames by resourceId and by resource kind", () => {
    const songA = collect("song", 1, "recommend");
    const songB = collect("song", 2, "recommend");
    const albumA = collect("album", 1, "recommend");

    const idsA = new Set(songA.map((c) => c.commentId));
    const idsB = new Set(songB.map((c) => c.commentId));
    expect([...idsB].some((id) => idsA.has(id))).toBe(false);

    expect(songA.map((c) => c.content)).not.toEqual(songB.map((c) => c.content));
    expect(songA.map((c) => c.user.nickname)).not.toEqual(songB.map((c) => c.user.nickname));
    expect(songA.map((c) => c.content)).not.toEqual(albumA.map((c) => c.content));

    // Every comment inside one resource has a distinct author and content.
    expect(new Set(songA.map((c) => c.user.nickname)).size).toBe(DEMO_COMMENT_TOTAL);
    expect(new Set(songA.map((c) => c.content)).size).toBe(DEMO_COMMENT_TOTAL);
  });

  it("beReplied quotes point at real neighbouring comments; deleted examples are explicit", () => {
    const all = collect("song", 42, "recommend");
    const byId = new Map(all.map((c) => [c.commentId, c]));
    let live = 0;
    let deleted = 0;

    for (const c of all) {
      for (const ref of c.beReplied) {
        expect(Object.keys(ref).sort()).toEqual([
          "commentId",
          "content",
          "deleted",
          "nickname",
          "userId",
        ]);
        if (ref.deleted) {
          deleted += 1;
          expect(ref.content).toBe("");
          expect(ref.nickname).toBe("");
          expect(ref.userId).toBe(0);
          expect(byId.has(ref.commentId)).toBe(false);
          continue;
        }
        live += 1;
        const target = byId.get(ref.commentId);
        expect(target).toBeDefined();
        expect(ref.commentId).toBeLessThan(c.commentId);
        expect(ref.userId).toBe(target!.user.userId);
        expect(ref.nickname).toBe(target!.user.nickname);
        expect(ref.content.length).toBeGreaterThan(0);
        expect(flatten(target!.content).startsWith(excerptPrefix(ref.content))).toBe(true);
      }
    }
    expect(live).toBeGreaterThan(0);
    expect(deleted).toBeGreaterThan(0);

    // Another resource also carries both kinds of quotes.
    const other = collect("playlist", 7_001, "recommend");
    expect(other.some((c) => c.beReplied.some((r) => r.deleted))).toBe(true);
    expect(other.some((c) => c.beReplied.some((r) => !r.deleted))).toBe(true);
  });

  it("every resource kind has a label and generated totals agree with the pages", () => {
    for (const kind of KINDS) {
      expect(COMMENT_RESOURCE_LABEL[kind].length).toBeGreaterThan(0);
      const page = createDemoCommentPage(kind, 555, "recommend");
      expect(page.totalCount).toBe(collect(kind, 555, "recommend").length);
    }
  });
});

describe("demoComments · 楼层回复", () => {
  // Raw parent ids chosen so that parentId % 5 covers every slot of the table.
  const parents = [100_000_000, 100_000_001, 100_000_002, 100_000_003, 100_000_004];
  const expectedCounts = [...DEMO_FLOOR_REPLY_COUNTS];

  it("derives reply counts from parentId % 5 (0 → 0, 1 → 1, 2 → 3, 3 → 12, 4 → 5)", () => {
    expect(expectedCounts).toEqual([0, 1, 3, 12, 5]);
    parents.forEach((parentId, i) => {
      const expected = expectedCounts[parentId % 5]!;
      expect(expected).toBe(expectedCounts[i]);
      expect(demoFloorCountFor(parentId)).toBe(expected);
      const page = createDemoFloorPage(parentId);
      expect(page.totalCount).toBe(expected);
      expect(page.comments).toHaveLength(Math.min(10, expected));
      expect(page.hasMore).toBe(expected > 10);
      expect(page.cursor).toBe(expected > 10 ? "2" : null);
    });
  });

  it("an empty floor finishes loading with zero replies and no cursor", () => {
    expect(createDemoFloorPage(100_000_000)).toEqual({
      totalCount: 0,
      hasMore: false,
      cursor: null,
      comments: [],
    });
    expect(createDemoFloorPage(100_000_000, "2")).toEqual({
      totalCount: 0,
      hasMore: false,
      cursor: null,
      comments: [],
    });
  });

  it("a single-reply floor returns exactly one item", () => {
    const page = createDemoFloorPage(100_000_001);
    expect(page.totalCount).toBe(1);
    expect(page.hasMore).toBe(false);
    expect(page.cursor).toBeNull();
    expect(page.comments).toHaveLength(1);
    expect(page.comments[0]!.commentId).toBe(100_000_001 * 100 + 1);
  });

  it("paginates a 12-reply floor as 10 + 2 with accurate hasMore / cursor", () => {
    const parentId = 100_000_003;
    const p1 = createDemoFloorPage(parentId);
    expect(p1.comments).toHaveLength(10);
    expect(p1.totalCount).toBe(12);
    expect(p1.hasMore).toBe(true);
    expect(p1.cursor).toBe("2");
    expect(createDemoFloorPage(parentId, "1")).toEqual(p1);

    const p2 = createDemoFloorPage(parentId, p1.cursor);
    expect(p2.comments).toHaveLength(2);
    expect(p2.totalCount).toBe(12);
    expect(p2.hasMore).toBe(false);
    expect(p2.cursor).toBeNull();

    const ids = [...p1.comments, ...p2.comments].map((c) => c.commentId);
    expect(ids).toEqual(Array.from({ length: 12 }, (_, i) => parentId * 100 + i + 1));
    expect(new Set(ids).size).toBe(12);
    expect(ids.every((id) => Number.isSafeInteger(id))).toBe(true);

    const beyond = createDemoFloorPage(parentId, "3");
    expect(beyond.comments).toEqual([]);
    expect(beyond.hasMore).toBe(false);
    expect(beyond.cursor).toBeNull();
    expect(beyond.totalCount).toBe(12);
  });

  it("respects a custom page limit on floors", () => {
    const parentId = 100_000_003; // 12 replies
    const p1 = createDemoFloorPage(parentId, null, 5);
    expect(p1.comments).toHaveLength(5);
    expect(p1.cursor).toBe("2");
    expect(p1.hasMore).toBe(true);

    const p2 = createDemoFloorPage(parentId, p1.cursor, 5);
    expect(p2.comments).toHaveLength(5);
    expect(p2.cursor).toBe("3");
    expect(p2.hasMore).toBe(true);

    const p3 = createDemoFloorPage(parentId, p2.cursor, 5);
    expect(p3.comments).toHaveLength(2);
    expect(p3.hasMore).toBe(false);
    expect(p3.cursor).toBeNull();

    const ids = [...p1.comments, ...p2.comments, ...p3.comments].map((c) => c.commentId);
    expect(new Set(ids).size).toBe(12);
  });

  it("a 5-reply floor fits on one page", () => {
    const page = createDemoFloorPage(100_000_004);
    expect(page.totalCount).toBe(5);
    expect(page.comments).toHaveLength(5);
    expect(page.hasMore).toBe(false);
    expect(page.cursor).toBeNull();
  });

  it("floor items are complete CommentItems whose quotes match the parent and earlier replies", () => {
    const parentId = 100_000_003;
    const parentComment = createDemoFloorPage(parentId, "2"); // still lets us inspect replies
    const replies = [
      ...createDemoFloorPage(parentId).comments,
      ...(parentComment.comments ?? []),
    ];
    expect(replies).toHaveLength(12);
    const replyById = new Map(replies.map((r) => [r.commentId, r]));
    const expectedParentUser = replies[0]!.beReplied[0]!;

    for (const r of replies) {
      expect(Object.keys(r).sort()).toEqual([
        "beReplied",
        "commentId",
        "content",
        "ipLocation",
        "liked",
        "likedCount",
        "replyCount",
        "time",
        "timeStr",
        "user",
      ]);
      expect(r.commentId).toBeGreaterThan(parentId * 100);
      expect(r.commentId).toBeLessThan(parentId * 100 + 100);
      expect(r.replyCount).toBe(0);
      expect(r.liked).toBe(false);
      expect(r.time).toBeGreaterThan(0);
      expect(r.time).toBeLessThan(DEMO_COMMENT_NOW_MS);
      expect(r.timeStr).toBe(formatCommentTime(r.time, DEMO_COMMENT_NOW_MS));
      expect(r.content.length).toBeGreaterThan(0);
      expect(r.ipLocation.length).toBeGreaterThan(0);
      expect(r.user.nickname.length).toBeGreaterThan(0);
      expect(r.user.avatarUrl.startsWith("/assets/")).toBe(true);
      expect(r.user.userId).toBeGreaterThan(0);

      for (const ref of r.beReplied) {
        if (ref.deleted) {
          expect(ref.content).toBe("");
          expect(ref.userId).toBe(0);
          expect(replyById.has(ref.commentId)).toBe(false);
          continue;
        }
        if (ref.commentId === parentId) {
          // Quote of the parent: nickname/userId must equal the first reply's parent quote.
          expect(ref.nickname).toBe(expectedParentUser.nickname);
          expect(ref.userId).toBe(expectedParentUser.userId);
          expect(ref.content).toBe(expectedParentUser.content);
        } else {
          // Quote of an earlier floor reply in the same floor.
          const target = replyById.get(ref.commentId);
          expect(target).toBeDefined();
          expect(ref.commentId).toBeLessThan(r.commentId);
          expect(ref.userId).toBe(target!.user.userId);
          expect(ref.nickname).toBe(target!.user.nickname);
          expect(flatten(target!.content).startsWith(excerptPrefix(ref.content))).toBe(true);
        }
      }
    }

    expect(replies[0]!.beReplied[0]!.commentId).toBe(parentId);
    expect(replies.some((r) => r.beReplied.some((ref) => ref.deleted))).toBe(true);
    expect(replies.some((r) => r.beReplied.some((ref) => !ref.deleted && ref.commentId !== parentId))).toBe(true);
    expect(replies.some((r) => r.beReplied.length === 0)).toBe(true);
  });

  it("floor replyCount on a top-level comment matches the floor's totalCount", () => {
    const all = collect("song", 42, "recommend");
    for (const c of all) {
      const floor = createDemoFloorPage(c.commentId);
      expect(c.replyCount).toBe(floor.totalCount);
      expect(c.replyCount).toBe(DEMO_FLOOR_REPLY_COUNTS[c.commentId % 5]);
    }
    // The resource covers every reply-count bucket (0, 1, 3, 12, 5).
    expect(new Set(all.map((c) => c.replyCount))).toEqual(new Set([0, 1, 3, 12, 5]));
    // At least one comment of the first page has more than 10 replies (two pages).
    expect(all.some((c) => c.replyCount > 10)).toBe(true);
  });

  it("floor replies keep [emoji] placeholders and are deterministic per parent", () => {
    const page = createDemoFloorPage(100_000_003);
    const joined = page.comments.map((c) => c.content).join("\n");
    expect(joined).toMatch(/\[[^\]]+\]/);
    expect(createDemoFloorPage(100_000_003)).toEqual(page);

    const other = createDemoFloorPage(100_000_008); // 8 % 5 === 3 → 12 replies too
    expect(other.totalCount).toBe(12);
    expect(other.comments.map((c) => c.commentId)).not.toEqual(page.comments.map((c) => c.commentId));
  });

  it("handles non-finite / negative parent ids without throwing", () => {
    expect(() => createDemoFloorPage(Number.NaN)).not.toThrow();
    expect(createDemoFloorPage(Number.NaN).totalCount).toBe(0);
    expect(createDemoFloorPage(-3).totalCount).toBe(createDemoFloorPage(3).totalCount);
    expect(createDemoFloorPage(3.9).totalCount).toBe(createDemoFloorPage(3).totalCount);
  });
});

// Type-level sanity: createDemoCommentPage returns CommentPage.
const _typeCheck: CommentPage = createDemoCommentPage("song", 1, "recommend");
void _typeCheck;
