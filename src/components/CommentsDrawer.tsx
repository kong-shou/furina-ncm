import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useAnimatedPresence, useInert } from "../hooks/useAnimatedPresence";
import { useSlidingIndicator } from "../hooks/useSlidingIndicator";
import { MOTION_DURATIONS } from "../lib/motion";
import {
  COMMENT_RESOURCE_LABEL,
  COMMENT_SORT_LABEL,
  formatCommentTime,
  type CommentBeReplied,
  type CommentItem,
  type CommentSort,
} from "../lib/comments";
import { useCommentsStore, type ReplyFloorState } from "../stores/comments";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import { FurinaEmptyState } from "./FurinaEmptyState";
import styles from "./CommentsDrawer.module.css";

const SORT_OPTIONS: readonly CommentSort[] = ["recommend", "hot", "latest"];

function formatCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 100000) return `${(n / 10000).toFixed(1)}w`;
  if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, "")}w`;
  return String(Math.floor(n));
}

function IconClose() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="m7 7 10 10M17 7 7 17" />
    </svg>
  );
}

function IconRefresh({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className={spinning ? styles.spin : undefined}
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6" />
    </svg>
  );
}

function IconThumbReadOnly() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="12"
      height="12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M7 11v8H4a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1h3Zm0 0 3.3-6.6A1.5 1.5 0 0 1 11.6 3.5a2 2 0 0 1 2 2V9h4.6a2 2 0 0 1 1.96 2.4l-1.2 6A2 2 0 0 1 17 19H7" />
    </svg>
  );
}

function IconChevron({ expanded }: { expanded: boolean }) {
  return (
    <svg
      className={styles.floorChevron}
      data-expanded={expanded ? "true" : "false"}
      viewBox="0 0 24 24"
      width="13"
      height="13"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m6 9 6 6 6-6" />
    </svg>
  );
}

function QuotedReplies({ items }: { items: CommentBeReplied[] }) {
  if (items.length === 0) return null;
  return (
    <div className={styles.quoteList}>
      {items.map((rep, idx) => (
        <div
          key={`${rep.commentId}-${idx}`}
          className={styles.quoteItem}
          data-deleted={rep.deleted ? "true" : "false"}
        >
          {rep.deleted ? (
            <span className={styles.quoteDeleted}>该评论已删除</span>
          ) : (
            <>
              <span className={styles.quoteAuthor}>@{rep.nickname || "匿名用户"}</span>
              <span className={styles.quoteSep}>：</span>
              <span className={styles.quoteText}>{rep.content}</span>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

function FloorReplyRow({ reply, parentId }: { reply: CommentItem; parentId: number }) {
  const timeText = reply.timeStr || formatCommentTime(reply.time);
  const quotes = reply.beReplied.filter((r) => r.commentId !== parentId);
  return (
    <div className={styles.floorItem}>
      <img
        className={styles.floorAvatar}
        src={reply.user.avatarUrl || "/assets/default_cover.webp"}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
      />
      <div className={styles.floorMain}>
        <div className={styles.itemHead}>
          <div className={styles.authorWrap}>
            <span className={styles.floorAuthor}>{reply.user.nickname || "匿名用户"}</span>
            {reply.user.vipType > 0 ? <span className={styles.vipBadge}>VIP</span> : null}
          </div>
          <span
            className={styles.likeStat}
            title={`获赞 ${reply.likedCount}（只读）`}
            aria-label={`获赞 ${reply.likedCount}`}
          >
            <IconThumbReadOnly />
            <span>{formatCount(reply.likedCount)}</span>
          </span>
        </div>
        <p className={styles.floorContent}>{reply.content}</p>
        <QuotedReplies items={quotes} />
        {timeText || reply.ipLocation ? (
          <div className={styles.itemMeta}>
            {timeText ? <span>{timeText}</span> : null}
            {timeText && reply.ipLocation ? <span className={styles.metaDot}>·</span> : null}
            {reply.ipLocation ? <span>{reply.ipLocation}</span> : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function FloorSection({
  comment,
  floor,
  onToggle,
  onCollapse,
  onLoadMore,
}: {
  comment: CommentItem;
  floor: ReplyFloorState | undefined;
  onToggle: (commentId: number) => void;
  onCollapse: (commentId: number) => void;
  onLoadMore: (commentId: number) => void;
}) {
  const replyCount = Math.max(comment.replyCount, floor?.totalCount ?? 0);
  const expanded = Boolean(floor?.expanded);
  const floorPresence = useAnimatedPresence(expanded && Boolean(floor), {
    exitMs: MOTION_DURATIONS.inlineExitMs,
  });
  const lastFloorRef = useRef<ReplyFloorState | undefined>(floor);
  if (floor) lastFloorRef.current = floor;
  const displayFloor = floor ?? lastFloorRef.current;

  if (replyCount <= 0 && !expanded && !floorPresence.mounted) return null;

  const retryFloorFirstPage = () => {
    onCollapse(comment.commentId);
    onToggle(comment.commentId);
  };

  return (
    <div className={styles.floorWrap}>
      <button
        type="button"
        className={styles.floorToggleBtn}
        aria-expanded={expanded}
        onClick={() => (expanded ? onCollapse(comment.commentId) : onToggle(comment.commentId))}
      >
        <span>{expanded ? "收起回复" : `查看 ${replyCount} 条回复`}</span>
        <IconChevron expanded={expanded} />
      </button>

      {floorPresence.mounted && displayFloor ? (
        <div
          className={styles.floorCollapse}
          data-state={floorPresence.state}
          onTransitionEnd={floorPresence.onExitTransitionEnd}
        >
          <div className={styles.floorCollapseInner}>
            <div className={styles.floorBody}>
              {displayFloor.loading ? (
                <div className={styles.floorSkeletonList} aria-busy="true" aria-label="正在加载回复">
                  <div className={styles.floorSkeletonRow} />
                  <div className={styles.floorSkeletonRow} />
                </div>
              ) : displayFloor.error && displayFloor.comments.length === 0 ? (
                <div className={styles.inlineError} role="alert">
                  <span className={styles.inlineErrorText}>{displayFloor.error}</span>
                  <button
                    type="button"
                    className={styles.retryBtn}
                    onClick={retryFloorFirstPage}
                  >
                    重试
                  </button>
                </div>
              ) : displayFloor.comments.length === 0 ? (
                <div className={styles.floorEmpty}>暂无回复</div>
              ) : (
                <>
                  <div className={styles.floorList}>
                    {displayFloor.comments.map((reply) => (
                      <FloorReplyRow
                        key={reply.commentId}
                        reply={reply}
                        parentId={comment.commentId}
                      />
                    ))}
                  </div>
                  {displayFloor.loadMoreError ? (
                    <div className={styles.inlineError} role="alert">
                      <span className={styles.inlineErrorText}>{displayFloor.loadMoreError}</span>
                      <button
                        type="button"
                        className={styles.retryBtn}
                        disabled={displayFloor.loadingMore}
                        onClick={() => onLoadMore(comment.commentId)}
                      >
                        重试
                      </button>
                    </div>
                  ) : null}
                  <div className={styles.floorFoot}>
                    {displayFloor.hasMore && displayFloor.cursor ? (
                      <button
                        type="button"
                        className={styles.floorMoreBtn}
                        disabled={displayFloor.loadingMore}
                        onClick={() => onLoadMore(comment.commentId)}
                      >
                        {displayFloor.loadingMore ? "加载中…" : "加载更多回复"}
                      </button>
                    ) : displayFloor.comments.length > 0 && replyCount > displayFloor.comments.length ? null : (
                      <span className={styles.floorEndHint}>已显示全部回复</span>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/**
 * 只读评论侧滑抽屉（MVP）：
 * - 对接 `useCommentsStore`，支持推荐 / 热门 / 最新排序与楼层回复展开分页；
 * - 纯文本安全渲染（原样保留 `[表情名]` 占位符，禁止 HTML 解析）；
 * - 零写操作、零实时 backdrop-filter，完美适配四套主题与三档动效。
 */
export function CommentsDrawer() {
  const drawerOpen = useCommentsStore((s) => s.drawerOpen);
  const presence = useAnimatedPresence(drawerOpen, {
    exitMs: MOTION_DURATIONS.drawerExitMs,
  });
  const presenceState = presence.state;
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useInert(overlayRef, presenceState === "closing");
  const resourceKind = useCommentsStore((s) => s.resourceKind);
  const resourceId = useCommentsStore((s) => s.resourceId);
  const resourceTitle = useCommentsStore((s) => s.resourceTitle);
  const resourceSubtitle = useCommentsStore((s) => s.resourceSubtitle);
  const sort = useCommentsStore((s) => s.sort);
  const comments = useCommentsStore((s) => s.comments);
  const totalCount = useCommentsStore((s) => s.totalCount);
  const cursor = useCommentsStore((s) => s.cursor);
  const hasMore = useCommentsStore((s) => s.hasMore);
  const loading = useCommentsStore((s) => s.loading);
  const loadingMore = useCommentsStore((s) => s.loadingMore);
  const error = useCommentsStore((s) => s.error);
  const loadMoreError = useCommentsStore((s) => s.loadMoreError);
  const replies = useCommentsStore((s) => s.replies);

  const closeDrawer = useCommentsStore((s) => s.closeDrawer);
  const setResource = useCommentsStore((s) => s.setResource);
  const setSort = useCommentsStore((s) => s.setSort);
  const refresh = useCommentsStore((s) => s.refresh);
  const loadMore = useCommentsStore((s) => s.loadMore);
  const toggleReplies = useCommentsStore((s) => s.toggleReplies);
  const loadMoreReplies = useCommentsStore((s) => s.loadMoreReplies);
  const collapseReplies = useCommentsStore((s) => s.collapseReplies);

  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const currentTrackTitle = usePlayerStore((s) => s.currentTrack.title);
  const currentTrackArtist = usePlayerStore((s) => s.currentTrack.artist);
  const isFlat = useUiStore((s) => s.visualStyle === "flat");

  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const sortTabsRef = useRef<HTMLDivElement | null>(null);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);

  const sortIndicator = useSlidingIndicator(sortTabsRef, sort, {
    orientation: "horizontal",
    deps: [presence.mounted, presenceState],
  });

  // Focus close button when opening
  useEffect(() => {
    if (drawerOpen) {
      closeBtnRef.current?.focus();
    }
  }, [drawerOpen]);

  // Esc closes drawer cleanly (highest priority above immersive/fullscreen)
  useEffect(() => {
    if (!drawerOpen || presenceState === "closing") return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closeDrawer();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [drawerOpen, presenceState, closeDrawer]);

  // Follow song changes while viewing song comments
  useEffect(() => {
    if (!drawerOpen || resourceKind !== "song") return;
    if (currentTrackId <= 0 || currentTrackId === resourceId) return;
    void setResource({
      resourceKind: "song",
      resourceId: currentTrackId,
      title: currentTrackTitle,
      subtitle: currentTrackArtist,
    });
  }, [
    drawerOpen,
    resourceKind,
    resourceId,
    currentTrackId,
    currentTrackTitle,
    currentTrackArtist,
    setResource,
  ]);

  // Reset scroll to top when resource or sort changes
  useEffect(() => {
    if (scrollBodyRef.current) {
      scrollBodyRef.current.scrollTop = 0;
    }
  }, [resourceKind, resourceId, sort]);

  if (!presence.mounted) return null;

  const kindLabel = COMMENT_RESOURCE_LABEL[resourceKind];
  const displayTitle = resourceTitle || (resourceId > 0 ? `${kindLabel} #${resourceId}` : "评论");

  const content = (
    <div
      ref={overlayRef}
      className={styles.overlay}
      data-state={presenceState}
      data-flat={isFlat ? "true" : "false"}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && presenceState !== "closing") {
          closeDrawer();
        }
      }}
    >
      <aside
        className={styles.drawer}
        data-state={presenceState}
        data-flat={isFlat ? "true" : "false"}
        role="dialog"
        aria-modal="true"
        aria-label={`${displayTitle} 评论`}
        onTransitionEnd={presence.onExitTransitionEnd}
      >
        <header className={styles.head}>
          <div className={styles.headMain}>
            <div className={styles.headTopRow}>
              <span className={styles.kindTag}>{kindLabel}评论</span>
              <span className={styles.totalPill}>
                {loading && totalCount === 0 ? "读取中…" : `${formatCount(totalCount)} 条`}
              </span>
              <span className={styles.readonlyPill} title="当前版本提供只读评论浏览">
                只读
              </span>
            </div>
            <h2 className={styles.title} title={displayTitle}>
              {displayTitle}
            </h2>
            {resourceSubtitle ? (
              <p className={styles.subtitle} title={resourceSubtitle}>
                {resourceSubtitle}
              </p>
            ) : null}
          </div>
          <div className={styles.headActions}>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label="刷新评论"
              title="刷新评论"
              disabled={loading}
              onClick={() => void refresh()}
            >
              <IconRefresh spinning={loading} />
            </button>
            <button
              ref={closeBtnRef}
              type="button"
              className={styles.iconBtn}
              aria-label="关闭评论抽屉"
              title="关闭 (Esc)"
              onClick={closeDrawer}
            >
              <IconClose />
            </button>
          </div>
        </header>

        <div className={styles.toolbar}>
          <div
            ref={sortTabsRef}
            className={styles.sortTabs}
            role="tablist"
            aria-label="评论排序方式"
          >
            <span
              className={styles.sortIndicator}
              data-sliding-indicator="true"
              data-ready={sortIndicator.ready ? "true" : "false"}
              style={sortIndicator.style}
              aria-hidden="true"
            />
            {SORT_OPTIONS.map((opt) => {
              const active = sort === opt;
              return (
                <button
                  key={opt}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-indicator-key={opt}
                  data-active={active ? "true" : "false"}
                  className={styles.sortTab}
                  onClick={() => void setSort(opt)}
                >
                  {COMMENT_SORT_LABEL[opt]}
                </button>
              );
            })}
          </div>
          {loading && comments.length > 0 ? (
            <span className={styles.refreshTag} role="status">
              刷新中…
            </span>
          ) : null}
        </div>

        <div ref={scrollBodyRef} className={styles.body}>
          {error && comments.length > 0 ? (
            <div className={styles.errorBanner} role="alert">
              <span className={styles.inlineErrorText}>{error}</span>
              <button
                type="button"
                className={styles.retryBtn}
                disabled={loading}
                onClick={() => void refresh()}
              >
                重试
              </button>
            </div>
          ) : null}

          {loading && comments.length === 0 ? (
            <div className={styles.skeletonList} aria-busy="true" aria-label="正在加载评论">
              {[0, 1, 2, 3].map((idx) => (
                <div key={idx} className={styles.skeletonCard}>
                  <div className={styles.skeletonAvatar} />
                  <div className={styles.skeletonLines}>
                    <div className={styles.skeletonLineShort} />
                    <div className={styles.skeletonLineLong} />
                    <div className={styles.skeletonLineMid} />
                  </div>
                </div>
              ))}
            </div>
          ) : error && comments.length === 0 ? (
            <div className={styles.errorState} role="alert">
              <div className={styles.errorStateTitle}>评论加载失败</div>
              <p className={styles.errorStateDesc}>{error}</p>
              <button
                type="button"
                className={styles.primaryRetryBtn}
                disabled={loading}
                onClick={() => void refresh()}
              >
                重新加载
              </button>
            </div>
          ) : comments.length === 0 ? (
            <div className={styles.emptyWrap}>
              <FurinaEmptyState
                compact
                title="暂无评论"
                description="这首曲目暂时还没有评论，切换排序或稍后再来看看吧。"
              />
            </div>
          ) : (
            <>
              <div className={styles.list}>
                {comments.map((item) => {
                  const timeText = item.timeStr || formatCommentTime(item.time);
                  const floor = replies[String(item.commentId)];
                  return (
                    <article key={item.commentId} className={styles.item}>
                      <img
                        className={styles.avatar}
                        src={item.user.avatarUrl || "/assets/default_cover.webp"}
                        alt=""
                        loading="lazy"
                        referrerPolicy="no-referrer"
                      />
                      <div className={styles.itemMain}>
                        <div className={styles.itemHead}>
                          <div className={styles.authorWrap}>
                            <span className={styles.author}>{item.user.nickname || "匿名用户"}</span>
                            {item.user.vipType > 0 ? (
                              <span className={styles.vipBadge}>VIP</span>
                            ) : null}
                          </div>
                          <span
                            className={styles.likeStat}
                            title={`获赞 ${item.likedCount}（只读）`}
                            aria-label={`获赞 ${item.likedCount}`}
                          >
                            <IconThumbReadOnly />
                            <span>{formatCount(item.likedCount)}</span>
                          </span>
                        </div>

                        {timeText || item.ipLocation ? (
                          <div className={styles.itemMeta}>
                            {timeText ? <span>{timeText}</span> : null}
                            {timeText && item.ipLocation ? (
                              <span className={styles.metaDot}>·</span>
                            ) : null}
                            {item.ipLocation ? <span>IP属地：{item.ipLocation}</span> : null}
                          </div>
                        ) : null}

                        <p className={styles.content}>{item.content}</p>

                        <QuotedReplies items={item.beReplied} />

                        <FloorSection
                          comment={item}
                          floor={floor}
                          onToggle={(id) => void toggleReplies(id)}
                          onCollapse={collapseReplies}
                          onLoadMore={(id) => void loadMoreReplies(id)}
                        />
                      </div>
                    </article>
                  );
                })}
              </div>

              {loadMoreError ? (
                <div className={styles.errorBanner} role="alert">
                  <span className={styles.inlineErrorText}>{loadMoreError}</span>
                  <button
                    type="button"
                    className={styles.retryBtn}
                    disabled={loadingMore}
                    onClick={() => void loadMore()}
                  >
                    重试加载
                  </button>
                </div>
              ) : null}

              <footer className={styles.listFoot}>
                {hasMore && cursor ? (
                  <button
                    type="button"
                    className={styles.moreBtn}
                    disabled={loadingMore || loading}
                    onClick={() => void loadMore()}
                  >
                    {loadingMore ? "加载更多中…" : "加载更多评论"}
                  </button>
                ) : (
                  <span className={styles.endText}>没有更多了</span>
                )}
              </footer>
            </>
          )}
        </div>
      </aside>
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}
