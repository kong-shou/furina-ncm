import { useCallback, useEffect, useRef, useState, type TransitionEventHandler } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { useInert, useLazyEntrance, type PresenceState } from "../hooks/useAnimatedPresence";
import { buildDemoAudioDiagnostics } from "../lib/diagnostics";
import { isTauri } from "../lib/env";
import type { AudioDiagnosticsReport, DiagnosticAction } from "../lib/models";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import { useSettingsStore } from "../stores/settings";
import styles from "./AudioDiagnosticsModal.module.css";

interface AudioDiagnosticsModalProps {
  open: boolean;
  presenceState?: PresenceState;
  onTransitionEnd?: TransitionEventHandler<HTMLDivElement>;
  onClose: () => void;
  onAfterFix?: () => void;
}

const STATUS_BADGE: Record<AudioDiagnosticsReport["overall_status"], string> = {
  ok: "全部正常",
  warning: "存在提醒",
  error: "发现异常",
};

export function AudioDiagnosticsModal({
  open,
  presenceState = "open",
  onTransitionEnd,
  onClose,
  onAfterFix,
}: AudioDiagnosticsModalProps) {
  const effectiveState = useLazyEntrance(presenceState);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useInert(overlayRef, effectiveState === "closing");
  const [report, setReport] = useState<AudioDiagnosticsReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [fixing, setFixing] = useState<DiagnosticAction | null>(null);
  const [showRaw, setShowRaw] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadDiagnostics = useCallback(async () => {
    setError(null);
    if (!isTauri()) {
      const p = usePlayerStore.getState();
      const s = useSettingsStore.getState();
      const lib = useLibraryStore.getState();
      const hwCount = s.audioDevices.filter((d) => !d.is_auto).length;
      setReport(
        buildDemoAudioDiagnostics({
          mpvLoaded: p.mpvLoaded,
          playing: p.playing,
          hasTrack: p.currentTrack.id > 0,
          volume: p.volume,
          audioExclusive: s.audio_exclusive,
          preferredDevice: s.audio_device,
          activeDevice: s.activeAudioDevice,
          activeDeviceLabel: s.activeAudioDeviceLabel,
          deviceCount: hwCount,
          fallbackNotice: s.audioFallbackNotice,
          eq: s.eq,
          replaygainMode: s.replaygain_mode,
          playbackRate: p.playbackRate,
          streamError: p.streamError,
          loggedIn: lib.authStatus === "logged_in",
        })
      );
      return;
    }
    setLoading(true);
    try {
      const next = await invoke<AudioDiagnosticsReport>("get_audio_diagnostics");
      setReport(next);
    } catch (err) {
      setError(typeof err === "string" ? err : "读取音频诊断信息失败");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setFeedback(null);
    setError(null);
    void loadDiagnostics();
  }, [open, loadDiagnostics]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const handleApplyFix = async (action: DiagnosticAction) => {
    setFixing(action);
    setFeedback(null);
    setError(null);
    try {
      if (!isTauri()) {
        if (action === "unmute_and_restore_volume") {
          await usePlayerStore.getState().setVolume(0.8);
        } else if (action === "disable_exclusive") {
          useSettingsStore.getState().update({ audio_exclusive: false }, { skipRuntime: true });
        } else if (action === "reset_device_to_auto") {
          await useSettingsStore.getState().selectAudioDevice("auto");
        } else if (action === "bypass_eq") {
          const cur = useSettingsStore.getState().eq;
          useSettingsStore.getState().updateEq({ ...cur, enabled: false }, { immediate: true });
        }
        await loadDiagnostics();
        setFeedback("已执行一步修复并刷新排查结果");
        onAfterFix?.();
        return;
      }

      const next = await invoke<AudioDiagnosticsReport>("apply_audio_diagnostic_fix", {
        action,
      });
      setReport(next);
      // Sync frontend stores with persisted / runtime changes
      await Promise.all([
        useSettingsStore.getState().hydrate(),
        usePlayerStore.getState().hydrateFromCore(),
      ]);
      setFeedback("已执行一步修复并更新音频状态");
      onAfterFix?.();
    } catch (err) {
      setError(typeof err === "string" ? err : "执行修复失败");
    } finally {
      setFixing(null);
    }
  };

  const handleCopySummary = async () => {
    if (!report) return;
    try {
      await navigator.clipboard.writeText(report.summary_text);
      setFeedback("已复制脱敏诊断摘要到剪贴板（不含任何 Cookie / 登录凭据）");
      setError(null);
    } catch {
      setShowRaw(true);
      setError("剪贴板写入受限，已展开下方文本供手动复制");
    }
  };

  const handleExportFile = async () => {
    if (!report) return;
    setError(null);
    if (!isTauri()) {
      const blob = new Blob([report.summary_text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = "FurinaNCM-Audio-Diagnostics.txt";
      a.click();
      URL.revokeObjectURL(url);
      setFeedback("已导出脱敏诊断日志（FurinaNCM-Audio-Diagnostics.txt）");
      return;
    }
    try {
      const savedPath = await invoke<string | null>("export_audio_diagnostics_file");
      if (savedPath) {
        setFeedback(`已导出脱敏诊断日志：${savedPath}`);
      }
    } catch (err) {
      setError(typeof err === "string" ? err : "导出诊断日志失败");
    }
  };

  if (!open && effectiveState !== "closing") return null;

  const content = (
    <div
      ref={overlayRef}
      className={styles.overlay}
      data-state={effectiveState}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && effectiveState !== "closing") onClose();
      }}
    >
      <div
        className={styles.dialog}
        data-state={effectiveState}
        role="dialog"
        aria-modal="true"
        aria-label="音频无声快速排查与诊断导出"
        onTransitionEnd={onTransitionEnd}
      >
        <header className={styles.head}>
          <div className={styles.headLeft}>
            <div className={styles.titleRow}>
              <h2 className={styles.title}>音频无声快速排查向导</h2>
              {report ? (
                <span className={styles.overallChip} data-status={report.overall_status}>
                  {STATUS_BADGE[report.overall_status]}
                </span>
              ) : null}
            </div>
            <p className={styles.subtitle}>
              {report?.headline ?? "正在按需读取 libmpv 与 WASAPI 音频管线状态…"}
            </p>
          </div>
          <div className={styles.headActions}>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={loading || fixing !== null}
              onClick={() => void loadDiagnostics()}
            >
              {loading ? "检测中…" : "重新检测"}
            </button>
            <button
              type="button"
              className={styles.closeBtn}
              aria-label="关闭排查向导"
              onClick={onClose}
            >
              ✕
            </button>
          </div>
        </header>

        <div className={styles.body}>
          {report ? (
            <ul className={styles.checkList}>
              {report.checks.map((item) => (
                <li
                  key={item.id}
                  className={styles.checkCard}
                  data-status={item.status}
                >
                  <div className={styles.checkMain}>
                    <div className={styles.checkHead}>
                      <span
                        className={styles.statusDot}
                        data-status={item.status}
                        aria-hidden="true"
                      />
                      <span className={styles.checkTitle}>{item.title}</span>
                    </div>
                    <div className={styles.checkSummary}>{item.summary}</div>
                    <div className={styles.checkDetail}>{item.detail}</div>
                  </div>
                  {item.action && item.action_label ? (
                    <button
                      type="button"
                      className={styles.fixBtn}
                      data-status={item.status}
                      disabled={fixing !== null}
                      onClick={() => void handleApplyFix(item.action!)}
                    >
                      {fixing === item.action ? "修复中…" : item.action_label}
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}

          {feedback ? (
            <div className={styles.noticeOk} role="status">
              {feedback}
            </div>
          ) : null}
          {error ? (
            <div className={styles.noticeErr} role="alert">
              {error}
            </div>
          ) : null}

          {report && showRaw ? (
            <pre className={styles.rawPreview}>{report.summary_text}</pre>
          ) : null}
        </div>

        <footer className={styles.foot}>
          <span className={styles.privacyNote}>
            导出内容已严格脱敏，绝不包含 MUSIC_U、Cookie 或账号会话凭据
          </span>
          <div className={styles.footBtns}>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={!report}
              onClick={() => setShowRaw((v) => !v)}
            >
              {showRaw ? "收起摘要" : "预览摘要"}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={!report}
              onClick={() => void handleCopySummary()}
            >
              复制诊断摘要
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={!report}
              onClick={() => void handleExportFile()}
            >
              导出脱敏日志 (.txt)
            </button>
          </div>
        </footer>
      </div>
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}
