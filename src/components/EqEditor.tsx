import { useMemo, useRef, useState, type ChangeEvent } from "react";
import { InlineCollapse } from "./InlineCollapse";
import {
  EQ_BUILT_IN_PRESETS,
  activeEqBandCount,
  computeEqCurveSvg,
  createPresetEqConfig,
  effectivePreampDb,
  estimatePeakBoostDb,
  filterTypeShortLabel,
  formatFreqHz,
} from "../lib/eq";
import { isTauri } from "../lib/env";
import type { EqBand, EqConfig } from "../lib/models";
import styles from "./EqEditor.module.css";

interface EqEditorProps {
  eq: EqConfig;
  busy: boolean;
  importMessage: string | null;
  importError: string | null;
  onChange: (next: EqConfig, opts?: { immediate?: boolean }) => void;
  onImportApoFile: () => Promise<void>;
  onImportApoText: (raw: string, name?: string) => Promise<boolean>;
}

const APO_PLACEHOLDER = `# 示例 Equalizer APO / AutoEQ 预设
Preamp: -4.5 dB
Filter 1: ON LSC Fc 105 Hz Gain 4.0 dB Q 0.70
Filter 2: ON PK Fc 2400 Hz Gain -2.2 dB Q 2.10
Filter 3: ON HSC Fc 10000 Hz Gain 1.5 dB Q 0.70`;

