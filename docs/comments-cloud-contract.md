# 评论（只读）与云盘状态层接口契约

> 基线：`main`。本文件供 gemini-web 写 UI 时零猜测对接。只读评论，不含点赞/发表/回复/删除等写操作。演示模式（非 Tauri 浏览器）下评论可离线展示完整评论与楼层；云盘使用现有 demo 数据。

## 1. 评论 Rust 命令（Tauri invoke）

注册位置：`src-tauri/src/main.rs` → `commands::comment::{comment_list, comment_floor}`。实现：`src-tauri/src/api/comment.rs`、`src-tauri/src/commands/comment.rs`。DTO：`src-tauri/src/api/models.rs`（JSON 全部 camelCase）。

```ts
invoke<CommentPage>("comment_list", {
  resourceKind: "song" | "playlist" | "album", // 必填
  resourceId: number,                          // 必填，> 0
  sort: "recommend" | "hot" | "latest",        // 必填
  cursor?: string | null,                      // 可选，不透明游标，原样回传上一页 page.cursor
  page?: number | null,                        // 可选，页码从 1 开始；不传时由 cursor 推导
  limit?: number | null,                       // 可选，默认 20，后端 clamp 1..=50
});
// => CommentPage

invoke<CommentPage>("comment_floor", {
  resourceKind: "song" | "playlist" | "album",
  resourceId: number,
  parentCommentId: number,                     // 必填，> 0
  cursor?: string | null,                      // 可选，不透明游标，原样回传
  page?: number | null,                        // 可选，页码从 1 开始
  limit?: number | null,                       // 可选，默认 20，后端 clamp 1..=50
});
// => CommentPage
```

返回结构（每条评论与分页统一，字段名固定）：

```ts
interface CommentPage {
  totalCount: number;
  hasMore: boolean;
  cursor: string | null;   // 下一页游标；hasMore=false 时恒为 null
  comments: CommentItem[];
}
interface CommentItem {
  commentId: number;
  content: string;         // 纯文本，原样保留 "[表情名]" 等占位符；不做 HTML/图片解析
  time: number;            // 毫秒时间戳，可能为 0
  timeStr: string;         // 上游 timeStr，缺失时后端按本地时区格式化为 "YYYY-MM-DD HH:mm"
  likedCount: number;
  liked: boolean;          // 匿名/缺失为 false（只读，不提供点赞）
  replyCount: number;      // 顶层缺失回退 showFloorComment.replyCount
  ipLocation: string;      // 省级属地文本，可能为空串
  user: { userId: number; nickname: string; avatarUrl: string; vipType: number };
  beReplied: Array<{ commentId: number; userId: number; nickname: string; content: string; deleted: boolean }>;
}
```

后端保障/错误：
- 只读：`comment_list` 主路径为 eapi `/eapi/v2/resource/comments`（`https://interfacepc.music.163.com`，带 App UA 与 `header` 设备头）；仅在传输失败/code 缺失/404/响应结构异常时降级一次旧 weapi `/weapi/v1/resource/comments/{threadId}`。`comment_floor` 走 weapi `/weapi/resource/comment/floor/get`（首屏 `time=-1`，后续取游标）。
- 301/250/-460/460/405/503/400/404 等业务码返回中文可读 `Err(String)`（如登录失效、触发风控/暂停自动加载、限流、参数无效、资源不可见等）；**任何情况都不自动重试**。
- 列表与楼层按 `commentId` 去重保序；空页、`hasMore=false`、游标不前进时停止。评论阅读不要求登录。
- 资源 → threadId：song `R_SO_4_{id}`、playlist `A_PL_0_{id}`、album `R_AL_3_{id}`。

## 2. 评论前端库 `src/lib/comments.ts`

```ts
export type CommentResourceKind = "song" | "playlist" | "album";
export type CommentSort = "recommend" | "hot" | "latest";
export interface CommentUser { userId: number; nickname: string; avatarUrl: string; vipType: number; }
export interface CommentBeReplied { commentId: number; userId: number; nickname: string; content: string; deleted: boolean; }
export interface CommentItem { commentId: number; content: string; time: number; timeStr: string; likedCount: number; liked: boolean; replyCount: number; ipLocation: string; user: CommentUser; beReplied: CommentBeReplied[]; }
export interface CommentPage { totalCount: number; hasMore: boolean; cursor: string | null; comments: CommentItem[]; }
export interface CommentListArgs { resourceKind: CommentResourceKind; resourceId: number; sort: CommentSort; cursor?: string | null; page?: number; limit?: number; }
export interface CommentFloorArgs { resourceKind: CommentResourceKind; resourceId: number; parentCommentId: number; cursor?: string | null; page?: number; limit?: number; }

export const COMMENT_RESOURCE_LABEL: Record<CommentResourceKind, string>; // 歌曲 / 歌单 / 专辑
export const COMMENT_SORT_LABEL: Record<CommentSort, string>;             // 推荐 / 热门 / 最新
export async function commentList(args: CommentListArgs): Promise<CommentPage>;   // invoke("comment_list", camelCase)
export async function commentFloor(args: CommentFloorArgs): Promise<CommentPage>; // invoke("comment_floor", camelCase)
export function emptyCommentPage(): CommentPage;
export function formatCommentTime(timeMs: number, nowMs?: number): string; // 同日 HH:mm / 昨天 HH:mm / 同年 MM-DD HH:mm / 跨年 YYYY-MM-DD HH:mm；<=0 → ""
export function commentResourceKey(kind: CommentResourceKind, id: number): string; // `${kind}:${id}`
```

