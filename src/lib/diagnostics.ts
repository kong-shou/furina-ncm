import type {
  AudioDiagnosticsReport,
  DiagnosticCheckItem,
  DiagnosticStatus,
  EqConfig,
} from "./models";
import { activeEqBandCount, effectivePreampDb } from "./eq";

/** Scrub credential-like fields and local OS usernames from diagnostic text. */
export function redactDiagnosticText(raw: string): string {
  return raw
    .replace(/([\\/][Uu]sers[\\/])[^\\/\s"';,]+/g, "$1<user>")
    .replace(
      /\b(MUSIC_U|__csrf|Bearer|session_token|encSecKey|password|secret)(\s*[:=]\s*|\s+)([^\s;&"'`\r\n]+)/gi,
      "$1$2<REDACTED>"
    )
    .replace(
      /\b(Set-Cookie|Cookie|Authorization)(\s*[:=]\s*)([^\r\n]+)/gi,
      "$1$2<REDACTED>"
    );
}

export interface DemoDiagnosticsParams {
  mpvLoaded: boolean;
  playing: boolean;
  hasTrack: boolean;
  volume: number;
  audioExclusive: boolean;
  preferredDevice: string;
  activeDevice: string;
  activeDeviceLabel: string;
  deviceCount: number;
  fallbackNotice: string | null;
  eq: EqConfig;
  replaygainMode: string;
  playbackRate: number;
  streamError: string | null;
  loggedIn: boolean;
}

/** Browser-preview & test mirror of Rust `build_audio_diagnostics`. */
export function buildDemoAudioDiagnostics(
  params: DemoDiagnosticsParams
): AudioDiagnosticsReport {
  const volumePct = Math.round(Math.min(1, Math.max(0, params.volume)) * 100);
  const checks: DiagnosticCheckItem[] = [];

  checks.push(
    params.mpvLoaded
      ? {
          id: "mpv_engine",
          title: "libmpv 音频内核",
          status: "ok",
          summary: "libmpv 已加载 · 后端 WASAPI",
          detail: "浏览器预览模拟态（桌面端直读真实 libmpv-2.dll 状态）",
          action: null,
          action_label: null,
        }
      : {
          id: "mpv_engine",
          title: "libmpv 音频内核",
          status: "warning",
          summary: "当前为浏览器 / WebAudio 预览模式",
          detail: "桌面端放置 64 位 libmpv-2.dll 后可使用 WASAPI 独占、参数 EQ 与 ReplayGain。",
          action: null,
          action_label: null,
        }
  );

  if (volumePct === 0) {
    checks.push({
      id: "volume_mute",
      title: "应用音量与静音状态",
      status: "error",
      summary: "应用音量当前为 0%",
      detail: "音量为 0% 会直接导致无声；点击右侧按钮可立即恢复至 80% 音量。",
      action: "unmute_and_restore_volume",
      action_label: "恢复 80% 音量",
    });
  } else {
    checks.push({
      id: "volume_mute",
      title: "应用音量与静音状态",
      status: "ok",
      summary: `未静音 · 应用音量 ${volumePct}%`,
      detail: "如仍无声，请检查系统音量合成器是否单独静音。",
      action: null,
      action_label: null,
    });
  }

  const deviceFallback =
    params.preferredDevice !== "auto" && params.activeDevice === "auto";
  checks.push(
    deviceFallback
      ? {
          id: "output_device",
          title: "WASAPI 输出设备",
          status: "warning",
          summary: `偏好设备未连接，当前已回退至「${params.activeDeviceLabel}」`,
          detail: "外接设备拔出后已自动回退默认设备，也可一键切回系统默认。",
          action: "reset_device_to_auto",
          action_label: "切回系统默认",
        }
      : {
          id: "output_device",
          title: "WASAPI 输出设备",
          status: "ok",
          summary: `${params.activeDeviceLabel}（已识别 ${params.deviceCount} 个硬件端点）`,
          detail: params.fallbackNotice ?? "输出设备在线可用。",
          action: params.activeDevice !== "auto" ? "reset_device_to_auto" : null,
          action_label: params.activeDevice !== "auto" ? "切回默认设备" : null,
        }
  );

  const exclusiveConflict = Boolean(
    params.fallbackNotice && params.fallbackNotice.includes("独占")
  );
  if (exclusiveConflict) {
    checks.push({
      id: "wasapi_exclusive",
      title: "WASAPI 独占冲突检测",
      status: "warning",
      summary: "检测到 WASAPI 独占冲突，已自动降级到共享模式",
      detail: "其他软件可能占用了声卡独占权限，建议关闭独占开关以稳定出声。",
      action: "disable_exclusive",
      action_label: "关闭独占模式",
    });
  } else if (params.audioExclusive) {
    checks.push({
      id: "wasapi_exclusive",
      title: "WASAPI 独占冲突检测",
      status: "ok",
      summary: "WASAPI 独占直通已开启",
      detail: "如切换其他程序导致无声，可一键退回共享模式。",
      action: "disable_exclusive",
      action_label: "退回共享模式",
    });
  } else {
    checks.push({
      id: "wasapi_exclusive",
      title: "WASAPI 独占冲突检测",
      status: "ok",
      summary: "当前为 Windows 共享输出模式（兼容性最佳）",
      detail: "不会与其他软件产生独占冲突。",
      action: null,
      action_label: null,
    });
  }

  const eqActive = activeEqBandCount(params.eq);
  const effPreamp = effectivePreampDb(params.eq);
  if (params.eq.enabled && effPreamp <= -15) {
    checks.push({
      id: "dsp_chain",
      title: "EQ / 响度增益链路",
      status: "warning",
      summary: `EQ 前置衰减较大（${effPreamp.toFixed(1)} dB）`,
      detail: "过大的负向 Preamp 会显著降低音量，可尝试一键旁通 EQ 对比听感。",
      action: "bypass_eq",
      action_label: "一键旁通 EQ",
    });
  } else if (params.eq.enabled && eqActive > 0) {
    checks.push({
      id: "dsp_chain",
      title: "EQ / 响度增益链路",
      status: "ok",
      summary: `参数 EQ 已启用（${params.eq.preset_name} · ${eqActive} 段 · 前置 ${effPreamp >= 0 ? "+" : ""}${effPreamp.toFixed(1)} dB）`,
      detail: "如怀疑滤波器异常，可一键旁通 EQ。",
      action: "bypass_eq",
      action_label: "旁通 EQ",
    });
  } else {
    checks.push({
      id: "dsp_chain",
      title: "EQ / 响度增益链路",
      status: "ok",
      summary: `参数 EQ 已旁通 · ReplayGain=${params.replaygainMode}`,
      detail: "DSP 环节正常，无额外衰减风险。",
      action: null,
      action_label: null,
    });
  }

  checks.push(
    params.streamError
      ? {
          id: "stream_state",
          title: "当前音源流状态",
          status: "error",
          summary: "音源加载异常",
          detail: redactDiagnosticText(params.streamError),
          action: null,
          action_label: null,
        }
      : {
          id: "stream_state",
          title: "当前音源流状态",
          status: "ok",
          summary: params.hasTrack
            ? `${params.playing ? "正在播放" : "已暂停"} · 倍速 ${params.playbackRate.toFixed(2)}x`
            : "当前处于待机空闲状态",
          detail: params.hasTrack
            ? "播放状态机正常。"
            : "请先播放任意一首曲目后再复查。",
          action: null,
          action_label: null,
        }
  );

  const errCount = checks.filter((c) => c.status === "error").length;
  const warnCount = checks.filter((c) => c.status === "warning").length;
  const overall_status: DiagnosticStatus =
    errCount > 0 ? "error" : warnCount > 0 ? "warning" : "ok";
  const headline =
    errCount > 0
      ? `发现 ${errCount} 项可能导致无声的异常，建议按下方按钮一键修复`
      : warnCount > 0
        ? `发现 ${warnCount} 项音频输出提醒，可按需一键调整`
        : "音频管线全部正常；若仍听不到声音，请检查系统音量合成器或物理耳机线材";

  const generated_at = new Date().toLocaleString("zh-CN", { hour12: false });
  const summaryLines = [
    "=== FurinaNCM Audio Diagnostics Report (Redacted) ===",
    `Generated At : ${generated_at}`,
    `Account State: ${params.loggedIn ? "Logged-in (credentials omitted)" : "Guest"}`,
    `Overall      : ${overall_status} — ${headline}`,
    `Output Device: preferred=${params.preferredDevice} | active=${params.activeDevice} (${params.activeDeviceLabel})`,
    `Volume / Rate: volume=${volumePct}% | exclusive=${params.audioExclusive} | speed=${params.playbackRate.toFixed(2)}x`,
    "",
    "[Checks]",
    ...checks.map(
      (c) => `- [${c.status.toUpperCase()}] ${c.title}: ${c.summary} | ${c.detail}`
    ),
    "",
    "Privacy Notice: Cookies, MUSIC_U, CSRF tokens, and session secrets are never included.",
  ];

  return {
    generated_at,
    app_version: "0.1.0",
    os_info: "browser-preview",
    overall_status,
    headline,
    mpv_loaded: params.mpvLoaded,
    mpv_dll_path: null,
    checks,
    summary_text: redactDiagnosticText(summaryLines.join("\n")),
  };
}
