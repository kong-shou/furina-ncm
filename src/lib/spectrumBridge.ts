import { invoke } from "@tauri-apps/api/core";
import { isTauri } from "./env";
import type { SpectrumParams } from "./models";
import { sanitizeSpectrumParams } from "./settings";
import {
  ingestSpectrumFrame,
  setDemoSpectrumParams,
  type SpectrumWireFrame,
} from "./spectrumBus";

/**
 * Push spectrum DSP parameters to the Rust capture host (`set_spectrum_params`)
 * and mirror them to the demo-mode synthesizer.
 * Silently no-ops the Tauri IPC call in browser preview / non-Tauri environments.
 */
export async function pushSpectrumParams(
  params: Partial<SpectrumParams>
): Promise<void> {
  const clean = sanitizeSpectrumParams(params);
  setDemoSpectrumParams(clean);
  if (!isTauri()) return;
  try {
    await invoke("set_spectrum_params", { params: clean });
  } catch {
    // Gracefully degrade when running against preview/older hosts.
  }
}

/**
 * Phase 25 Tauri bridge:
 * - subscribes to `furina://audio-spectrum` frames emitted by the Rust capture host;
 * - reports main-window visibility (`set_spectrum_visible`) so capture parks on
 *   minimize / hide / close-to-tray and resumes when shown again;
 * - optionally pushes initial spectrum DSP parameters on attach.
 * No-ops in browser preview / Playwright.
 */
export async function attachSpectrumBridge(
  initialParams?: Partial<SpectrumParams>
): Promise<() => void> {
  if (initialParams) {
    void pushSpectrumParams(initialParams);
  }
  if (!isTauri() || typeof document === "undefined") return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  const unlisten = await listen<SpectrumWireFrame>("furina://audio-spectrum", (event) => {
    ingestSpectrumFrame(event.payload ?? null);
  });
  const syncVisible = () => {
    void invoke("set_spectrum_visible", { visible: !document.hidden }).catch(() => {});
  };
  syncVisible();
  document.addEventListener("visibilitychange", syncVisible);
  return () => {
    document.removeEventListener("visibilitychange", syncVisible);
    try {
      unlisten();
    } catch {
      // ignore
    }
    void invoke("set_spectrum_visible", { visible: false }).catch(() => {});
  };
}