`commentList`/`commentFloor` 的 `cursor` 为空/undefined 时不发送；`page`/`limit` 为 undefined 时不发送。invoke 的拒绝原样抛出。

## 3. 评论演示数据 `src/lib/demoComments.ts`

```ts
export const DEMO_COMMENT_NOW_MS: number;   // 2026-12-31T12:00:00+08:00
export const DEMO_COMMENT_TOTAL: number;    // 23（每资源顶层评论总数）
export const DEMO_COMMENT_PAGE_SIZE: number; // 10
export const DEMO_FLOOR_REPLY_COUNTS: readonly [0, 1, 3, 12, 5]; // parentCommentId % 5
export function demoFloorCountFor(parentCommentId: number): number;
export function demoCommentTotalFor(kind?: CommentResourceKind, resourceId?: number): number; // 恒 23
export function createDemoCommentPage(kind: CommentResourceKind, resourceId: number, sort: CommentSort, cursor?: string | null, limit?: number): CommentPage; // 默认 limit 10；cursor 为页码字符串 "2"/"3"；null/空/"1" 为首屏
export function createDemoFloorPage(parentCommentId: number, cursor?: string | null, limit?: number): CommentPage; // 默认 limit 10
```

演示数据确定性生成：每资源 23 条顶层评论（10/10/3 分页），`recommend` = 固定顺序、`hot` = likedCount 降序、`latest` = time 降序；含 `[大笑]` 等表情文本、多行/长评论、`beReplied`（含 deleted 示例）；楼层回复数由 `parentCommentId % 5` 决定（0/1/3/12/5），12 条时 10+2 分页。顶层 `replyCount` 与 `demoFloorCountFor(commentId)` 一致。

## 4. 评论状态层 `src/stores/comments.ts`

```ts
export interface ReplyFloorState {
  commentId: number;
  comments: CommentItem[];
  totalCount: number;
  cursor: string | null;
  hasMore: boolean;
  loading: boolean;        // 楼层首屏加载中（骨架）
  loadingMore: boolean;    // 楼层"加载更多回复"中
  expanded: boolean;
  error: string | null;    // 楼层首屏错误
  loadMoreError: string | null; // 楼层分页错误（保留已有数据，可重试）
}
export interface CommentsTarget {
  resourceKind: CommentResourceKind;
  resourceId: number;
  title?: string;
  subtitle?: string;
  sort?: CommentSort;
}
export interface CommentsDataState {
  drawerOpen: boolean;
  resourceKind: CommentResourceKind;
  resourceId: number;
  resourceTitle: string;       // 打开/切换资源时传入的 title，缺省 ""
  resourceSubtitle: string;    // 缺省 ""
  sort: CommentSort;
  comments: CommentItem[];
  totalCount: number;
  cursor: string | null;
  hasMore: boolean;
  loading: boolean;            // 首屏/切 tab/刷新加载中
  loadingMore: boolean;        // 顶层"加载更多"中
  error: string | null;        // 列表主错误（刷新失败时保留旧 comments）
  loadMoreError: string | null; // 列表分页错误（保留已有 comments/hasMore/cursor）
  requestSeq: number;          // 请求代次（单调递增）
  replies: Record<string, ReplyFloorState>; // key = String(commentId)
}
export interface CommentsActions {
  openDrawer: (target: CommentsTarget) => void;          // 同步：打开并（必要时）加载第一页
  closeDrawer: () => void;                               // 同步：收起，保留已加载数据，作废在飞请求
  setResource: (target: CommentsTarget) => Promise<void>; // 切换资源：清空旧数据/replies 后加载
  setSort: (sort: CommentSort) => Promise<void>;          // 切换排序；相同则 no-op
  load: () => Promise<void>;                              // 重载第一页（保留旧列表直到新数据到达）
  refresh: () => Promise<void>;                           // 等价 load()
  loadMore: () => Promise<void>;                          // 用 cursor 加载下一页并去重追加
  toggleReplies: (commentId: number) => Promise<void>;    // 展开/折叠楼层；首次展开懒加载第 1 页
  loadMoreReplies: (commentId: number) => Promise<void>;  // 楼层分页追加
  collapseReplies: (commentId: number) => void;           // 仅折叠（保留缓存）
  reset: () => void;                                      // 全部复位并作废在飞请求（登出/切账号时调用）
}
export interface CommentsState extends CommentsDataState, CommentsActions {}
export const commentsStoreInitialState: CommentsDataState; // 初始值（不含 actions）
export const useCommentsStore: UseBoundStore<StoreApi<CommentsState>>;
```

