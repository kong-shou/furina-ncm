import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "../lib/env";
import { getSalonMember, nextSalonMember } from "../lib/furinaFlat";
import { HEART_MODE_INFO, launchHeartMode } from "../lib/heartMode";
import { interpolatePositionMs } from "../lib/lyric";
import { registerRafTask } from "../lib/rafScheduler";
import {
  formatDuration,
  isLosslessGrade,
  QUALITY_LABEL,
  type AudioSignalPath,
  type QualityLevel,
} from "../lib/models";
import { buildDemoEqAfChain } from "../lib/eq";
import { formatPlaybackSpeed, PLAYBACK_SPEED_PRESETS } from "../lib/settings";
import { buildDemoSignalPath, SIGNAL_TONE_META } from "../lib/signalPath";
import {
  clampSleepMinutes,
  computeRemainingSleepMs,
  formatSleepBadge,
  formatSleepSummary,
  SLEEP_TIMER_MAX_MINUTES,
  SLEEP_TIMER_MIN_MINUTES,
  SLEEP_TIMER_PRESETS,
} from "../lib/sleepTimer";
import { useCommentsStore } from "../stores/comments";
import { useLibraryStore } from "../stores/library";
import { PLAY_MODE_LABEL, usePlayerStore } from "../stores/player";
import { useSettingsStore } from "../stores/settings";
import { useUiStore } from "../stores/ui";
import { isSpatialMotionDisabled, MOTION_DURATIONS } from "../lib/motion";
import {
  IMMERSIVE_TIMINGS,
  computePlayerBarItemFlip,
  computeSeekPositionMs,
  computeVolumeFromPointerY,
  registerImmersiveAnchor,
  setWindowFullscreen,
  shouldKeepBarChromeVisible,
  stepVolumeByWheel,
} from "../lib/immersive";
import { useAnimatedPresence } from "../hooks/useAnimatedPresence";
import { AnchoredPopoverPortal } from "./AnchoredPopoverPortal";
import { AlbumLink } from "./AlbumLink";
import { ArtistLinks } from "./ArtistLinks";
import { CrossfadeCover } from "./CrossfadeCover";
import { BeatRipple, PlayerBarSpectrum, PlayerBarWave } from "./PlayerBarSpectrum";
import { PlayingBars } from "./PlayingBars";
import { LongPressHeartButton } from "./LongPressHeartButton";
import { openTrackMenu } from "./TrackMenu";
const AudioDiagnosticsModal = lazy(() =>
  import("./AudioDiagnosticsModal").then((m) => ({ default: m.AudioDiagnosticsModal }))
);
const SignalPathPopover = lazy(() =>
  import("./SignalPathPopover").then((m) => ({ default: m.SignalPathPopover }))
);
import styles from "./PlayerBar.module.css";

const QUALITY_SPECS: Record<
  QualityLevel,
  { title: string; spec: string; short: string; desc: string }
> = {
  jymaster: { title: "超清母带", spec: "24bit/192kHz", short: "母带", desc: "母带级高解析 · 黑胶 SVIP" },
  hires: { title: "Hi-Res 无损", spec: "24bit/96kHz", short: "Hi-Res", desc: "高解析度无损 · 黑胶 VIP" },
  lossless: { title: "FLAC 无损", spec: "16bit/44.1kHz", short: "FLAC", desc: "CD 级无损音质 · VIP" },
  exhigh: { title: "极高音质", spec: "320kbps", short: "HQ", desc: "高码率 MP3 / AAC 畅听" },
  standard: { title: "标准音质", spec: "128kbps", short: "SQ", desc: "流畅低流量" },
};

const QUALITY_ORDER: QualityLevel[] = ["jymaster", "hires", "lossless", "exhigh", "standard"];

function isQualityLevel(level: string | null | undefined): level is QualityLevel {
  return Boolean(level && QUALITY_ORDER.includes(level as QualityLevel));
}

function formatStreamSpecLine(
  level: QualityLevel | "local" | null,
  br: number,
  sampleRate: number | null,
  encodeType: string | null
): string {
  const enc = encodeType ? encodeType.trim().toUpperCase() : "";
  const sr =
    sampleRate && Number.isFinite(sampleRate) && sampleRate > 0
      ? `${(sampleRate / 1000).toFixed(sampleRate % 1000 === 0 ? 0 : 1)}kHz`
      : "";
  const kbps = br > 0 ? `${Math.round(br / 1000)}kbps` : "";
  if (enc && sr) return `${enc} ${sr}`;
  if (sr && kbps) return `${sr} · ${kbps}`;
  if (sr) return sr;
  if (enc && kbps) return `${enc} ${kbps}`;
  if (kbps) return kbps;
  if (enc) return enc;
  if (level === "local") return "本地文件";
  return level ? QUALITY_SPECS[level].spec : "";
}

function formatStreamFullDetail(
  br: number,
  sampleRate: number | null,
  encodeType: string | null
): string {
  const parts: string[] = [];
  if (encodeType && encodeType.trim()) parts.push(encodeType.trim().toUpperCase());
  if (sampleRate && Number.isFinite(sampleRate) && sampleRate > 0) {
    parts.push(`${(sampleRate / 1000).toFixed(sampleRate % 1000 === 0 ? 0 : 1)}kHz`);
  }
  if (br > 0) parts.push(`${Math.round(br / 1000)}kbps`);
  return parts.join(" · ");
}

function resolveEffectiveTrackLevel(
  preferred: QualityLevel,
  playable: readonly QualityLevel[]
): QualityLevel {
  if (playable.length === 0) return preferred;
  const prefIdx = QUALITY_ORDER.indexOf(preferred);
  // Pick highest playable level with quality <= preferred
  for (const level of playable) {
    if (QUALITY_ORDER.indexOf(level) >= prefIdx) {
      return level;
    }
  }
  return playable[playable.length - 1] ?? preferred;
}

function IconLoading() {
  return (
    <svg
      className={styles.loadingSpinner}
      viewBox="0 0 24 24"
      width="17"
      height="17"
      fill="none"
      aria-hidden="true"
    >
      <circle
        cx="12"
        cy="12"
        r="8.2"
        stroke="currentColor"
        strokeWidth="2.1"
        opacity="0.26"
      />
      <path
        d="M12 3.8a8.2 8.2 0 0 1 8.2 8.2"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function IconPrev() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path fill="currentColor" d="M6 5.5h2v13H6zM19 5.5v13L9.2 12z" />
    </svg>
  );
}

function IconNext() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path fill="currentColor" d="M16 5.5h2v13h-2zM5 5.5v13L14.8 12z" />
    </svg>
  );
}

function IconPlay() {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
      <path fill="currentColor" d="M8.4 5.2v13.6L19 12z" />
    </svg>
  );
}

function IconPause() {
  return (
    <svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true">
      <path fill="currentColor" d="M7.2 5.2h3.2v13.6H7.2zM13.6 5.2h3.2v13.6h-3.2z" />
    </svg>
  );
}

function IconHeart({ filled }: { filled: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path
        fill={filled ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinejoin="round"
        d="M12 20.2 5 13.5a4.6 4.6 0 0 1 0-6.6 4.8 4.8 0 0 1 6.6 0l.4.4.4-.4a4.8 4.8 0 0 1 6.6 0 4.6 4.6 0 0 1 0 6.6Z"
      />
    </svg>
  );
}

function IconShuffle() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3 7h3.2c2 0 3.2.8 4.4 2.4l2.8 3.8c1.2 1.6 2.4 2.4 4.4 2.4H21m0 0-2.6-2.6M21 15.6l-2.6 2.6M3 17h3.2c1.5 0 2.5-.4 3.4-1.3M21 6.4h-3.2c-1.7 0-2.8.5-3.8 1.6" />
    </svg>
  );
}

function IconRepeat({ single }: { single: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M17 3.5 20.2 6.8 17 10M20.2 6.8H7a3.4 3.4 0 0 0-3.4 3.4v1M7 20.5 3.8 17.2 7 14M3.8 17.2H17a3.4 3.4 0 0 0 3.4-3.4v-1" />
      {single ? <path fill="currentColor" stroke="none" d="M11.1 9.5h1.6v5.2h-1.6v-3.5l-1 .4v-1.2Z" /> : null}
    </svg>
  );
}

function IconPulse() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M3.5 12.2h3.4l2-4.6 3.5 8.8 2.1-4.2h6" />
    </svg>
  );
}

function IconQueue() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" aria-hidden="true">
      <path d="M4.5 6.5h11M4.5 11.5h11M4.5 16.5h7" />
      <path d="M15.8 14.8v4.8l4.2-2.4z" fill="currentColor" stroke="none" />
    </svg>
  );
}

function IconLocate() {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
      <circle cx="12" cy="12" r="5.5" />
      <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
      <path d="M12 2.8v3.2M12 18v3.2M2.8 12H6M18 12h3.2" />
    </svg>
  );
}

function IconSleepTimer() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M19.2 14.8A7.6 7.6 0 1 1 9.6 4.8a6.1 6.1 0 0 0 9.6 10Z" />
      <path d="M15.8 5.2h3.4l-3.4 4h3.4" strokeWidth="1.6" />
    </svg>
  );
}

function IconComment() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="15"
      height="15"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 6.5A2.5 2.5 0 0 1 7.5 4h9A2.5 2.5 0 0 1 19 6.5v7A2.5 2.5 0 0 1 16.5 16H11l-4 3.5V16H7.5A2.5 2.5 0 0 1 5 13.5v-7Z" />
      <path d="M9 8.8h6M9 12h4" />
    </svg>
  );
}

function IconVolume({ level }: { level: number }) {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path fill="currentColor" d="M4 9.6h3.2L12 5.6v12.8l-4.8-4H4z" />
      {level > 0.02 ? (
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          d="M15 9.2a4 4 0 0 1 0 5.6"
        />
      ) : null}
      {level > 0.5 ? (
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          d="M17.4 6.8a7.4 7.4 0 0 1 0 10.4"
        />
      ) : null}
      {level <= 0.02 ? (
        <path
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          d="m15.2 9.4 4.6 5.2m0-5.2-4.6 5.2"
        />
      ) : null}
    </svg>
  );
}

/**
 * 底部通透播放条（72px）：
 * 左：小封面 + 歌名/歌手 + Hi-Res 小标 + 红心
 * 中：上排 5 键对称控制（播放模式循环轮换 / 上一首 / 播放暂停 / 下一首 / 心动模式）+ 下排细长居中进度条（rAF 直写 ref）
 * 右：音量 + 双行音质细边徽标 + 播放列表弹层按钮
 */
