import { create } from "zustand";
import type { MotionTier, OceanStats, TimeOfDay, WaterTheme, WeatherKind } from "../engine/OceanEngine";
import { syncDarkThemeCache } from "../lib/coverPalette";
import type { SalonMemberId, VisualStyle } from "../lib/models";
import { computeNavDirection, type NavDirection } from "../lib/motion";
import {
  captureEnterSnapshot,
  getImmersiveAnchorElement,
  measureImmersiveAnchor,
  restoreImmersiveTriggerFocus,
  setImmersiveTriggerElement,
  type ImmersiveFlipSnapshot,
  type ImmersiveOrigin,
  type ImmersivePhase,
} from "../lib/immersive";

interface NavEntry {
  nav: string;
  artistId: number | null;
  artistSeedName: string;
  albumId: number | null;
  albumSeedName: string;
  searchSeed: string;
}

interface UiState {
  visualStyle: VisualStyle;
  salonMember: SalonMemberId;
  theme: WaterTheme;
  timeOfDay: TimeOfDay;
  weather: WeatherKind;
  motion: MotionTier;
  freezeOnBlur: boolean;
  stats: OceanStats;
  /** Monotonic counter bumped whenever the user likes a track (drives Chibi reaction). */
  likePulse: number;
  /** Active primary navigation id (sidebar module or "artist"). */
  nav: string;
  /** Semantic direction for the active view transition. */
  navDirection: NavDirection;
  /** Multi-playlist view mode inside `nav === "playlists"`. */
  playlistView: "grid" | "detail";
  /** Artist page target when `nav === "artist"`. */
  artistId: number | null;
  artistSeedName: string;
  /** Album page target when `nav === "album"`. */
  albumId: number | null;
  albumSeedName: string;
  searchSeed: string;
  history: NavEntry[];
  historyIndex: number;
  /** Immersive full-window playing page state & FLIP choreography metadata. */
  immersiveOpen: boolean;
  immersivePhase: ImmersivePhase;
  immersiveOrigin: ImmersiveOrigin;
  immersiveFlipSeq: number;
  immersiveSnapshot: ImmersiveFlipSnapshot | null;
  /** True while FLIP expand/collapse animation is in-flight (freezes CoverSpectrumRing RO). */
  immersiveAnimating: boolean;
  /** True when OS/browser fullscreen is active. */
  isFullscreen: boolean;
  /** True when any PlayerBar popover or AudioDiagnosticsModal is open. */
  playerBarOverlayOpen: boolean;
  /** True when immersive PlayerBar chrome has auto-hidden after 2.5s idle. */
  immersiveChromeHidden: boolean;
  setVisualStyle: (style: VisualStyle) => void;
  setSalonMember: (member: SalonMemberId) => void;
  setTheme: (theme: WaterTheme) => void;
  setTimeOfDay: (timeOfDay: TimeOfDay) => void;
  setWeather: (weather: WeatherKind) => void;
  setMotion: (motion: MotionTier) => void;
  setFreezeOnBlur: (freezeOnBlur: boolean) => void;
  setStats: (stats: OceanStats) => void;
  bumpLikePulse: () => void;
  setPlaylistView: (view: "grid" | "detail") => void;
  navigate: (nav: string) => void;
  openArtist: (id: number, name?: string) => void;
  openAlbum: (id: number, name?: string) => void;
  openSearch: (keyword?: string) => void;
  /** Live search typing: updates the current search history entry in place instead of pushing one per keystroke. */
  openSearchLive: (keyword?: string) => void;
  goBack: () => void;
  goForward: () => void;
  openImmersive: (origin?: ImmersiveOrigin, triggerEl?: HTMLElement | null) => void;
  beginCollapseImmersive: () => void;
  finishImmersiveEnter: () => void;
  finishImmersiveCollapse: () => void;
  setImmersiveAnimating: (animating: boolean) => void;
  setFullscreen: (fullscreen: boolean) => void;
  setPlayerBarOverlayOpen: (open: boolean) => void;
  setImmersiveChromeHidden: (hidden: boolean) => void;
}

function setRootData(key: "style" | "theme" | "motion" | "time" | "weather", value: string): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset[key] = value;
}

// Seed initial DOM attributes synchronously so flat anime theme paints on first frame without flash.
setRootData("style", "flat");
setRootData("theme", "shallows");
setRootData("motion", "ripple");

