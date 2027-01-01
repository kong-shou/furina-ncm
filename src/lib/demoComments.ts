import {
  formatCommentTime,
  type CommentBeReplied,
  type CommentItem,
  type CommentPage,
  type CommentResourceKind,
  type CommentSort,
  type CommentUser,
} from "./comments";

/**
 * Deterministic demo comment data for browser previews (no Tauri, no login).
 * Nothing here reads the clock or Math.random: every value is derived from the
 * fixed reference time below plus a hash of (kind, resourceId, commentId), so
 * tests are stable and pagination always agrees with itself.
 */

/** Fixed reference "now": 2026-12-31T12:00:00+08:00 (04:00 UTC). */
export const DEMO_COMMENT_NOW_MS = Date.UTC(2026, 11, 31, 4, 0, 0);

/** Top-level comments generated for every demo resource. */
export const DEMO_COMMENT_TOTAL = 23;

/** Default demo page size for top-level lists. */
export const DEMO_COMMENT_PAGE_SIZE = 10;

/** Floor reply count per top-level comment, chosen by `commentId % 5`. */
export const DEMO_FLOOR_REPLY_COUNTS = [0, 1, 3, 12, 5] as const;

const DEFAULT_FLOOR_PAGE_SIZE = 10;
const KIND_SEED: Record<CommentResourceKind, number> = { song: 17, playlist: 31, album: 47 };

const CONTENT_POOL: readonly string[] = [
  "前奏一响，DNA 就动了。第一次听还是在高三的晚自习，偷偷把耳机线从校服袖子里穿出来，音量只敢开到一半。[大哭]",
  "有些歌不是听腻了，是不敢多听。\n副歌一出来，整个人就被拽回那年夏天。",
  "耳机里是这首歌，窗外在下雨，突然觉得一个人也挺好。[微笑]",
  "这大概就是所谓「一听就是十年」的歌吧。\n希望十年后我还能在这里看到这条评论。",
  "热评说得都对，但我就是单纯觉得好听，单曲循环一整天了 🎧✨",
  "每次心情不好的时候都会来听一遍，像是有人拍了拍我的肩膀说：没事的，都会过去的。[流泪]",
  "编曲太顶了，前奏的吉他分解和弦、间奏的鼓点推进、最后一段的弦乐铺底，每一层都恰到好处。\n戴好一点的耳机听，能听到很多以前没注意到的细节。",
  "我宣布这是今年循环次数最多的一首，没有之一！[大笑][大笑][大笑]",
  "评论区的故事比歌还催泪，大半夜看得我眼睛都肿了。[大哭] 大家都要好好的啊。",
  "从日推刷到这首歌的，缘分。",
  "“后来我才明白，有些告别是没有声音的。”\n—— 原来歌里早就唱过了。",
  "上班路上听，地铁都坐过站了……[捂脸]",
  "这首歌陪我熬过了最难的那段日子。现在再听，已经没有当时那么难过了，但还是很喜欢。[喜欢]",
  "宝藏歌曲，希望不要被某音带火，又希望更多人听到。好矛盾。[害羞]",
  "前奏：嗯？\n主歌：还行。\n副歌：啊啊啊啊啊啊——\n（已循环 87 遍）[大笑]",
  "写论文写到凌晨三点，靠这首歌续命。☕️📚 晚安，各位夜猫子。",
  "有没有人和我一样，明明听不懂歌词在唱什么，却还是被旋律弄哭了。[大哭]",
  "十年后再来考古，希望这条评论还在，希望那时候的我已经变成了想成为的人。🕰️",
  "Stronger than yesterday——每次撑不下去的时候都会想起这句。大家一起加油！💪",
  "这歌词写得也太好了吧，每一句都像在写我自己。\n特别是「把遗憾唱成风景」那一句，直接破防。",
  "深夜两点，房间里只有这首歌和窗外的风声。\n突然很想给很久没联系的人发句“最近还好吗”，最后还是只发了个问号又删掉了。[难过]",
  "学生时代攒钱买的第一张专辑里就有这首，磁带早就不知道丢哪儿去了，歌还在。[流泪]",
  "第一次评论，就想问问：你们都是通过什么契机听到这首歌的？🎵",
  "高潮部分的和声也太好听了吧！求一个纯人声版本！🙏",
  "百听不厌，越听越有味道。像一杯放凉了的茶，苦，但回甘。🍵",
  "今天终于鼓起勇气辞职了，出公司大门的时候正好随机到这首歌。\n风很大，天很蓝，我居然笑出了声。",
  "如果有天我结婚了，希望婚礼上能放这首歌的间奏。[害羞]",
  "耳朵怀孕了，这也太好听了吧！！！[喜欢][喜欢]",
  "我可能永远都听不腻。\n有些旋律就是这样，明明已经听过一千遍，第一千零一遍还是会起鸡皮疙瘩。",
  "妈妈问我为什么跪着听歌……[捂脸]",
  "这首歌最神奇的地方在于：不管什么时候点开，都刚好符合现在的心情。",
];