export function PlayerBar() {
  const playing = usePlayerStore((s) => s.playing);
  const loading = usePlayerStore((s) => s.loading);
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  const queue = usePlayerStore((s) => s.queue);
  const queueKind = usePlayerStore((s) => s.queueKind);
  const durationMs = usePlayerStore((s) => s.durationMs);
  const mpvLoaded = usePlayerStore((s) => s.mpvLoaded);
  const audioEngine = usePlayerStore((s) => s.audioEngine);
  const streamError = usePlayerStore((s) => s.streamError);
  const streamLevel = usePlayerStore((s) => s.streamLevel);
  const streamBr = usePlayerStore((s) => s.streamBr);
  const streamEncodeType = usePlayerStore((s) => s.streamEncodeType);
  const streamSampleRate = usePlayerStore((s) => s.streamSampleRate);
  const volume = usePlayerStore((s) => s.volume);
  const playbackRate = usePlayerStore((s) => s.playbackRate);
  const mode = usePlayerStore((s) => s.mode);
  const quality = usePlayerStore((s) => s.quality);
  const sleepTimer = usePlayerStore((s) => s.sleepTimer);
  const sleepTimerSyncedAtMs = usePlayerStore((s) => s.sleepTimerSyncedAtMs);

  const togglePlay = usePlayerStore((s) => s.togglePlay);
  const nextTrack = usePlayerStore((s) => s.nextTrack);
  const prevTrack = usePlayerStore((s) => s.prevTrack);
  const seekTo = usePlayerStore((s) => s.seekTo);
  const setVolume = usePlayerStore((s) => s.setVolume);
  const setPlaybackRate = usePlayerStore((s) => s.setPlaybackRate);
  const setSleepTimer = usePlayerStore((s) => s.setSleepTimer);
  const cancelSleepTimer = usePlayerStore((s) => s.cancelSleepTimer);
  const syncSleepTimerFromCore = usePlayerStore((s) => s.syncSleepTimerFromCore);
  const cycleMode = usePlayerStore((s) => s.cycleMode);
  const setQuality = usePlayerStore((s) => s.setQuality);
  const selectTrack = usePlayerStore((s) => s.selectTrack);
  const syncQueueFromCore = usePlayerStore((s) => s.syncQueueFromCore);
  const heartSourceNote = usePlayerStore((s) => s.heartSourceNote);
  const stopAfterCurrent = usePlayerStore((s) => s.stopAfterCurrent);
  const queueBusy = usePlayerStore((s) => s.queueBusy);
  const removeQueueItem = usePlayerStore((s) => s.removeQueueItem);
  const clearQueue = usePlayerStore((s) => s.clearQueue);
  const toggleStopAfterCurrent = usePlayerStore((s) => s.toggleStopAfterCurrent);

  const toggleLike = useLibraryStore((s) => s.toggleLike);
  const likedIds = useLibraryStore((s) => s.likedIds);
  const likedTracks = useLibraryStore((s) => s.likedTracks);
  const playlists = useLibraryStore((s) => s.playlists);
  const dailyTracks = useLibraryStore((s) => s.dailyTracks);
  const authStatus = useLibraryStore((s) => s.authStatus);
  const openLoginModal = useLibraryStore((s) => s.openLoginModal);
  const currentLiked = currentTrack.id > 0 && likedIds.has(currentTrack.id);

  const visualStyle = useUiStore((s) => s.visualStyle);
  const motion = useUiStore((s) => s.motion);
  const salonMember = useUiStore((s) => s.salonMember);
  const navigate = useUiStore((s) => s.navigate);
  const immersiveOpen = useUiStore((s) => s.immersiveOpen);
  const immersivePhase = useUiStore((s) => s.immersivePhase);
  const immersiveOrigin = useUiStore((s) => s.immersiveOrigin);
  const immersiveFlipSeq = useUiStore((s) => s.immersiveFlipSeq);
  const immersiveAnimating = useUiStore((s) => s.immersiveAnimating);
  const immersiveChromeHidden = useUiStore((s) => s.immersiveChromeHidden);
  const isFullscreen = useUiStore((s) => s.isFullscreen);
  const openImmersive = useUiStore((s) => s.openImmersive);
  const beginCollapseImmersive = useUiStore((s) => s.beginCollapseImmersive);
  const setFullscreen = useUiStore((s) => s.setFullscreen);
  const setPlayerBarOverlayOpen = useUiStore((s) => s.setPlayerBarOverlayOpen);
  const setImmersiveChromeHidden = useUiStore((s) => s.setImmersiveChromeHidden);
  const audioExclusive = useSettingsStore((s) => s.audio_exclusive);
  const audioDevice = useSettingsStore((s) => s.audio_device);
  const audioDevices = useSettingsStore((s) => s.audioDevices);
  const activeAudioDevice = useSettingsStore((s) => s.activeAudioDevice);
  const audioFallbackNotice = useSettingsStore((s) => s.audioFallbackNotice);
  const audioDevicesLoading = useSettingsStore((s) => s.audioDevicesLoading);
  const refreshAudioDevices = useSettingsStore((s) => s.refreshAudioDevices);
  const selectAudioDevice = useSettingsStore((s) => s.selectAudioDevice);
  const eqConfig = useSettingsStore((s) => s.eq);
  const replaygainMode = useSettingsStore((s) => s.replaygain_mode);
  const replaygainPreampDb = useSettingsStore((s) => s.replaygain_preamp_db);
  const keepSpeedOnTrackChange = useSettingsStore((s) => s.keep_speed_on_track_change);
  const continuousPlay = useSettingsStore((s) => s.continuous_play);
  const spectrumMode = useSettingsStore((s) => s.spectrum_mode);
  const showBarSpectrum = spectrumMode === "both" || spectrumMode === "bar";
  const isFlat = visualStyle === "flat";
  const activeSalon = getSalonMember(salonMember);

  const handleCycleSalon = () => {
    const next = nextSalonMember(salonMember);
    useSettingsStore.getState().update({ salon_member: next });
  };

  const [queueOpen, setQueueOpen] = useState(false);
  const [clearQueueConfirm, setClearQueueConfirm] = useState(false);
  const clearConfirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [qualityOpen, setQualityOpen] = useState(false);
  const [speedOpen, setSpeedOpen] = useState(false);
  const [sleepOpen, setSleepOpen] = useState(false);
  const [volumeOpen, setVolumeOpen] = useState(false);
  const [volumeDragging, setVolumeDragging] = useState(false);
  const [customSleepMin, setCustomSleepMin] = useState("25");
  const [finishTrackPref, setFinishTrackPref] = useState(false);
  const [sleepRemainingMs, setSleepRemainingMs] = useState(() =>
    computeRemainingSleepMs(sleepTimer, sleepTimerSyncedAtMs)
  );
  const [signalOpen, setSignalOpen] = useState(false);
  const [diagOpen, setDiagOpen] = useState(false);
  const [isSeeking, setIsSeeking] = useState(false);
  const [dragPositionMs, setDragPositionMs] = useState<number | null>(null);
  const [barHovered, setBarHovered] = useState(false);
  const [inputFocusedInBar, setInputFocusedInBar] = useState(false);
  const [signalLoading, setSignalLoading] = useState(false);
  const [signalPath, setSignalPath] = useState<AudioSignalPath | null>(null);
  const [heartNotice, setHeartNotice] = useState<string | null>(null);
  const heartNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const commentsOpen = useCommentsStore((s) => s.drawerOpen);
  const commentsResourceKind = useCommentsStore((s) => s.resourceKind);
  const commentsResourceId = useCommentsStore((s) => s.resourceId);

  const anyPopoverOpen =
    queueOpen || qualityOpen || speedOpen || sleepOpen || signalOpen || volumeOpen;
  const anyOverlayOpen = anyPopoverOpen || diagOpen || commentsOpen;
  const volumePresence = useAnimatedPresence(volumeOpen, {
    exitMs: MOTION_DURATIONS.popoverExitMs,
    instantExit: anyPopoverOpen && !volumeOpen,
  });
  const sleepPresence = useAnimatedPresence(sleepOpen, {
    exitMs: MOTION_DURATIONS.popoverExitMs,
    instantExit: anyPopoverOpen && !sleepOpen,
  });
  const speedPresence = useAnimatedPresence(speedOpen, {
    exitMs: MOTION_DURATIONS.popoverExitMs,
    instantExit: anyPopoverOpen && !speedOpen,
  });
  const signalPresence = useAnimatedPresence(signalOpen, {
    exitMs: MOTION_DURATIONS.popoverExitMs,
    instantExit: anyPopoverOpen && !signalOpen,
  });
  const qualityPresence = useAnimatedPresence(qualityOpen, {
    exitMs: MOTION_DURATIONS.popoverExitMs,
    instantExit: anyPopoverOpen && !qualityOpen,
  });
  const queuePresence = useAnimatedPresence(queueOpen, {
    exitMs: MOTION_DURATIONS.popoverExitMs,
    instantExit: anyPopoverOpen && !queueOpen,
  });
  const diagPresence = useAnimatedPresence(diagOpen, {
    exitMs: MOTION_DURATIONS.modalExitMs,
  });
  const footerRef = useRef<HTMLElement | null>(null);
  const nowPlayingRef = useRef<HTMLDivElement | null>(null);
  const barCoverRef = useRef<HTMLDivElement | null>(null);
  const barMetaRef = useRef<HTMLDivElement | null>(null);
  const barTransportRef = useRef<HTMLDivElement | null>(null);
  const barButtonsRef = useRef<HTMLDivElement | null>(null);
  const barToolsRef = useRef<HTMLDivElement | null>(null);
  const progressRowRef = useRef<HTMLDivElement | null>(null);
  const barFlipAnimsRef = useRef<Animation[]>([]);
  const volumeAnchorRef = useRef<HTMLDivElement | null>(null);
  const volumePopoverRef = useRef<HTMLDivElement | null>(null);
  const volumeTrackRef = useRef<HTMLDivElement | null>(null);
  const volumePinnedRef = useRef(false);
  const volumeHoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const queueAnchorRef = useRef<HTMLDivElement | null>(null);
  const queuePopoverRef = useRef<HTMLDivElement | null>(null);
  const queueListRef = useRef<HTMLDivElement | null>(null);
  const queueActiveRowRef = useRef<HTMLDivElement | null>(null);
  const queueLastCenteredKeyRef = useRef<string | null>(null);
  const qualityAnchorRef = useRef<HTMLDivElement | null>(null);
  const qualityPopoverRef = useRef<HTMLDivElement | null>(null);
  const speedAnchorRef = useRef<HTMLDivElement | null>(null);
  const speedPopoverRef = useRef<HTMLDivElement | null>(null);
  const sleepAnchorRef = useRef<HTMLDivElement | null>(null);
  const sleepPopoverRef = useRef<HTMLDivElement | null>(null);
  const signalAnchorRef = useRef<HTMLDivElement | null>(null);
  const signalPopoverRef = useRef<HTMLDivElement | null>(null);
  const curTimeRef = useRef<HTMLSpanElement | null>(null);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const knobRef = useRef<HTMLDivElement | null>(null);
  const progressRef = useRef<HTMLDivElement | null>(null);
  const trackWidthRef = useRef(0);
  const lastSecRef = useRef(-1);
  const lastRatioStrRef = useRef("");
  const lastKnobStrRef = useRef("");
  const lastPaintedPosRef = useRef(0);
  const dragPointerIdRef = useRef<number | null>(null);
  const dragPosMsRef = useRef<number | null>(null);
  const suppressSeekClickRef = useRef(false);
  const suppressSeekClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const paintFromStoreRef = useRef<((force?: boolean) => boolean) | null>(null);
  const wakeProgressRef = useRef<(() => void) | null>(null);
  const earlierVolumeRef = useRef(0.72);
  const trackId = currentTrack.id;

  const fetchSignalPath = useCallback(async () => {
    const s = usePlayerStore.getState();
    const cfg = useSettingsStore.getState();
    const exclusive = cfg.audio_exclusive;
    if (!isTauri()) {
      setSignalPath(
        buildDemoSignalPath({
          playing: s.playing,
          hasTrack: s.currentTrack.id > 0,
          quality: s.quality,
          streamLevel: s.streamLevel,
          streamError: s.streamError,
          volume: s.volume,
          mpvLoaded: s.mpvLoaded,
          audioExclusive: exclusive,
          audioDevice: cfg.activeAudioDevice,
          audioDeviceLabel: cfg.activeAudioDeviceLabel,
          fallbackNotice: cfg.audioFallbackNotice,
          afChain: buildDemoEqAfChain(cfg.eq),
          replaygainMode: cfg.replaygain_mode,
          replaygainPreampDb: cfg.replaygain_preamp_db,
          playbackRate: s.playbackRate,
        })
      );
      return;
    }
    setSignalLoading(true);
    try {
      const next = await invoke<AudioSignalPath>("get_audio_signal_path");
      setSignalPath(next);
    } catch {
      // Ignore transient IPC error during window teardown
    } finally {
      setSignalLoading(false);
    }
  }, []);

  // Zero-polling on-demand refresh:
  // 1) Update indicator dot once when track / stream / quality / exclusive / device / volume-mute state changes.
  // 2) Immediately fetch when opening popover; delayed 380ms re-check after track/stream switch
  //    so libmpv finishes demuxing and exposes real `audio-params/*` & `audio-out-params/*`.
  const isMuted = volume <= 0.001;
  useEffect(() => {
    void fetchSignalPath();
    if (trackId <= 0 || !playing) return;
    const timer = window.setTimeout(() => {
      void fetchSignalPath();
    }, 380);
    return () => window.clearTimeout(timer);
  }, [
    fetchSignalPath,
    trackId,
    playing,
    quality,
    streamLevel,
    streamError,
    audioExclusive,
    audioDevice,
    activeAudioDevice,
    eqConfig,
    replaygainMode,
    replaygainPreampDb,
    playbackRate,
    isMuted,
  ]);

  useEffect(() => {
    if (!signalOpen) return;
    void refreshAudioDevices();
  }, [signalOpen, refreshAudioDevices]);

  useEffect(() => {
    if (!signalOpen) return;
    void fetchSignalPath();
  }, [signalOpen, volume, fetchSignalPath]);

  const handleSelectAudioDevice = useCallback(
    async (deviceId: string) => {
      await selectAudioDevice(deviceId);
      void fetchSignalPath();
      window.setTimeout(() => {
        void fetchSignalPath();
      }, 280);
    },
    [selectAudioDevice, fetchSignalPath]
  );

  useEffect(() => {
    if (sleepTimer.active) {
      setFinishTrackPref(sleepTimer.finish_current_track);
    }
    setSleepRemainingMs(computeRemainingSleepMs(sleepTimer, sleepTimerSyncedAtMs));
    if (!sleepTimer.active || sleepTimer.waiting_track_end) return;
    const id = window.setInterval(() => {
      setSleepRemainingMs(computeRemainingSleepMs(sleepTimer, sleepTimerSyncedAtMs));
    }, 1000);
    return () => window.clearInterval(id);
  }, [sleepTimer, sleepTimerSyncedAtMs]);

  useEffect(() => {
    registerImmersiveAnchor("playerbar-cover", barCoverRef.current);
    registerImmersiveAnchor("playerbar-meta", barMetaRef.current);
    registerImmersiveAnchor("playerbar-transport", barTransportRef.current);
    registerImmersiveAnchor("playerbar-buttons", barButtonsRef.current);
    registerImmersiveAnchor("playerbar-tools", barToolsRef.current);
    registerImmersiveAnchor("playerbar-progress", progressRowRef.current);
    return () => {
      registerImmersiveAnchor("playerbar-cover", null);
      registerImmersiveAnchor("playerbar-meta", null);
      registerImmersiveAnchor("playerbar-transport", null);
      registerImmersiveAnchor("playerbar-buttons", null);
      registerImmersiveAnchor("playerbar-tools", null);
      registerImmersiveAnchor("playerbar-progress", null);
    };
  }, []);

  // Real non-linear FLIP choreography for PlayerBar controls (.buttons, .tools, .progressRow)
  // on both expand (entering) and reverse collapse (exiting).
  useLayoutEffect(() => {
    const cancelAll = () => {
      for (const anim of barFlipAnimsRef.current) {
        try {
          anim.cancel();
        } catch {
          // ignore
        }
      }
      barFlipAnimsRef.current = [];
    };

    cancelAll();
    if (immersivePhase !== "entering" && immersivePhase !== "exiting") return;
    if (isSpatialMotionDisabled(motion)) return;

    const snap = useUiStore.getState().immersiveSnapshot;
    if (!snap) return;

    const isEntering = immersivePhase === "entering";
    const duration = isEntering
      ? IMMERSIVE_TIMINGS.barFlipEnterMs
      : IMMERSIVE_TIMINGS.barFlipExitMs;
    const easing = IMMERSIVE_TIMINGS.easing;
    const created: Animation[] = [];

    const runTranslateFlip = (
      el: HTMLElement | null,
      fromRect: typeof snap.barButtonsRect,
      align: "center" | "end",
      delay: number
    ) => {
      if (!el || typeof el.animate !== "function" || !fromRect) return;
      const toRect = el.getBoundingClientRect();
      const delta = computePlayerBarItemFlip(fromRect, toRect, align);
      if (!delta) return;
      if (Math.abs(delta.dx) < 0.5 && Math.abs(delta.dy) < 0.5) return;
      const anim = el.animate(
        [
          { transform: `translate3d(${delta.dx}px, ${delta.dy}px, 0)` },
          { transform: "translate3d(0, 0, 0)" },
        ],
        {
          duration,
          delay,
          easing,
          fill: delay > 0 ? "backwards" : "none",
        }
      );
      created.push(anim);
    };

    const runProgressFlip = (
      el: HTMLElement | null,
      fromRect: typeof snap.barProgressRect,
      delay: number
    ) => {
      if (!el || typeof el.animate !== "function" || !fromRect) return;
      const toRect = el.getBoundingClientRect();
      const delta = computePlayerBarItemFlip(fromRect, toRect, "center");
      if (!delta) return;
      const widthChanged = Math.abs(delta.fromWidth - delta.toWidth) >= 1;
      if (Math.abs(delta.dx) < 0.5 && Math.abs(delta.dy) < 0.5 && !widthChanged) return;
      // Animate real width alongside translate3d so timestamps, knob & salon rider stay 1:1 unstretched.
      const keyframes: Keyframe[] = widthChanged
        ? [
            {
              transform: `translate3d(${delta.dx}px, ${delta.dy}px, 0)`,
              width: `${delta.fromWidth}px`,
              maxWidth: `${Math.max(delta.fromWidth, delta.toWidth)}px`,
            },
            {
              transform: "translate3d(0, 0, 0)",
              width: `${delta.toWidth}px`,
              maxWidth: `${Math.max(delta.fromWidth, delta.toWidth)}px`,
            },
          ]
        : [
            { transform: `translate3d(${delta.dx}px, ${delta.dy}px, 0)` },
            { transform: "translate3d(0, 0, 0)" },
          ];
      const anim = el.animate(keyframes, {
        duration,
        delay,
        easing,
        fill: delay > 0 ? "backwards" : "none",
      });
      created.push(anim);
    };

    runTranslateFlip(barButtonsRef.current, snap.barButtonsRect, "center", isEntering ? 0 : 36);
    runTranslateFlip(barToolsRef.current, snap.barToolsRect, "end", isEntering ? 28 : 20);
    runProgressFlip(progressRowRef.current, snap.barProgressRect, isEntering ? 48 : 0);

    if (!isEntering && nowPlayingRef.current && typeof nowPlayingRef.current.animate === "function") {
      const anim = nowPlayingRef.current.animate(
        [
          { opacity: 0, transform: "translate3d(-10px, 0, 0)" },
          { opacity: 1, transform: "translate3d(0, 0, 0)" },
        ],
        {
          duration: 300,
          delay: 70,
          easing,
          fill: "backwards",
        }
      );
      created.push(anim);
    }

    barFlipAnimsRef.current = created;
    for (const anim of created) {
      anim.onfinish = () => {
        barFlipAnimsRef.current = barFlipAnimsRef.current.filter((a) => a !== anim);
      };
    }

    return cancelAll;
  }, [immersivePhase, immersiveFlipSeq, motion]);

  useEffect(() => {
    setPlayerBarOverlayOpen(anyOverlayOpen);
    return () => setPlayerBarOverlayOpen(false);
  }, [anyOverlayOpen, setPlayerBarOverlayOpen]);

  useEffect(() => {
    if (!queueOpen && clearQueueConfirm) {
      setClearQueueConfirm(false);
      if (clearConfirmTimerRef.current) {
        clearTimeout(clearConfirmTimerRef.current);
        clearConfirmTimerRef.current = null;
      }
    }
  }, [queueOpen, clearQueueConfirm]);

  useEffect(() => {
    return () => {
      if (clearConfirmTimerRef.current) clearTimeout(clearConfirmTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (immersiveOpen) setSignalOpen(false);
  }, [immersiveOpen]);

  const immersiveLayout = immersivePhase === "entering" || immersivePhase === "open";
  const immersiveSteadyOpen = immersivePhase === "open";

  const keepChromeVisible = shouldKeepBarChromeVisible({
    immersiveOpen: immersiveSteadyOpen,
    playing,
    hasPopoverOrModal: anyOverlayOpen,
    barHovered,
    isSeeking,
    inputFocusedInBar,
  });

  // 沉浸播放页底栏自动隐藏（静止 2.5s 后仅常驻：孤峰频谱 + 丝滑波浪 + 进度条）
  useEffect(() => {
    if (!immersiveSteadyOpen) {
      setImmersiveChromeHidden(false);
      return;
    }
    if (keepChromeVisible) {
      setImmersiveChromeHidden(false);
      return;
    }

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let lastPointerX = -1;
    let lastPointerY = -1;

    const scheduleHide = () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        idleTimer = null;
        setImmersiveChromeHidden(true);
      }, IMMERSIVE_TIMINGS.idleAutoHideMs);
    };

    const wake = () => {
      if (useUiStore.getState().immersiveChromeHidden) {
        setImmersiveChromeHidden(false);
      }
      scheduleHide();
    };

    const onPointerMove = (event: globalThis.PointerEvent) => {
      if (
        lastPointerX >= 0 &&
        Math.hypot(event.clientX - lastPointerX, event.clientY - lastPointerY) < 2
      ) {
        return;
      }
      lastPointerX = event.clientX;
      lastPointerY = event.clientY;
      wake();
    };

    const onWakeEvent = () => wake();

    scheduleHide();
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    window.addEventListener("pointerdown", onWakeEvent, { passive: true });
    window.addEventListener("wheel", onWakeEvent, { passive: true });
    window.addEventListener("touchstart", onWakeEvent, { passive: true });

    return () => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerdown", onWakeEvent);
      window.removeEventListener("wheel", onWakeEvent);
      window.removeEventListener("touchstart", onWakeEvent);
    };
  }, [immersiveSteadyOpen, keepChromeVisible, setImmersiveChromeHidden]);

  const clearVolumeHoverTimer = useCallback(() => {
    if (volumeHoverTimerRef.current !== null) {
      clearTimeout(volumeHoverTimerRef.current);
      volumeHoverTimerRef.current = null;
    }
  }, []);

  const clearSuppressSeekClick = useCallback(() => {
    suppressSeekClickRef.current = false;
    if (suppressSeekClickTimerRef.current !== null) {
      clearTimeout(suppressSeekClickTimerRef.current);
      suppressSeekClickTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      clearVolumeHoverTimer();
      clearSuppressSeekClick();
      if (heartNoticeTimerRef.current) clearTimeout(heartNoticeTimerRef.current);
    };
  }, [clearVolumeHoverTimer, clearSuppressSeekClick]);

  const closeVolumePopover = useCallback(() => {
    clearVolumeHoverTimer();
    volumePinnedRef.current = false;
    setVolumeOpen(false);
  }, [clearVolumeHoverTimer]);

  useEffect(() => {
    if (!queueOpen && !qualityOpen && !speedOpen && !sleepOpen && !signalOpen && !volumeOpen) return;
    const onPointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node;
      if (
        queueOpen &&
        queueAnchorRef.current &&
        !queueAnchorRef.current.contains(target) &&
        !queuePopoverRef.current?.contains(target)
      ) {
        setQueueOpen(false);
      }
      if (
        qualityOpen &&
        qualityAnchorRef.current &&
        !qualityAnchorRef.current.contains(target) &&
        !qualityPopoverRef.current?.contains(target)
      ) {
        setQualityOpen(false);
      }
      if (
        speedOpen &&
        speedAnchorRef.current &&
        !speedAnchorRef.current.contains(target) &&
        !speedPopoverRef.current?.contains(target)
      ) {
        setSpeedOpen(false);
      }
      if (
        sleepOpen &&
        sleepAnchorRef.current &&
        !sleepAnchorRef.current.contains(target) &&
        !sleepPopoverRef.current?.contains(target)
      ) {
        setSleepOpen(false);
      }
      if (
        signalOpen &&
        signalAnchorRef.current &&
        !signalAnchorRef.current.contains(target) &&
        !signalPopoverRef.current?.contains(target)
      ) {
        setSignalOpen(false);
      }
      if (
        volumeOpen &&
        volumeAnchorRef.current &&
        !volumeAnchorRef.current.contains(target) &&
        !volumePopoverRef.current?.contains(target)
      ) {
        closeVolumePopover();
      }
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setQueueOpen(false);
        setQualityOpen(false);
        setSpeedOpen(false);
        setSleepOpen(false);
        setSignalOpen(false);
        closeVolumePopover();
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("keydown", onKey);
    };
  }, [queueOpen, qualityOpen, speedOpen, sleepOpen, signalOpen, volumeOpen, closeVolumePopover]);

  const activeQueueIndex = queue.findIndex((t) => t.id === trackId);

  const centerQueueActiveRow = useCallback((behavior: ScrollBehavior = "auto") => {
    const list = queueListRef.current;
    const row = queueActiveRowRef.current;
    if (!row) return;
    if (list && list.clientHeight > 0) {
      const maxScroll = Math.max(0, list.scrollHeight - list.clientHeight);
      const targetTop = Math.min(
        maxScroll,
        Math.max(0, row.offsetTop - (list.clientHeight - row.offsetHeight) / 2)
      );
      if (typeof list.scrollTo === "function") {
        list.scrollTo({ top: targetTop, behavior });
      } else {
        list.scrollTop = targetTop;
      }
      return;
    }
    row.scrollIntoView({ block: "center", behavior });
  }, []);

  useLayoutEffect(() => {
    if (!queueOpen || !queuePresence.mounted) {
      if (!queueOpen) {
        queueLastCenteredKeyRef.current = null;
      }
      return;
    }
    if (activeQueueIndex < 0) return;

    const targetKey = `${trackId}:${mode}:${activeQueueIndex}:${queue.length}`;
    const isInitialForOpen = queueLastCenteredKeyRef.current === null;
    if (queueLastCenteredKeyRef.current === targetKey) return;
    queueLastCenteredKeyRef.current = targetKey;

    const behavior: ScrollBehavior =
      isInitialForOpen || isSpatialMotionDisabled() ? "auto" : "smooth";

    centerQueueActiveRow(behavior);
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      centerQueueActiveRow(behavior);
      if (isInitialForOpen) {
        raf2 = requestAnimationFrame(() => {
          centerQueueActiveRow("auto");
        });
      }
    });
    return () => {
      cancelAnimationFrame(raf1);
      if (raf2) cancelAnimationFrame(raf2);
    };
  }, [queueOpen, queuePresence.mounted, trackId, mode, activeQueueIndex, queue.length, centerQueueActiveRow]);

  const applyProgressPaint = useCallback((pos: number, durMs: number, force = false) => {
    const clampedPos = durMs > 0 ? Math.min(durMs, Math.max(0, pos)) : Math.max(0, pos);
    lastPaintedPosRef.current = clampedPos;
    const ratio = durMs > 0 ? Math.min(1, Math.max(0, clampedPos / durMs)) : 0;
    const ratioStr = ratio.toFixed(4);
    if (fillRef.current && (force || ratioStr !== lastRatioStrRef.current)) {
      lastRatioStrRef.current = ratioStr;
      fillRef.current.style.transform = `scaleX(${ratioStr})`;
    }
    if (knobRef.current) {
      const w = progressRef.current?.clientWidth || trackWidthRef.current || 0;
      if (w > 0) {
        const knobStr = (ratio * w).toFixed(1);
        if (force || knobStr !== lastKnobStrRef.current) {
          lastKnobStrRef.current = knobStr;
          knobRef.current.style.transform = `translate3d(${knobStr}px, 0, 0)`;
        }
      }
    }
    const sec = Math.floor(clampedPos / 1000);
    if (force || sec !== lastSecRef.current) {
      lastSecRef.current = sec;
      if (curTimeRef.current) curTimeRef.current.textContent = formatDuration(clampedPos);
      if (progressRef.current) {
        progressRef.current.setAttribute("aria-valuenow", String(Math.round(clampedPos)));
      }
    }
  }, []);

  const resetSeekDragState = useCallback(() => {
    dragPointerIdRef.current = null;
    dragPosMsRef.current = null;
    setIsSeeking(false);
    setDragPositionMs(null);
  }, []);

  useEffect(() => {
    if (dragPointerIdRef.current === null) return;
    const pointerId = dragPointerIdRef.current;
    const el = progressRef.current;
    try {
      if (el?.hasPointerCapture?.(pointerId)) {
        el.releasePointerCapture(pointerId);
      }
    } catch {
      // ignore if capture is already released
    }
    resetSeekDragState();
  }, [trackId, resetSeekDragState]);

  useEffect(() => {
    const syncTrackWidth = () => {
      if (progressRef.current) {
        trackWidthRef.current = progressRef.current.clientWidth;
      }
    };
    syncTrackWidth();

    const paint = (force = false) => {
      const s = usePlayerStore.getState();
      // 拖动预览期间忽略 store 的 timeupdate 回写，防止进度条与时间文字抖动
      if (dragPosMsRef.current !== null) {
        if (force) {
          applyProgressPaint(dragPosMsRef.current, s.durationMs, true);
        }
        return false;
      }
      const pos = interpolatePositionMs(
        {
          playing: s.playing,
          loading: s.loading,
          positionMs: s.positionMs,
          hostTimestampMs: s.hostTimestampMs,
          durationMs: s.durationMs,
          playbackRate: s.playbackRate,
        },
        Date.now()
      );
      applyProgressPaint(pos, s.durationMs, force);
      return s.playing && !s.loading && !document.hidden;
    };

    // Progress track moves < 0.3px/frame; 20fps on consolidated rAF stays crisp while minimizing CPU.
    // Immediate seeks/drags still paint synchronously via direct handlers & store subscription below.
    const rafTask = registerRafTask(() => paint(), { maxFps: 20 });
    paintFromStoreRef.current = paint;
    wakeProgressRef.current = () => {
      const s = usePlayerStore.getState();
      if (s.playing && !s.loading && !document.hidden && dragPosMsRef.current === null) {
        rafTask.wake();
      }
    };

    let ro: ResizeObserver | null = null;
    if (progressRef.current && typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        syncTrackWidth();
        lastKnobStrRef.current = "";
        paint(dragPosMsRef.current !== null);
      });
      ro.observe(progressRef.current);
    }

    lastSecRef.current = -1;
    lastRatioStrRef.current = "";
    lastKnobStrRef.current = "";
    paint(true);
    if (playing && !loading && !document.hidden && dragPosMsRef.current === null) {
      rafTask.wake();
    }

    const unsubProgress = usePlayerStore.subscribe((state, prev) => {
      if (
        state.playing !== prev.playing ||
        state.loading !== prev.loading ||
        state.positionMs !== prev.positionMs ||
        state.hostTimestampMs !== prev.hostTimestampMs ||
        state.durationMs !== prev.durationMs ||
        state.playbackRate !== prev.playbackRate
      ) {
        if (dragPosMsRef.current !== null) return;
        paint();
        if (state.playing && !state.loading && !document.hidden) {
          rafTask.wake();
        }
      }
    });

    const onVisibility = () => {
      if (!document.hidden && dragPosMsRef.current === null) {
        paint();
        const s = usePlayerStore.getState();
        if (s.playing && !s.loading) rafTask.wake();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      unsubProgress();
      ro?.disconnect();
      rafTask.dispose();
      paintFromStoreRef.current = null;
      wakeProgressRef.current = null;
    };
  }, [playing, loading, trackId, durationMs, playbackRate, isFlat, applyProgressPaint]);

  useEffect(() => {
    if (volume > 0.02) earlierVolumeRef.current = volume;
  }, [volume]);

  const resolveSeekPositionFromPointer = (el: HTMLDivElement, clientX: number, durMs: number) => {
    const rect = el.getBoundingClientRect();
    return computeSeekPositionMs(clientX, rect.left, rect.width, durMs);
  };

  const releaseTrackPointerCapture = (el: HTMLDivElement, pointerId: number) => {
    try {
      if (el.hasPointerCapture?.(pointerId)) {
        el.releasePointerCapture(pointerId);
      }
    } catch {
      // ignore if capture is already released or unsupported
    }
  };

  const handleSeekPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const s = usePlayerStore.getState();
    const durMs = s.durationMs;
    if (s.currentTrack.id <= 0 || durMs <= 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    event.preventDefault();
    clearSuppressSeekClick();
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // ignore synthetic events without active pointer id
    }
    const previewPos = computeSeekPositionMs(event.clientX, rect.left, rect.width, durMs);
    dragPointerIdRef.current = event.pointerId;
    dragPosMsRef.current = previewPos;
    setIsSeeking(true);
    setDragPositionMs(previewPos);
    applyProgressPaint(previewPos, durMs, true);
  };

  const handleSeekPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    const durMs = usePlayerStore.getState().durationMs;
    if (durMs <= 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const previewPos = computeSeekPositionMs(event.clientX, rect.left, rect.width, durMs);
    dragPosMsRef.current = previewPos;
    setDragPositionMs((prev) => (prev === previewPos ? prev : previewPos));
    applyProgressPaint(previewPos, durMs, false);
  };

  const finishSeekDrag = (event: ReactPointerEvent<HTMLDivElement>, commit: boolean) => {
    if (dragPointerIdRef.current !== event.pointerId) return;
    const durMs = usePlayerStore.getState().durationMs;
    const rect = event.currentTarget.getBoundingClientRect();
    const fallbackPos = dragPosMsRef.current ?? 0;
    const finalPos =
      commit && rect.width > 0 && durMs > 0
        ? computeSeekPositionMs(event.clientX, rect.left, rect.width, durMs)
        : fallbackPos;
    releaseTrackPointerCapture(event.currentTarget, event.pointerId);
    resetSeekDragState();
    if (commit && durMs > 0) {
      clearSuppressSeekClick();
      suppressSeekClickRef.current = true;
      suppressSeekClickTimerRef.current = setTimeout(() => {
        suppressSeekClickTimerRef.current = null;
        suppressSeekClickRef.current = false;
      }, 0);
      applyProgressPaint(finalPos, durMs, true);
      void seekTo(finalPos);
    } else {
      paintFromStoreRef.current?.(true);
    }
    wakeProgressRef.current?.();
  };

  const handleSeekPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    finishSeekDrag(event, true);
  };

  const handleSeekPointerCancel = (event: ReactPointerEvent<HTMLDivElement>) => {
    finishSeekDrag(event, false);
  };

  const handleSeekLostPointerCapture = (event: ReactPointerEvent<HTMLDivElement>) => {
    finishSeekDrag(event, false);
  };

  const handleSeekClick = (event: MouseEvent<HTMLDivElement>) => {
    if (suppressSeekClickRef.current) {
      clearSuppressSeekClick();
      return;
    }
    const s = usePlayerStore.getState();
    const durMs = s.durationMs;
    if (s.currentTrack.id <= 0 || durMs <= 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const pos = resolveSeekPositionFromPointer(event.currentTarget, event.clientX, durMs);
    applyProgressPaint(pos, durMs, true);
    void seekTo(pos);
  };

  const handleSeekKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const delta = event.key === "ArrowRight" ? 5000 : -5000;
    const s = usePlayerStore.getState();
    const current = interpolatePositionMs(
      {
        playing: s.playing,
        positionMs: s.positionMs,
        hostTimestampMs: s.hostTimestampMs,
        durationMs: s.durationMs,
        playbackRate: s.playbackRate,
      },
      Date.now()
    );
    void seekTo(current + delta);
  };

  const toggleMute = () => {
    if (volume > 0.001) void setVolume(0);
    else void setVolume(earlierVolumeRef.current || 0.72);
  };

  const handleVolumeHoverEnter = () => {
    clearVolumeHoverTimer();
    if (!queueOpen && !qualityOpen && !speedOpen && !sleepOpen && !signalOpen) {
      setVolumeOpen(true);
    }
  };

  const handleVolumeHoverLeave = () => {
    clearVolumeHoverTimer();
    if (volumePinnedRef.current || volumeDragging) return;
    volumeHoverTimerRef.current = setTimeout(() => {
      volumeHoverTimerRef.current = null;
      if (!volumePinnedRef.current) {
        setVolumeOpen(false);
      }
    }, 220);
  };

  const handleVolumeBtnClick = () => {
    clearVolumeHoverTimer();
    setQueueOpen(false);
    setQualityOpen(false);
    setSpeedOpen(false);
    setSleepOpen(false);
    setSignalOpen(false);
    if (!volumeOpen) {
      volumePinnedRef.current = true;
      setVolumeOpen(true);
    } else {
      volumePinnedRef.current = true;
      toggleMute();
    }
  };

  const handleVolumeWheel = (event: ReactWheelEvent<HTMLElement>) => {
    const next = stepVolumeByWheel(volume, event.deltaY);
    if (Math.abs(next - volume) > 0.001) {
      void setVolume(next);
    }
  };

  const applyVolumeFromPointer = (clientY: number) => {
    const track = volumeTrackRef.current;
    if (!track) return;
    const rect = track.getBoundingClientRect();
    if (rect.height <= 0) return;
    const next = computeVolumeFromPointerY(clientY, rect.top, rect.height);
    void setVolume(next);
  };

  const handleVolumeTrackPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    volumePinnedRef.current = true;
    setVolumeDragging(true);
    applyVolumeFromPointer(event.clientY);
  };

  const handleVolumeTrackPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!volumeDragging) return;
    applyVolumeFromPointer(event.clientY);
  };

  const handleVolumeTrackPointerUp = () => {
    if (volumeDragging) setVolumeDragging(false);
  };

  const handleVolumeTrackKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowUp" || event.key === "ArrowRight") {
      event.preventDefault();
      void setVolume(Math.min(1, Math.round((volume + 0.05) * 100) / 100));
    } else if (event.key === "ArrowDown" || event.key === "ArrowLeft") {
      event.preventDefault();
      void setVolume(Math.max(0, Math.round((volume - 0.05) * 100) / 100));
    } else if (event.key === "Home") {
      event.preventDefault();
      void setVolume(0);
    } else if (event.key === "End") {
      event.preventDefault();
      void setVolume(1);
    }
  };

  const triggerHeartQueue = () => {
    void launchHeartMode({
      playlists,
      likedTracks,
      fallbackSeedTracks: dailyTracks,
      authStatus,
      openLoginModal,
    }).then((res) => {
      if (res.source === "stale") return;
      if (!res.ok || res.errorDetail) {
        const msg = !res.ok
          ? res.message
          : `心动推荐回退：${res.errorDetail}`;
        setHeartNotice(msg);
        if (heartNoticeTimerRef.current) clearTimeout(heartNoticeTimerRef.current);
        heartNoticeTimerRef.current = setTimeout(() => {
          heartNoticeTimerRef.current = null;
          setHeartNotice(null);
        }, 5200);
      } else {
        setHeartNotice(null);
      }
    });
  };

  const hasTrack = currentTrack.id > 0;
  const engineLabel = mpvLoaded
    ? "libmpv WASAPI"
    : audioEngine === "webaudio"
      ? "WebAudio 兜底"
      : "预览引擎";

  // Per-track real playable quality list (strictly hides unavailable/unentitled tiers when provided)
  const rawPlayableQualities = currentTrack.playable_qualities;
  const hasExplicitPlayable =
    hasTrack && Array.isArray(rawPlayableQualities) && rawPlayableQualities.length > 0;
  const playableLevels: QualityLevel[] = (() => {
    if (!hasExplicitPlayable || !rawPlayableQualities) return QUALITY_ORDER;
    const seen = new Set<QualityLevel>();
    const list: QualityLevel[] = [];
    for (const q of rawPlayableQualities) {
      if (isQualityLevel(q) && !seen.has(q)) {
        seen.add(q);
        list.push(q);
      }
    }
    list.sort((a, b) => QUALITY_ORDER.indexOf(a) - QUALITY_ORDER.indexOf(b));
    return list.length > 0 ? list : QUALITY_ORDER;
  })();

  const preferredSpec = QUALITY_SPECS[quality];
  const effectiveTrackLevel = hasTrack
    ? resolveEffectiveTrackLevel(quality, playableLevels)
    : quality;
  const actualPlayingLevel: QualityLevel | null =
    !loading && isQualityLevel(streamLevel) ? streamLevel : null;
  const isLocalStream = !loading && streamLevel === "local";
  const realStreamDetail = !loading
    ? formatStreamFullDetail(streamBr, streamSampleRate, streamEncodeType)
    : "";

  // Real playing badge values (never reuse stale stream quality while loading)
  const badgeMainText = loading
    ? "加载中"
    : isLocalStream
      ? "本地离线"
      : actualPlayingLevel
        ? QUALITY_SPECS[actualPlayingLevel].title
        : hasTrack
          ? QUALITY_SPECS[effectiveTrackLevel].title
          : preferredSpec.title;

  const badgeSpecText = loading
    ? "···"
    : isLocalStream
      ? formatStreamSpecLine("local", streamBr, streamSampleRate, streamEncodeType)
      : actualPlayingLevel
        ? formatStreamSpecLine(actualPlayingLevel, streamBr, streamSampleRate, streamEncodeType)
        : hasTrack
          ? QUALITY_SPECS[effectiveTrackLevel].spec
          : preferredSpec.spec;

  const miniQualityText = loading
    ? "加载中"
    : isLocalStream
      ? (streamEncodeType ? streamEncodeType.trim().toUpperCase() : "本地")
      : actualPlayingLevel
        ? QUALITY_SPECS[actualPlayingLevel].short
        : hasTrack
          ? QUALITY_SPECS[effectiveTrackLevel].short
          : preferredSpec.short;

  const goldQuality = loading
    ? false
    : isLocalStream
      ? Boolean(
          (streamEncodeType && /flac|alac|wav|ape/i.test(streamEncodeType)) ||
            isLosslessGrade(currentTrack.quality_label)
        )
      : actualPlayingLevel
        ? isLosslessGrade(QUALITY_LABEL[actualPlayingLevel])
        : hasTrack
          ? isLosslessGrade(QUALITY_LABEL[effectiveTrackLevel])
          : isLosslessGrade(QUALITY_LABEL[quality]);

  const actualStreamBadge = loading
    ? "正在加载音源…"
    : isLocalStream
      ? `播放中：本地离线${realStreamDetail ? ` · ${realStreamDetail}` : ""}`
      : actualPlayingLevel
        ? `播放中：${QUALITY_SPECS[actualPlayingLevel].short}${realStreamDetail ? ` · ${realStreamDetail}` : ""}`
        : hasTrack
          ? `本曲上限：${QUALITY_SPECS[playableLevels[0] ?? effectiveTrackLevel].short}`
          : engineLabel;

  const prefFallbackHint =
    hasExplicitPlayable && !playableLevels.includes(quality)
      ? `本曲最高 ${QUALITY_SPECS[playableLevels[0]!].title}，已自动回落`
      : null;

  const qualityBadgeTooltip = loading
    ? "正在解析并加载音源…"
    : [
        actualPlayingLevel
          ? `正在播放：${QUALITY_SPECS[actualPlayingLevel].title}${realStreamDetail ? ` (${realStreamDetail})` : ""}`
          : isLocalStream
            ? `正在播放：本地离线${realStreamDetail ? ` (${realStreamDetail})` : ""}`
            : `本曲可用档位：${badgeMainText}`,
        `全局偏好：${preferredSpec.title}`,
        `引擎：${engineLabel}（点击切换）`,
      ].join(" · ");

  const activeSignalPath =
    signalPath ??
    buildDemoSignalPath({
      playing,
      hasTrack,
      quality,
      streamLevel,
      streamError,
      volume,
      mpvLoaded,
      audioExclusive,
    });
  const signalToneAttr = activeSignalPath.is_idle ? "idle" : activeSignalPath.overall_tone;
  const signalToneLabel = activeSignalPath.is_idle
    ? "待机就绪"
    : SIGNAL_TONE_META[activeSignalPath.overall_tone].label;

  const handleSelectQuality = (level: QualityLevel) => {
    setQualityOpen(false);
    useSettingsStore.getState().update({ quality: level }, { skipRuntime: true });
    void setQuality(level);
  };

  const handleSelectSpeed = (rate: number) => {
    setSpeedOpen(false);
    if (keepSpeedOnTrackChange) {
      useSettingsStore.getState().update({ playback_speed: rate }, { skipRuntime: true });
    }
    void setPlaybackRate(rate);
  };

  const handleStartSleepPreset = (minutes: number) => {
    void setSleepTimer({
      enabled: true,
      minutes,
      finishCurrentTrack: finishTrackPref,
    });
  };

  const handleStartCustomSleep = () => {
    const parsed = Number.parseInt(customSleepMin.trim(), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) return;
    const clamped = clampSleepMinutes(parsed);
    setCustomSleepMin(String(clamped));
    void setSleepTimer({
      enabled: true,
      minutes: clamped,
      finishCurrentTrack: finishTrackPref,
    });
  };

  const handleToggleFinishTrack = (checked: boolean) => {
    setFinishTrackPref(checked);
    if (sleepTimer.active) {
      void setSleepTimer({ enabled: true, finishCurrentTrack: checked });
    }
  };

  const speedActive = Math.abs(playbackRate - 1.0) > 0.005;
  const sleepBadge = formatSleepBadge(sleepTimer, sleepRemainingMs);
  const sleepSummary = formatSleepSummary(sleepTimer, sleepRemainingMs);
  const isPureEndOfTrack =
    sleepTimer.active && sleepTimer.duration_minutes === 0 && sleepTimer.waiting_track_end;

  const handleToggleImmersiveFromBar = (triggerEl: HTMLElement | null) => {
    if (!hasTrack) return;
    if (immersiveOpen) {
      if (isFullscreen) {
        void setWindowFullscreen(false).then(setFullscreen);
      }
      beginCollapseImmersive();
    } else {
      openImmersive("playerbar-cover", triggerEl);
    }
  };

  return (
    <>
    <footer
      ref={footerRef}
      className={styles.bar}
      data-flat={isFlat ? "true" : "false"}
      data-spectrum={spectrumMode}
      data-immersive={immersiveLayout ? "true" : "false"}
      data-exiting={immersivePhase === "exiting" ? "true" : "false"}
      data-chrome-hidden={immersiveLayout && immersiveChromeHidden ? "true" : "false"}
      onPointerEnter={() => setBarHovered(true)}
      onPointerLeave={() => setBarHovered(false)}
      onFocusCapture={(event) => {
        const tag = (event.target as HTMLElement | null)?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
          setInputFocusedInBar(true);
        }
      }}
      onBlurCapture={() => {
        window.requestAnimationFrame(() => {
          const active = document.activeElement as HTMLElement | null;
          const inside = Boolean(active && footerRef.current?.contains(active));
          const tag = active?.tagName;
          setInputFocusedInBar(inside && (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT"));
        });
      }}
    >
      {showBarSpectrum ? <PlayerBarWave /> : null}
      <div ref={nowPlayingRef} className={styles.nowPlaying}>
        <div
          ref={barCoverRef}
          className={styles.coverFrame}
          data-clickable={hasTrack ? "true" : "false"}
          data-cover-flying={immersiveAnimating && immersiveOrigin === "playerbar-cover" ? "true" : "false"}
          role={hasTrack ? "button" : undefined}
          tabIndex={hasTrack ? 0 : -1}
          aria-label={
            hasTrack
              ? immersiveOpen
                ? "收起沉浸播放页"
                : "展开沉浸播放页"
              : undefined
          }
          title={
            hasTrack
              ? immersiveOpen
                ? "点击收起沉浸播放页"
                : "点击展开沉浸播放页"
              : undefined
          }
          onClick={(event) => handleToggleImmersiveFromBar(event.currentTarget)}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              handleToggleImmersiveFromBar(event.currentTarget);
            }
          }}
        >
          <CrossfadeCover
            className={styles.cover}
            src={currentTrack.cover_url || "/assets/default_cover.webp"}
            alt=""
          />
          {hasTrack ? (
            <span className={styles.coverExpandHint} aria-hidden="true">
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                {immersiveOpen ? (
                  <path d="m6 9 6 6 6-6" />
                ) : (
                  <path d="m18 15-6-6-6 6" />
                )}
              </svg>
            </span>
          ) : null}
        </div>
        <div ref={barMetaRef} className={styles.meta}>
          <div className={styles.titleRow}>
            <span className={styles.title} title={currentTrack.title}>
              {currentTrack.title}
            </span>
            <span
              className={styles.miniQuality}
              data-gold={goldQuality ? "true" : "false"}
              title={qualityBadgeTooltip}
            >
              {miniQualityText}
            </span>
          </div>
          <div
            className={styles.sub}
            style={streamError || heartNotice ? { color: "var(--heart-active)" } : undefined}
            title={
              streamError ??
              heartNotice ??
              `${currentTrack.artist}${currentTrack.album ? ` · ${currentTrack.album}` : ""}`
            }
          >
            {streamError ?? heartNotice ? (
              <span className={styles.subNotice}>{streamError ?? heartNotice}</span>
            ) : (
              <>
                <ArtistLinks
                  track={currentTrack}
                  disabled={!hasTrack}
                  className={styles.subArtist}
                />
                {hasTrack && (currentTrack.album || (currentTrack.album_id ?? 0) > 0) ? (
                  <>
                    <span className={styles.subSep} aria-hidden="true">
                      ·
                    </span>
                    <AlbumLink track={currentTrack} className={styles.subAlbum} />
                  </>
                ) : null}
              </>
            )}
          </div>
        </div>
        <LongPressHeartButton
          track={hasTrack ? currentTrack : null}
          liked={currentLiked}
          className={styles.heartBtn}
          disabled={!hasTrack}
          title={currentLiked ? "取消喜欢（长按可添加到歌单）" : "喜欢当前曲目（长按可添加到歌单）"}
          onToggle={(id) => void toggleLike(id)}
        >
          <IconHeart filled={currentLiked} />
        </LongPressHeartButton>
      </div>

      <div ref={barTransportRef} className={styles.transport}>
        <div ref={barButtonsRef} className={styles.buttons}>
          <button
            type="button"
            className={styles.subCtrlBtn}
            data-mode={mode}
            data-active={mode !== "sequential" ? "true" : "false"}
            aria-label={`播放模式：${PLAY_MODE_LABEL[mode]}，点击切换`}
            title={`播放模式：${PLAY_MODE_LABEL[mode]}（点击切换）`}
            onClick={cycleMode}
          >
            {mode === "shuffle" ? <IconShuffle /> : <IconRepeat single={mode === "single"} />}
          </button>

          <button
            type="button"
            className={styles.iconBtn}
            aria-label="上一首"
            title="上一首"
            onClick={() => void prevTrack()}
          >
            <IconPrev />
          </button>

          <button
            type="button"
            className={styles.playBtn}
            data-playing={playing ? "true" : "false"}
            data-loading={loading ? "true" : "false"}
            aria-busy={loading || undefined}
            aria-label={loading ? "正在加载音源，点击取消" : playing ? "暂停" : "播放"}
            title={loading ? "正在加载音源（点击取消）" : playing ? "暂停" : "播放"}
            onClick={() => void togglePlay()}
          >
            {showBarSpectrum && !loading ? <BeatRipple /> : null}
            <span className={styles.playGlyph} data-visible={!playing && !loading ? "true" : "false"}>
              <IconPlay />
            </span>
            <span className={styles.pauseGlyph} data-visible={playing && !loading ? "true" : "false"}>
              <IconPause />
            </span>
            <span className={styles.loadingGlyph} data-visible={loading ? "true" : "false"}>
              <IconLoading />
            </span>
          </button>

          <button
            type="button"
            className={styles.iconBtn}
            aria-label="下一首"
            title="下一首"
            onClick={() => void nextTrack()}
          >
            <IconNext />
          </button>

          {immersiveLayout ? (
            <LongPressHeartButton
              track={hasTrack ? currentTrack : null}
              liked={currentLiked}
              className={styles.heartBtn}
              disabled={!hasTrack}
              title={currentLiked ? "取消喜欢（长按可添加到歌单）" : "喜欢当前曲目（长按可添加到歌单）"}
              onToggle={(id) => void toggleLike(id)}
            >
              <IconHeart filled={currentLiked} />
            </LongPressHeartButton>
          ) : (
            <button
              type="button"
              className={styles.subCtrlBtn}
              data-active={queueKind === "heart" ? "true" : "false"}
              aria-label="心动模式"
              title={
                queueKind === "heart"
                  ? `当前：心动队列 · ${heartSourceNote ?? HEART_MODE_INFO.short}`
                  : `开启心动模式 · ${HEART_MODE_INFO.short}`
              }
              onClick={triggerHeartQueue}
            >
              <IconPulse />
            </button>
          )}
        </div>

        <div ref={progressRowRef} className={styles.progressRow}>
          <span ref={curTimeRef} className={styles.time}>
            {formatDuration(dragPositionMs ?? lastPaintedPosRef.current)}
          </span>
          <div className={styles.progressTrackWrap}>
            {showBarSpectrum ? <PlayerBarSpectrum /> : null}
            <div
              ref={progressRef}
              className={styles.progressTrack}
              data-flat={isFlat ? "true" : "false"}
              data-dragging={isSeeking ? "true" : "false"}
              role="slider"
              tabIndex={0}
              aria-label="播放进度（拖动、点击或左右方向键跳转）"
              aria-valuemin={0}
              aria-valuemax={durationMs}
              aria-valuenow={Math.round(dragPositionMs ?? lastPaintedPosRef.current)}
              onPointerDown={handleSeekPointerDown}
              onPointerMove={handleSeekPointerMove}
              onPointerUp={handleSeekPointerUp}
              onPointerCancel={handleSeekPointerCancel}
              onLostPointerCapture={handleSeekLostPointerCapture}
              onClick={handleSeekClick}
              onKeyDown={handleSeekKey}
            >
              <div ref={fillRef} className={styles.progressFill} />
              <div ref={knobRef} className={styles.knobAnchor} aria-hidden="true">
                {isFlat ? (
                  <div className={styles.salonRider}>
                    <img
                      key={activeSalon.id}
                      className={styles.salonRiderImg}
                      src={activeSalon.asset}
                      alt=""
                      draggable={false}
                    />
                  </div>
                ) : (
                  <div className={styles.progressKnob} />
                )}
              </div>
            </div>
          </div>
          <span className={styles.time}>{formatDuration(durationMs)}</span>
        </div>
      </div>

      <div ref={barToolsRef} className={styles.tools}>
        {isFlat && !immersiveLayout ? (
          <button
            type="button"
            className={styles.salonSwitchBtn}
            title={`切换进度条领跑小伙伴（当前：${activeSalon.name} · ${activeSalon.desc}）`}
            aria-label={`当前沙龙伙伴：${activeSalon.name}，点击切换`}
            onClick={handleCycleSalon}
          >
            <img
              key={activeSalon.id}
              className={styles.salonSwitchIcon}
              src={activeSalon.asset}
              alt=""
              draggable={false}
            />
          </button>
        ) : null}

        <div
          className={styles.volumeAnchor}
          ref={volumeAnchorRef}
          onPointerEnter={handleVolumeHoverEnter}
          onPointerLeave={handleVolumeHoverLeave}
        >
          <button
            type="button"
            className={styles.volumeBtn}
            data-open={volumeOpen ? "true" : "false"}
            data-muted={volume <= 0.001 ? "true" : "false"}
            aria-label={`音量 ${Math.round(volume * 100)}%，点击调节或静音`}
            aria-haspopup="dialog"
            aria-expanded={volumeOpen}
            title={
              volume > 0.001
                ? `音量 ${Math.round(volume * 100)}%（悬停或点击调音，滚轮微调）`
                : "已静音（悬停调音，点击恢复音量）"
            }
            onClick={handleVolumeBtnClick}
            onWheel={handleVolumeWheel}
          >
            <IconVolume level={volume} />
          </button>

          {volumePresence.mounted ? (
            <AnchoredPopoverPortal
              anchorRef={volumeAnchorRef}
              popoverRef={volumePopoverRef}
              fallbackWidth={48}
              align="center"
              className={styles.volumePopover}
              presenceState={volumePresence.state}
              role="dialog"
              ariaLabel="音量调节"
              onTransitionEnd={volumePresence.onExitTransitionEnd}
              onPointerEnter={handleVolumeHoverEnter}
              onPointerLeave={handleVolumeHoverLeave}
              onWheel={handleVolumeWheel}
            >
              <span className={styles.volumePercent}>{Math.round(volume * 100)}%</span>
              <div
                ref={volumeTrackRef}
                className={styles.volumeTrack}
                data-dragging={volumeDragging ? "true" : "false"}
                role="slider"
                tabIndex={0}
                aria-label="音量滑块"
                aria-orientation="vertical"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(volume * 100)}
                onPointerDown={handleVolumeTrackPointerDown}
                onPointerMove={handleVolumeTrackPointerMove}
                onPointerUp={handleVolumeTrackPointerUp}
                onPointerCancel={handleVolumeTrackPointerUp}
                onKeyDown={handleVolumeTrackKeyDown}
              >
                <span className={styles.volumeRail} aria-hidden="true">
                  <span
                    className={styles.volumeFill}
                    style={{ height: `${Math.round(volume * 100)}%` }}
                  />
                </span>
                <span
                  className={styles.volumeThumb}
                  style={{ bottom: `${Math.round(volume * 100)}%` }}
                  aria-hidden="true"
                />
              </div>
              <button
                type="button"
                className={styles.volumeMuteBtn}
                data-muted={volume <= 0.001 ? "true" : "false"}
                aria-label={volume > 0.001 ? "静音" : "恢复音量"}
                title={volume > 0.001 ? "点击静音" : "点击恢复音量"}
                onClick={toggleMute}
              >
                <IconVolume level={volume} />
              </button>
            </AnchoredPopoverPortal>
          ) : null}
        </div>

        <div className={styles.sleepAnchor} ref={sleepAnchorRef}>
          <button
            type="button"
            className={styles.sleepBtn}
            data-active={sleepTimer.active ? "true" : "false"}
            data-open={sleepOpen ? "true" : "false"}
            title={
              sleepTimer.active
                ? `睡眠定时器：${sleepSummary}（点击调整或取消）`
                : "睡眠定时器（点击设置倒计时或播完当前曲暂停）"
            }
            aria-label={
              sleepTimer.active
                ? `睡眠定时器：${sleepSummary}，点击调整`
                : "睡眠定时器，点击设置"
            }
            aria-haspopup="dialog"
            aria-expanded={sleepOpen}
            onClick={() => {
              setQueueOpen(false);
              setQualityOpen(false);
              setSpeedOpen(false);
              setSignalOpen(false);
              closeVolumePopover();
              const next = !sleepOpen;
              setSleepOpen(next);
              if (next) void syncSleepTimerFromCore();
            }}
          >
            <IconSleepTimer />
            {sleepBadge ? <span className={styles.sleepCountdown}>{sleepBadge}</span> : null}
          </button>

          {sleepPresence.mounted ? (
            <AnchoredPopoverPortal
              anchorRef={sleepAnchorRef}
              popoverRef={sleepPopoverRef}
              fallbackWidth={252}
              className={styles.sleepPopover}
              presenceState={sleepPresence.state}
              role="dialog"
              ariaLabel="睡眠定时器"
              onTransitionEnd={sleepPresence.onExitTransitionEnd}
            >
              <div className={styles.sleepPopHead}>
                <span className={styles.sleepPopTitle}>睡眠定时器</span>
                <span
                  className={styles.sleepPopStatus}
                  data-active={sleepTimer.active ? "true" : "false"}
                >
                  {sleepTimer.active ? sleepBadge : "未开启"}
                </span>
              </div>

              <div className={styles.sleepPresetGrid} role="group" aria-label="快捷定时预设">
                {SLEEP_TIMER_PRESETS.map((minutes) => {
                  const selected =
                    sleepTimer.active &&
                    !isPureEndOfTrack &&
                    sleepTimer.duration_minutes === minutes;
                  return (
                    <button
                      key={minutes}
                      type="button"
                      className={styles.sleepPresetBtn}
                      data-active={selected ? "true" : "false"}
                      onClick={() => handleStartSleepPreset(minutes)}
                    >
                      {minutes} 分钟
                    </button>
                  );
                })}
              </div>

              <div className={styles.sleepCustomRow}>
                <input
                  type="number"
                  className={styles.sleepCustomInput}
                  min={SLEEP_TIMER_MIN_MINUTES}
                  max={SLEEP_TIMER_MAX_MINUTES}
                  value={customSleepMin}
                  aria-label="自定义分钟数"
                  placeholder="自定义"
                  onChange={(event) => setCustomSleepMin(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      handleStartCustomSleep();
                    }
                  }}
                />
                <span className={styles.sleepCustomUnit}>分钟</span>
                <button
                  type="button"
                  className={styles.sleepApplyBtn}
                  onClick={handleStartCustomSleep}
                >
                  开始
                </button>
              </div>

              <div className={styles.sleepActionRow}>
                <button
                  type="button"
                  className={styles.sleepActionBtn}
                  data-active={isPureEndOfTrack ? "true" : "false"}
                  onClick={() =>
                    void setSleepTimer({
                      enabled: true,
                      minutes: 0,
                      finishCurrentTrack: true,
                    })
                  }
                >
                  播完本首
                </button>
                {sleepTimer.active ? (
                  <>
                    <button
                      type="button"
                      className={styles.sleepActionBtn}
                      onClick={() => void setSleepTimer({ enabled: true, extendMinutes: 15 })}
                    >
                      +15 分钟
                    </button>
                    <button
                      type="button"
                      className={styles.sleepCancelBtn}
                      onClick={() => void cancelSleepTimer()}
                    >
                      关闭
                    </button>
                  </>
                ) : null}
              </div>

              <label className={styles.sleepFinishRow}>
                <input
                  type="checkbox"
                  checked={finishTrackPref}
                  onChange={(event) => handleToggleFinishTrack(event.target.checked)}
                />
                <span>到期后播完当前歌曲再暂停</span>
              </label>

              <div className={styles.sleepPopFoot}>
                {sleepTimer.active ? sleepSummary : "到期自动暂停并保存进度 · 托盘常驻有效"}
              </div>
            </AnchoredPopoverPortal>
          ) : null}
        </div>

        <div className={styles.speedAnchor} ref={speedAnchorRef}>
          <button
            type="button"
            className={styles.speedBadge}
            data-active={speedActive ? "true" : "false"}
            data-open={speedOpen ? "true" : "false"}
            title={`播放倍速：${formatPlaybackSpeed(playbackRate)}（点击调整，LumenBar 歌词时钟同步跟随）`}
            aria-label={`播放倍速 ${formatPlaybackSpeed(playbackRate)}，点击调整倍速`}
            aria-haspopup="listbox"
            aria-expanded={speedOpen}
            onClick={() => {
              setQueueOpen(false);
              setQualityOpen(false);
              setSleepOpen(false);
              setSignalOpen(false);
              closeVolumePopover();
              setSpeedOpen((v) => !v);
            }}
          >
            {formatPlaybackSpeed(playbackRate)}
          </button>

          {speedPresence.mounted ? (
            <AnchoredPopoverPortal
              anchorRef={speedAnchorRef}
              popoverRef={speedPopoverRef}
              fallbackWidth={212}
              className={styles.speedPopover}
              presenceState={speedPresence.state}
              role="dialog"
              ariaLabel="调整播放倍速"
              onTransitionEnd={speedPresence.onExitTransitionEnd}
            >
              <div className={styles.speedPopHead}>
                <span className={styles.speedPopTitle}>播放倍速</span>
                <span className={styles.speedPopVal}>{formatPlaybackSpeed(playbackRate)}</span>
              </div>
              <div className={styles.speedGrid} role="listbox" aria-label="常用倍速档位">
                {PLAYBACK_SPEED_PRESETS.map((rate) => {
                  const selected = Math.abs(playbackRate - rate) < 0.01;
                  return (
                    <button
                      key={rate}
                      type="button"
                      role="option"
                      aria-selected={selected}
                      className={styles.speedOpt}
                      data-active={selected ? "true" : "false"}
                      onClick={() => handleSelectSpeed(rate)}
                    >
                      {formatPlaybackSpeed(rate)}
                    </button>
                  );
                })}
              </div>
              <label className={styles.speedKeepRow}>
                <input
                  type="checkbox"
                  checked={keepSpeedOnTrackChange}
                  onChange={(event) => {
                    const keep = event.target.checked;
                    useSettingsStore.getState().update(
                      {
                        keep_speed_on_track_change: keep,
                        playback_speed: keep ? playbackRate : 1.0,
                      },
                      { skipRuntime: true }
                    );
                  }}
                />
                <span>切歌时保持当前倍速</span>
              </label>
            </AnchoredPopoverPortal>
          ) : null}
        </div>

        {!immersiveLayout ? (
          <div className={styles.signalAnchor} ref={signalAnchorRef}>
            <button
              type="button"
              className={styles.signalBtn}
              data-tone={signalToneAttr}
              data-open={signalOpen ? "true" : "false"}
              title={`音频信号链路：${signalToneLabel} · ${activeSignalPath.summary}（点击查看完整路径）`}
              aria-label={`音频信号链路：${signalToneLabel}，点击查看实时路径`}
              aria-haspopup="dialog"
              aria-expanded={signalOpen}
              onClick={() => {
                setQueueOpen(false);
                setQualityOpen(false);
                setSpeedOpen(false);
                setSleepOpen(false);
                closeVolumePopover();
                setSignalOpen((v) => !v);
              }}
            >
              <span className={styles.signalDot} data-tone={signalToneAttr} aria-hidden="true" />
            </button>

            {signalPresence.mounted ? (
              <Suspense fallback={null}>
                <SignalPathPopover
                  path={activeSignalPath}
                  loading={signalLoading}
                  devices={audioDevices}
                  activeDeviceId={activeAudioDevice}
                  devicesLoading={audioDevicesLoading}
                  fallbackNotice={audioFallbackNotice}
                  presenceState={signalPresence.state}
                  onTransitionEnd={signalPresence.onExitTransitionEnd}
                  anchorRef={signalAnchorRef}
                  popoverRef={signalPopoverRef}
                  onSelectDevice={(id) => void handleSelectAudioDevice(id)}
                  onRefresh={() => {
                    void refreshAudioDevices();
                    void fetchSignalPath();
                  }}
                  onOpenAudioSettings={() => {
                    setSignalOpen(false);
                    navigate("settings");
                  }}
                  onOpenDiagnostics={() => {
                    setSignalOpen(false);
                    setDiagOpen(true);
                  }}
                />
              </Suspense>
            ) : null}
          </div>
        ) : null}

        <div className={styles.qualityAnchor} ref={qualityAnchorRef}>
          <button
            type="button"
            className={styles.qualityBadge}
            data-gold={goldQuality ? "true" : "false"}
            data-loading={loading ? "true" : "false"}
            data-open={qualityOpen ? "true" : "false"}
            title={qualityBadgeTooltip}
            aria-label={qualityBadgeTooltip}
            aria-haspopup="listbox"
            aria-expanded={qualityOpen}
            onClick={() => {
              setQueueOpen(false);
              setSignalOpen(false);
              setSpeedOpen(false);
              setSleepOpen(false);
              closeVolumePopover();
              setQualityOpen((v) => !v);
            }}
          >
            <span className={styles.qualityMain}>{badgeMainText}</span>
            <span className={styles.qualitySpec}>{badgeSpecText}</span>
          </button>

          {qualityPresence.mounted ? (
            <AnchoredPopoverPortal
              anchorRef={qualityAnchorRef}
              popoverRef={qualityPopoverRef}
              fallbackWidth={286}
              className={styles.qualityPopover}
              presenceState={qualityPresence.state}
              role="listbox"
              ariaLabel="选择播放音质"
              onTransitionEnd={qualityPresence.onExitTransitionEnd}
            >
              <div className={styles.qualityPopHead}>
                <span className={styles.qualityPopTitle}>音质选择</span>
                <span className={styles.qualityPopActual}>{actualStreamBadge}</span>
              </div>
              <div className={styles.qualityPopSummary}>
                <span>全局偏好：{preferredSpec.title}</span>
                {prefFallbackHint ? (
                  <span className={styles.qualityPopFallback}>{prefFallbackHint}</span>
                ) : null}
              </div>
              <div className={styles.qualityOptions}>
                {playableLevels.map((level) => {
                  const spec = QUALITY_SPECS[level];
                  const isPreferred = level === quality;
                  const isActual = actualPlayingLevel === level;
                  const active = isActual || (actualPlayingLevel === null && level === effectiveTrackLevel);
                  const lossless = isLosslessGrade(QUALITY_LABEL[level]);
                  const rowSpec =
                    isActual && realStreamDetail ? realStreamDetail : spec.spec;
                  return (
                    <button
                      key={level}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={styles.qualityOption}
                      data-active={active ? "true" : "false"}
                      data-gold={lossless ? "true" : "false"}
                      onClick={() => handleSelectQuality(level)}
                    >
                      <span className={styles.qualityOptBody}>
                        <span className={styles.qualityOptTop}>
                          <span className={styles.qualityOptTitle}>{spec.title}</span>
                          <span
                            className={styles.qualityOptSpec}
                            data-gold={lossless ? "true" : "false"}
                          >
                            {rowSpec}
                          </span>
                          {isActual ? (
                            <span className={styles.qualityOptTag} data-kind="actual">
                              播放中
                            </span>
                          ) : null}
                          {isPreferred ? (
                            <span className={styles.qualityOptTag} data-kind="pref">
                              偏好
                            </span>
                          ) : null}
                        </span>
                        <span className={styles.qualityOptDesc}>{spec.desc}</span>
                      </span>
                      <span className={styles.qualityOptCheck} aria-hidden="true">
                        {active ? "✓" : ""}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className={styles.qualityPopFoot}>
                <span>{engineLabel}</span>
                <span>
                  {hasExplicitPlayable ? "仅列出当前曲目可播档位" : "切换后当前在线曲目将无缝重载"}
                </span>
              </div>
            </AnchoredPopoverPortal>
          ) : null}
        </div>

        <button
          type="button"
          className={styles.commentBtn}
          data-active={
            commentsOpen && commentsResourceKind === "song" && commentsResourceId === currentTrack.id
              ? "true"
              : "false"
          }
          disabled={!hasTrack}
          aria-label="歌曲评论"
          aria-expanded={commentsOpen}
          title={hasTrack ? "查看当前歌曲评论（只读）" : "播放歌曲后查看评论"}
          onClick={() => {
            if (!hasTrack) return;
            setQueueOpen(false);
            setQualityOpen(false);
            setSignalOpen(false);
            setSpeedOpen(false);
            setSleepOpen(false);
            closeVolumePopover();
            const cs = useCommentsStore.getState();
            if (
              cs.drawerOpen &&
              cs.resourceKind === "song" &&
              cs.resourceId === currentTrack.id
            ) {
              cs.closeDrawer();
            } else {
              cs.openDrawer({
                resourceKind: "song",
                resourceId: currentTrack.id,
                title: currentTrack.title,
                subtitle: currentTrack.artist,
              });
            }
          }}
        >
          <IconComment />
        </button>

        <div className={styles.queueAnchor} ref={queueAnchorRef}>
          <button
            type="button"
            className={styles.queueBtn}
            data-active={queueOpen ? "true" : "false"}
            data-stop-after={stopAfterCurrent ? "true" : "false"}
            aria-label="播放列表"
            aria-expanded={queueOpen}
            title={`当前播放队列（${queue.length} 首${mode === "shuffle" ? " · 已随机打乱" : ""}${stopAfterCurrent ? " · 播完当前曲目后停止" : ""}）`}
            onClick={() => {
              setQualityOpen(false);
              setSignalOpen(false);
              setSpeedOpen(false);
              setSleepOpen(false);
              closeVolumePopover();
              const next = !queueOpen;
              setQueueOpen(next);
              if (next) void syncQueueFromCore();
            }}
          >
            <IconQueue />
          </button>

          {queuePresence.mounted ? (
            <AnchoredPopoverPortal
              anchorRef={queueAnchorRef}
              popoverRef={queuePopoverRef}
              fallbackWidth={316}
              className={styles.queuePopover}
              presenceState={queuePresence.state}
              role="region"
              ariaLabel="当前播放列表"
              onTransitionEnd={queuePresence.onExitTransitionEnd}
            >
              <div className={styles.queueHead}>
                <span className={styles.queueTitle}>
                  {queueKind === "heart" ? "心动队列" : "播放列表"} · {queue.length} 首
                  {mode === "shuffle" ? <span className={styles.queueShuffleTag}>随机序</span> : null}
                  {continuousPlay && mode !== "single" ? (
                    <span className={styles.queueShuffleTag} title="队尾自动推荐相似歌曲续播已开启">
                      续播
                    </span>
                  ) : null}
                </span>
                <span className={styles.queueHeadRight}>
                  {queue.some((t) => t.id === currentTrack.id) ? (
                    <button
                      type="button"
                      className={styles.queueLocateBtn}
                      title="定位到当前播放歌曲"
                      aria-label="定位到当前播放歌曲"
                      onClick={() =>
                        centerQueueActiveRow(isSpatialMotionDisabled() ? "auto" : "smooth")
                      }
                    >
                      <IconLocate />
                    </button>
                  ) : null}
                  <span className={styles.queueEngine}>{engineLabel}</span>
                </span>
              </div>
              <div className={styles.queueCtrlBar}>
                <button
                  type="button"
                  className={styles.queueStopBtn}
                  data-active={stopAfterCurrent ? "true" : "false"}
                  aria-pressed={stopAfterCurrent}
                  title="播完当前曲目后自动停止播放（快捷键 Alt+S）"
                  onClick={() => void toggleStopAfterCurrent()}
                >
                  <span className={styles.queueStopDot} aria-hidden="true" />
                  <span>{stopAfterCurrent ? "播完本首后停止 · 开" : "播完当前曲目后停止"}</span>
                </button>
                <button
                  type="button"
                  className={styles.queueClearBtn}
                  data-confirm={clearQueueConfirm ? "true" : "false"}
                  disabled={queueBusy || queue.length === 0}
                  title={
                    clearQueueConfirm
                      ? "再次点击确认清空队列（不中断当前播放）"
                      : "清空待播队列（不中断当前播放）"
                  }
                  onClick={() => {
                    if (queueBusy || queue.length === 0) return;
                    if (!clearQueueConfirm) {
                      setClearQueueConfirm(true);
                      if (clearConfirmTimerRef.current) clearTimeout(clearConfirmTimerRef.current);
                      clearConfirmTimerRef.current = setTimeout(() => {
                        setClearQueueConfirm(false);
                        clearConfirmTimerRef.current = null;
                      }, 3200);
                      return;
                    }
                    setClearQueueConfirm(false);
                    if (clearConfirmTimerRef.current) {
                      clearTimeout(clearConfirmTimerRef.current);
                      clearConfirmTimerRef.current = null;
                    }
                    void clearQueue();
                  }}
                >
                  {clearQueueConfirm ? "确认清空" : "清空队列"}
                </button>
              </div>
              {queueKind === "heart" ? (
                <div className={styles.heartSourceBanner} title={HEART_MODE_INFO.detail}>
                  <span className={styles.heartSourceTag}>心动来源</span>
                  <span className={styles.heartSourceText}>
                    {heartSourceNote ?? HEART_MODE_INFO.short}
                  </span>
                </div>
              ) : null}
              <div ref={queueListRef} className={styles.queueList}>
                {queue.length === 0 ? (
                  <div className={styles.queueEmpty}>当前播放队列为空</div>
                ) : (
                  queue.map((t, idx) => {
                    const active = idx === activeQueueIndex;
                    return (
                      <div
                        key={`${t.id}-${idx}`}
                        ref={active ? queueActiveRowRef : undefined}
                        role="button"
                        tabIndex={0}
                        className={styles.queueRow}
                        data-active={active ? "true" : "false"}
                        onClick={() => {
                          void selectTrack(t);
                          setQueueOpen(false);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            void selectTrack(t);
                            setQueueOpen(false);
                          }
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          openTrackMenu({
                            track: t,
                            x: e.clientX,
                            y: e.clientY,
                            source: "queue",
                            inQueue: true,
                          });
                        }}
                      >
                        <span className={styles.queueIdx}>
                          {active ? <PlayingBars playing={playing} /> : String(idx + 1).padStart(2, "0")}
                        </span>
                        <span className={styles.queueName}>{t.title}</span>
                        <span className={styles.queueArtist}>{t.artist}</span>
                        <button
                          type="button"
                          className={styles.queueRemoveBtn}
                          disabled={queueBusy}
                          aria-label={`从队列移除 ${t.title}`}
                          title="从队列移除"
                          onClick={(e) => {
                            e.stopPropagation();
                            void removeQueueItem(t.id);
                          }}
                        >
                          <svg viewBox="0 0 16 16" width="11" height="11" aria-hidden="true">
                            <path
                              d="m4.5 4.5 7 7M11.5 4.5l-7 7"
                              stroke="currentColor"
                              strokeWidth="1.5"
                              strokeLinecap="round"
                            />
                          </svg>
                        </button>
                      </div>
                    );
                  })
                )}
              </div>
            </AnchoredPopoverPortal>
          ) : null}
        </div>
      </div>
    </footer>
    {diagPresence.mounted ? (
      <Suspense fallback={null}>
        <AudioDiagnosticsModal
          open={diagOpen}
          presenceState={diagPresence.state}
          onTransitionEnd={diagPresence.onExitTransitionEnd}
          onClose={() => setDiagOpen(false)}
          onAfterFix={() => {
            void refreshAudioDevices();
            void fetchSignalPath();
          }}
        />
      </Suspense>
    ) : null}
    </>
  );
}
