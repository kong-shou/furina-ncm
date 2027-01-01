import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { FurinaEmptyState } from "../components/FurinaEmptyState";
import { PlayingBars } from "../components/PlayingBars";
import { useAnimatedPresence } from "../hooks/useAnimatedPresence";
import { MOTION_DURATIONS } from "../lib/motion";
const OfflineDuplicatesModal = lazy(() =>
  import("../components/OfflineDuplicatesModal").then((m) => ({ default: m.OfflineDuplicatesModal }))
);
const OfflineTagEditModal = lazy(() =>
  import("../components/OfflineTagEditModal").then((m) => ({ default: m.OfflineTagEditModal }))
);
import { DEMO_TRACKS } from "../lib/demo";
import { isTauri } from "../lib/env";
import { describeScanIssues, isLocalScanTask } from "../lib/localLibrary";
import {
  formatBytes,
  isLosslessGrade,
  type DownloadTask,
  type OfflineTagsView,
  type Track,
} from "../lib/models";
import { filterDownloadTasks } from "../lib/trackActions";
import {
  useDownloadsStore,
  isActiveTask,
  describeNcmIssues,
} from "../stores/downloads";
import { useLibraryStore } from "../stores/library";
import { useLocalLibraryStore } from "../stores/localLibrary";
import { usePlayerStore } from "../stores/player";
import styles from "./Downloads.module.css";

