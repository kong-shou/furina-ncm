import type { WaterTheme } from "../engine/OceanEngine";
import { useUiStore } from "../stores/ui";

export type ThemeSwitchHandler = (target: WaterTheme) => void;

let activeHandler: ThemeSwitchHandler | null = null;

export function registerThemeSwitchHandler(handler: ThemeSwitchHandler): () => void {
  activeHandler = handler;
  return () => {
    if (activeHandler === handler) activeHandler = null;
  };
}

/**
 * Trigger theme transition using whichever backdrop/curtain is currently mounted
 * (`ArkheCurtain` 520ms water-blade sweep in `flat` style, `OceanBackdrop` 620ms waterline in `ocean` style).
 */
export function requestThemeSwitch(target: WaterTheme): void {
  if (activeHandler) {
    activeHandler(target);
  } else {
    useUiStore.getState().setTheme(target);
  }
}
