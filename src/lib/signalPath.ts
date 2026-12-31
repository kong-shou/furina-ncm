import {
  QUALITY_LABEL,
  type AudioSignalPath,
  type QualityLevel,
  type SignalNode,
  type SignalTone,
} from "./models";

export interface SignalToneMeta {
  label: string;
  shortLabel: string;
  description: string;
}

export const SIGNAL_TONE_META: Record<SignalTone, SignalToneMeta> = {
  lossless: {
    label: "无损直通",
    shortLabel: "直通",
    description: "原始采样率无损直通输出，未经过系统混音重采样",
  },
  enhanced: {
    label: "DSP 增强",
    shortLabel: "增强",
    description: "音频经过滤镜或软件音量调节，未发生采样率转换",
  },
  resampled: {
    label: "共享重采样",
    shortLabel: "共享",
    description: "音频经过 Windows 共享混音器或发生了采样率重采样",
  },
  degraded: {
    label: "降级异常",
    shortLabel: "异常",
    description: "存在音源异常、静音、引擎兜底或音质回退",
  },
};

export function formatSampleRateHz(hz: number | null | undefined): string {
  if (!hz || !Number.isFinite(hz) || hz <= 0) return "未知";
  if (hz >= 1000) {
    return hz % 1000 === 0 ? `${hz / 1000} kHz` : `${(hz / 1000).toFixed(1)} kHz`;
  }
  return `${Math.round(hz)} Hz`;
}

export interface DemoSignalPathParams {
  playing: boolean;
  hasTrack: boolean;
  quality: QualityLevel;
  streamLevel: string | null;
  streamError: string | null;
  volume: number;
  mpvLoaded: boolean;
  audioExclusive: boolean;
  audioDevice?: string;
  audioDeviceLabel?: string;
  fallbackNotice?: string | null;
  afChain?: string | null;
  replaygainMode?: string | null;
  replaygainPreampDb?: number;
  playbackRate?: number;
}

function demoSampleSpecForQuality(quality: QualityLevel): {
  codec: string;
  sampleRate: number;
  format: string;
  bitDepth: number;
  bitrateKbps: number;
  lossless: boolean;
} {
  switch (quality) {
    case "jymaster":
      return {
        codec: "flac",
        sampleRate: 192000,
        format: "s32p",
        bitDepth: 24,
        bitrateKbps: 4608,
        lossless: true,
      };
    case "hires":
      return {
        codec: "flac",
        sampleRate: 96000,
        format: "s32p",
        bitDepth: 24,
        bitrateKbps: 2860,
        lossless: true,
      };
    case "lossless":
      return {
        codec: "flac",
        sampleRate: 44100,
        format: "s16",
        bitDepth: 16,
        bitrateKbps: 980,
        lossless: true,
      };
    case "exhigh":
      return {
        codec: "mp3",
        sampleRate: 44100,
        format: "floatp",
        bitDepth: 32,
        bitrateKbps: 320,
        lossless: false,
      };
    default:
      return {
        codec: "mp3",
        sampleRate: 44100,
        format: "floatp",
        bitDepth: 32,
        bitrateKbps: 128,
        lossless: false,
      };
  }
}

/**
 * Pure fallback generator used in browser preview & unit tests when Tauri IPC
 * (`get_audio_signal_path`) is unavailable. Mirrors the Rust 5-stage contract.
 */