const STATE_LABEL: Record<string, string> = {
  queued: "排队中",
  running: "下载中",
  tagging: "写入标签",
  done: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

function taskToTrack(task: DownloadTask): Track {
  if (!isTauri()) {
    const known = DEMO_TRACKS.find((t) => t.id === task.track_id);
    if (known) {
      return {
        ...known,
        title: task.title,
        artist: task.artist,
        album: task.album,
        cover_url: task.cover_url || known.cover_url,
      };
    }
  }
  return {
    id: task.track_id,
    title: task.title,
    artist: task.artist,
    album: task.album,
    cover_url: task.cover_url,
    duration_ms: 0,
    quality_label: task.quality,
    liked: false,
  };
}

export function Downloads() {
  const tasks = useDownloadsStore((s) => s.tasks);
  const hydrated = useDownloadsStore((s) => s.hydrated);
  const hydrate = useDownloadsStore((s) => s.hydrate);
  const enqueue = useDownloadsStore((s) => s.enqueue);
  const cancel = useDownloadsStore((s) => s.cancel);
  const retry = useDownloadsStore((s) => s.retry);
  const remove = useDownloadsStore((s) => s.remove);
  const error = useDownloadsStore((s) => s.error);
  const ncmConverting = useDownloadsStore((s) => s.ncmConverting);
  const ncmResult = useDownloadsStore((s) => s.ncmResult);
  const ncmNotice = useDownloadsStore((s) => s.ncmNotice);
  const convertNcm = useDownloadsStore((s) => s.convertNcm);
  const clearNcmNotice = useDownloadsStore((s) => s.clearNcmNotice);

  const scanDirs = useLocalLibraryStore((s) => s.scanDirs);
  const scanning = useLocalLibraryStore((s) => s.scanning);
  const scanOutcome = useLocalLibraryStore((s) => s.scanOutcome);
  const scanNotice = useLocalLibraryStore((s) => s.scanNotice);
  const clearScanNotice = useLocalLibraryStore((s) => s.clearScanNotice);
  const hydrateScanDirs = useLocalLibraryStore((s) => s.hydrateScanDirs);
  const pickAndScanFolder = useLocalLibraryStore((s) => s.pickAndScanFolder);
  const rescanFolder = useLocalLibraryStore((s) => s.rescanFolder);
  const duplicatesOpen = useLocalLibraryStore((s) => s.duplicatesOpen);
  const openDuplicates = useLocalLibraryStore((s) => s.openDuplicates);
  const closeDuplicates = useLocalLibraryStore((s) => s.closeDuplicates);

  const [offlineQuery, setOfflineQuery] = useState("");
  const [tagEditTask, setTagEditTask] = useState<DownloadTask | null>(null);
  const [tagNotice, setTagNotice] = useState<string | null>(null);
  const offlineScrollRef = useRef<HTMLDivElement | null>(null);
  const lastTagEditTaskRef = useRef<DownloadTask | null>(null);
  if (tagEditTask) lastTagEditTaskRef.current = tagEditTask;

  const tagEditPresence = useAnimatedPresence(tagEditTask !== null, {
    exitMs: MOTION_DURATIONS.modalExitMs,
  });
  const duplicatesPresence = useAnimatedPresence(duplicatesOpen, {
    exitMs: MOTION_DURATIONS.modalExitMs,
  });

  const demoMode = useLibraryStore((s) => s.demoMode);
  const dailyTracks = useLibraryStore((s) => s.dailyTracks);
  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const playing = usePlayerStore((s) => s.playing);
  const playQueue = usePlayerStore((s) => s.playQueue);

  useEffect(() => {
    if (!hydrated) void hydrate();
  }, [hydrated, hydrate]);

  useEffect(() => {
    void hydrateScanDirs();
  }, [hydrateScanDirs]);

  const queueTasks = useMemo(() => tasks.filter((t) => t.state !== "done"), [tasks]);
  const doneTasks = useMemo(() => tasks.filter((t) => t.state === "done"), [tasks]);
  const visibleDoneTasks = useMemo(
    () => filterDownloadTasks(doneTasks, offlineQuery),
    [doneTasks, offlineQuery]
  );
  // Virtualize the offline library: only the visible window (+ overscan) is
  // mounted, so a 20k-track local library never creates 20k DOM rows/images.
  const offlineVirtualizer = useVirtualizer({
    count: visibleDoneTasks.length,
    getScrollElement: () => offlineScrollRef.current,
    estimateSize: () => 53,
    overscan: 8,
    getItemKey: (index) => visibleDoneTasks[index]?.track_id ?? index,
  });
  const ncmIssues = useMemo(() => (ncmResult ? describeNcmIssues(ncmResult) : []), [ncmResult]);
  const scanIssues = useMemo(
    () => (scanOutcome ? describeScanIssues(scanOutcome, 12) : []),
    [scanOutcome]
  );
  const localScanCount = useMemo(() => doneTasks.filter(isLocalScanTask).length, [doneTasks]);
  const activeCount = queueTasks.filter(isActiveTask).length;
  const doneBytes = doneTasks.reduce((sum, t) => sum + (t.total_bytes || t.bytes), 0);
  const localCount = doneTasks.filter((t) => t.local_priority).length;

  const dailyCandidates = useMemo(() => {
    const covered = new Set(
      tasks.filter((t) => t.state !== "cancelled" && t.state !== "failed").map((t) => t.track_id)
    );
    return dailyTracks.filter((t) => !covered.has(t.id)).slice(0, 3);
  }, [dailyTracks, tasks]);

  const playTask = (task: DownloadTask) => {
    if (isTauri()) {
      const queue = doneTasks.map(taskToTrack);
      const idx = Math.max(0, queue.findIndex((t) => t.id === task.track_id));
      if (queue.length > 0) {
        void playQueue(queue, idx, "normal");
      } else {
        void playQueue([taskToTrack(task)], 0, "normal");
      }
      return;
    }
    const track = taskToTrack(task);
    const idx = DEMO_TRACKS.findIndex((t) => t.id === task.track_id);
    if (idx >= 0) {
      const queue = DEMO_TRACKS.map((t) =>
        t.id === task.track_id ? { ...t, ...track, liked: t.liked } : t
      );
      void playQueue(queue, idx, "normal");
    } else {
      void playQueue([track], 0, "normal");
    }
  };

  return (
    <div className={styles.wrap}>
      <section className={styles.hero}>
        <div className={styles.heroBody}>
          <div className={styles.eyebrow}>OFFLINE · 下载与离线曲库</div>
          <h1 className={styles.title}>离线曲库</h1>
          <p className={styles.desc}>
            单队列串行限速下载，任务间附带随机冷却间隔；落盘后由 lofty 写入歌名、歌手、专辑、封面与内嵌歌词，并登记到本地 SQLite。
          </p>
          <div className={styles.badges}>
            <span className={styles.badgeAccent}>本地优先 {localCount}</span>
            <span className={styles.badgeSoft}>队列 {queueTasks.length} · 进行中 {activeCount}</span>
            <span className={styles.badgeSoft}>离线 {formatBytes(doneBytes)}</span>
            <span className={styles.badgeSoft}>
              {!isTauri() && demoMode ? "演示模式 · 模拟进度" : "Rust 内核 · 真实落盘"}
            </span>
          </div>
        </div>
        <div className={styles.heroActions}>
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={dailyCandidates.length === 0}
            title="把今日推荐中尚未缓存的曲目加入下载队列"
            onClick={() => void enqueue(dailyCandidates)}
          >
            <span aria-hidden="true">↓</span>
            {dailyCandidates.length === 0 ? "暂无可缓存日推" : `缓存今日推荐 (${dailyCandidates.length})`}
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={ncmConverting}
            title="选择网易云 .ncm 加密文件，解密为本地可播放音频并写入离线曲库"
            onClick={() => void convertNcm()}
          >
            {ncmConverting ? "正在解密转换…" : "解密转换 .ncm"}
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={scanning}
            title="选择本地音乐文件夹，递归增量扫描 FLAC / MP3 / WAV / M4A / OGG / OPUS 并写入离线曲库（不会移动或修改原文件）"
            onClick={() => void pickAndScanFolder()}
          >
            {scanning ? "正在扫描本地目录…" : "扫描本地音乐"}
          </button>
          <button type="button" className={styles.ghostBtn} onClick={() => void hydrate()}>
            {!isTauri() && demoMode ? "重置演示队列" : "刷新队列"}
          </button>
        </div>
      </section>

      {error ? <div className={styles.errorBar}>{error}</div> : null}
      {ncmNotice ? (
        <div
          className={styles.ncmBar}
          role="status"
          data-tone={ncmIssues.length > 0 ? "warn" : "info"}
        >
          <span className={styles.ncmNoticeText}>{ncmNotice}</span>
          {ncmIssues.length > 0 ? (
            <span
              className={styles.ncmDetail}
              title={ncmIssues.join("\n")}
            >
              {ncmIssues.slice(0, 3).join("；")}
              {ncmIssues.length > 3 ? ` 等 ${ncmIssues.length} 项` : ""}
            </span>
          ) : null}
          <button
            type="button"
            className={styles.ncmClose}
            aria-label="关闭 .ncm 转换提示"
            onClick={clearNcmNotice}
          >
            ✕
          </button>
        </div>
      ) : null}
      {scanNotice ? (
        <div
          className={styles.ncmBar}
          role="status"
          data-tone={scanIssues.length > 0 ? "warn" : "info"}
        >
          <span className={styles.ncmNoticeText}>{scanNotice}</span>
          {scanIssues.length > 0 ? (
            <span
              className={styles.ncmDetail}
              title={scanOutcome ? describeScanIssues(scanOutcome, 30).join("\n") : ""}
            >
              {scanIssues.slice(0, 3).join("；")}
              {scanIssues.length > 3 ? ` 等 ${scanIssues.length} 项` : ""}
            </span>
          ) : null}
          <button
            type="button"
            className={styles.ncmClose}
            aria-label="关闭本地扫描提示"
            onClick={clearScanNotice}
          >
            ✕
          </button>
        </div>
      ) : null}
      {tagNotice ? (
        <div className={styles.ncmBar} role="status" data-tone="info">
          <span className={styles.ncmNoticeText}>{tagNotice}</span>
          <button
            type="button"
            className={styles.ncmClose}
            aria-label="关闭标签编辑提示"
            onClick={() => setTagNotice(null)}
          >
            ✕
          </button>
        </div>
      ) : null}

      <div className={styles.body}>
        <section className={styles.card}>
          <div className={styles.cardHead}>
            <div className={styles.cardTitle}>
              <span>下载队列</span>
              <span className={styles.countBadge}>{queueTasks.length}</span>
            </div>
            <span className={styles.cardNote}>串行限速 · 随机冷却 0.6–1.4s · 取消 / 重试 / 移除</span>
          </div>
          {queueTasks.length === 0 ? (
            <div className={styles.empty}>
              <FurinaEmptyState
                compact
                title="下载队列空空如也"
                description="在搜索、歌手或歌单列表点击「↓」即可加入下载，或点击右上角「缓存今日推荐」。"
              />
            </div>
          ) : (
            <div className={styles.queueList}>
              {queueTasks.map((task) => {
                const pct = Math.round(Math.min(1, Math.max(0, task.progress)) * 100);
                const active = isActiveTask(task);
                const gold = isLosslessGrade(task.quality);
                return (
                  <div key={task.track_id} className={styles.queueRow} data-state={task.state}>
                    <div className={styles.thumbFrame}>
                      <img
                        className={styles.thumb}
                        src={task.cover_url || "/assets/default_cover.webp"}
                        alt=""
                        width={30}
                        height={30}
                        loading="lazy"
                        decoding="async"
                      />
                    </div>
                    <div className={styles.rowMeta}>
                      <span className={styles.rowTitle} title={task.title}>
                        {task.title}
                      </span>
                      <span className={styles.rowSub} title={`${task.artist} · ${task.album}`}>
                        {task.artist} · {task.album}
                      </span>
                    </div>
                    <span className={styles.stateChip} data-state={task.state}>
                      {STATE_LABEL[task.state] ?? task.state}
                    </span>
                    <span
                      className={styles.quality}
                      data-gold={gold ? "true" : "false"}
                    >
                      {task.quality}
                    </span>
                    <div className={styles.progressCell}>
                      <div
                        className={styles.bar}
                        role="progressbar"
                        aria-label={`下载进度 ${task.title}`}
                        aria-valuemin={0}
                        aria-valuemax={100}
                        aria-valuenow={pct}
                      >
                        <div className={styles.barFill} style={{ width: `${pct}%` }} />
                      </div>
                      <span className={styles.progressText}>{pct}%</span>
                      <span className={styles.bytesText}>
                        {formatBytes(task.bytes)} / {formatBytes(task.total_bytes)}
                      </span>
                    </div>
                    <div className={styles.rowActions}>
                      {active ? (
                        <button
                          type="button"
                          className={styles.rowGhost}
                          aria-label={`取消下载 ${task.title}`}
                          onClick={() => void cancel(task.track_id)}
                        >
                          取消
                        </button>
                      ) : (
                        <>
                          <button
                            type="button"
                            className={styles.rowPrimary}
                            aria-label={`重试下载 ${task.title}`}
                            onClick={() => void retry(task.track_id)}
                          >
                            重试
                          </button>
                          <button
                            type="button"
                            className={styles.rowGhost}
                            aria-label={`移除任务 ${task.title}`}
                            onClick={() => void remove(task.track_id)}
                          >
                            移除
                          </button>
                        </>
                      )}
                    </div>
                    {task.error ? <span className={styles.errorText}>{task.error}</span> : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className={styles.card}>
          <div className={styles.cardHead}>
            <div className={styles.cardTitle}>
              <span>离线曲库</span>
              <span className={styles.countBadge}>
                {offlineQuery.trim() ? `${visibleDoneTasks.length}/${doneTasks.length}` : doneTasks.length}
              </span>
              {localScanCount > 0 ? (
                <span className={styles.originTag} title="来自本地音乐文件夹扫描：移出离线曲库仅移除索引，不会删除本地原文件">
                  本地目录 {localScanCount}
                </span>
              ) : null}
            </div>
            <div className={styles.cardTools}>
              <input
                type="search"
                className={styles.offlineSearch}
                value={offlineQuery}
                placeholder="筛选离线曲目（简繁 / 罗马音）…"
                aria-label="筛选离线曲目"
                onChange={(e) => setOfflineQuery(e.target.value)}
              />
              <button
                type="button"
                className={styles.toolBtn}
                title="检测重复曲目并按音质优选标出推荐保留项"
                onClick={() => void openDuplicates()}
              >
                查重
              </button>
              <span className={styles.cardNote}>
                本地优先 · 播放时命中本地文件直接交给 libmpv
              </span>
            </div>
          </div>
          {scanDirs.length > 0 ? (
            <div className={styles.scanDirBar} aria-label="已记忆的本地扫描目录">
              <span className={styles.scanDirLabel}>已记忆目录</span>
              {scanDirs.map((dir) => (
                <button
                  key={dir}
                  type="button"
                  className={styles.scanDirChip}
                  disabled={scanning}
                  title={`${dir}（点击增量重新扫描）`}
                  onClick={() => void rescanFolder(dir)}
                >
                  <span className={styles.scanDirPath}>{dir}</span>
                  <span className={styles.scanDirAction}>重扫</span>
                </button>
              ))}
            </div>
          ) : null}
          {doneTasks.length === 0 ? (
            <div className={styles.empty}>还没有已完成的离线曲目，可点击右上角「解密转换 .ncm」导入本地加密曲库。</div>
          ) : visibleDoneTasks.length === 0 ? (
            <div className={styles.empty}>
              <FurinaEmptyState
                compact
                title="没有匹配的离线曲目"
                description={`未找到包含「${offlineQuery.trim()}」的离线曲目，支持简繁与罗马音检索。`}
              />
            </div>
          ) : (
            <div ref={offlineScrollRef} className={styles.offlineViewport}>
              <div
                className={styles.offlineCanvas}
                style={{ height: `${offlineVirtualizer.getTotalSize()}px` }}
              >
                {offlineVirtualizer.getVirtualItems().map((vRow) => {
                  const task = visibleDoneTasks[vRow.index];
                  if (!task) return null;
                  const current = task.track_id === currentTrackId;
                  const gold = isLosslessGrade(task.quality);
                  const localScan = isLocalScanTask(task);
                  return (
                    <div
                      key={task.track_id}
                      className={styles.offlineVirtualRow}
                      style={{
                        height: `${vRow.size}px`,
                        transform: `translateY(${vRow.start}px)`,
                      }}
                    >
                      <div
                        className={styles.offlineRow}
                        data-active={current ? "true" : "false"}
                        onDoubleClick={() => playTask(task)}
                      >
                        <div className={styles.thumbFrame}>
                          <img
                            className={styles.thumb}
                            src={task.cover_url || "/assets/default_cover.webp"}
                            alt=""
                            width={30}
                            height={30}
                            loading="lazy"
                            decoding="async"
                          />
                        </div>
                        <div className={styles.rowMeta}>
                          <span className={styles.rowTitle} title={task.title}>
                            {current ? (
                              <>
                                <PlayingBars playing={playing} />{" "}
                              </>
                            ) : null}
                            {task.title}
                          </span>
                          <div className={styles.pathRow}>
                            {localScan ? (
                              <span
                                className={styles.originTag}
                                title="来自本地音乐文件夹扫描：移出曲库仅移除索引，不会删除本地原文件"
                              >
                                本地目录
                              </span>
                            ) : null}
                            <span className={styles.pathText} title={task.path}>
                              {task.path || "—"}
                            </span>
                          </div>
                        </div>
                        <span className={styles.quality} data-gold={gold ? "true" : "false"}>
                          {task.quality}
                        </span>
                        <span className={styles.sizeText}>{formatBytes(task.total_bytes)}</span>
                        <span
                          className={styles.localBadge}
                          data-on={task.local_priority ? "true" : "false"}
                        >
                          {task.local_priority ? "本地优先" : "待校验"}
                        </span>
                        <div className={styles.rowActions}>
                          <button
                            type="button"
                            className={styles.rowPrimary}
                            aria-label={`播放离线 ${task.title}`}
                            onClick={(event) => {
                              event.stopPropagation();
                              playTask(task);
                            }}
                          >
                            播放
                          </button>
                          <button
                            type="button"
                            className={styles.rowGhost}
                            aria-label={`编辑标签 ${task.title}`}
                            title="编辑歌名 / 歌手 / 专辑，可选更换内嵌封面"
                            onClick={(event) => {
                              event.stopPropagation();
                              setTagEditTask(task);
                            }}
                          >
                            编辑标签
                          </button>
                          <button
                            type="button"
                            className={styles.rowGhost}
                            aria-label={localScan ? `移出本地索引 ${task.title}` : `删除离线 ${task.title}`}
                            title={
                              localScan
                                ? "仅移出离线曲库索引，不会删除本地原音乐文件"
                                : "删除应用下载目录内的缓存文件"
                            }
                            onClick={(event) => {
                              event.stopPropagation();
                              void remove(task.track_id);
                            }}
                          >
                            {localScan ? "移出" : "删除"}
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </section>
      </div>

      <div className={styles.footNote}>
        <span className={styles.footLeft}>
          本地优先播放路由：解析音源 → 查询 SQLite downloads 表 → 有效离线文件直接播放；未命中才请求 /song/url/v1。
        </span>
        <span className={styles.footRight}>限速冷却 · 防风控</span>
      </div>

      {tagEditPresence.mounted && lastTagEditTaskRef.current ? (
        <Suspense fallback={null}>
          <OfflineTagEditModal
            task={lastTagEditTaskRef.current}
            presenceState={tagEditPresence.state}
            onTransitionEnd={tagEditPresence.onExitTransitionEnd}
            onClose={() => setTagEditTask(null)}
            onSaved={(view: OfflineTagsView) => {
              setTagNotice(`已写回标签：${view.title}${view.artist ? ` — ${view.artist}` : ""}`);
              setTagEditTask(null);
            }}
          />
        </Suspense>
      ) : null}
      {duplicatesPresence.mounted ? (
        <Suspense fallback={null}>
          <OfflineDuplicatesModal
            presenceState={duplicatesPresence.state}
            onTransitionEnd={duplicatesPresence.onExitTransitionEnd}
            onClose={closeDuplicates}
          />
        </Suspense>
      ) : null}
    </div>
  );
}