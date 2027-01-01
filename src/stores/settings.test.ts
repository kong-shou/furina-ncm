import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import {
  DEFAULT_SETTINGS,
  DEFAULT_SPECTRUM_PARAMS,
  type AudioDeviceListSnapshot,
  type EqConfig,
} from "../lib/models";
import { pushSpectrumParams } from "../lib/spectrumBridge";
import { getGlobalMaxFps, setGlobalMaxFps } from "../lib/rafScheduler";
import { useSettingsStore } from "./settings";

function setTauriEnv(on: boolean): void {
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  if (!g.window) g.window = {};
  if (on) {
    g.window.__TAURI_INTERNALS__ = {};
  } else {
    delete g.window.__TAURI_INTERNALS__;
  }
}

function defaultsPayload() {
  return { ...DEFAULT_SETTINGS, hotkeys: { ...DEFAULT_SETTINGS.hotkeys }, eq: { ...DEFAULT_SETTINGS.eq } };
}

function demoDeviceSnapshot(): AudioDeviceListSnapshot {
  return {
    mpv_loaded: true,
    preferred_device: "auto",
    active_device: "auto",
    active_device_label: "系统默认音频设备（自动）",
    audio_exclusive: false,
    fallback_notice: null,
    devices: [],
  };
}

function resetStoreState(): void {
  useSettingsStore.setState({
    ...defaultsPayload(),
    hydrated: true,
    saving: false,
    savedAt: 0,
    error: null,
    audioDevices: [],
    activeAudioDevice: "auto",
    activeAudioDeviceLabel: "",
    audioFallbackNotice: null,
    audioDevicesLoading: false,
    eqBusy: false,
    eqImportMessage: null,
    eqImportError: null,
  });
}

describe("settings store · reset race hardening (BUG-02)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invokeMock.mockReset();
    setTauriEnv(true);
    resetStoreState();
  });

  afterEach(() => {
    vi.useRealTimers();
    setTauriEnv(false);
  });

  it("reset cancels debounced auto-save and pending EQ push captured before reset", async () => {
    let eqPushes = 0;
    let saves = 0;
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "reset_settings") return defaultsPayload();
      if (cmd === "list_audio_devices") return demoDeviceSnapshot();
      if (cmd === "set_eq_config") {
        eqPushes += 1;
        return DEFAULT_SETTINGS.eq;
      }
      if (cmd === "save_settings") {
        saves += 1;
        return defaultsPayload();
      }
      return null;
    });

    const customEq: EqConfig = { ...DEFAULT_SETTINGS.eq, enabled: true, preamp_db: 4.2 };
    useSettingsStore.getState().update({ theme: "deep" });
    useSettingsStore.getState().updateEq(customEq);
    await useSettingsStore.getState().reset(false);
    await vi.advanceTimersByTimeAsync(120);

    expect(eqPushes, "stale debounced EQ push must not fire after reset").toBe(0);
    expect(saves, "stale debounced auto-save must not fire after reset").toBe(0);
    const s = useSettingsStore.getState();
    expect(s.theme).toBe(DEFAULT_SETTINGS.theme);
    expect(s.eq).toEqual(DEFAULT_SETTINGS.eq);
    expect(s.error).toBeNull();
  });

  it("ignores an in-flight set_eq_config response that resolves after reset", async () => {
    const eqHolder: { resolve?: (value: EqConfig) => void } = {};
    const eqPromise = new Promise<EqConfig>((resolve) => {
      eqHolder.resolve = resolve;
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "reset_settings") return Promise.resolve(defaultsPayload());
      if (cmd === "list_audio_devices") return Promise.resolve(demoDeviceSnapshot());
      if (cmd === "set_eq_config") return eqPromise;
      return Promise.resolve(null);
    });

    const customEq: EqConfig = { ...DEFAULT_SETTINGS.eq, enabled: true, preamp_db: 5.5 };
    useSettingsStore.getState().updateEq(customEq, { immediate: true });
    expect(invokeMock).toHaveBeenCalledWith("set_eq_config", { eq: customEq });

    await useSettingsStore.getState().reset(false);
    eqHolder.resolve?.({ ...customEq, preamp_db: 9.9 });
    await eqPromise;
    await Promise.resolve();

    const s = useSettingsStore.getState();
    expect(s.eq.preamp_db).toBe(DEFAULT_SETTINGS.eq.preamp_db);
    expect(s.eq.enabled).toBe(DEFAULT_SETTINGS.eq.enabled);
  });

  it("reset passes keepDirectory through and clears busy/error flags", async () => {
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "reset_settings") return defaultsPayload();
      if (cmd === "list_audio_devices") return demoDeviceSnapshot();
      return null;
    });
    useSettingsStore.setState({ saving: true, eqBusy: true, eqImportError: "旧错误", error: "旧错误" });
    await useSettingsStore.getState().reset(true);
    expect(invokeMock).toHaveBeenCalledWith("reset_settings", { keepDirectory: true });
    const s = useSettingsStore.getState();
    expect(s.saving).toBe(false);
    expect(s.eqBusy).toBe(false);
    expect(s.eqImportError).toBeNull();
    expect(s.error).toBeNull();
  });
});