const NICKNAME_POOL: readonly string[] = [
  "晚风吹过旧巷",
  "今天也要早睡",
  "耳机里的海",
  "一颗柠檬糖",
  "南方的冬",
  "路过的风",
  "夜航船",
  "芝士焗饭",
  "夏天的汽水",
  "青柠不酸",
  "半糖去冰",
  "不吃香菜",
  "追光的人",
  "风止于秋水",
  "猫在钢琴上",
  "清醒也有梦",
  "听歌的鲸鱼",
  "旧巷薄荷",
  "月亮收集者",
  "山间来信",
  "小熊软糖",
  "橘子汽水",
  "雨落青瓦",
  "不晚",
  "拾光",
  "雾里看花",
  "一只鹿",
  "云朵贩卖机",
  "今天不加班",
];

const REPLY_POOL: readonly string[] = [
  "同感，第一次听就起鸡皮疙瘩了。[大哭]",
  "楼主说到我心坎里去了。",
  "哈哈哈哈哈哈哈[大笑]",
  "我也是！没想到能遇到同款经历。",
  "抱抱你，一切都会好起来的。[拥抱]",
  "这首歌真的值得单曲循环。",
  "考古打卡，2026 年还在听。",
  "同问，蹲一个回答。",
  "耳机党表示同意，细节太多了。",
  "已收藏，谢谢分享～",
  "深夜看到这条评论，突然就不困了。",
  "原来不止我一个人这么觉得[捂脸]",
  "写得真好，慢慢来，不着急。",
  "加油！希望你明天也开心。✨",
  "哈哈哈哈笑死我了[大笑][大笑]",
  "再听一遍还是好喜欢 🎧",
  "说得太对了，已转发给朋友。",
  "前奏一响我就知道是这首。",
  "你是懂这首歌的。",
  "今天的份也听完了，晚安。🌙",
  "被这条评论戳到了……[流泪]",
  "路过留个足迹 👣",
  "同三年，我的磁带也早丢了。",
  "蹲后续，记得更新啊！",
];

const IP_POOL: readonly string[] = [
  "广东",
  "浙江",
  "北京",
  "上海",
  "江苏",
  "四川",
  "湖北",
  "湖南",
  "福建",
  "山东",
  "河南",
  "陕西",
  "重庆",
  "天津",
  "安徽",
  "辽宁",
  "江西",
  "广西",
  "云南",
  "黑龙江",
  "吉林",
  "河北",
  "山西",
  "贵州",
  "海南",
];

/** Local bundled artwork reused as demo avatars so previews work offline. */
const AVATAR_POOL: readonly string[] = [
  "/assets/cover_breeze.webp",
  "/assets/cover_garden.webp",
  "/assets/cover_deep_night.webp",
  "/assets/default_cover.webp",
];

function hash32(x: number): number {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x7feb352d);
  h ^= h >>> 15;
  h = Math.imul(h, 0x846ca68b);
  h ^= h >>> 16;
  return h >>> 0;
}

function mix(value: number, salt: number): number {
  return hash32((value ^ Math.imul(salt >>> 0, 0x9e3779b1)) >>> 0);
}

function pick<T>(list: readonly T[], index: number): T {
  const len = list.length;
  const i = ((Math.trunc(index) % len) + len) % len;
  return list[i] as T;
}

function seedOf(kind: CommentResourceKind, resourceId: number): number {
  const n = Number.isFinite(resourceId)
    ? Math.min(Math.abs(Math.trunc(resourceId)), Number.MAX_SAFE_INTEGER)
    : 0;
  const lo = n % 4294967296;
  const hi = Math.floor(n / 4294967296) % 4294967296;
  return hash32((lo ^ Math.imul(hi + 1, 0x9e3779b1) ^ Math.imul(KIND_SEED[kind] ?? 0, 0x85ebca6b)) >>> 0);
}

/** First top-level comment id of a resource; ids run base..base+22 (< 1e9). */
function baseCommentId(kind: CommentResourceKind, resourceId: number): number {
  return 100_000_000 + (seedOf(kind, resourceId) % 890_000_000);
}