用法与约定（UI 需遵守）：
- 打开抽屉：`useCommentsStore.getState().openDrawer({ resourceKind: "song", resourceId, title, subtitle })`；组件用 `useCommentsStore((s) => s.xxx)` 订阅。抽屉显隐由 `drawerOpen` + `openDrawer/closeDrawer` 管理。
- 切歌/切资源：调用 `void setResource({ resourceKind, resourceId, title, subtitle })`（会清空旧评论、楼层缓存并作废在飞请求）；切 tab：`void setSort(sort)`。不要把旧排序的结果留在新 tab 下。
- 首屏/重载：`loading=true` 时显示骨架；`error` 非空且 `comments=[]` 为加载失败态（不是"暂无评论"）；`loading=false && error===null && comments.length===0` 为空态。
- 分页：当 `hasMore && cursor` 时显示「加载更多」；`loadingMore` 期间禁用。`loadMoreError` 非空时显示行内重试（再次调用 `loadMore()`），已有 `comments` 不清空。`hasMore=false` 显示"没有更多了"。
- 排序：`recommend`（推荐）/`hot`（热门）/`latest`（最新），可用 `COMMENT_SORT_LABEL`；`sort` 为当前选中。
- 楼层：每个顶层评论用 `replies[String(commentId)]` 获取楼层状态；`replyCount > 0` 显示「查看 N 条回复」。点击调用 `void toggleReplies(commentId)`：`expanded=true && loading=true` 显示楼层骨架；`expanded && comments.length===0 && !loading && error===null` 表示空楼层；`error` 非空可再次 `toggleReplies`（先折叠再展开）或 `loadMoreReplies`? 重试首屏请先 `collapseReplies(commentId)` 再 `toggleReplies(commentId)`。楼层分页使用 `loadMoreReplies(commentId)`，失败看 `loadMoreError` 并保留列表。折叠调用 `collapseReplies(commentId)` 或 `toggleReplies(commentId)`（已展开时仅折叠）。
- 环境：Tauri 桌面走真实只读接口（不要求登录）；非 Tauri 浏览器自动使用 demo 数据（每页 10 条，23 条总数；楼层每页 10 条），无需登录/Tauri 即可完整展示。Tauri 下顶层每页 `limit=20`，楼层 `limit=10`。
- 文本安全：`content` 为纯文本（含 `[表情名]` 文本），请直接作为文本节点渲染，禁止 `dangerouslySetInnerHTML`；`beReplied[].deleted=true` 表示引用已删除。`commentId` 为 number（当前数据在安全整数内）。
- 登出/切换账号：调用 `useCommentsStore.getState().reset()`（当前 App.tsx 由 gemini-web 后续接入）。

## 5. 云盘状态层 `src/stores/cloud.ts`

```ts
export interface CloudState {
  // 数据
  tracks: CloudTrack[];
  count: number;            // 服务端总数（缺失时退化为已取条数）
  usedBytes: number;
  totalBytes: number;
  hasMore: boolean;
  loading: boolean;         // 首屏/刷新(?) —— 见下：refresh 使用 refreshing
  hydrated: boolean;
  error: string | null;     // 列表主错误（刷新失败保留旧 tracks）
  uploads: CloudUploadTask[];
  requestSeq: number;       // 请求代次（单调递增）
  loadingMore: boolean;     // loadMore 进行中
  refreshing: boolean;      // refresh 进行中（不遮挡已有列表；可显示顶部刷新指示）
  nextOffset: number;       // 下一次 loadMore 应传给后端的服务端 offset（不再用 tracks.length）
  uploadError: string | null;    // 上传队列轮询/同步/入队/取消/重试错误（不静默吞错）
  loadMoreError: string | null;  // 加载更多失败（保留已有列表，可重试）
  // 动作（签名不变）
  hydrate: (force?: boolean) => Promise<void>;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  pickAndEnqueue: () => Promise<void>;
  enqueueDemoSamples: (count?: number) => void;
  cancelUpload: (taskId: string) => Promise<void>;
  retryUpload: (taskId: string) => Promise<void>;
  matchCloudTrack: (songId: number, targetSongId: number) => Promise<CloudMatchResult>;
  deleteCloudTrack: (songId: number) => Promise<boolean>;
  playCloudTrack: (songId: number) => Promise<void>;
  tickDemo: () => void;
  resetDemo: () => void;
}
export const useCloudStore: UseBoundStore<StoreApi<CloudState>>;
export function cloudHasActiveUploads(): boolean;
```

