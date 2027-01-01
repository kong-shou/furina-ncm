import type { RefObject, TransitionEventHandler } from "react";
import type { AudioDeviceInfo, AudioSignalPath, SignalTone } from "../lib/models";
import { useLazyEntrance, type PresenceState } from "../hooks/useAnimatedPresence";
import { AnchoredPopoverPortal } from "./AnchoredPopoverPortal";
import styles from "./SignalPathPopover.module.css";

interface SignalPathPopoverProps {
  path: AudioSignalPath;
  loading: boolean;
  devices: AudioDeviceInfo[];
  activeDeviceId: string;
  devicesLoading: boolean;
  fallbackNotice: string | null;
  presenceState?: PresenceState;
  onTransitionEnd?: TransitionEventHandler<HTMLDivElement>;
  anchorRef?: RefObject<HTMLElement | null>;
  popoverRef?: RefObject<HTMLDivElement | null>;
  onSelectDevice: (deviceId: string) => void;
  onRefresh: () => void;
  onOpenAudioSettings: () => void;
  onOpenDiagnostics: () => void;
}

const POPOVER_WIDTH = 342;

function StageIcon({ stage }: { stage: string }) {
  switch (stage) {
    case "source":
      return (
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <circle cx="12" cy="12" r="8" />
          <circle cx="12" cy="12" r="2.4" />
        </svg>
      );
    case "decode":
      return (
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="4.5" y="5.5" width="15" height="13" rx="2.5" />
          <path d="M9 10v4M12 8.5v7M15 10.5v3" />
        </svg>
      );
    case "dsp":
      return (
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M4 8h16M4 16h16" />
          <circle cx="9" cy="8" r="2.2" fill="currentColor" />
          <circle cx="15" cy="16" r="2.2" fill="currentColor" />
        </svg>
      );
    case "resample":
      return (
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M3.5 12c2-5 4-5 6 0s4 5 6 0 3.5-4.5 5 0" />
        </svg>
      );
    default:
      return (
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M5 10.5h3.5L13 6.5v11l-4.5-4H5z" />
          <path d="M16.2 9.2a4.2 4.2 0 0 1 0 5.6M18.6 7a7.2 7.2 0 0 1 0 10" />
        </svg>
      );
  }
}

function IconRefresh() {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 11a8 8 0 1 0 2 5.3" />
      <path d="M20 5v6h-6" />
    </svg>
  );
}

function toneAttr(tone: SignalTone, isIdle: boolean): string {
  return isIdle ? "idle" : tone;
}

/**
 * Roon 风格 5 段实时音频信号链路浮层：
 * 音源 → 解码 → DSP 处理 → 重采样检测 → 输出设备
 * 严格遵循 1px 香槟金细边、零实时 backdrop-filter 与四套主题兼容。
 */
export function SignalPathPopover({
  path,
  loading,
  devices,
  activeDeviceId,
  devicesLoading,
  fallbackNotice,
  presenceState = "open",
  onTransitionEnd,
  anchorRef,
  popoverRef,
  onSelectDevice,
  onRefresh,
  onOpenAudioSettings,
  onOpenDiagnostics,
}: SignalPathPopoverProps) {
  const effectiveState = useLazyEntrance(presenceState);
  const headTone = toneAttr(path.overall_tone, path.is_idle);
  const effectiveAdvice = path.advice ?? fallbackNotice;
  const showSettingsShortcut =
    Boolean(effectiveAdvice) && /WASAPI|独占|设置|设备/.test(effectiveAdvice ?? "");
  const selectedValue = devices.some((d) => d.id === activeDeviceId)
    ? activeDeviceId
    : "auto";

  return (
    <AnchoredPopoverPortal
      anchorRef={anchorRef}
      popoverRef={popoverRef}
      fallbackWidth={POPOVER_WIDTH}
      placement="top"
      align="right"
      className={styles.popover}
      presenceState={effectiveState}
      dataTone={headTone}
      role="dialog"
      ariaLabel="音频信号链路"
      onTransitionEnd={onTransitionEnd}
    >
      <div className={styles.head}>
        <div className={styles.headLeft}>
          <span className={styles.headDot} data-tone={headTone} aria-hidden="true" />
          <div className={styles.headText}>
            <div className={styles.headTitleRow}>
              <span className={styles.headTitle}>音频信号链路</span>
              <span className={styles.statusChip} data-tone={headTone}>
                {path.overall_label}
              </span>
            </div>
            <div className={styles.headSummary} title={path.summary}>
              {path.summary}
            </div>
          </div>
        </div>
        <button
          type="button"
          className={styles.refreshBtn}
          data-loading={loading ? "true" : "false"}
          title="重新读取实时音频管线参数"
          aria-label="刷新信号链路"
          onClick={onRefresh}
        >
          <IconRefresh />
        </button>
      </div>

      <ol className={styles.chain}>
        {path.nodes.map((node, index) => {
          const isLast = index === path.nodes.length - 1;
          const nodeTone = path.is_idle && node.stage === "source" ? "idle" : node.tone;
          return (
            <li key={node.stage} className={styles.node}>
              <div className={styles.rail} aria-hidden="true">
                <span className={styles.nodeIcon} data-tone={nodeTone}>
                  <StageIcon stage={node.stage} />
                </span>
                {!isLast ? <span className={styles.connector} data-tone={nodeTone} /> : null}
              </div>
              <div className={styles.nodeBody}>
                <div className={styles.nodeTop}>
                  <span className={styles.nodeLabel}>{node.label}</span>
                  <span className={styles.nodeDot} data-tone={nodeTone} aria-hidden="true" />
                </div>
                <div className={styles.nodeHeadline}>{node.headline}</div>
                <div className={styles.nodeDetail}>{node.detail}</div>
              </div>
            </li>
          );
        })}
      </ol>

      {devices.length > 0 ? (
        <div className={styles.deviceBar}>
          <span className={styles.deviceBarLabel}>切换输出</span>
          <select
            className={styles.deviceSelect}
            aria-label="快捷切换音频输出设备"
            value={selectedValue}
            disabled={devicesLoading}
            onChange={(event) => onSelectDevice(event.target.value)}
          >
            {devices.map((dev) => (
              <option key={dev.id} value={dev.id}>
                {dev.label}
              </option>
            ))}
          </select>
        </div>
      ) : null}

      {effectiveAdvice ? (
        <div className={styles.adviceBar} data-tone={fallbackNotice ? "resampled" : headTone}>
          <span className={styles.adviceText}>{effectiveAdvice}</span>
          {showSettingsShortcut ? (
            <button
              type="button"
              className={styles.settingsLink}
              onClick={onOpenAudioSettings}
            >
              音频设置
            </button>
          ) : null}
        </div>
      ) : null}

      <div className={styles.foot}>
        <span>{path.raw.mpv_loaded ? "libmpv 实时快照" : "WebAudio / 预览模式"}</span>
        <button
          type="button"
          className={styles.diagBtn}
          data-highlight={headTone === "degraded" ? "true" : "false"}
          onClick={onOpenDiagnostics}
        >
          无声排查 / 诊断
        </button>
      </div>
    </AnchoredPopoverPortal>
  );
}
