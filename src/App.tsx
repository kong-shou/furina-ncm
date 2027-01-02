import {
  lazy,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent,
} from "react";
import { AddToPlaylistModal } from "./components/AddToPlaylistModal";
import { AnchoredPopoverPortal } from "./components/AnchoredPopoverPortal";
import { CommentsDrawer } from "./components/CommentsDrawer";
import { OceanBackdrop } from "./components/OceanBackdrop";
import { ArkheCurtain } from "./components/ArkheCurtain";
import { FurinaChibiDock } from "./components/FurinaChibiDock";
import { PlayerBar } from "./components/PlayerBar";
import { LyricPanel } from "./components/LyricPanel";
import { TrackMenuHost } from "./components/TrackMenu";
import { DailyRec } from "./views/DailyRec";
import { isTauri } from "./lib/env";
import {
  getWindowFullscreen,
  isEditableTarget,
  resolveEscapeAction,
  setWindowFullscreen,
  shouldHandleF11Event,
} from "./lib/immersive";
import { resolveQueueShortcut, seekDeltaSeconds } from "./lib/queueShortcuts";
import { extractSpectrumParams } from "./lib/settings";
import { attachSpectrumBridge } from "./lib/spectrumBridge";
import { MOTION_DURATIONS } from "./lib/motion";
import { requestThemeSwitch } from "./lib/themeTransition";
import { useAnimatedPresence } from "./hooks/useAnimatedPresence";
import { useSlidingIndicator } from "./hooks/useSlidingIndicator";
import {
  SIDEBAR_MODULE_IDS,
  type LyricUpdatedEvent,
  type PlayerQueueSnapshot,
  type PlayerSnapshot,
  type SidebarModuleId,
  type TimePreset,
} from "./lib/models";
import { useUiStore } from "./stores/ui";
import { usePlayerStore } from "./stores/player";
import { useLibraryStore } from "./stores/library";
import { useSettingsStore } from "./stores/settings";
import { useFollowStore } from "./stores/follow";
import { useDownloadsStore } from "./stores/downloads";
import { useCloudStore } from "./stores/cloud";
import { useCommentsStore } from "./stores/comments";
import { useHistoryStore } from "./stores/history";
import type { MotionTier, WaterTheme, WeatherKind } from "./engine/OceanEngine";
import styles from "./App.module.css";

// First-screen critical UI (DailyRec / PlayerBar / LyricPanel) stays synchronous
// for zero-flash startup. Low-frequency views & heavy modals are code-split on demand.
const Playlist = lazy(() => import("./views/Playlist").then((m) => ({ default: m.Playlist })));
const Ranking = lazy(() => import("./views/Ranking").then((m) => ({ default: m.Ranking })));
const History = lazy(() => import("./views/History").then((m) => ({ default: m.History })));
const Search = lazy(() => import("./views/Search").then((m) => ({ default: m.Search })));
const Artist = lazy(() => import("./views/Artist").then((m) => ({ default: m.Artist })));
const Album = lazy(() => import("./views/Album").then((m) => ({ default: m.Album })));
const Following = lazy(() => import("./views/Following").then((m) => ({ default: m.Following })));
const Downloads = lazy(() => import("./views/Downloads").then((m) => ({ default: m.Downloads })));
const Cloud = lazy(() => import("./views/Cloud").then((m) => ({ default: m.Cloud })));
const Settings = lazy(() => import("./views/Settings").then((m) => ({ default: m.Settings })));
const LoginModal = lazy(() =>
  import("./components/LoginModal").then((m) => ({ default: m.LoginModal }))
);

interface NavItemDef {
  id: SidebarModuleId | "ranking";
  label: string;
}

const NAV_ITEMS: NavItemDef[] = [
  { id: "daily", label: "每日推荐" },
  { id: "ranking", label: "排行榜" },
  { id: "liked", label: "我喜欢" },
  { id: "playlists", label: "收藏夹" },
  { id: "history", label: "最近播放" },
  { id: "following", label: "关注" },
  { id: "search", label: "搜索" },
  { id: "offline", label: "下载管理" },
  { id: "cloud", label: "音乐云盘" },
  { id: "settings", label: "个性化" },
];

const TIME_OPTIONS: { id: TimePreset; label: string }[] = [
  { id: "auto", label: "自动" },
  { id: "dawn", label: "晨曦" },
  { id: "day", label: "晴昼" },
  { id: "sunset", label: "落日" },
  { id: "night", label: "星夜" },
];

const WEATHER_OPTIONS: { id: WeatherKind; label: string }[] = [
  { id: "clear", label: "晴朗" },
  { id: "cloudy", label: "多云" },
  { id: "rain", label: "微雨" },
  { id: "starry", label: "星晴" },
];