function excerpt(text: string, max = 28): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max).join("")}…` : flat;
}

/* ------------------------------------------------------------------ */
/* Comment-id derived fields (also used by floors to quote the parent) */
/* ------------------------------------------------------------------ */

function contentAt(commentId: number): string {
  return pick(CONTENT_POOL, commentId);
}

function nicknameAt(commentId: number): string {
  return pick(NICKNAME_POOL, commentId);
}

function ipAt(commentId: number): string {
  return pick(IP_POOL, mix(commentId, 0x27d4eb2f));
}

function avatarAt(commentId: number): string {
  return pick(AVATAR_POOL, mix(commentId, 0x6a09e667));
}

function userAt(commentId: number): CommentUser {
  const h = mix(commentId, 0x51ed270b);
  return {
    userId: 10_000 + (h % 90_000_000),
    nickname: nicknameAt(commentId),
    avatarUrl: avatarAt(commentId),
    vipType: h % 5 === 0 ? 11 : h % 3 === 0 ? 1 : 0,
  };
}

/** Deterministic like count with a long tail so "hot" differs from id order. */
function likedCountAt(commentId: number): number {
  const h = mix(commentId, 0x2545f491);
  const bucket = h % 100;
  if (bucket < 4) return 2000 + (h % 48_000);
  if (bucket < 18) return 200 + (h % 1800);
  if (bucket < 50) return 21 + (h % 179);
  return h % 21;
}

/** Deterministic timestamp in (DEMO_COMMENT_NOW_MS - ~401 days, now). */
function timeAt(commentId: number): number {
  const h = mix(commentId, 0x3c6ef372);
  const recent = h % 5 < 2;
  const minutesAgo = recent ? 3 + (h % 1400) : 1440 + (h % (60 * 24 * 400));
  return DEMO_COMMENT_NOW_MS - minutesAgo * 60_000 - (h % 60) * 1000;
}

/* ------------------------------------------------------------------ */
/* Floors                                                              */
/* ------------------------------------------------------------------ */

function floorCountFor(parentCommentId: number): number {
  const n = Math.abs(Math.trunc(Number.isFinite(parentCommentId) ? parentCommentId : 0));
  return pick(DEMO_FLOOR_REPLY_COUNTS, n);
}

/** Number of demo floor replies attached to a top-level comment id. */
export function demoFloorCountFor(parentCommentId: number): number {
  return floorCountFor(parentCommentId);
}

function replyContentAt(parentId: number, index: number): string {
  return pick(REPLY_POOL, (parentId % 1_000_003) + index);
}

function quoteTopLevel(parentId: number): CommentBeReplied {
  const user = userAt(parentId);
  return {
    commentId: parentId,
    userId: user.userId,
    nickname: user.nickname,
    content: excerpt(contentAt(parentId)),
    deleted: false,
  };
}

function buildFloorReply(parentId: number, index: number, total: number): CommentItem {
  const commentId = parentId * 100 + index + 1;
  const content = replyContentAt(parentId, index);
  const time =
    DEMO_COMMENT_NOW_MS -
    ((total - index) * 43 + (parentId % 17) + 2) * 60_000 -
    (index % 7) * 1000;
  const beat = index % 4;
  let beReplied: CommentBeReplied[];

  if (index % 7 === 5) {
    // Quoted reply was deleted upstream: empty content, deleted flag set.
    beReplied = [
      { commentId: parentId * 100 + index + 40, userId: 0, nickname: "", content: "", deleted: true },
    ];
  } else if (beat === 0) {
    beReplied = [quoteTopLevel(parentId)];
  } else if (beat === 2) {
    const targetId = parentId * 100 + index; // previous floor reply
    const targetUser = userAt(targetId);
    beReplied = [
      {
        commentId: targetId,
        userId: targetUser.userId,
        nickname: targetUser.nickname,
        content: excerpt(replyContentAt(parentId, index - 1)),
        deleted: false,
      },
    ];
  } else {
    beReplied = [];
  }

  return {
    commentId,
    content,
    time,
    timeStr: formatCommentTime(time, DEMO_COMMENT_NOW_MS),
    likedCount: mix(commentId, 0x1b873593) % 37,
    liked: false,
    replyCount: 0,
    ipLocation: ipAt(commentId),
    user: userAt(commentId),
    beReplied,
  };
}

/* ------------------------------------------------------------------ */
/* Top-level comments                                                  */
/* ------------------------------------------------------------------ */

function buildTopComment(commentId: number, index: number): CommentItem {
  const time = timeAt(commentId);
  let beReplied: CommentBeReplied[];

  if (commentId % 17 === 6) {
    // A deleted quote reference (id intentionally does not exist in the list).
    beReplied = [
      { commentId: commentId - 1000, userId: 0, nickname: "", content: "", deleted: true },
    ];
  } else if (commentId % 5 === 2 && index > 0) {
    // Quote the previous top-level comment (id = commentId - 1, same resource).
    const targetId = commentId - 1;
    const targetUser = userAt(targetId);
    beReplied = [
      {
        commentId: targetId,
        userId: targetUser.userId,
        nickname: targetUser.nickname,
        content: excerpt(contentAt(targetId)),
        deleted: false,
      },
    ];
  } else {
    beReplied = [];
  }

  return {
    commentId,
    content: contentAt(commentId),
    time,
    timeStr: formatCommentTime(time, DEMO_COMMENT_NOW_MS),
    likedCount: likedCountAt(commentId),
    liked: false,
    replyCount: floorCountFor(commentId),
    ipLocation: ipAt(commentId),
    user: userAt(commentId),
    beReplied,
  };
}

function buildTopComments(kind: CommentResourceKind, resourceId: number): CommentItem[] {
  const base = baseCommentId(kind, resourceId);
  const list: CommentItem[] = [];
  for (let i = 0; i < DEMO_COMMENT_TOTAL; i += 1) {
    list.push(buildTopComment(base + i, i));
  }
  return list;
}

function orderComments(list: CommentItem[], sort: CommentSort): CommentItem[] {
  if (sort === "hot") {
    return [...list].sort((a, b) => b.likedCount - a.likedCount || a.commentId - b.commentId);
  }
  if (sort === "latest") {
    return [...list].sort((a, b) => b.time - a.time || a.commentId - b.commentId);
  }
  // recommend: fixed demo order (the natural order of the generated seed).
  return [...list];
}

function cursorToPage(cursor?: string | null): number {
  if (cursor === undefined || cursor === null) return 1;
  const text = String(cursor).trim();
  if (!text) return 1;
  const value = Number(text);
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.floor(value);
}

function sanitizeLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined || limit === null || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(50, Math.floor(limit)));
}

function paginate(
  ordered: readonly CommentItem[],
  cursor: string | null | undefined,
  limit: number | undefined,
  fallbackLimit: number,
): CommentPage {
  const size = sanitizeLimit(limit, fallbackLimit);
  const page = cursorToPage(cursor);
  const total = ordered.length;
  const start = (page - 1) * size;
  const comments = start < total ? ordered.slice(start, start + size) : [];
  const hasMore = comments.length > 0 && start + comments.length < total;
  return {
    totalCount: total,
    hasMore,
    cursor: hasMore ? String(page + 1) : null,
    comments,
  };
}

/** Total top-level demo comments for a resource (same for every resource). */
export function demoCommentTotalFor(_kind?: CommentResourceKind, _resourceId?: number): number {
  return DEMO_COMMENT_TOTAL;
}

/**
 * Demo top-level comment page. `cursor` is the page number as a string
 * ("2", "3", …); null / undefined / "1" is the first page. `limit` defaults to
 * 10. Total is always `DEMO_COMMENT_TOTAL` (23), so pages are 10 / 10 / 3.
 */
export function createDemoCommentPage(
  kind: CommentResourceKind,
  resourceId: number,
  sort: CommentSort,
  cursor?: string | null,
  limit?: number,
): CommentPage {
  const ordered = orderComments(buildTopComments(kind, resourceId), sort);
  return paginate(ordered, cursor, limit, DEMO_COMMENT_PAGE_SIZE);
}

/**
 * Demo floor (replies of one top-level comment). The reply count is picked by
 * `parentId % 5`: 0 → 0, 1 → 1, 2 → 3, 3 → 12 (two pages), 4 → 5. Reply ids are
 * `parentId * 100 + index + 1` (index from 0), always inside the safe integer
 * range for demo parent ids (< 1e9). Cursor is again a page-number string.
 */
export function createDemoFloorPage(
  parentCommentId: number,
  cursor?: string | null,
  limit = DEFAULT_FLOOR_PAGE_SIZE,
): CommentPage {
  const raw = Number.isFinite(parentCommentId) ? parentCommentId : 0;
  // Clamp so parentId * 100 + index never leaves Number.MAX_SAFE_INTEGER.
  const parentId = Math.min(Math.abs(Math.trunc(raw)), 9_000_000_000);
  const total = floorCountFor(parentId);
  const replies: CommentItem[] = [];
  for (let i = 0; i < total; i += 1) {
    replies.push(buildFloorReply(parentId, i, total));
  }
  return paginate(replies, cursor, limit, DEFAULT_FLOOR_PAGE_SIZE);
}