export function EqEditor({
  eq,
  busy,
  importMessage,
  importError,
  onChange,
  onImportApoFile,
  onImportApoText,
}: EqEditorProps) {
  const [pasteOpen, setPasteOpen] = useState(false);
  const lastImportMsgRef = useRef<string | null>(null);
  if (importMessage) lastImportMsgRef.current = importMessage;
  const lastImportErrRef = useRef<string | null>(null);
  if (importError) lastImportErrRef.current = importError;
  const [pasteName, setPasteName] = useState("");
  const [pasteRaw, setPasteRaw] = useState("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const svg = useMemo(() => computeEqCurveSvg(eq), [eq]);
  const activeCount = useMemo(() => activeEqBandCount(eq), [eq]);
  const peakBoost = useMemo(() => estimatePeakBoostDb(eq.bands), [eq.bands]);
  const effPreamp = useMemo(() => effectivePreampDb(eq), [eq]);
  const autoHeadroomActive =
    eq.enabled && eq.auto_preamp && effPreamp < eq.preamp_db - 0.05;

  const updateBand = (index: number, patch: Partial<EqBand>, immediate = false) => {
    const nextBands = eq.bands.map((b, i) => (i === index ? { ...b, ...patch } : b));
    const keepApoName = eq.preset_id === "apo_import";
    onChange(
      {
        ...eq,
        enabled: true,
        preset_id: keepApoName ? "apo_import" : "custom",
        preset_name: keepApoName ? eq.preset_name : "自定义曲线",
        bands: nextBands,
      },
      { immediate }
    );
  };

  const handleToggleEnabled = () => {
    onChange({ ...eq, enabled: !eq.enabled }, { immediate: true });
  };

  const handleSelectPreset = (presetId: string) => {
    const next = createPresetEqConfig(presetId, true, eq.auto_preamp);
    onChange(next, { immediate: true });
  };

  const handleResetFlat = () => {
    onChange(createPresetEqConfig("flat", eq.enabled, true), { immediate: true });
  };

  const handleImportClick = () => {
    if (isTauri()) {
      void onImportApoFile();
    } else {
      fileInputRef.current?.click();
    }
  };

  const handleBrowserFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const text = await file.text();
    const stem = file.name.replace(/\.[^.]+$/, "").trim();
    await onImportApoText(text, stem || undefined);
  };

  const handlePasteSubmit = async () => {
    if (!pasteRaw.trim()) return;
    const ok = await onImportApoText(pasteRaw, pasteName.trim() || undefined);
    if (ok) {
      setPasteOpen(false);
      setPasteRaw("");
      setPasteName("");
    }
  };

  const statusChip = !eq.enabled
    ? "已旁通 · 零滤镜介入"
    : activeCount === 0 && Math.abs(effPreamp) < 0.05
      ? "已开启 · 平直旁通"
      : `${eq.preset_name} · ${activeCount} 段生效 · 前置 ${effPreamp >= 0 ? "+" : ""}${effPreamp.toFixed(1)} dB`;

  return (
    <div className={styles.wrap}>
      <div className={styles.topRow}>
        <div className={styles.topInfo}>
          <span className={styles.topLabel}>
            启用 10 段参数均衡器（libmpv 原生滤镜）
            <span className={styles.topHint}>
              关闭时彻底清空 af 滤镜链，信号链路恢复纯净旁通
            </span>
          </span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={eq.enabled}
          aria-label="启用参数均衡器"
          className={styles.switch}
          data-on={eq.enabled ? "true" : "false"}
          onClick={handleToggleEnabled}
        >
          <span className={styles.switchKnob} />
        </button>
      </div>

      <div className={styles.statusRow}>
        <span className={styles.statusBadge} data-active={eq.enabled && activeCount > 0 ? "true" : "false"}>
          {statusChip}
        </span>
        {autoHeadroomActive ? (
          <span className={styles.headroomBadge} title={`曲线最大正增益 +${peakBoost.toFixed(1)} dB，已自动压低前置增益防止数字削波`}>
            防削波已介入
          </span>
        ) : null}
      </div>

      {/* 轻量 SVG 频响曲线预览（20Hz – 20kHz 对数横轴） */}
      <div className={styles.curveBox} data-enabled={eq.enabled ? "true" : "false"}>
        <svg
          className={styles.curveSvg}
          viewBox="0 0 420 112"
          preserveAspectRatio="none"
          role="img"
          aria-label={`EQ 频响曲线预览：${statusChip}`}
        >
          <defs>
            <linearGradient id="furinaEqFill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.30" />
              <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.03" />
            </linearGradient>
          </defs>

          {svg.gridX.map((g) => (
            <g key={g.label}>
              <line
                x1={g.x}
                y1={10}
                x2={g.x}
                y2={100}
                className={styles.gridLine}
              />
              <text x={g.x} y={109} textAnchor="middle" className={styles.gridLabel}>
                {g.label}
              </text>
            </g>
          ))}

          <line x1={14} y1={21} x2={406} y2={21} className={styles.gridLineSoft} />
          <line x1={14} y1={svg.zeroY} x2={406} y2={svg.zeroY} className={styles.zeroLine} />
          <line x1={14} y1={91} x2={406} y2={91} className={styles.gridLineSoft} />

          <text x={6} y={24} className={styles.dbLabel}>+12</text>
          <text x={6} y={svg.zeroY + 3} className={styles.dbLabel}>0</text>
          <text x={6} y={94} className={styles.dbLabel}>-12</text>

          <path d={svg.areaPath} fill="url(#furinaEqFill)" className={styles.curveArea} />
          <path d={svg.linePath} className={styles.curveStroke} />

          {svg.nodes.map((node) => (
            <circle
              key={node.index}
              cx={node.x}
              cy={node.y}
              r={node.enabled && Math.abs(node.gainDb) >= 0.05 ? 3.2 : 2.1}
              className={styles.curveNode}
              data-active={node.enabled && Math.abs(node.gainDb) >= 0.05 ? "true" : "false"}
            />
          ))}
        </svg>
      </div>

      {/* 内置预设 */}
      <div className={styles.presetRow} role="group" aria-label="EQ 内置预设">
        {EQ_BUILT_IN_PRESETS.map((preset) => {
          const active = eq.preset_id === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              className={styles.presetChip}
              data-active={active ? "true" : "false"}
              aria-pressed={active}
              title={preset.desc}
              onClick={() => handleSelectPreset(preset.id)}
            >
              {preset.name}
            </button>
          );
        })}
        {eq.preset_id === "apo_import" ? (
          <span className={styles.apoBadge} title={`已导入预设：${eq.preset_name}`}>
            AutoEQ · {eq.preset_name}
          </span>
        ) : null}
      </div>

      {/* Preamp 与防削波 + Equalizer APO / AutoEQ 导入 */}
      <div className={styles.controlsBar}>
        <div className={styles.preampWrap}>
          <span className={styles.preampLabel}>
            前置增益
            <strong className={styles.preampVal}>
              {eq.preamp_db >= 0 ? "+" : ""}
              {eq.preamp_db.toFixed(1)} dB
            </strong>
          </span>
          <input
            type="range"
            className={styles.preampRange}
            min={-18}
            max={6}
            step={0.5}
            value={Math.min(6, Math.max(-18, eq.preamp_db))}
            aria-label="前置增益 Preamp"
            onChange={(event) =>
              onChange({ ...eq, preamp_db: Number(event.target.value) })
            }
          />
          <label className={styles.autoCheck} title="根据频响最大正增益自动追加负向 Headroom，避免爆音削波">
            <input
              type="checkbox"
              checked={eq.auto_preamp}
              onChange={(event) =>
                onChange({ ...eq, auto_preamp: event.target.checked }, { immediate: true })
              }
            />
            <span>自动防削波</span>
          </label>
        </div>

        <div className={styles.actionBtns}>
          <input
            ref={fileInputRef}
            type="file"
            accept=".txt,text/plain"
            className={styles.hiddenInput}
            onChange={(event) => void handleBrowserFileChange(event)}
          />
          <button
            type="button"
            className={styles.actionBtn}
            disabled={busy}
            onClick={handleImportClick}
          >
            导入 AutoEQ (.txt)
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            data-active={pasteOpen ? "true" : "false"}
            onClick={() => setPasteOpen((v) => !v)}
          >
            粘贴 APO 文本
          </button>
          <button
            type="button"
            className={styles.actionBtn}
            onClick={handleResetFlat}
          >
            归零
          </button>
        </div>
      </div>

      <InlineCollapse open={pasteOpen}>
        <div className={styles.pastePanel}>
          <input
            type="text"
            className={styles.pasteNameInput}
            value={pasteName}
            placeholder="预设名称（可选，如：HD650 AutoEQ）"
            aria-label="导入预设名称"
            onChange={(event) => setPasteName(event.target.value)}
          />
          <textarea
            className={styles.pasteArea}
            rows={5}
            value={pasteRaw}
            placeholder={APO_PLACEHOLDER}
            aria-label="Equalizer APO 预设文本"
            spellCheck={false}
            onChange={(event) => setPasteRaw(event.target.value)}
          />
          <div className={styles.pasteActions}>
            <span className={styles.pasteHint}>
              支持 Preamp 与 PK / LSC / HSC（Q 或 BW Oct）标准语句
            </span>
            <button
              type="button"
              className={styles.pasteApplyBtn}
              disabled={busy || !pasteRaw.trim()}
              onClick={() => void handlePasteSubmit()}
            >
              解析并应用
            </button>
          </div>
        </div>
      </InlineCollapse>

      <InlineCollapse open={Boolean(importMessage)}>
        <div className={styles.noticeOk} role="status">
          {importMessage ?? lastImportMsgRef.current}
        </div>
      </InlineCollapse>
      <InlineCollapse open={Boolean(importError)}>
        <div className={styles.noticeErr} role="alert">
          {importError ?? lastImportErrRef.current}
        </div>
      </InlineCollapse>

      {/* 频段精细调节网格（兼容 10 段标准与 AutoEQ N 段补偿） */}
      <div className={styles.bandsGrid}>
        {eq.bands.map((band, index) => {
          const gainText = `${band.gain_db > 0 ? "+" : ""}${band.gain_db.toFixed(1)}`;
          return (
            <div
              key={`${index}-${band.freq_hz}`}
              className={styles.bandRow}
              data-disabled={!band.enabled ? "true" : "false"}
            >
              <button
                type="button"
                className={styles.bandToggle}
                data-on={band.enabled ? "true" : "false"}
                title={band.enabled ? "点击旁通此频段" : "点击启用此频段"}
                aria-label={`频段 ${formatFreqHz(band.freq_hz)} Hz 开关`}
                onClick={() => updateBand(index, { enabled: !band.enabled }, true)}
              >
                {filterTypeShortLabel(band.filter_type)}
              </button>
              <span className={styles.bandFreq} title={`中心频点 ${band.freq_hz} Hz · Q=${band.q}`}>
                {formatFreqHz(band.freq_hz)}
              </span>
              <input
                type="range"
                className={styles.bandRange}
                min={-15}
                max={15}
                step={0.5}
                value={Math.min(15, Math.max(-15, band.gain_db))}
                disabled={!band.enabled}
                aria-label={`${formatFreqHz(band.freq_hz)} Hz 增益`}
                onChange={(event) => updateBand(index, { gain_db: Number(event.target.value) })}
              />
              <span
                className={styles.bandGain}
                data-sign={band.gain_db > 0.05 ? "pos" : band.gain_db < -0.05 ? "neg" : "zero"}
              >
                {gainText}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