describe("settings store · spectrum DSP params sync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invokeMock.mockReset();
    setTauriEnv(true);
    resetStoreState();
  });

  afterEach(() => {
    vi.useRealTimers();
    setTauriEnv(false);
  });

  it("pushes set_spectrum_params on hydrate, parameter updates, and reset", async () => {
    const stored = {
      ...defaultsPayload(),
      spectrum_algorithm: "punch" as const,
      spectrum_gamma: 2.2,
      spectrum_smooth3tap: true,
    };
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "get_settings") return stored;
      if (cmd === "reset_settings") return defaultsPayload();
      if (cmd === "list_audio_devices") return demoDeviceSnapshot();
      if (cmd === "set_spectrum_params") return null;
      if (cmd === "save_settings") return stored;
      return null;
    });

    await useSettingsStore.getState().hydrate();
    expect(invokeMock).toHaveBeenCalledWith("set_spectrum_params", {
      params: {
        ...DEFAULT_SPECTRUM_PARAMS,
        spectrum_algorithm: "punch",
        spectrum_gamma: 2.2,
        spectrum_smooth3tap: true,
      },
    });

    invokeMock.mockClear();
    // Unrelated setting change should not push set_spectrum_params
    useSettingsStore.getState().update({ theme: "deep" });
    expect(invokeMock).not.toHaveBeenCalledWith("set_spectrum_params", expect.anything());

    // Updating a spectrum parameter pushes clamped values immediately
    useSettingsStore.getState().update({ spectrum_bass_boost: 99, spectrum_algorithm: "linear" });
    expect(invokeMock).toHaveBeenCalledWith("set_spectrum_params", {
      params: {
        ...DEFAULT_SPECTRUM_PARAMS,
        spectrum_algorithm: "linear",
        spectrum_gamma: 2.2,
        spectrum_bass_boost: 14.0,
        spectrum_smooth3tap: true,
      },
    });

    invokeMock.mockClear();
    await useSettingsStore.getState().reset(false);
    expect(invokeMock).toHaveBeenCalledWith("set_spectrum_params", {
      params: DEFAULT_SPECTRUM_PARAMS,
    });
  });

  it("degrades silently without calling Tauri invoke in browser preview", async () => {
    setTauriEnv(false);
    invokeMock.mockClear();
    await expect(
      pushSpectrumParams({ spectrum_algorithm: "punch", spectrum_gain: 1.8 })
    ).resolves.toBeUndefined();
    expect(invokeMock).not.toHaveBeenCalled();

    useSettingsStore.getState().update({ spectrum_gamma: 2.5 });
    expect(useSettingsStore.getState().spectrum_gamma).toBe(2.5);
    expect(invokeMock).not.toHaveBeenCalled();
  });
});

describe("settings store · fps_cap_30 runtime sync", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invokeMock.mockReset();
    setGlobalMaxFps(null);
    setTauriEnv(true);
    resetStoreState();
  });

  afterEach(() => {
    setGlobalMaxFps(null);
    vi.useRealTimers();
    setTauriEnv(false);
  });

  it("applies setGlobalMaxFps(30 | null) immediately on hydrate, update, and reset", async () => {
    const stored = { ...defaultsPayload(), fps_cap_30: true };
    invokeMock.mockImplementation(async (cmd: string) => {
      if (cmd === "get_settings") return stored;
      if (cmd === "reset_settings") return defaultsPayload();
      if (cmd === "list_audio_devices") return demoDeviceSnapshot();
      if (cmd === "save_settings") return { ...defaultsPayload(), fps_cap_30: useSettingsStore.getState().fps_cap_30 };
      return null;
    });

    await useSettingsStore.getState().hydrate();
    expect(useSettingsStore.getState().fps_cap_30).toBe(true);
    expect(getGlobalMaxFps()).toBe(30);

    useSettingsStore.getState().update({ fps_cap_30: false });
    expect(useSettingsStore.getState().fps_cap_30).toBe(false);
    expect(getGlobalMaxFps()).toBeNull();

    useSettingsStore.getState().update({ fps_cap_30: true });
    expect(getGlobalMaxFps()).toBe(30);

    await useSettingsStore.getState().reset(false);
    expect(useSettingsStore.getState().fps_cap_30).toBe(false);
    expect(getGlobalMaxFps()).toBeNull();
  });

  it("applies fps_cap_30 immediately in browser preview mode without Tauri invoke", async () => {
    setTauriEnv(false);
    invokeMock.mockClear();

    useSettingsStore.getState().update({ fps_cap_30: true });
    expect(useSettingsStore.getState().fps_cap_30).toBe(true);
    expect(getGlobalMaxFps()).toBe(30);
    expect(invokeMock).not.toHaveBeenCalled();

    useSettingsStore.getState().update({ fps_cap_30: false });
    expect(getGlobalMaxFps()).toBeNull();
  });
});

describe("settings store · default quality preference", () => {
  it("defaults to jymaster (highest quality) in DEFAULT_SETTINGS and the store", () => {
    resetStoreState();
    expect(DEFAULT_SETTINGS.quality).toBe("jymaster");
    expect(useSettingsStore.getState().quality).toBe("jymaster");
  });
});