const INITIAL_ENTRY: NavEntry = {
  nav: "daily",
  artistId: null,
  artistSeedName: "",
  albumId: null,
  albumSeedName: "",
  searchSeed: "",
};

function pushHistory(state: UiState, next: NavEntry): Partial<UiState> {
  const cur = state.history[state.historyIndex];
  if (
    cur &&
    cur.nav === next.nav &&
    cur.artistId === next.artistId &&
    cur.albumId === next.albumId &&
    cur.albumSeedName === next.albumSeedName &&
    cur.searchSeed === next.searchSeed
  ) {
    return { ...next };
  }
  const sliced = state.history.slice(0, state.historyIndex + 1);
  sliced.push(next);
  const capped = sliced.length > 32 ? sliced.slice(sliced.length - 32) : sliced;
  return {
    ...next,
    history: capped,
    historyIndex: capped.length - 1,
  };
}

export const useUiStore = create<UiState>((set) => ({
  visualStyle: "flat",
  salonMember: "usher",
  theme: "shallows",
  timeOfDay: "day",
  weather: "clear",
  motion: "ripple",
  freezeOnBlur: true,
  stats: { fps: 30, frozen: false, res: "0×0", scale: "0.42x" },
  likePulse: 0,
  nav: "daily",
  navDirection: "fade",
  playlistView: "grid",
  artistId: null,
  artistSeedName: "",
  albumId: null,
  albumSeedName: "",
  searchSeed: "",
  history: [INITIAL_ENTRY],
  historyIndex: 0,
  immersiveOpen: false,
  immersivePhase: "docked",
  immersiveOrigin: "playerbar-cover",
  immersiveFlipSeq: 0,
  immersiveSnapshot: null,
  immersiveAnimating: false,
  isFullscreen: false,
  playerBarOverlayOpen: false,
  immersiveChromeHidden: false,
  setVisualStyle: (visualStyle) => {
    setRootData("style", visualStyle);
    set({ visualStyle });
  },
  setSalonMember: (salonMember) => set({ salonMember }),
  setTheme: (theme) => {
    setRootData("theme", theme);
    syncDarkThemeCache(theme === "deep");
    set({ theme });
  },
  setTimeOfDay: (timeOfDay) => {
    setRootData("time", timeOfDay);
    set({ timeOfDay });
  },
  setWeather: (weather) => {
    setRootData("weather", weather);
    set({ weather });
  },
  setMotion: (motion) => {
    setRootData("motion", motion);
    set({ motion });
  },
  setFreezeOnBlur: (freezeOnBlur) => set({ freezeOnBlur }),
  setStats: (stats) => set({ stats }),
  bumpLikePulse: () => set((s) => ({ likePulse: s.likePulse + 1 })),
  setPlaylistView: (playlistView) => set({ playlistView }),
  navigate: (nav) =>
    set((s) => ({
      ...pushHistory(s, {
        nav,
        artistId: nav === "artist" ? s.artistId : null,
        artistSeedName: nav === "artist" ? s.artistSeedName : "",
        albumId: nav === "album" ? s.albumId : null,
        albumSeedName: nav === "album" ? s.albumSeedName : "",
        searchSeed: s.searchSeed,
      }),
      navDirection: computeNavDirection(s.nav, nav),
      ...(nav === "playlists" && s.nav === "playlists" ? { playlistView: "grid" as const } : {}),
    })),
  openArtist: (id, name) =>
    set((s) => ({
      ...pushHistory(s, {
        nav: "artist",
        artistId: id,
        artistSeedName: name ?? "",
        albumId: null,
        albumSeedName: "",
        searchSeed: s.searchSeed,
      }),
      navDirection: computeNavDirection(s.nav, "artist"),
    })),
  openAlbum: (id, name) =>
    set((s) => ({
      ...pushHistory(s, {
        nav: "album",
        artistId: null,
        artistSeedName: "",
        albumId: id,
        albumSeedName: name ?? "",
        searchSeed: s.searchSeed,
      }),
      navDirection: computeNavDirection(s.nav, "album"),
    })),
  openSearch: (keyword = "") =>
    set((s) => ({
      ...pushHistory(s, {
        nav: "search",
        artistId: null,
        artistSeedName: "",
        albumId: null,
        albumSeedName: "",
        searchSeed: keyword,
      }),
      navDirection: computeNavDirection(s.nav, "search"),
    })),
  openSearchLive: (keyword = "") =>
    set((s) => {
      const cur = s.history[s.historyIndex];
      if (cur && cur.nav === "search") {
        if (cur.searchSeed === keyword) return s;
        const history = s.history.slice();
        history[s.historyIndex] = { ...cur, searchSeed: keyword };
        return { searchSeed: keyword, history };
      }
      return {
        ...pushHistory(s, {
          nav: "search",
          artistId: null,
          artistSeedName: "",
          albumId: null,
          albumSeedName: "",
          searchSeed: keyword,
        }),
        navDirection: computeNavDirection(s.nav, "search"),
      };
    }),
  goBack: () =>
    set((s) => {
      if (s.historyIndex <= 0) return s;
      const idx = s.historyIndex - 1;
      const entry = s.history[idx]!;
      return {
        ...entry,
        historyIndex: idx,
        navDirection: computeNavDirection(s.nav, entry.nav, { historyDelta: -1 }),
      };
    }),
  goForward: () =>
    set((s) => {
      if (s.historyIndex >= s.history.length - 1) return s;
      const idx = s.historyIndex + 1;
      const entry = s.history[idx]!;
      return {
        ...entry,
        historyIndex: idx,
        navDirection: computeNavDirection(s.nav, entry.nav, { historyDelta: 1 }),
      };
    }),
  openImmersive: (origin = "playerbar-cover", triggerEl = null) =>
    set((s) => {
      if (s.immersiveOpen && s.immersivePhase !== "exiting") return s;
      const barCoverEl = getImmersiveAnchorElement("playerbar-cover");
      if (triggerEl) setImmersiveTriggerElement(triggerEl);
      else if (barCoverEl) setImmersiveTriggerElement(barCoverEl);
      else if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
        setImmersiveTriggerElement(document.activeElement);
      }
      const snapshot = captureEnterSnapshot(origin);
      return {
        immersiveOpen: true,
        immersivePhase: "entering",
        immersiveOrigin: "playerbar-cover",
        immersiveFlipSeq: s.immersiveFlipSeq + 1,
        immersiveSnapshot: snapshot,
        immersiveAnimating: true,
        immersiveChromeHidden: false,
      };
    }),
  beginCollapseImmersive: () =>
    set((s) => {
      if (!s.immersiveOpen || s.immersivePhase === "exiting") return s;
      const exitSnapshot: ImmersiveFlipSnapshot = {
        origin: s.immersiveOrigin,
        originPoint: s.immersiveSnapshot?.originPoint ?? null,
        coverRect: measureImmersiveAnchor("lyric-cover"),
        coverRoundPct: 50,
        metaRect: measureImmersiveAnchor("lyric-meta"),
        linesRect: measureImmersiveAnchor("lyric-lines"),
        transportRect: measureImmersiveAnchor("playerbar-transport"),
        barButtonsRect: measureImmersiveAnchor("playerbar-buttons"),
        barToolsRect: measureImmersiveAnchor("playerbar-tools"),
        barProgressRect: measureImmersiveAnchor("playerbar-progress"),
      };
      return {
        immersivePhase: "exiting",
        immersiveFlipSeq: s.immersiveFlipSeq + 1,
        immersiveSnapshot: exitSnapshot,
        immersiveAnimating: true,
        immersiveChromeHidden: false,
      };
    }),
  finishImmersiveEnter: () =>
    set((s) => {
      if (s.immersivePhase !== "entering") return s;
      return {
        immersivePhase: "open",
        immersiveAnimating: false,
      };
    }),
  finishImmersiveCollapse: () => {
    set({
      immersiveOpen: false,
      immersivePhase: "docked",
      immersiveSnapshot: null,
      immersiveAnimating: false,
      immersiveChromeHidden: false,
    });
    restoreImmersiveTriggerFocus();
  },
  setImmersiveAnimating: (immersiveAnimating) => set({ immersiveAnimating }),
  setFullscreen: (isFullscreen) => set({ isFullscreen }),
  setPlayerBarOverlayOpen: (playerBarOverlayOpen) => set({ playerBarOverlayOpen }),
  setImmersiveChromeHidden: (immersiveChromeHidden) => set({ immersiveChromeHidden }),
}));