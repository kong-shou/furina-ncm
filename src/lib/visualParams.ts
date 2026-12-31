import type { MotionTier, TimeOfDay, WaterTheme, WeatherKind } from "../engine/OceanEngine";
import type { AppSettings, LyricData, SalonMemberId, SpectrumMode, VisualStyle } from "./models";
import { SALON_MEMBER_IDS, SIDEBAR_MODULE_IDS } from "./models";
import { applyAppearanceToDocument, normalizeAccent } from "./settings";
import { useLibraryStore } from "../stores/library";
import { useLocalLibraryStore } from "../stores/localLibrary";
import { usePlayerStore } from "../stores/player";
import { useSettingsStore } from "../stores/settings";
import { useUiStore } from "../stores/ui";

const STYLES: VisualStyle[] = ["flat", "ocean"];
const THEMES: WaterTheme[] = ["shallows", "deep"];
const TIMES: TimeOfDay[] = ["dawn", "day", "sunset", "night"];
const WEATHERS: WeatherKind[] = ["clear", "cloudy", "rain", "starry"];
const MOTIONS: MotionTier[] = ["calm", "ripple", "vivid"];

/**
 * Deterministic URL query hooks for headless visual checks (no effect in normal use):
 * ?style=flat&theme=shallows (白昼剧场) / ?style=flat&theme=deep (星夜独舞)
 * ?style=ocean&theme=deep&time=night&weather=starry&motion=ripple&pos=2800&playing=0&login=1
 * ?nav=search&q=枫丹 / ?nav=artist&artist=1001 / ?nav=downloads / ?nav=settings
 * ?demoLyric=jp|instrumental (lyric panel preview) / ?demoLocal=1 (remembered scan dirs + local-scan rows + duplicate groups)
 */

/** Deterministic Japanese ruby/romaji lyric fixture for headless lyric-panel screenshots. */
const DEMO_JP_LYRIC: LyricData = {
  source: "yrc",
  provider: "amll-ttml",
  has_translation: true,
  has_phonetics: true,
  lines: [
    {
      start_ms: 400,
      end_ms: 4200,
      text: "夜风に揺れる水の光",
      words: [],
      translation: "夜风中摇曳的水之光",
      ruby: "よかぜにゆれるみずのひかり",
      romaji: "yo kaze ni yureru mizu no hikari",
    },
    {
      start_ms: 4600,
      end_ms: 8400,
      text: "そっと胸にしまう約束",
      words: [],
      translation: "轻轻珍藏于心的约定",
      ruby: "そっとむねにしまうやくそく",
      romaji: "sotto mune ni shimau yakusoku",
    },
    {
      start_ms: 8800,
      end_ms: 12600,
      text: "波の向こうで歌が響く",
      words: [],
      translation: "歌声在波浪彼端回响",
      ruby: "なみのむこうでうたがひびく",
      romaji: "nami no mukou de uta ga hibiku",
    },
    {
      start_ms: 13000,
      end_ms: 16800,
      text: "朝が来るまで踊りましょう",
      words: [],
      translation: "直到黎明降临前一直起舞吧",
      ruby: "あさがくるまでおどりましょう",
      romaji: "asa ga kuru made odorimashou",
    },
  ],
};