export function buildDemoSignalPath(params: DemoSignalPathParams): AudioSignalPath {
  const effectiveLevel =
    params.streamLevel && params.streamLevel !== "local"
      ? (params.streamLevel as QualityLevel)
      : params.quality;
  const spec = demoSampleSpecForQuality(
    effectiveLevel in QUALITY_LABEL ? effectiveLevel : params.quality
  );
  const volumePct = Math.round(Math.min(1, Math.max(0, params.volume)) * 100);
  const muted = volumePct === 0;
  const outSampleRate = params.audioExclusive ? spec.sampleRate : 48000;
  const resampled = params.hasTrack && spec.sampleRate !== outSampleRate;
  const afChain = params.afChain?.trim() || null;
  const rgMode =
    params.replaygainMode === "track" || params.replaygainMode === "album"
      ? params.replaygainMode
      : null;
  const rgPreamp =
    typeof params.replaygainPreampDb === "number" && Number.isFinite(params.replaygainPreampDb)
      ? Math.round(Math.min(12, Math.max(-12, params.replaygainPreampDb)) * 10) / 10
      : 0;
  const playbackRate =
    typeof params.playbackRate === "number" && Number.isFinite(params.playbackRate) && params.playbackRate > 0
      ? Math.round(Math.min(2, Math.max(0.5, params.playbackRate)) * 100) / 100
      : 1;
  const hasSpeedChange = Math.abs(playbackRate - 1) > 0.005;
  const hasDsp = Boolean(afChain) || Boolean(rgMode) || hasSpeedChange;
  const volumeAttenuated = !muted && volumePct < 100;

  const sourceNode: SignalNode = params.streamError
    ? {
        stage: "source",
        label: "音源",
        headline: "音源加载异常",
        detail: params.streamError,
        tone: "degraded",
      }
    : !params.hasTrack
      ? {
          stage: "source",
          label: "音源",
          headline: "待机空闲",
          detail: "尚未选择播放曲目",
          tone: "degraded",
        }
      : {
          stage: "source",
          label: "音源",
          headline: `${QUALITY_LABEL[params.quality]} · ${spec.codec.toUpperCase()}`,
          detail: `${params.streamLevel === "local" ? "本地离线曲库直读" : "网易云官方音源流"} · ${spec.bitrateKbps} kbps`,
          tone: spec.lossless ? "lossless" : "enhanced",
        };

  const decodeNode: SignalNode = {
    stage: "decode",
    label: "解码",
    headline: params.hasTrack
      ? `${formatSampleRateHz(spec.sampleRate)} / ${spec.bitDepth}-bit PCM / 立体声 2.0`
      : "libmpv 解码器就绪",
    detail: params.mpvLoaded
      ? `libmpv / FFmpeg（${spec.codec.toUpperCase()} 解码）`
      : "浏览器预览模拟链路（桌面端直读真实 libmpv 属性）",
    tone: spec.lossless ? "lossless" : "enhanced",
  };

  const dspNode: SignalNode = muted
    ? {
        stage: "dsp",
        label: "DSP 处理",
        headline: "应用音量为 0%",
        detail: "当前已静音，请调高应用音量",
        tone: "degraded",
      }
    : hasDsp
      ? (() => {
          const headParts: string[] = [];
          const detailParts: string[] = [];
          if (afChain) {
            headParts.push(afChain);
            detailParts.push("libmpv 内置 libavfilter 参数均衡");
          }
          if (rgMode) {
            headParts.push(rgMode === "album" ? "ReplayGain 专辑均衡" : "ReplayGain 单曲均衡");
            detailParts.push(
              Math.abs(rgPreamp) >= 0.05
                ? `响度前置 ${rgPreamp > 0 ? "+" : ""}${rgPreamp.toFixed(1)} dB`
                : "按曲目响度标签自动平衡音量"
            );
          }
          if (hasSpeedChange) {
            headParts.push(`倍速 ${playbackRate.toFixed(2)}x`);
            detailParts.push("libmpv 变速播放中（保持音调）");
          }
          if (volumeAttenuated) {
            detailParts.push(`应用音量 ${volumePct}%`);
          }
          return {
            stage: "dsp",
            label: "DSP 处理",
            headline: headParts.join(" · "),
            detail: detailParts.join(" · "),
            tone: "enhanced" as const,
          };
        })()
      : volumeAttenuated
        ? {
            stage: "dsp",
            label: "DSP 处理",
            headline: `软件音量调节（${volumePct}%）`,
            detail: "EQ / 音效滤镜已旁通；音量 100% 时可完全直通",
            tone: "enhanced",
          }
        : {
            stage: "dsp",
            label: "DSP 处理",
            headline: "直通旁通（无增益衰减）",
            detail: "应用音量 100% · 无音频滤镜介入",
            tone: "lossless",
          };

  const resampleNode: SignalNode = resampled
    ? {
        stage: "resample",
        label: "重采样检测",
        headline: `${formatSampleRateHz(spec.sampleRate)} → ${formatSampleRateHz(outSampleRate)}（${outSampleRate < spec.sampleRate ? "降频重采样" : "升频重采样"}）`,
        detail: "Windows 共享模式按系统默认格式混音，导致采样率转换",
        tone: "resampled",
      }
    : params.audioExclusive
      ? {
          stage: "resample",
          label: "重采样检测",
          headline: `采样率直通（${formatSampleRateHz(outSampleRate)}）`,
          detail: "解码与输出采样率完全一致，绕过系统混音器",
          tone: "lossless",
        }
      : {
          stage: "resample",
          label: "重采样检测",
          headline: `采样率一致（${formatSampleRateHz(outSampleRate)} · 系统共享混音）`,
          detail: "未发生采样率变化，但音频仍经过 Windows 共享混音器",
          tone: "resampled",
        };

  const activeDeviceId = params.audioDevice?.trim() || "auto";
  const activeDeviceLabel =
    params.audioDeviceLabel?.trim() ||
    (activeDeviceId === "auto" ? "系统默认音频设备（自动）" : activeDeviceId);
  const fallbackNotice = params.fallbackNotice?.trim() || null;

  const outputNode: SignalNode = {
    stage: "output",
    label: "输出设备",
    headline: params.audioExclusive ? "WASAPI · 独占直通" : "WASAPI · 共享模式",
    detail: `${activeDeviceLabel} · ${formatSampleRateHz(outSampleRate)} / 32-bit Float / 立体声 2.0`,
    tone: params.audioExclusive ? "lossless" : "resampled",
  };

  let overallTone: SignalTone;
  let overallLabel: string;
  if (params.streamError || muted) {
    overallTone = "degraded";
    overallLabel = "降级异常";
  } else if (!params.hasTrack) {
    overallTone = params.audioExclusive ? "lossless" : "resampled";
    overallLabel = "待机就绪";
  } else if (resampled || !params.audioExclusive) {
    overallTone = "resampled";
    overallLabel = "共享重采样";
  } else if (hasDsp || volumeAttenuated || !spec.lossless) {
    overallTone = "enhanced";
    overallLabel = "DSP 增强";
  } else {
    overallTone = "lossless";
    overallLabel = "无损直通";
  }

  let advice: string | null = null;
  if (params.streamError) {
    advice = `当前音源异常：${params.streamError}，可尝试切换曲目或调整音质档位。`;
  } else if (muted) {
    advice = "检测到当前应用音量为 0%，点击音量按钮恢复出声。";
  } else if (fallbackNotice) {
    advice = fallbackNotice;
  } else if (resampled && !params.audioExclusive) {
    advice = "检测到 Windows 共享混音重采样，可在「设置 → 音频」开启 WASAPI 独占模式实现源码直通。";
  } else if (!params.audioExclusive && spec.lossless && params.hasTrack) {
    advice = "当前走 Windows 共享混音器；若连接外置 DAC，可在「设置 → 音频」开启 WASAPI 独占直通。";
  }

  return {
    overall_tone: overallTone,
    overall_label: overallLabel,
    is_idle: !params.hasTrack,
    summary: !params.hasTrack
      ? `WASAPI · ${params.audioExclusive ? "独占模式已就绪" : "共享模式已就绪"}`
      : resampled
        ? `${formatSampleRateHz(spec.sampleRate)} → ${formatSampleRateHz(outSampleRate)} · WASAPI`
        : `${formatSampleRateHz(outSampleRate)} · WASAPI ${params.audioExclusive ? "独占" : "共享"}`,
    advice,
    nodes: [sourceNode, decodeNode, dspNode, resampleNode, outputNode],
    raw: {
      mpv_loaded: params.mpvLoaded,
      playing: params.playing,
      has_track: params.hasTrack,
      requested_quality: params.quality,
      stream_level: params.streamLevel,
      stream_error: params.streamError,
      codec: spec.codec,
      bitrate_kbps: spec.bitrateKbps,
      in_sample_rate: spec.sampleRate,
      in_format: spec.format,
      in_bit_depth: spec.bitDepth,
      in_channels: "stereo",
      out_sample_rate: outSampleRate,
      out_format: "float",
      out_bit_depth: 32,
      out_channels: "stereo",
      current_ao: "wasapi",
      audio_device: activeDeviceId,
      audio_device_label: activeDeviceLabel,
      audio_exclusive: params.audioExclusive,
      fallback_notice: fallbackNotice,
      af_chain: afChain,
      replaygain_mode: rgMode,
      replaygain_preamp_db: rgPreamp,
      playback_rate: playbackRate,
      volume_pct: volumePct,
      muted,
      resampled,
    },
  };
}