初值：`requestSeq: 0, loadingMore: false, refreshing: false, nextOffset: 0, uploadError: null, loadMoreError: null`（其余同旧版）。

行为/UI 对接要点：
- `hydrate(force?)`：Tauri 且未登录 → 清空全部字段并 `hydrated: true`；已登录首次加载 `limit:30, offset:0`，列表失败写 `error`（保留旧数据），上传列表失败写 `uploadError`（不影响列表成功）。`loadMore`/`refresh`/`hydrate` 的旧响应在代次变化（登出、`resetDemo`、新刷新）后被丢弃。
- `refresh()`：已登录时按页（先前已加载 ≤30 条用 30，超过则 100）顺序拉取覆盖先前已加载数量，**不再截断 100 首以上列表**；`refreshing` 表示进行中；失败保留旧 `tracks/hasMore/nextOffset` 并写 `error`（不清空列表）。刷新成功清空 `error/loadMoreError`。
- `loadMore()`：仅当 `hasMore && !loading && !loadingMore && !refreshing` 时执行；用 `nextOffset` 请求（后端 `page.offset + page.tracks.length` 回写 `nextOffset`）；按 `song_id` 去重追加；空页时 `hasMore=false`；失败保留 `tracks/hasMore/nextOffset` 并写 `loadMoreError`，再次调用可重试。`loadingMore` 期间重复调用为 no-op（单飞）。
- `refreshing` 时 UI 仍展示旧列表，可在按钮上显示转圈；`loading` 主要用于首屏骨架。
- `uploadError`：上传队列轮询失败时设置并停止定时器（避免静默重试风暴），成功入队/取消/重试/再次 hydrate 成功时清空；UI 应在上传队列区域如实显示 `uploadError`。`error` 仍为列表主错误。
- 云盘文件原始音质：`CloudTrack.quality_label` 始终是云盘文件自身标签；匹配官方曲目后官方标签写入新增可选字段 `catalog_quality_label: string`（`src/lib/models.ts`），不再覆盖 `quality_label`。`applyCloudMatch`/`matchCloudTrack` 已遵守；`track === null` 的匹配结果仍会绑定 `matched_song_id/simple_song_id` 并自动 `refresh()` 取回列表。
- `resetDemo()`：清空全部字段（含新字段）、停止定时器并递增 `requestSeq` 作废在飞请求。
- 演示模式（非 Tauri）行为不变：`hydrate()` 生成演示曲目/容量/上传队列；`refresh/loadMore/match/delete/play` 均本地演示。

## 6. 变更文件清单（本任务）

- Rust 评论：`src-tauri/src/api/comment.rs`（新）、`src-tauri/src/commands/comment.rs`（新）、`src-tauri/src/api/models.rs`、`src-tauri/src/api/client.rs`（`post_eapi_app`、安全 `truncate`）、`src-tauri/src/api/mod.rs`、`src-tauri/src/commands/mod.rs`、`src-tauri/src/main.rs`（注册 `comment_list`、`comment_floor`）。
- Rust 云盘：`src-tauri/src/api/cloud.rs`（严格业务码/列表新路径 `/weapi/v1/cloud/get` + 旧路径降级/字段兼容/容量与 hasMore/匹配与删除严格成功判定；`commands/cloud.rs` 未改）。
- TS 评论：`src/lib/comments.ts`（新）、`src/lib/demoComments.ts`（新）、`src/stores/comments.ts`（新）、对应测试 `src/lib/comments.test.ts`、`src/lib/demoComments.test.ts`、`src/stores/comments.test.ts`（新）。
- TS 云盘：`src/stores/cloud.ts`、`src/lib/demoCloud.ts`、`src/lib/models.ts`、`src/stores/cloud.test.ts`、`src/lib/demoCloud.test.ts`、`src/stores/cloud.race.test.ts`（新）。
- 契约：`docs/comments-cloud-contract.md`；交付：`DELIVERY.md`。
- 未改动 `src/components/**`、`src/views/**`、`src/App.tsx`；任务开始时工作树中存在的这些 UI 文件既有未提交修改（非本任务产生）已在第 1 次验收打回后按指令全部还原为 HEAD，最终 diff 不含 UI 文件。
