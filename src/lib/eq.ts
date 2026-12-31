import type {
  ApoImportResult,
  EqBand,
  EqConfig,
  EqFilterType,
} from "./models";

export const MAX_EQ_BANDS = 24;
export const MIN_FREQ_HZ = 20;
export const MAX_FREQ_HZ = 20000;
export const MIN_GAIN_DB = -24;
export const MAX_GAIN_DB = 24;
export const MIN_PREAMP_DB = -24;
export const MAX_PREAMP_DB = 12;
export const MIN_Q = 0.1;
export const MAX_Q = 18;
export const DEFAULT_Q = 1.41;
export const DEFAULT_SHELF_Q = 0.71;

export const DEFAULT_EQ_FREQS = [
  31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000,
] as const;

export interface EqPresetDef {
  id: string;
  name: string;
  desc: string;
  gains: readonly [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
}

export const EQ_BUILT_IN_PRESETS: EqPresetDef[] = [
  {
    id: "flat",
    name: "平直",
    desc: "零增益参考曲线",
    gains: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  },
  {
    id: "warm_hifi",
    name: "温暖耐听",
    desc: "柔和低频氛围，削弱高频齿音",
    gains: [1.5, 2.2, 1.8, 0.8, 0.0, -0.4, -0.6, -1.0, -1.5, -0.8],
  },
  {
    id: "vocal",
    name: "人声清晰",
    desc: "收紧中低频浑浊，突出人声细节",
    gains: [-1.0, -0.8, -1.2, -0.6, 0.8, 2.2, 2.8, 2.0, 0.6, 0.0],
  },
  {
    id: "bass_boost",
    name: "低频下潜",
    desc: "增强超低频弹性与鼓点冲击力",
    gains: [4.8, 4.2, 2.6, 1.0, 0.0, -0.5, -0.3, 0.4, 0.8, 0.5],
  },
  {
    id: "acg",
    name: "二次元",
    desc: "轻快低频弹性 + 亮丽女声与空气感",
    gains: [2.2, 2.6, 1.2, -0.4, 0.4, 1.4, 2.4, 2.8, 2.0, 2.5],
  },
  {
    id: "classical",
    name: "古典厅堂",
    desc: "自然微 U 型，突出弦乐与动态层次",
    gains: [2.4, 1.8, 0.8, 0.0, -0.6, -0.4, 0.6, 1.6, 2.2, 2.6],
  },
  {
    id: "treble_sparkle",
    name: "通透高音",
    desc: "延展高频解析力与空间通透感",
    gains: [-0.5, -0.4, 0.0, 0.0, 0.4, 0.8, 1.8, 3.0, 3.8, 4.2],
  },
];

function roundTo(val: number, scale: number): number {
  return Math.round(val * scale) / scale;
}

export function createDefaultEqBands(): EqBand[] {
  return DEFAULT_EQ_FREQS.map((freq) => ({
    enabled: true,
    filter_type: "peaking",
    freq_hz: freq,
    gain_db: 0,
    q: DEFAULT_Q,
  }));
}

export function createDefaultEqConfig(): EqConfig {
  return {
    enabled: false,
    preset_id: "flat",
    preset_name: "平直（默认）",
    preamp_db: 0,
    auto_preamp: true,
    bands: createDefaultEqBands(),
  };
}

export function createPresetEqConfig(
  presetId: string,
  enabled = true,
  autoPreamp = true
): EqConfig {
  const preset =
    EQ_BUILT_IN_PRESETS.find((p) => p.id === presetId) ?? EQ_BUILT_IN_PRESETS[0]!;
  return {
    enabled,
    preset_id: preset.id,
    preset_name: preset.id === "flat" ? "平直（默认）" : preset.name,
    preamp_db: 0,
    auto_preamp: autoPreamp,
    bands: DEFAULT_EQ_FREQS.map((freq, i) => ({
      enabled: true,
      filter_type: "peaking",
      freq_hz: freq,
      gain_db: preset.gains[i] ?? 0,
      q: DEFAULT_Q,
    })),
  };
}

function sanitizeFilterType(raw: unknown): EqFilterType {
  if (raw === "low_shelf" || raw === "high_shelf" || raw === "peaking") {
    return raw;
  }
  return "peaking";
}

export function sanitizeEqBand(raw: Partial<EqBand> | null | undefined): EqBand {
  const filter_type = sanitizeFilterType(raw?.filter_type);
  const rawFreq = Number(raw?.freq_hz);
  const freq_hz = Number.isFinite(rawFreq)
    ? roundTo(Math.min(MAX_FREQ_HZ, Math.max(MIN_FREQ_HZ, rawFreq)), 10)
    : 1000;
  const rawGain = Number(raw?.gain_db);
  const gain_db = Number.isFinite(rawGain)
    ? roundTo(Math.min(MAX_GAIN_DB, Math.max(MIN_GAIN_DB, rawGain)), 100)
    : 0;
  const fallbackQ = filter_type === "peaking" ? DEFAULT_Q : DEFAULT_SHELF_Q;
  const rawQ = Number(raw?.q);
  const q =
    Number.isFinite(rawQ) && rawQ > 0
      ? roundTo(Math.min(MAX_Q, Math.max(MIN_Q, rawQ)), 1000)
      : fallbackQ;
  return {
    enabled: raw?.enabled !== false,
    filter_type,
    freq_hz,
    gain_db,
    q,
  };
}

export function sanitizeEqConfig(raw: Partial<EqConfig> | null | undefined): EqConfig {
  const base = createDefaultEqConfig();
  if (!raw) return base;
  const pid = String(raw.preset_id ?? "").trim();
  const preset_id = pid && pid.length <= 64 ? pid : "custom";
  const matchedPreset = EQ_BUILT_IN_PRESETS.find((p) => p.id === preset_id);
  const pname = String(raw.preset_name ?? "").trim();
  const preset_name = (
    pname ||
    matchedPreset?.name ||
    (preset_id === "apo_import" ? "AutoEQ / APO 导入" : "自定义曲线")
  ).slice(0, 64);
  const rawPreamp = Number(raw.preamp_db);
  const preamp_db = Number.isFinite(rawPreamp)
    ? roundTo(Math.min(MAX_PREAMP_DB, Math.max(MIN_PREAMP_DB, rawPreamp)), 100)
    : 0;
  const bands =
    Array.isArray(raw.bands) && raw.bands.length > 0
      ? raw.bands.slice(0, MAX_EQ_BANDS).map((b) => sanitizeEqBand(b))
      : createDefaultEqBands();
  return {
    enabled: Boolean(raw.enabled),
    preset_id,
    preset_name,
    preamp_db,
    auto_preamp: raw.auto_preamp !== false,
    bands,
  };
}

export function formatFreqHz(hz: number): string {
  if (!Number.isFinite(hz) || hz <= 0) return "1k";
  if (hz >= 1000) {
    const khz = hz / 1000;
    return Number.isInteger(khz) ? `${khz}k` : `${khz.toFixed(1)}k`;
  }
  return `${Math.round(hz)}`;
}

export function filterTypeShortLabel(ft: EqFilterType): string {
  switch (ft) {
    case "low_shelf":
      return "LS";
    case "high_shelf":
      return "HS";
    default:
      return "PK";
  }
}

/** RBJ Audio EQ Cookbook second-order biquad magnitude response (dB) at `freqHz`. */
export function bandMagnitudeDb(band: EqBand, freqHz: number, fsHz = 48000): number {
  if (!band.enabled || Math.abs(band.gain_db) < 0.01) return 0;
  const f0 = Math.min(Math.min(fsHz * 0.49, MAX_FREQ_HZ), Math.max(MIN_FREQ_HZ, band.freq_hz));
  const w0 = (2 * Math.PI * f0) / fsHz;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const q = Math.min(MAX_Q, Math.max(MIN_Q, band.q));
  const A = Math.pow(10, band.gain_db / 40);
  const alpha = sinW0 / (2 * q);

  let b0: number;
  let b1: number;
  let b2: number;
  let a0: number;
  let a1: number;
  let a2: number;

  if (band.filter_type === "low_shelf") {
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = 2 * A * (A - 1 - (A + 1) * cosW0);
    b2 = A * (A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = -2 * (A - 1 + (A + 1) * cosW0);
    a2 = A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha;
  } else if (band.filter_type === "high_shelf") {
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = -2 * A * (A - 1 + (A + 1) * cosW0);
    b2 = A * (A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = 2 * (A - 1 - (A + 1) * cosW0);
    a2 = A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha;
  } else {
    b0 = 1 + alpha * A;
    b1 = -2 * cosW0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW0;
    a2 = 1 - alpha / A;
  }

  if (Math.abs(a0) < 1e-12) return 0;
  b0 /= a0;
  b1 /= a0;
  b2 /= a0;
  a1 /= a0;
  a2 /= a0;

  const w = (2 * Math.PI * Math.min(fsHz * 0.495, Math.max(10, freqHz))) / fsHz;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  const c2w = Math.cos(2 * w);
  const s2w = Math.sin(2 * w);

  const numRe = b0 + b1 * cw + b2 * c2w;
  const numIm = -b1 * sw - b2 * s2w;
  const denRe = 1 + a1 * cw + a2 * c2w;
  const denIm = -a1 * sw - a2 * s2w;

  const numSq = numRe * numRe + numIm * numIm;
  const denSq = Math.max(1e-24, denRe * denRe + denIm * denIm);
  return 10 * Math.log10(Math.max(1e-12, numSq / denSq));
}

export function estimatePeakBoostDb(bands: readonly EqBand[]): number {
  const active = bands.filter((b) => b.enabled && Math.abs(b.gain_db) >= 0.05);
  if (active.length === 0) return 0;
  const steps = 96;
  const logMin = Math.log(MIN_FREQ_HZ);
  const logMax = Math.log(MAX_FREQ_HZ);
  let peak = 0;
  for (let i = 0; i <= steps; i += 1) {
    const freq = Math.exp(logMin + ((logMax - logMin) * i) / steps);
    let total = 0;
    for (const b of active) total += bandMagnitudeDb(b, freq);
    if (total > peak) peak = total;
  }
  for (const target of active) {
    let total = 0;
    for (const b of active) total += bandMagnitudeDb(b, target.freq_hz);
    if (total > peak) peak = total;
  }
  return roundTo(Math.max(0, peak), 100);
}

export function effectivePreampDb(cfg: EqConfig): number {
  const base = Math.min(MAX_PREAMP_DB, Math.max(MIN_PREAMP_DB, cfg.preamp_db));
  if (!cfg.auto_preamp) return roundTo(base, 100);
  const peak = estimatePeakBoostDb(cfg.bands);
  const maxSafe = -(peak + 0.3);
  const eff = base + peak > 0 ? Math.min(base, maxSafe) : base;
  return roundTo(Math.min(MAX_PREAMP_DB, Math.max(MIN_PREAMP_DB, eff)), 100);
}

export function activeEqBandCount(cfg: EqConfig): number {
  return cfg.bands.filter((b) => b.enabled && Math.abs(b.gain_db) >= 0.05).length;
}

export function buildDemoEqAfChain(cfg: EqConfig): string | null {
  if (!cfg.enabled) return null;
  const active = activeEqBandCount(cfg);
  const eff = effectivePreampDb(cfg);
  if (active === 0 && Math.abs(eff) < 0.05) return null;
  const parts = [`参数 EQ · ${cfg.preset_name}`];
  if (active > 0) parts.push(`${active} 段生效`);
  if (Math.abs(eff) >= 0.05) parts.push(`前置 ${eff > 0 ? "+" : ""}${eff.toFixed(1)} dB`);
  return parts.join(" · ");
}

export interface EqCurveSvgData {
  linePath: string;
  areaPath: string;
  zeroY: number;
  nodes: { x: number; y: number; index: number; enabled: boolean; gainDb: number }[];
  gridX: { x: number; label: string }[];
}

export function computeEqCurveSvg(
  cfg: EqConfig,
  width = 420,
  height = 112,
  padX = 14,
  padY = 12,
  dbRange = 15
): EqCurveSvgData {
  const innerW = width - padX * 2;
  const innerH = height - padY * 2;
  const logMin = Math.log10(MIN_FREQ_HZ);
  const logMax = Math.log10(MAX_FREQ_HZ);

  const freqToX = (hz: number) => {
    const clamped = Math.min(MAX_FREQ_HZ, Math.max(MIN_FREQ_HZ, hz));
    const t = (Math.log10(clamped) - logMin) / (logMax - logMin);
    return padX + t * innerW;
  };
  const dbToY = (db: number) => {
    const clamped = Math.min(dbRange, Math.max(-dbRange, db));
    const t = 0.5 - clamped / (dbRange * 2);
    return padY + t * innerH;
  };

  const zeroY = dbToY(0);
  const samples = 96;
  const activeBands = cfg.enabled
    ? cfg.bands.filter((b) => b.enabled && Math.abs(b.gain_db) >= 0.05)
    : [];

  const pts: [number, number][] = [];
  for (let i = 0; i <= samples; i += 1) {
    const t = i / samples;
    const freq = Math.pow(10, logMin + (logMax - logMin) * t);
    let totalDb = 0;
    for (const b of activeBands) {
      totalDb += bandMagnitudeDb(b, freq);
    }
    pts.push([padX + t * innerW, dbToY(totalDb)]);
  }

  const linePath = pts
    .map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`)
    .join(" ");
  const firstX = pts[0]?.[0] ?? padX;
  const lastX = pts[pts.length - 1]?.[0] ?? width - padX;
  const areaPath = `${linePath} L${lastX.toFixed(1)},${zeroY.toFixed(1)} L${firstX.toFixed(1)},${zeroY.toFixed(1)} Z`;

  const nodes = cfg.bands.map((band, index) => {
    let totalDb = 0;
    if (cfg.enabled) {
      for (const b of activeBands) totalDb += bandMagnitudeDb(b, band.freq_hz);
    }
    return {
      x: freqToX(band.freq_hz),
      y: dbToY(totalDb),
      index,
      enabled: cfg.enabled && band.enabled,
      gainDb: band.gain_db,
    };
  });

  const gridFreqs = [60, 250, 1000, 4000, 16000];
  const gridX = gridFreqs.map((f) => ({ x: freqToX(f), label: formatFreqHz(f) }));

  return { linePath, areaPath, zeroY, nodes, gridX };
}

function parseLeadingNumber(token: string | undefined): number | null {
  if (!token) return null;
  const match = token.trim().match(/^([+-]?\d+(?:\.\d+)?)/);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isFinite(num) ? num : null;
}

function bwOctToQ(bwOct: number): number {
  const bw = Math.min(8, Math.max(0.05, bwOct));
  const twoBw = Math.pow(2, bw);
  return Math.min(MAX_Q, Math.max(MIN_Q, Math.sqrt(twoBw) / Math.max(1e-6, twoBw - 1)));
}

/** Browser-preview & test mirror of Rust `parse_equalizer_apo_preset`. */
export function parseEqualizerApoPreset(
  raw: string,
  presetName?: string
): { ok: true; result: ApoImportResult } | { ok: false; error: string } {
  if (raw.length > 256 * 1024) {
    return { ok: false, error: "预设文本过大（上限 256 KiB）" };
  }
  let preampDb = 0;
  let hasPreamp = false;
  const bands: EqBand[] = [];
  let skippedLines = 0;
  const warnings: string[] = [];

  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const stripped = lines[i]!.replace(/^\uFEFF/, "").trim();
    const hashIdx = stripped.indexOf("#");
    const line = (hashIdx >= 0 ? stripped.slice(0, hashIdx) : stripped).trim();
    if (!line) continue;

    const lower = line.toLowerCase();
    if (lower.startsWith("preamp:")) {
      const num = parseLeadingNumber(line.slice(7));
      if (num !== null) {
        preampDb = Math.min(MAX_PREAMP_DB, Math.max(MIN_PREAMP_DB, num));
        hasPreamp = true;
      } else {
        skippedLines += 1;
        warnings.push(`第 ${i + 1} 行 Preamp 数值无法识别，已忽略`);
      }
      continue;
    }

    if (lower.startsWith("filter")) {
      const colon = line.indexOf(":");
      if (colon < 0) {
        skippedLines += 1;
        continue;
      }
      const tokens = line.slice(colon + 1).trim().split(/\s+/).filter(Boolean);
      if (tokens.length < 2) {
        skippedLines += 1;
        continue;
      }
      let idx = 0;
      let enabled = true;
      const firstUp = tokens[0]!.toUpperCase();
      if (firstUp === "ON") {
        idx = 1;
      } else if (firstUp === "OFF") {
        enabled = false;
        idx = 1;
      }
      if (idx >= tokens.length) {
        skippedLines += 1;
        continue;
      }
      const typeTok = tokens[idx]!.toUpperCase();
      idx += 1;
      let filterType: EqFilterType;
      if (typeTok === "PK" || typeTok === "PEQ") {
        filterType = "peaking";
      } else if (typeTok === "LSC" || typeTok === "LS" || typeTok === "LSQ") {
        filterType = "low_shelf";
      } else if (typeTok === "HSC" || typeTok === "HS" || typeTok === "HSQ") {
        filterType = "high_shelf";
      } else if (typeTok === "NONE") {
        skippedLines += 1;
        continue;
      } else {
        skippedLines += 1;
        if (warnings.length < 6) {
          warnings.push(`第 ${i + 1} 行滤波器类型 ${typeTok} 暂不支持，已跳过`);
        }
        continue;
      }

      let freqHz: number | null = null;
      let gainDb: number | null = null;
      let q: number | null = null;

      while (idx < tokens.length) {
        const key = tokens[idx]!.toUpperCase();
        if (key === "FC") {
          const val = parseLeadingNumber(tokens[idx + 1]);
          if (val !== null) {
            freqHz = val;
            idx += 2;
            if (tokens[idx]?.toLowerCase() === "hz") idx += 1;
            continue;
          }
        } else if (key === "GAIN") {
          const val = parseLeadingNumber(tokens[idx + 1]);
          if (val !== null) {
            gainDb = val;
            idx += 2;
            if (tokens[idx]?.toLowerCase() === "db") idx += 1;
            continue;
          }
        } else if (key === "Q") {
          const val = parseLeadingNumber(tokens[idx + 1]);
          if (val !== null) {
            q = val;
            idx += 2;
            continue;
          }
        } else if (key === "BW" && tokens[idx + 1]?.toLowerCase() === "oct") {
          const bw = parseLeadingNumber(tokens[idx + 2]);
          if (bw !== null) {
            q = bwOctToQ(bw);
            idx += 3;
            continue;
          }
        }
        idx += 1;
      }

      if (freqHz === null || gainDb === null) {
        skippedLines += 1;
        continue;
      }
      if (bands.length >= MAX_EQ_BANDS) {
        skippedLines += 1;
        continue;
      }
      bands.push(
        sanitizeEqBand({
          enabled,
          filter_type: filterType,
          freq_hz: freqHz,
          gain_db: gainDb,
          q: q ?? (filterType === "peaking" ? DEFAULT_Q : DEFAULT_SHELF_Q),
        })
      );
      continue;
    }

    skippedLines += 1;
  }

  if (bands.length === 0 && !hasPreamp) {
    return {
      ok: false,
      error: "未识别到有效的 Equalizer APO / AutoEQ 频段。",
    };
  }

  const importedFilters = bands.length;
  const sortedBands =
    bands.length > 0
      ? [...bands].sort((a, b) => a.freq_hz - b.freq_hz)
      : createDefaultEqBands();

  const config = sanitizeEqConfig({
    enabled: true,
    preset_id: "apo_import",
    preset_name: presetName?.trim() || "AutoEQ / APO 导入",
    preamp_db: roundTo(preampDb, 100),
    auto_preamp: !hasPreamp,
    bands: sortedBands,
  });

  return {
    ok: true,
    result: {
      config,
      imported_filters: importedFilters,
      skipped_lines: skippedLines,
      warnings,
    },
  };
}