const MOTION_OPTIONS: { id: MotionTier; label: string }[] = [
  { id: "calm", label: "静谧" },
  { id: "ripple", label: "轻涟" },
  { id: "vivid", label: "灵动" },
];

function BrandAppIcon() {
  return (
    <img
      src="/assets/app_icon.svg"
      alt=""
      width={28}
      height={28}
      draggable={false}
      style={{ display: "block", width: 28, height: 28, objectFit: "contain" }}
    />
  );
}

function MiniDroplet({ filled }: { filled?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
      <path
        d="M12 3.2c3.5 4.4 5.9 7.5 5.9 10.6a5.9 5.9 0 1 1-11.8 0c0-3.1 2.4-6.2 5.9-10.6Z"
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function NavIcon({ id }: { id: SidebarModuleId | "ranking" }) {
  const common = {
    width: 16,
    height: 16,
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.75,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  switch (id) {
    case "daily":
      return (
        <svg {...common}>
          <rect x="4" y="5" width="16" height="15" rx="2.5" />
          <path d="M8 3.2v3M16 3.2v3M4 9.5h16" />
          <circle cx="12" cy="14.6" r="1.6" fill="currentColor" stroke="none" />
        </svg>
      );
    case "ranking":
      return (
        <svg {...common}>
          <path d="M6 18.5v-6M12 18.5v-12M18 18.5v-9" />
          <path d="M4 18.5h16" />
        </svg>
      );
    case "liked":
      return (
        <svg {...common}>
          <path d="M12 20.2 5 13.5a4.6 4.6 0 0 1 0-6.6 4.8 4.8 0 0 1 6.6 0l.4.4.4-.4a4.8 4.8 0 0 1 6.6 0 4.6 4.6 0 0 1 0 6.6Z" />
        </svg>
      );
    case "playlists":
      return (
        <svg {...common}>
          <path d="M4.5 7h10.5M4.5 12h10.5M4.5 17h6.5" />
          <path d="M15.8 15.8v4.4l4.4-2.2z" fill="currentColor" stroke="none" />
        </svg>
      );
    case "history":
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="7.5" />
          <path d="M12 8.2v4.1l2.8 1.6" />
        </svg>
      );
    case "following":
      return (
        <svg {...common}>
          <circle cx="9.5" cy="8.5" r="3.2" />
          <path d="M4 19c.7-3 3-4.6 5.5-4.6s4.8 1.6 5.5 4.6M16.5 9.5h4M18.5 7.5v4" />
        </svg>
      );
    case "search":
      return (
        <svg {...common}>
          <circle cx="11" cy="11" r="6" />
          <path d="m15.6 15.6 4.4 4.4" />
        </svg>
      );
    case "offline":
      return (
        <svg {...common}>
          <path d="M12 4v10m0 0 4-4m-4 4-4-4M4.5 16.8v1.9A1.3 1.3 0 0 0 5.8 20h12.4a1.3 1.3 0 0 0 1.3-1.3v-1.9" />
        </svg>
      );
    case "cloud":
      return (
        <svg {...common}>
          <path d="M7.2 18.2h9.5a3.6 3.6 0 0 0 .7-7.13 5.2 5.2 0 0 0-10.05-1.2A4.2 4.2 0 0 0 7.2 18.2Z" />
          <path d="M12 15.6v-4.2m0 0-1.9 1.9M12 11.4l1.9 1.9" />
        </svg>
      );
    default:
      return (
        <svg {...common}>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
        </svg>
      );
  }
}

/** 独立订阅引擎统计（约 1Hz），默认隐藏，仅设置开启“显示性能浮标”时展示 */
function StatsChip() {
  const stats = useUiStore((s) => s.stats);
  return (
    <span className={styles.statsChip} title="OceanEngine WebGL2 渲染状态">
      {stats.scale} · {stats.res} · {stats.frozen ? "已冻结(失焦)" : `${stats.fps}fps`}
    </span>
  );
}

async function runWindowAction(action: "drag" | "minimize" | "toggleMaximize" | "close") {
  if (!isTauri()) return;
  try {
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    if (action === "drag") await win.startDragging();
    else if (action === "minimize") await win.minimize();
    else if (action === "toggleMaximize") await win.toggleMaximize();
    else if (action === "close") await win.close();
  } catch {
    // ignore outside desktop runtime
  }
}

export function App() {
  const visualStyle = useUiStore((s) => s.visualStyle);
  const theme = useUiStore((s) => s.theme);
  const isFlat = visualStyle === "flat";
  const nav = useUiStore((s) => s.nav);
  const navDirection = useUiStore((s) => s.navDirection);
  const artistId = useUiStore((s) => s.artistId);
  const artistSeedName = useUiStore((s) => s.artistSeedName);
  const albumId = useUiStore((s) => s.albumId);
  const albumSeedName = useUiStore((s) => s.albumSeedName);
  const searchSeed = useUiStore((s) => s.searchSeed);
  const historyIndex = useUiStore((s) => s.historyIndex);
  const historyLength = useUiStore((s) => s.history.length);
  const navigate = useUiStore((s) => s.navigate);
  const openSearch = useUiStore((s) => s.openSearch);
  const openSearchLive = useUiStore((s) => s.openSearchLive);
  const goBack = useUiStore((s) => s.goBack);
  const goForward = useUiStore((s) => s.goForward);
  const immersiveOpen = useUiStore((s) => s.immersiveOpen);
  const immersivePhase = useUiStore((s) => s.immersivePhase);
  const setFullscreen = useUiStore((s) => s.setFullscreen);
  const hideMainChrome = immersiveOpen && immersivePhase !== "exiting";

  const sidebarModules = useSettingsStore((s) => s.sidebar_modules);
  const showPerfOverlay = useSettingsStore((s) => s.show_perf_overlay);
  const settingTime = useSettingsStore((s) => s.time_of_day);
  const settingWeather = useSettingsStore((s) => s.weather);
  const settingMotion = useSettingsStore((s) => s.motion);
  const updateSettings = useSettingsStore((s) => s.update);

  const hydrateFromCore = usePlayerStore((s) => s.hydrateFromCore);
  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const loadLyricFor = useLibraryStore((s) => s.loadLyricFor);
  const lyricTrackId = useLibraryStore((s) => s.lyricTrackId);
  const profile = useLibraryStore((s) => s.profile);
  const authStatus = useLibraryStore((s) => s.authStatus);
  const openLoginModal = useLibraryStore((s) => s.openLoginModal);
  const loginOpen = useLibraryStore((s) => s.loginOpen);

  const [topQuery, setTopQuery] = useState(searchSeed);
  const [atmosOpen, setAtmosOpen] = useState(false);
  const [isMaximized, setIsMaximized] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const atmosRef = useRef<HTMLDivElement | null>(null);
  const atmosPopoverRef = useRef<HTMLDivElement | null>(null);
  const navListRef = useRef<HTMLElement | null>(null);
  const dragResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const atmosPresence = useAnimatedPresence(atmosOpen, {
    exitMs: MOTION_DURATIONS.popoverExitMs,
  });
  const loginPresence = useAnimatedPresence(loginOpen, {
    exitMs: MOTION_DURATIONS.modalExitMs,
  });

  // Pause all repeating ambient CSS animations whenever the document is hidden.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const syncPaused = () => {
      document.documentElement.dataset.paused = document.hidden ? "true" : "false";
    };
    syncPaused();
    document.addEventListener("visibilitychange", syncPaused);
    return () => {
      document.removeEventListener("visibilitychange", syncPaused);
      delete document.documentElement.dataset.paused;
    };
  }, []);

  // Phase 25 — 音频频谱桥接：桌面端订阅 Rust 频谱帧，并把主窗可见性同步给采集宿主
  // （最小化 / 隐藏 / 进托盘时 Rust 立即挂起采集，前端 canvas 随之收敛停表）。
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let detach: (() => void) | null = null;
    void attachSpectrumBridge(extractSpectrumParams(useSettingsStore.getState()))
      .then((fn) => {
        if (disposed) fn();
        else detach = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      detach?.();
    };
  }, []);

  useEffect(() => {
    setTopQuery(searchSeed);
  }, [searchSeed]);

  useEffect(() => {
    if (immersiveOpen) setAtmosOpen(false);
  }, [immersiveOpen]);

  // 同步窗口最大化与真全屏状态（Tauri onResized + 非 Tauri fullscreenchange 降级）
  useEffect(() => {
    if (!isTauri()) {
      if (typeof document === "undefined") return;
      const syncBrowserFs = () => {
        setFullscreen(Boolean(document.fullscreenElement));
      };
      syncBrowserFs();
      document.addEventListener("fullscreenchange", syncBrowserFs);
      return () => {
        document.removeEventListener("fullscreenchange", syncBrowserFs);
      };
    }
    let unlistenResize: (() => void) | undefined;
    let disposed = false;
    void import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        const win = getCurrentWindow();
        const syncWindowFlags = async () => {
          try {
            const [max, fs] = await Promise.all([
              win.isMaximized(),
              win.isFullscreen().catch(() => false),
            ]);
            if (!disposed) {
              setIsMaximized(max);
              setFullscreen(fs);
            }
          } catch {
            // ignore
          }
        };
        await syncWindowFlags();
        const off = await win.onResized(() => {
          void syncWindowFlags();
        });
        if (disposed) off();
        else unlistenResize = off;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlistenResize?.();
      if (dragResetTimerRef.current) clearTimeout(dragResetTimerRef.current);
    };
  }, [setFullscreen]);

  // 全局 F11（捕获阶段）与 Esc 单次消费层栈
  useEffect(() => {
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (!shouldHandleF11Event(event)) return;
      event.preventDefault();
      event.stopPropagation();
      const ui = useUiStore.getState();
      if (!ui.immersiveOpen) {
        ui.openImmersive("playerbar-cover");
        void setWindowFullscreen(true).then(ui.setFullscreen);
      } else {
        void (async () => {
          const currentFs = ui.isFullscreen || (await getWindowFullscreen());
          const next = await setWindowFullscreen(!currentFs);
          useUiStore.getState().setFullscreen(next);
        })();
      }
    };

    const onBubbleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      const ui = useUiStore.getState();
      const lib = useLibraryStore.getState();
      const hasTopModalOrPopover =
        lib.loginOpen ||
        atmosOpen ||
        ui.playerBarOverlayOpen ||
        useCommentsStore.getState().drawerOpen ||
        Boolean(document.querySelector("[aria-modal='true']")) ||
        Boolean(document.querySelector("[data-track-menu='true']"));
      const action = resolveEscapeAction({
        defaultPrevented: event.defaultPrevented,
        repeat: event.repeat,
        isComposing: event.isComposing || event.keyCode === 229,
        hasTopModalOrPopover,
        isFullscreen: ui.isFullscreen,
        immersiveOpen: ui.immersiveOpen,
      });
      if (action === "exit-fullscreen") {
        event.preventDefault();
        void setWindowFullscreen(false).then(ui.setFullscreen);
      } else if (action === "collapse-immersive") {
        event.preventDefault();
        ui.beginCollapseImmersive();
      }
    };

    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onBubbleKeyDown, false);
    return () => {
      window.removeEventListener("keydown", onCaptureKeyDown, true);
      window.removeEventListener("keydown", onBubbleKeyDown, false);
    };
  }, [atmosOpen]);

  // 应用内快进/快退与「播完当前曲目后停止」键盘热键（避开输入框与滑块）
  useEffect(() => {
    const onQueueShortcutKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (isEditableTarget(event.target)) return;
      const targetEl = event.target as HTMLElement | null;
      if (targetEl?.closest?.("[role='slider']")) return;
      const action = resolveQueueShortcut(event);
      if (!action) return;
      event.preventDefault();
      if (action === "toggle-stop-after-current") {
        void usePlayerStore.getState().toggleStopAfterCurrent();
        return;
      }
      const delta = seekDeltaSeconds(action);
      if (delta !== null) {
        void usePlayerStore.getState().seekBy(delta);
      }
    };
    window.addEventListener("keydown", onQueueShortcutKeyDown);
    return () => window.removeEventListener("keydown", onQueueShortcutKeyDown);
  }, []);

  useEffect(() => {
    if (!atmosOpen) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (
        atmosRef.current &&
        !atmosRef.current.contains(target) &&
        !atmosPopoverRef.current?.contains(target)
      ) {
        setAtmosOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setAtmosOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [atmosOpen]);

  // 启动时：设置 → 播放快照 → 曲库（桌面端无条件同步本地下载队列）
  useEffect(() => {
    void (async () => {
      await useSettingsStore.getState().hydrate();
      const settings = useSettingsStore.getState();
      void usePlayerStore.getState().setQuality(settings.quality);
      await hydrateFromCore();
      await useLibraryStore.getState().hydrate();
      if (isTauri()) {
        void useDownloadsStore.getState().hydrate();
      }
    })();
  }, [hydrateFromCore]);

  // 登录态切换联动：登录成功自动同步关注/下载/云盘，退出登录即时清空账号态缓存
  const prevAuthRef = useRef(authStatus);
  useEffect(() => {
    const prev = prevAuthRef.current;
    prevAuthRef.current = authStatus;
    if (!isTauri()) return;
    if (authStatus === "logged_in" && prev !== "logged_in") {
      void useFollowStore.getState().hydrate();
      void useDownloadsStore.getState().hydrate();
      useCloudStore.getState().resetDemo();
      useCommentsStore.getState().reset();
      useHistoryStore.getState().resetAccountData();
    } else if (authStatus === "logged_out" && prev === "logged_in") {
      useFollowStore.getState().reset();
      useCloudStore.getState().resetDemo();
      useCommentsStore.getState().reset();
      useHistoryStore.getState().resetAccountData();
    }
  }, [authStatus]);

  // 监听 Rust 内核实时播放快照与全局热键事件
  useEffect(() => {
    if (!isTauri()) return;
    let unlistenHotkey: (() => void) | undefined;
    let unlistenPlayer: (() => void) | undefined;
    let unlistenHistory: (() => void) | undefined;
    let unlistenQueue: (() => void) | undefined;
    let unlistenLyric: (() => void) | undefined;
    let unlistenSmtcSeek: (() => void) | undefined;
    let disposed = false;
    void import("@tauri-apps/api/event")
      .then(async ({ listen }) => {
        const offHotkey = await listen<string>("furina://hotkey", (event) => {
          const action = event.payload;
          if (action === "like") {
            const cur = usePlayerStore.getState().currentTrack;
            if (cur.id > 0) void useLibraryStore.getState().toggleLike(cur.id);
          } else if (action === "toggle_play") {
            void usePlayerStore.getState().togglePlay();
          } else if (action === "prev") {
            void usePlayerStore.getState().prevTrack();
          } else if (action === "next") {
            void usePlayerStore.getState().nextTrack();
          } else if (action === "seek_forward") {
            void usePlayerStore.getState().seekBy(5);
          } else if (action === "seek_back") {
            void usePlayerStore.getState().seekBy(-5);
          }
        });
        const offPlayer = await listen<PlayerSnapshot>("furina://player-state", (event) => {
          if (event.payload) {
            usePlayerStore.getState().applySnapshot(event.payload);
          }
        });
        const offHistory = await listen<number>("furina://history-updated", () => {
          if (useUiStore.getState().nav === "history") {
            void useHistoryStore.getState().loadLocalHistory();
          }
        });
        const offQueue = await listen<PlayerQueueSnapshot>("furina://queue-updated", (event) => {
          if (event.payload?.queue) {
            usePlayerStore.getState().applyQueueSnapshot(event.payload);
          }
        });
        const offLyric = await listen<LyricUpdatedEvent>("furina://lyric-updated", (event) => {
          if (event.payload?.track_id && event.payload.lyric) {
            useLibraryStore
              .getState()
              .applyLyricUpdate(event.payload.track_id, event.payload.lyric);
          }
        });
        const offSmtcSeek = await listen<number | { position_ms?: number }>(
          "furina://smtc-seek",
          (event) => {
            const payload = event.payload;
            const targetMs =
              typeof payload === "number"
                ? payload
                : typeof payload?.position_ms === "number"
                  ? payload.position_ms
                  : NaN;
            if (Number.isFinite(targetMs) && targetMs >= 0) {
              void usePlayerStore.getState().seekTo(Math.round(targetMs));
            }
          }
        );
        if (disposed) {
          offHotkey();
          offPlayer();
          offHistory();
          offQueue();
          offLyric();
          offSmtcSeek();
        } else {
          unlistenHotkey = offHotkey;
          unlistenPlayer = offPlayer;
          unlistenHistory = offHistory;
          unlistenQueue = offQueue;
          unlistenLyric = offLyric;
          unlistenSmtcSeek = offSmtcSeek;
        }
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlistenHotkey?.();
      unlistenPlayer?.();
      unlistenHistory?.();
      unlistenQueue?.();
      unlistenLyric?.();
      unlistenSmtcSeek?.();
    };
  }, []);

  // 切歌后按需拉取歌词
  useEffect(() => {
    if (currentTrackId <= 0 || lyricTrackId === currentTrackId) return;
    void loadLyricFor(usePlayerStore.getState().currentTrack);
  }, [currentTrackId, lyricTrackId, loadLyricFor]);

  // 侧边栏模块裁剪后，若当前页面已被隐藏则回到第一个可用模块
  useEffect(() => {
    if (nav === "artist" || nav === "album" || nav === "ranking") return;
    if (!(SIDEBAR_MODULE_IDS as readonly string[]).includes(nav) || !sidebarModules.includes(nav as SidebarModuleId)) {
      const first = sidebarModules[0];
      if (first) navigate(first);
    }
  }, [nav, sidebarModules, navigate]);

  const visibleNavItems = useMemo(
    () => NAV_ITEMS.filter((item) => item.id === "ranking" || sidebarModules.includes(item.id)),
    [sidebarModules]
  );

  const navIndicator = useSlidingIndicator(navListRef, nav, {
    orientation: "vertical",
    inset: 7,
    deps: [visibleNavItems.length, visualStyle, sidebarModules.join(",")],
  });

  const handleThemeChange = (next: WaterTheme) => {
    useSettingsStore.getState().update({ theme: next, auto_dive: false }, { skipRuntime: true });
    requestThemeSwitch(next);
  };

  const handleTopSearchSubmit = (event: FormEvent) => {
    event.preventDefault();
    const trimmed = topQuery.trim();
    // Editing the live query already owns the current search history entry;
    // commit the trimmed value in place instead of pushing a duplicate entry.
    if (nav === "search" && searchSeed === topQuery) openSearchLive(trimmed);
    else openSearch(trimmed);
  };

  const startWindowDrag = () => {
    setIsDragging(true);
    if (dragResetTimerRef.current) clearTimeout(dragResetTimerRef.current);
    const clearDrag = () => {
      setIsDragging(false);
      window.removeEventListener("mouseup", clearDrag);
      window.removeEventListener("blur", clearDrag);
    };
    window.addEventListener("mouseup", clearDrag, { once: true });
    window.addEventListener("blur", clearDrag, { once: true });
    // Native Win32 modal drag loop can swallow JS mouseup; clear smoothly once drag settles.
    dragResetTimerRef.current = setTimeout(clearDrag, 700);
    void runWindowAction("drag");
  };

  const handleDragMouseDown = (event: MouseEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("button, input, a, [role='button'], [data-no-drag='true']")) return;
    startWindowDrag();
  };

  const renderMain = () => {
    if (nav === "artist" && artistId !== null) {
      return <Artist key={artistId} id={artistId} seedName={artistSeedName} />;
    }
    if (nav === "album" && (albumId !== null || albumSeedName)) {
      return (
        <Album
          key={albumId && albumId > 0 ? `id:${albumId}` : `name:${albumSeedName}`}
          id={albumId ?? 0}
          seedName={albumSeedName}
        />
      );
    }
    switch (nav) {
      case "daily":
        return <DailyRec />;
      case "ranking":
        return <Ranking />;
      case "search":
        return <Search />;
      case "following":
        return <Following />;
      case "liked":
        return <Playlist mode="liked" />;
      case "playlists":
        return <Playlist mode="playlists" />;
      case "history":
        return <History />;
      case "offline":
        return <Downloads />;
      case "cloud":
        return <Cloud />;
      case "settings":
        return <Settings />;
      default:
        return <DailyRec />;
    }
  };

  const viewKey =
    nav === "artist"
      ? `artist:${artistId ?? artistSeedName ?? "seed"}`
      : nav === "album"
        ? `album:${albumId && albumId > 0 ? albumId : albumSeedName || "seed"}`
        : nav;

  return (
    <>
      {isFlat ? <ArkheCurtain /> : <OceanBackdrop />}

      <div
        className={styles.shell}
        data-style={visualStyle}
        data-immersive={immersiveOpen ? "true" : "false"}
        data-hide-chrome={hideMainChrome ? "true" : "false"}
      >
        <aside className={styles.sidebar}>
          <div
            className={styles.brand}
            data-tauri-drag-region=""
            onMouseDown={handleDragMouseDown}
            onDoubleClick={() => void runWindowAction("toggleMaximize")}
          >
            <button
              type="button"
              className={styles.brandBtn}
              onClick={() => navigate("daily")}
              title="FurinaNCM · 返回每日推荐"
            >
              <span className={styles.brandIcon}>
                <BrandAppIcon />
              </span>
              <span className={styles.brandName}>FurinaNCM</span>
            </button>
          </div>

          <nav ref={navListRef} className={styles.navScroll} aria-label="主导航">
            <span
              className={styles.navIndicator}
              data-sliding-indicator="true"
              data-ready={navIndicator.ready ? "true" : "false"}
              style={navIndicator.style}
              aria-hidden="true"
            />
            {visibleNavItems.map((item) => {
              const active = nav === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={styles.navItem}
                  data-indicator-key={item.id}
                  data-active={active ? "true" : "false"}
                  aria-current={active ? "page" : undefined}
                  onClick={() => navigate(item.id)}
                >
                  <span className={styles.navIcon}>
                    <NavIcon id={item.id} />
                  </span>
                  <span className={styles.navText}>{item.label}</span>
                  {isFlat ? (
                    <span className={styles.navDiamond} aria-hidden="true">
                      ◆
                    </span>
                  ) : null}
                </button>
              );
            })}
          </nav>

          {isFlat ? <FurinaChibiDock /> : null}
        </aside>

        <header
          className={styles.topbar}
          data-dragging={isDragging ? "true" : "false"}
          data-tauri-drag-region=""
          onMouseDown={handleDragMouseDown}
          onDoubleClick={(e) => {
            const target = e.target as HTMLElement | null;
            if (!target?.closest("button, input")) void runWindowAction("toggleMaximize");
          }}
        >
          <span className={styles.topbarEdgeGlow} aria-hidden="true" />
          <div className={styles.topLeft}>
            <div className={styles.navArrows}>
              <button
                type="button"
                className={styles.arrowBtn}
                aria-label="后退"
                title="后退"
                disabled={historyIndex <= 0}
                onClick={goBack}
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m14.5 6.5-5.5 5.5 5.5 5.5" />
                </svg>
              </button>
              <button
                type="button"
                className={styles.arrowBtn}
                aria-label="前进"
                title="前进"
                disabled={historyIndex >= historyLength - 1}
                onClick={goForward}
              >
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m9.5 6.5 5.5 5.5-5.5 5.5" />
                </svg>
              </button>
            </div>

            <form className={styles.searchForm} onSubmit={handleTopSearchSubmit}>
              <span className={styles.searchIcon} aria-hidden="true">
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <circle cx="11" cy="11" r="6.2" />
                  <path d="m15.8 15.8 4.2 4.2" />
                </svg>
              </span>
              <input
                type="search"
                className={styles.searchInput}
                value={topQuery}
                placeholder="搜索音乐、歌手、歌单..."
                aria-label="顶栏搜索"
                onChange={(event) => {
                  const val = event.target.value;
                  setTopQuery(val);
                  // Live typing updates one search history entry in place instead of
                  // pushing a new history entry per keystroke.
                  if (val.trim().length > 0 || nav === "search") {
                    openSearchLive(val);
                  }
                }}
              />
            </form>
          </div>

          <div
            className={styles.dragZone}
            data-dragging={isDragging ? "true" : "false"}
            data-tauri-drag-region=""
            title={isMaximized ? "按住拖动窗口 · 双击还原" : "按住拖动窗口 · 双击最大化"}
          >
            <span className={styles.dragBar} aria-hidden="true" />
            <span className={styles.dragHint} aria-hidden="true">
              {isDragging
                ? "拖动移动窗口"
                : isMaximized
                  ? "按住拖动 · 双击还原"
                  : "按住拖动 · 双击最大化"}
            </span>
          </div>

          <div className={styles.topRight}>
            {!isFlat && showPerfOverlay ? <StatsChip /> : null}

            <button
              type="button"
              className={styles.arkheChip}
              data-style={visualStyle}
              data-theme={theme}
              aria-pressed={theme === "deep"}
              title={
                isFlat
                  ? theme === "deep"
                    ? "当前：星夜独舞 · 点击切换白昼剧场"
                    : "当前：白昼剧场 · 点击切换星夜独舞"
                  : theme === "deep"
                    ? "当前：深海 · 点击上浮至浅澜"
                    : "当前：浅澜 · 点击潜入深海"
              }
              aria-label={
                isFlat
                  ? `切换白昼剧场或星夜独舞（当前：${theme === "deep" ? "星夜独舞" : "白昼剧场"}）`
                  : `切换浅澜或深海（当前：${theme === "deep" ? "深海" : "浅澜"}）`
              }
              onClick={() => handleThemeChange(theme === "shallows" ? "deep" : "shallows")}
            >
              <span className={styles.arkheGlyph} aria-hidden="true">
                {isFlat ? (
                  theme === "deep" ? "☾" : "✦"
                ) : (
                  <MiniDroplet filled={theme === "deep"} />
                )}
              </span>
              <span>
                {isFlat
                  ? theme === "deep"
                    ? "星夜独舞"
                    : "白昼剧场"
                  : theme === "deep"
                    ? "深海"
                    : "浅澜"}
              </span>
            </button>

            <button
              type="button"
              className={styles.avatarBtn}
              data-logged={profile ? "true" : "false"}
              aria-label={profile ? `已登录：${profile.nickname}` : "扫码登录网易云音乐"}
              title={profile ? `${profile.nickname}（点击查看账号）` : "点击扫码登录网易云音乐"}
              onClick={openLoginModal}
            >
              {profile?.avatar_url ? (
                <img className={styles.avatarImg} src={profile.avatar_url} alt={profile.nickname} />
              ) : (
                <img className={styles.avatarImg} src="/assets/default_cover.webp" alt="" />
              )}
            </button>

            <div className={styles.atmosAnchor} ref={atmosRef} data-no-drag="true">
              <button
                type="button"
                className={styles.topIconBtn}
                data-active={atmosOpen ? "true" : "false"}
                aria-label="时间天气与动效氛围"
                aria-expanded={atmosOpen}
                title="氛围调节：时间 / 天气 / 动效"
                onClick={() => setAtmosOpen((v) => !v)}
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 3.2v1.6M12 19.2v1.6M4.9 4.9l1.1 1.1M18 18l1.1 1.1M3.2 12h1.6M19.2 12h1.6M4.9 19.1 6 18M18 6l1.1-1.1" />
                  <circle cx="12" cy="12" r="3.6" />
                </svg>
              </button>

              {atmosPresence.mounted ? (
                <AnchoredPopoverPortal
                  anchorRef={atmosRef}
                  popoverRef={atmosPopoverRef}
                  fallbackWidth={268}
                  placement="bottom"
                  align="right"
                  gap={8}
                  className={styles.atmosPopover}
                  presenceState={atmosPresence.state}
                  role="region"
                  ariaLabel="氛围快捷调节"
                  onTransitionEnd={atmosPresence.onExitTransitionEnd}
                >
                  <div className={styles.atmosTitle}>{isFlat ? "主题风格与动效" : "水光氛围"}</div>
                  <div className={styles.atmosGroup}>
                    <span className={styles.atmosLabel}>视觉风格</span>
                    <div className={styles.atmosPills}>
                      <button
                        type="button"
                        className={styles.atmosPill}
                        data-active={visualStyle === "flat" ? "true" : "false"}
                        onClick={() => updateSettings({ visual_style: "flat" })}
                      >
                        扁平二次元
                      </button>
                      <button
                        type="button"
                        className={styles.atmosPill}
                        data-active={visualStyle === "ocean" ? "true" : "false"}
                        onClick={() => updateSettings({ visual_style: "ocean" })}
                      >
                        实时水波光学
                      </button>
                    </div>
                  </div>
                  {!isFlat ? (
                    <>
                      <div className={styles.atmosGroup}>
                        <span className={styles.atmosLabel}>时段</span>
                        <div className={styles.atmosPills}>
                          {TIME_OPTIONS.map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              className={styles.atmosPill}
                              data-active={settingTime === opt.id ? "true" : "false"}
                              onClick={() => updateSettings({ time_of_day: opt.id })}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                      <div className={styles.atmosGroup}>
                        <span className={styles.atmosLabel}>天气</span>
                        <div className={styles.atmosPills}>
                          {WEATHER_OPTIONS.map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              className={styles.atmosPill}
                              data-active={settingWeather === opt.id ? "true" : "false"}
                              onClick={() => updateSettings({ weather: opt.id })}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </>
                  ) : null}
                  <div className={styles.atmosGroup}>
                    <span className={styles.atmosLabel}>动效</span>
                    <div className={styles.atmosPills}>
                      {MOTION_OPTIONS.map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          className={styles.atmosPill}
                          data-active={settingMotion === opt.id ? "true" : "false"}
                          onClick={() => updateSettings({ motion: opt.id })}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                </AnchoredPopoverPortal>
              ) : null}
            </div>

            <button
              type="button"
              className={styles.topIconBtn}
              data-active={nav === "settings" ? "true" : "false"}
              aria-label="个性化设置"
              title="个性化设置"
              onClick={() => navigate("settings")}
            >
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="3" />
                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z" />
              </svg>
            </button>

            <span className={styles.winSep} aria-hidden="true" />

            <div className={styles.winControls}>
              <button
                type="button"
                className={styles.winBtn}
                aria-label="最小化窗口"
                title="最小化"
                onClick={() => void runWindowAction("minimize")}
              >
                <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                  <path d="M3 8.5h10" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
                </svg>
              </button>
              <button
                type="button"
                className={styles.winBtn}
                aria-label="最大化或还原窗口"
                title="最大化 / 还原"
                onClick={() => void runWindowAction("toggleMaximize")}
              >
                <svg viewBox="0 0 16 16" width="12" height="12" fill="none" aria-hidden="true">
                  <rect x="3.2" y="3.2" width="9.6" height="9.6" rx="1.6" stroke="currentColor" strokeWidth="1.35" />
                </svg>
              </button>
              <button
                type="button"
                className={`${styles.winBtn} ${styles.winCloseBtn}`}
                aria-label="关闭窗口并退居系统托盘"
                title="关闭至系统托盘（内核保活）"
                onClick={() => void runWindowAction("close")}
              >
                <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                  <path d="m4 4 8 8M12 4l-8 8" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
                </svg>
              </button>
            </div>
          </div>
        </header>

        <main className={styles.main}>
          {isFlat ? (
            <svg
              className={styles.stageWatermark}
              viewBox="0 0 240 240"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
            >
              <circle cx="120" cy="120" r="96" strokeDasharray="6 6" />
              <circle cx="120" cy="120" r="72" />
              <path d="M120 34c24 30 42 54 42 82a42 42 0 1 1-84 0c0-28 18-52 42-82Z" />
              <path d="M120 12v22M120 206v22M12 120h22M206 120h22" />
              <path d="M80 126q40-26 80 0q-40 26-80 0Z" />
            </svg>
          ) : null}
          <div key={viewKey} className={styles.viewStage} data-dir={navDirection}>
            <Suspense fallback={<div className={styles.viewFallback} aria-hidden="true" />}>
              {renderMain()}
            </Suspense>
          </div>
        </main>

        <LyricPanel />
        <PlayerBar />
      </div>

      {loginPresence.mounted ? (
        <Suspense fallback={null}>
          <LoginModal
            presenceState={loginPresence.state}
            onTransitionEnd={loginPresence.onExitTransitionEnd}
          />
        </Suspense>
      ) : null}

      <CommentsDrawer />
      <TrackMenuHost />
      <AddToPlaylistModal />
    </>
  );
}