const DEMO_INSTRUMENTAL_LYRIC: LyricData = {
  source: "instrumental",
  instrumental: true,
  has_translation: false,
  lines: [],
};
export function applyVisualParams(): void {
  if (typeof window === "undefined") return;
  const q = new URLSearchParams(window.location.search);
  const ui = useUiStore.getState();
  const settingsPatch: Partial<AppSettings> = {};

  const style = q.get("style");
  if (style && (STYLES as string[]).includes(style)) {
    ui.setVisualStyle(style as VisualStyle);
    settingsPatch.visual_style = style as VisualStyle;
  }
  const variant = q.get("variant");
  if (variant === "pneuma") {
    ui.setVisualStyle("flat");
    ui.setTheme("shallows");
    settingsPatch.visual_style = "flat";
    settingsPatch.theme = "shallows";
  } else if (variant === "ousia") {
    ui.setVisualStyle("flat");
    ui.setTheme("deep");
    settingsPatch.visual_style = "flat";
    settingsPatch.theme = "deep";
  }
  const salon = q.get("salon");
  if (salon && (SALON_MEMBER_IDS as readonly string[]).includes(salon)) {
    ui.setSalonMember(salon as SalonMemberId);
    settingsPatch.salon_member = salon as SalonMemberId;
  }
  const theme = q.get("theme");
  if (theme && (THEMES as string[]).includes(theme)) {
    ui.setTheme(theme as WaterTheme);
    settingsPatch.theme = theme as WaterTheme;
  }
  const time = q.get("time");
  if (time && (TIMES as string[]).includes(time)) {
    ui.setTimeOfDay(time as TimeOfDay);
    settingsPatch.time_of_day = time as TimeOfDay;
  }
  const weather = q.get("weather");
  if (weather && (WEATHERS as string[]).includes(weather)) {
    ui.setWeather(weather as WeatherKind);
    settingsPatch.weather = weather as WeatherKind;
  }
  const motion = q.get("motion");
  if (motion && (MOTIONS as string[]).includes(motion)) {
    ui.setMotion(motion as MotionTier);
    settingsPatch.motion = motion as MotionTier;
  }
  const spectrum = q.get("spectrum");
  if (spectrum && ["both", "cover", "bar", "off"].includes(spectrum)) {
    settingsPatch.spectrum_mode = spectrum as SpectrumMode;
  }
  const spectrumPaused = q.get("spectrumPaused");
  if (spectrumPaused === "1") {
    settingsPatch.spectrum_mode = "off";
  }
  const accentRaw = q.get("accent");
  if (accentRaw !== null) {
    // ?accent=C9587A (with or without leading #) drives the custom accent preview.
    const accent = normalizeAccent(accentRaw);
    if (accent) {
      settingsPatch.accent = accent;
      applyAppearanceToDocument({
        accent,
        panel_alpha: useSettingsStore.getState().panel_alpha,
      });
    }
  }
  if (Object.keys(settingsPatch).length > 0) {
    // Keep the settings store in sync so hydration doesn't override URL-driven scenes.
    useSettingsStore.setState(settingsPatch);
  }

  const nav = q.get("nav");
  const artist = q.get("artist");
  if (nav === "artist" && artist && Number.isFinite(Number(artist))) {
    ui.openArtist(Number(artist), q.get("name") ?? "");
  } else if (nav && (SIDEBAR_MODULE_IDS as readonly string[]).includes(nav)) {
    ui.navigate(nav);
  }

  const keyword = q.get("q");
  if (keyword) {
    ui.openSearch(keyword);
  }

  const pos = q.get("pos");
  if (pos !== null && pos !== "" && Number.isFinite(Number(pos))) {
    usePlayerStore.setState({
      positionMs: Math.max(0, Number(pos)),
      hostTimestampMs: Date.now(),
      playing: q.get("playing") !== "0",
    });
  }

  const demoLyric = q.get("demoLyric");
  if (demoLyric === "jp" || demoLyric === "instrumental") {
    const cur = usePlayerStore.getState().currentTrack;
    useLibraryStore.setState({
      lyric: demoLyric === "jp" ? DEMO_JP_LYRIC : DEMO_INSTRUMENTAL_LYRIC,
      lyricTrackId: cur.id > 0 ? cur.id : 1,
    });
  }
  // Deterministic delayed lyric update (mirrors the backend `furina://lyric-updated`
  // event path, e.g. background UtaTen kana hydration) for rAF-gating regressions.
  const lateLyric = q.get("lateLyric");
  if (lateLyric === "jp" || lateLyric === "instrumental") {
    window.setTimeout(() => {
      const cur = usePlayerStore.getState().currentTrack;
      useLibraryStore
        .getState()
        .applyLyricUpdate(
          cur.id > 0 ? cur.id : 1,
          lateLyric === "jp" ? DEMO_JP_LYRIC : DEMO_INSTRUMENTAL_LYRIC
        );
    }, 650);
  }

  if (q.get("demoLocal") === "1") {
    useLocalLibraryStore.setState({
      scanDirs: ["D:\\Music\\Fontaine Collection", "C:\\Users\\Furina\\Music\\FurinaNCM\\LocalLibrary"],
    });
  }

  if (q.get("login") === "1") {
    useLibraryStore.getState().openLoginModal();
  }
}