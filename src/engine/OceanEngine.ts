import { getGlobalMaxFps } from "../lib/rafScheduler";

export type WaterTheme = "shallows" | "deep";
export type TimeOfDay = "dawn" | "day" | "sunset" | "night";
export type WeatherKind = "clear" | "cloudy" | "rain" | "starry";
export type MotionTier = "calm" | "ripple" | "vivid";

export interface OceanStats {
  fps: number;
  frozen: boolean;
  res: string;
  scale: string;
}

/** Normalized [0..1] viewport rectangle of the central main content pane (top-left origin). */
export interface MainRectNorm {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface OceanEngineOptions {
  theme?: WaterTheme;
  timeOfDay?: TimeOfDay;
  weather?: WeatherKind;
  motion?: MotionTier;
  autoFreeze?: boolean;
  mainRect?: MainRectNorm;
  onStats?: (stats: OceanStats) => void;
}

const DEFAULT_MAIN_RECT: MainRectNorm = {
  left: 204 / 1280,
  top: 52 / 800,
  right: (1280 - 304) / 1280,
  bottom: (800 - 72) / 800,
};

/**
 * FurinaNCM OceanEngine V3 — Next-Gen Hybrid Real-Time WebGL2 Optical Engine:
 *
 * 1. Dual-Layer Parallax Shinkai Anime Clouds (`clouds_hero.webp` + `clouds_cirrus.webp`,
 *    RGBA alpha layers composited inside WebGL2 so clouds drift in parallax, re-light dynamically
 *    for dawn/day/sunset/night, AND reflect live inside the 3D rolling ocean waves!).
 * 2. True 3D Raymarched Seascape Ocean Surface (TDM sharp-crested wave octaves + binary search
 *    surface intersection + dual counter-scrolling 1024px `water_normal_1024.webp` micro-ripples
 *    + Schlick Fresnel live sky/cloud reflection + emerald turquoise Subsurface Scattering
 *    through wave crests + glittering GGX sun sparkles + crest foam wisps).
 * 3. True Half-Underwater Glass Meniscus Split-Shot Cutaway:
 *    - Total-internal-reflection liquid lens rim with subtle RGB chromatic dispersion
 *    - Dual counter-scrolling 1024px `water_caustics_1024.webp` silk caustics with Snell wave
 *      distortion + wave-coupled diagonal underwater sunbeams + 18 depth-layered specular bubbles
 *    - Live interactive pointer ripples (moving/clicking over water sends real propagating ripples!)
 *    - Live concentric raindrop ripples on rain weather + sub-pixel twinkling stars on night/starry.
 * 4. Deep Sea Underwater Raytraced Snell's Window:
 *    - Real `refract(rd, -N, IOR_WATER / IOR_AIR)` Total Internal Reflection (Evan Wallace physics)
 *    - Animated overhead water waves + caustics-coupled diagonal volumetric Tyndall God Rays
 *    - Clean velvet abyssal navy with zero full-screen spiderweb noise + drifting deep bokeh motes.
 */
export class OceanEngine {
  private canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private shaders: WebGLShader[] = [];
  private buffer: WebGLBuffer | null = null;
  private destroyed = false;

  // Textures: 0=cloudsHero, 1=cloudsCirrus, 2=caustics1024, 3=normal1024
  private textures: (WebGLTexture | null)[] = [null, null, null, null];
  private texReady = [0, 0, 0, 0];

  private theme: WaterTheme;
  private timeOfDay: TimeOfDay;
  private weather: WeatherKind;
  private motion: MotionTier;
  private autoFreeze: boolean;
  private mainRect: MainRectNorm;
  private onStats?: (stats: OceanStats) => void;

  // Up to 6 simultaneous interactive water ripples: (uvX, uvY, birthTime, strength)
  private ripples = new Float32Array(24);
  private rippleCursor = 0;
  private lastMoveRippleAt = 0;

  private uTime: WebGLUniformLocation | null = null;
  private uTheme: WebGLUniformLocation | null = null;
  private uTimeOfDay: WebGLUniformLocation | null = null;
  private uWeather: WebGLUniformLocation | null = null;
  private uMotionAmp: WebGLUniformLocation | null = null;
  private uRes: WebGLUniformLocation | null = null;
  private uMainRect: WebGLUniformLocation | null = null;
  private uTexReady: WebGLUniformLocation | null = null;
  private uRipples: WebGLUniformLocation | null = null;
  private uSamplers: (WebGLUniformLocation | null)[] = [];

  private rafId: number | null = null;
  private sleepTimerId: number | null = null;
  private lastFrameTs = 0;
  private elapsed = 2.2;
  private running = false;
  private frozenByBlur = false;
  private frozenByVisibility = false;
  private blurTimer: number | null = null;
  private frameCount = 0;
  private fpsWindowStart = performance.now();
  private currentFps = 0;

  constructor(canvas: HTMLCanvasElement, opts: OceanEngineOptions = {}) {
    this.canvas = canvas;
    this.theme = opts.theme ?? "shallows";
    this.timeOfDay = opts.timeOfDay ?? "day";
    this.weather = opts.weather ?? "clear";
    this.motion = opts.motion ?? "ripple";
    this.autoFreeze = opts.autoFreeze ?? true;
    this.mainRect = opts.mainRect ?? { ...DEFAULT_MAIN_RECT };
    this.onStats = opts.onStats;

    this.initGL();
    this.loadTexture("/assets/clouds_hero.webp", 0, false);
    this.loadTexture("/assets/clouds_cirrus.webp", 1, false);
    this.loadTexture("/assets/water_caustics_1024.webp", 2, true);
    this.loadTexture("/assets/water_normal_1024.webp", 3, true);
    this.bindEvents();
    this.resize();
    this.renderSingleFrame();
    this.syncLoop();
    this.emitStats();
  }

  private getScale(): number {
    if (this.motion === "calm") return 0.4;
    if (this.motion === "vivid") return 0.6;
    return 0.5;
  }

  private getTargetFps(): number {
    const baseFps = 30;
    const cap = getGlobalMaxFps();
    return cap !== null ? Math.min(baseFps, cap) : baseFps;
  }

  private getTargetIntervalMs(): number {
    return 1000 / this.getTargetFps();
  }

  private createFallbackTex(unit: number, repeat: boolean): WebGLTexture | null {
    const gl = this.gl;
    if (!gl) return null;
    const tex = gl.createTexture();
    if (!tex) return null;
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const px =
      unit === 3
        ? new Uint8Array([128, 128, 255, 255]) // flat tangent normal (0, 0, 1)
        : new Uint8Array([0, 0, 0, 0]);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
    return tex;
  }

  private loadTexture(url: string, unit: number, repeat: boolean): void {
    if (typeof Image === "undefined") return;
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      if (this.destroyed || !this.gl) return;
      const gl = this.gl;
      const tex = this.textures[unit];
      if (!tex) return;
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      const wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      if (repeat) {
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
      } else {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      }
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      this.texReady[unit] = 1;
      this.renderSingleFrame();
    };
    img.src = url;
  }

  public addRipple(mainUvX: number, mainUvY: number, strength = 0.85): void {
    const idx = (this.rippleCursor % 6) * 4;
    this.ripples[idx] = mainUvX;
    this.ripples[idx + 1] = mainUvY;
    this.ripples[idx + 2] = this.elapsed;
    this.ripples[idx + 3] = strength;
    this.rippleCursor += 1;
    if (!this.running) this.renderSingleFrame();
  }

  private initGL(): void {
    const gl = this.canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "low-power",
      preserveDrawingBuffer: false,
    });
    if (!gl) return;
    this.gl = gl;

    const vsSrc = `#version 300 es
      in vec2 a_pos;
      out vec2 v_uv;
      void main() {
        v_uv = a_pos * 0.5 + 0.5;
        gl_Position = vec4(a_pos, 0.0, 1.0);
      }
    `;

    const fsSrc = `#version 300 es
      precision highp float;
      in vec2 v_uv;
      out vec4 outColor;

      uniform float u_time;
      uniform float u_theme;
      uniform float u_timeOfDay;
      uniform float u_weather;
      uniform float u_motionAmp;
      uniform vec2 u_res;
      uniform vec4 u_mainRect;       // (left, top, right, bottom) top-left normalized
      uniform vec4 u_texReady;       // (heroCloud, cirrus, caustics, normal)
      uniform vec4 u_ripples[6];     // (mainX, mainY, birthTime, strength)

      uniform sampler2D u_cloudsHero;
      uniform sampler2D u_cloudsCirrus;
      uniform sampler2D u_causticsTex;
      uniform sampler2D u_normalTex;

      const float IOR_AIR = 1.0;
      const float IOR_WATER = 1.333;
      const mat2 OCTAVE_M = mat2(1.6, 1.2, -1.2, 1.6);

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      vec2 hash22(vec2 p) {
        p = vec2(dot(p, vec2(127.1, 311.7)), dot(p, vec2(269.5, 183.3)));
        return fract(sin(p) * 43758.5453123);
      }

      float vnoise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        vec2 u = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
          mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
          u.y
        );
      }

      // =======================================================================
      // TDM Seascape Sharp-Crested Ocean Octave (True Real-Time 3D Waves!)
      // =======================================================================
      float seaOctave(vec2 uv, float choppy) {
        uv += vnoise(uv) * 0.85;
        vec2 wv = 1.0 - abs(sin(uv));
        vec2 swv = abs(cos(uv));
        wv = mix(wv, swv, wv);
        return pow(1.0 - pow(wv.x * wv.y, 0.65), choppy);
      }

      // 3D ocean surface heightfield (fast 4-octave TDM Seascape for raymarching)
      float seaHeight(vec3 p, float t) {
        float freq = 0.24;
        float amp = 0.42;
        float choppy = 2.6;
        vec2 uv = p.xz;
        uv.x *= 0.78;
        float h = 0.0;
        for (int i = 0; i < 4; i++) {
          float d = seaOctave((uv + t * 0.85) * freq, choppy);
          d += seaOctave((uv - t * 0.72) * freq, choppy);
          h += d * amp;
          uv = OCTAVE_M * uv;
          freq *= 1.85;
          amp *= 0.26;
          choppy = mix(choppy, 1.0, 0.22);
        }
        return h;
      }

      // Sample dual counter-scrolling 1024px tangent-space water normal map
      vec3 sampleMicroNormal(vec2 worldXZ, float t) {
        if (u_texReady.w < 0.5) return vec3(0.0, 1.0, 0.0);
        vec2 uv1 = worldXZ * 0.14 + vec2(-t * 0.042, t * 0.028);
        vec2 uv2 = worldXZ * 0.23 + vec2(t * 0.032 + 0.41, -t * 0.021 + 0.73);
        vec3 n1 = texture(u_normalTex, uv1).rgb * 2.0 - 1.0;
        vec3 n2 = texture(u_normalTex, uv2).rgb * 2.0 - 1.0;
        vec2 tilt = (n1.xy + n2.xy * 0.75) * 0.36;
        return normalize(vec3(tilt.x, 1.0, tilt.y));
      }

      // Evaluate live interactive pointer ripples + raindrop ripples on screen space
      vec2 evalInteractiveRipples(vec2 uv, float aspect, float t) {
        float h = 0.0;
        vec2 grad = vec2(0.0);
        for (int i = 0; i < 6; i++) {
          vec4 rip = u_ripples[i];
          if (rip.w > 0.001) {
            float age = u_time - rip.z;
            if (age >= 0.0 && age < 3.6) {
              vec2 d = vec2((uv.x - rip.x) * aspect, uv.y - rip.y);
              float dist = length(d) + 1e-4;
              float front = age * 0.38;
              float env = exp(-abs(dist - front) * 18.0) * exp(-age * 1.05) * rip.w;
              float phase = (dist - front) * 48.0;
              h += sin(phase) * env;
              grad += (d / dist) * cos(phase) * env * 1.4;
            }
          }
        }
        // Rain weather concentric water surface ripples
        if (u_weather > 1.5 && u_weather < 2.5) {
          for (int j = 0; j < 4; j++) {
            float fj = float(j);
            float cyc = fract(t * 0.52 + fj * 0.25);
            float id = floor(t * 0.52 + fj * 0.25);
            vec2 c = vec2(0.12 + hash21(vec2(id, fj * 3.1)) * 0.76, 0.78 + hash21(vec2(id + 5.0, fj)) * 0.10);
            vec2 d = vec2((uv.x - c.x) * aspect, (uv.y - c.y) * 2.6);
            float dist = length(d) + 1e-4;
            float front = cyc * 0.26;
            float env = exp(-abs(dist - front) * 26.0) * (1.0 - cyc) * 0.65;
            grad += (d / dist) * cos((dist - front) * 65.0) * env;
          }
        }
        return grad;
      }

      // =======================================================================
      // 1. SHALLOWS SKY + DUAL-LAYER PARALLAX DOUBAO 4K SHINKAI ANIME CLOUDS
      // =======================================================================
      void getSkyPalette(out vec3 skyTop, out vec3 skyMid, out vec3 skyHor, out vec3 sunCol, out vec3 cloudLit, out vec3 cloudShd) {
        skyTop   = vec3(0.215, 0.575, 0.925); // #3793EC vivid Fontaine azure
        skyMid   = vec3(0.450, 0.768, 0.978); // #73C4F9
        skyHor   = vec3(0.795, 0.930, 0.998); // #CBEDFF
        sunCol   = vec3(1.000, 0.992, 0.955);
        cloudLit = vec3(1.000, 1.000, 1.000);
        cloudShd = vec3(0.760, 0.890, 0.990);

        if (u_timeOfDay < 0.5) {
          // Dawn
          skyTop   = vec3(0.35, 0.59, 0.91);
          skyMid   = vec3(0.70, 0.78, 0.95);
          skyHor   = vec3(0.99, 0.88, 0.86);
          sunCol   = vec3(1.00, 0.90, 0.84);
          cloudLit = vec3(1.00, 0.94, 0.91);
          cloudShd = vec3(0.74, 0.77, 0.93);
        } else if (u_timeOfDay > 1.5 && u_timeOfDay < 2.5) {
          // Sunset
          skyTop   = vec3(0.24, 0.45, 0.82);
          skyMid   = vec3(0.73, 0.65, 0.82);
          skyHor   = vec3(0.99, 0.79, 0.65);
          sunCol   = vec3(1.00, 0.82, 0.58);
          cloudLit = vec3(1.00, 0.88, 0.75);
          cloudShd = vec3(0.60, 0.62, 0.82);
        } else if (u_timeOfDay > 2.5) {
          // Luminous moonlit night (clear azure indigo, never muddy gray)
          skyTop   = vec3(0.075, 0.185, 0.39);
          skyMid   = vec3(0.135, 0.285, 0.53);
          skyHor   = vec3(0.240, 0.440, 0.69);
          sunCol   = vec3(0.86, 0.95, 1.00);
          cloudLit = vec3(0.68, 0.83, 0.98);
          cloudShd = vec3(0.25, 0.40, 0.62);
        }

        if (u_weather > 0.5 && u_weather < 1.5) {
          skyTop = mix(skyTop, vec3(0.55, 0.74, 0.90), 0.22);
          skyHor = mix(skyHor, vec3(0.86, 0.93, 0.98), 0.20);
        } else if (u_weather > 1.5 && u_weather < 2.5) {
          skyTop = mix(skyTop, vec3(0.35, 0.52, 0.71), 0.36);
          skyMid = mix(skyMid, vec3(0.54, 0.69, 0.84), 0.34);
          skyHor = mix(skyHor, vec3(0.72, 0.83, 0.92), 0.30);
          cloudLit = mix(cloudLit, vec3(0.88, 0.93, 0.97), 0.36);
          cloudShd = mix(cloudShd, vec3(0.52, 0.66, 0.80), 0.36);
        }
      }

      // Re-grade an anime cloud RGB sample based on luminance so dawn/sunset/night look painted natively!
      vec3 gradeCloudColor(vec3 rawRgb, vec3 litC, vec3 shdC) {
        if (u_timeOfDay > 0.5 && u_timeOfDay < 1.5 && u_weather < 1.5) {
          // Day clear: preserve 100% of Doubao's Shinkai artwork warm sunlit whites & cerulean shadows!
          return clamp(rawRgb * 1.03, 0.0, 1.0);
        }
        float lum = dot(rawRgb, vec3(0.299, 0.587, 0.114));
        vec3 graded = mix(shdC, litC, smoothstep(0.55, 0.98, lum));
        return mix(rawRgb * litC, graded, 0.68);
      }

      // Evaluate sky + dual-layer parallax clouds at full-window UV (x in 0..1, y=0 top .. 1 bottom)
      vec3 sampleSkyDome(vec2 uv, float mainCx, float t) {
        vec3 skyTop, skyMid, skyHor, sunCol, cloudLit, cloudShd;
        getSkyPalette(skyTop, skyMid, skyHor, sunCol, cloudLit, cloudShd);

        vec3 sky = mix(skyTop, skyMid, smoothstep(0.0, 0.48, uv.y));
        sky = mix(sky, skyHor, smoothstep(0.38, 0.84, uv.y));

        // High sun glow anchored over main stage
        vec2 sunPos = vec2(mainCx + 0.14, 0.04);
        if (u_timeOfDay < 0.5) sunPos = vec2(mainCx - 0.18, 0.18);
        else if (u_timeOfDay > 1.5 && u_timeOfDay < 2.5) sunPos = vec2(mainCx + 0.20, 0.32);
        float sDist = length(vec2((uv.x - sunPos.x) * 1.4, uv.y - sunPos.y));
        float glowMul = (u_weather > 1.5 && u_weather < 2.5) ? 0.10 : 0.26;
        sky += sunCol * exp(-sDist * 2.5) * glowMul;

        // Layer 1 (Far parallax): High wispy cirrus clouds drifting continuously across the full window
        if (u_texReady.y > 0.5) {
          float driftFar = fract(uv.x - t * 0.0048);
          vec2 cUv = vec2(driftFar, clamp((uv.y - 0.03) / 0.56, 0.0, 1.0));
          float yFade = smoothstep(0.02, 0.14, uv.y) * smoothstep(0.62, 0.40, uv.y);
          float xEdge = smoothstep(0.0, 0.07, driftFar) * smoothstep(1.0, 0.93, driftFar);
          vec4 cir = texture(u_cloudsCirrus, cUv);
          vec3 cirRgb = gradeCloudColor(cir.rgb, cloudLit, cloudShd);
          sky = mix(sky, cirRgb, cir.a * yFade * xEdge * 0.52);
        }

        // Layer 2 (Foreground parallax): Towering Shinkai hero cumulus clouds anchored on main stage,
        // softly spilling behind the semi-transparent sidebar and lyric panel
        if (u_texReady.x > 0.5) {
          float swayHero = sin(t * 0.075) * 0.018;
          float hu = (uv.x - (mainCx - 0.44) - swayHero) / 0.88;
          if (hu > 0.0 && hu < 1.0) {
            float hv = clamp((uv.y - 0.14) / 0.68, 0.0, 1.0);
            float hHorizMask = smoothstep(0.0, 0.09, hu) * smoothstep(1.0, 0.91, hu);
            float hVertMask = smoothstep(0.14, 0.22, uv.y) * smoothstep(0.83, 0.72, uv.y);
            vec4 hero = texture(u_cloudsHero, vec2(hu, hv));
            vec3 heroRgb = gradeCloudColor(hero.rgb, cloudLit, cloudShd);
            float cloudAlpha = clamp(hero.a * hHorizMask * hVertMask * (u_weather > 0.5 && u_weather < 2.5 ? 1.0 : 0.96), 0.0, 1.0);
            sky = mix(sky, heroRgb, cloudAlpha);
          }
        }

        return sky;
      }

      // =======================================================================
      // 2. SHALLOWS: 3D RAYMARCHED SEASCAPE + HALF-UNDERWATER GLASS MENISCUS
      // =======================================================================
      // Full-window front glass cutaway curve synced to the ocean swell
      float frontCutawayY(float x, float t, vec2 ripGrad) {
        // Gentle tilt sweeping across Sidebar -> Main -> LyricPanel (~0.768 left to ~0.838 right)
        float tilt = 0.772 + (x - 0.10) * 0.072;
        float w1 = -sin(x * 5.2 - t * 0.82 + 0.30) * 0.020;
        float w2 = -sin(x * 9.8 + t * 0.58 + 1.55) * 0.0082;
        float w3 = -sin(x * 17.5 - t * 1.30) * 0.0030;
        return tilt + w1 + w2 + w3 + ripGrad.y * 0.011;
      }

      // Far water horizon edge behind the rolling wave crests (controls 3D perspective ocean band)
      float oceanHorizonY(float x, float t) {
        float yF = frontCutawayY(x, t, vec2(0.0));
        float band = 0.032 + 0.036 * smoothstep(0.08, 0.92, x)
                   + 0.008 * (0.5 + 0.5 * sin(x * 6.0 - t * 0.90 + 0.8));
        return yF - band;
      }

      // Raymarch 3D TDM Seascape surface inside the perspective ocean band (10+5 high-precision steps)
      vec3 render3DOceanBand(vec2 uv, float yHor, float yFront, float fullAspect, float mainCx, float t, vec2 ripGrad) {
        float localV = clamp((uv.y - yHor) / max(0.015, yFront - yHor), 0.0, 1.0);
        vec3 ro = vec3(0.0, 1.35, t * 0.35);
        vec3 rd = normalize(vec3((uv.x - mainCx) * fullAspect * 1.15, -0.055 - localV * 0.34, 1.35));

        float distMin = 1.5;
        float distMax = 24.0;
        float d = distMin;
        float prevD = distMin;
        for (int i = 0; i < 10; i++) {
          float frac = float(i) / 9.0;
          d = mix(distMin, distMax, frac * frac);
          vec3 p = ro + rd * d;
          float err = p.y - seaHeight(p, t);
          if (err < 0.0) {
            float lo = prevD;
            float hi = d;
            for (int b = 0; b < 5; b++) {
              float mid = 0.5 * (lo + hi);
              vec3 mp = ro + rd * mid;
              if (mp.y - seaHeight(mp, t) < 0.0) hi = mid;
              else lo = mid;
            }
            d = 0.5 * (lo + hi);
            break;
          }
          prevD = d;
        }

        vec3 hit = ro + rd * d;
        float hHit = seaHeight(hit, t);

        // Distance-attenuated analytical + micro-ripple normals eliminate far-field aliasing shimmer!
        float eps = max(0.030, d * 0.007);
        vec3 nMacro = normalize(vec3(
          hHit - seaHeight(hit + vec3(eps, 0.0, 0.0), t),
          eps * 1.25,
          hHit - seaHeight(hit + vec3(0.0, 0.0, eps), t)
        ));
        float microFade = smoothstep(20.0, 2.5, d);
        vec3 nMicro = sampleMicroNormal(hit.xz, t);
        vec3 N = normalize(vec3(
          nMacro.x + nMicro.x * 0.48 * microFade + ripGrad.x * 0.42,
          nMacro.y,
          nMacro.z + nMicro.z * 0.48 * microFade + ripGrad.y * 0.42
        ));

        vec3 V = -rd;
        vec3 L = normalize(vec3(0.38, 0.62, 0.68));
        if (u_timeOfDay < 0.5) L = normalize(vec3(-0.42, 0.46, 0.78));
        else if (u_timeOfDay > 1.5 && u_timeOfDay < 2.5) L = normalize(vec3(0.55, 0.34, 0.76));

        // 1) Crystal-clear Fresnel (more transparent at steep angles so liquid glass shines through!)
        float ndotv = clamp(dot(N, V), 0.0, 1.0);
        float fresnel = clamp(0.05 + 0.90 * pow(1.0 - ndotv, 4.0), 0.0, 1.0);

        // 2) Live Sky & Shinkai Cloud Reflection (ONLY on 3D water surface)
        vec3 R = reflect(rd, N);
        vec2 reflSkyUv = vec2(
          clamp(uv.x + R.x * 0.18, 0.02, 0.98),
          clamp(0.74 - max(0.0, R.y) * 0.62, 0.04, 0.80)
        );
        vec3 reflected = sampleSkyDome(reflSkyUv, mainCx, t) * 1.05;

        // 3) Crystal-clear translucent turquoise water body (NO cloud image inside water — clouds only in surface reflection!)
        vec3 waterGlassTint = vec3(0.24, 0.80, 0.91);  // airy crystal aqua
        vec3 waterBright    = vec3(0.56, 0.93, 0.98);  // sunlit shallow crystal
        vec3 sssTint        = vec3(0.48, 0.99, 0.99);  // radiant aquamarine translucency
        if (u_timeOfDay > 2.5) {
          waterGlassTint = vec3(0.09, 0.30, 0.50);
          waterBright    = vec3(0.18, 0.46, 0.68);
          sssTint        = vec3(0.24, 0.64, 0.84);
        } else if (u_timeOfDay > 1.5) {
          waterBright    = mix(waterBright, vec3(0.76, 0.88, 0.92), 0.32);
          sssTint        = mix(sssTint, vec3(1.0, 0.88, 0.76), 0.34);
        }

        float diffuse = pow(dot(N, L) * 0.4 + 0.6, 2.2);
        vec3 refracted = mix(waterGlassTint, waterBright, clamp(diffuse, 0.0, 1.0));
        float crestHeight = smoothstep(0.18, 0.82, hHit);
        float sss = crestHeight * pow(clamp(dot(V, -L) * 0.5 + 0.5, 0.0, 1.0), 1.6) * (0.45 + 0.55 * localV);
        refracted += sssTint * sss * 0.42;

        // 4) Smooth anti-aliased sun glints (clamped roughness with distance to avoid pixel sparkle aliasing)
        vec3 H = normalize(L + V);
        float ndoth = max(dot(N, H), 0.0);
        float specPow = mix(36.0, 128.0, microFade);
        float sparkleSharp = pow(ndoth, specPow) * 1.15 * microFade;
        float sparkleBroad = pow(ndoth, 18.0) * 0.24;
        vec3 sunSparkleCol = (u_timeOfDay > 1.5 && u_timeOfDay < 2.5)
          ? vec3(1.0, 0.89, 0.72)
          : vec3(0.97, 1.0, 1.0);

        // 5) Delicate translucent crest sheen
        float foam = smoothstep(0.70, 0.96, hHit + (1.0 - N.y) * 0.75) * smoothstep(0.12, 0.75, localV) * microFade;

        vec3 col = mix(refracted, reflected, fresnel * 0.72);
        col += sunSparkleCol * (sparkleSharp + sparkleBroad) * (u_timeOfDay > 2.5 ? 0.42 : 0.95);
        col = mix(col, vec3(0.96, 1.0, 1.0), foam * 0.30);

        float farMist = smoothstep(0.24, 0.0, localV);
        vec3 horCol = sampleSkyDome(vec2(uv.x, 0.76), mainCx, t);
        col = mix(col, horCol, farMist * 0.56);

        return col;
      }

      // Depth-layered specular circular bubbles rising gracefully to the moving wave cutaway
      float renderShallowsBubbles(vec2 uv, float yFront, float aspect, float t) {
        float acc = 0.0;
        for (int i = 0; i < 18; i++) {
          float fi = float(i);
          float seed = fi * 13.73 + 1.9;
          float bx = 0.04 + fract(sin(seed * 91.7) * 43758.5453) * 0.92;
          float depthLayer = fract(seed * 0.29); // 0=far tiny, 1=near bokeh
          float speed = mix(0.014, 0.032, depthLayer);
          float life = fract(fract(seed * 0.67) + t * speed);
          float by = mix(1.02, yFront + 0.010, life);
          float sway = sin(t * 1.55 + seed * 3.1 + life * 6.5) * mix(0.003, 0.008, depthLayer);
          vec2 d = vec2((uv.x - bx - sway) * aspect, uv.y - by);
          float dist = length(d);
          float rad = mix(0.0018, 0.0058, depthLayer * depthLayer);
          // Crisp refractive ring + upper-left white specular highlight dot
          float rim = smoothstep(rad * 1.28, rad * 0.80, dist) * smoothstep(rad * 0.42, rad * 0.85, dist);
          float spec = smoothstep(rad * 0.52, 0.0, length(d - vec2(-rad * 0.30, -rad * 0.32)));
          float fade = smoothstep(0.0, 0.14, life) * smoothstep(1.0, 0.82, life);
          acc += (rim * 0.58 + spec * 0.98) * fade * mix(0.45, 1.0, depthLayer);
        }
        return clamp(acc, 0.0, 1.15);
      }

      vec3 renderShallowsScene(vec2 uv, vec2 fullPx, float fullAspect, float mainCx, float t) {
        vec2 ripGrad = evalInteractiveRipples(uv, fullAspect, t);
        vec3 sky = sampleSkyDome(uv, mainCx, t);

        float yF = frontCutawayY(uv.x, t, ripGrad);
        float yH = oceanHorizonY(uv.x, t);
        float yF_r = frontCutawayY(uv.x + 0.005, t, ripGrad);
        float slope = (yF_r - yF) / 0.005;

        // Screen-space pixel-adaptive anti-aliasing width (ZERO jagged stair-steps at any DPI!)
        float aaY = max(fwidth(uv.y - yF), 1.2 / max(u_res.y, 1.0)) * 1.45;
        float aaH = max(fwidth(uv.y - yH), 1.5 / max(u_res.y, 1.0)) * 2.2;

        // A) True 3D Raymarched Seascape Ocean Band (between yH and yF)
        float oceanMask = smoothstep(yH - aaH, yH + aaH, uv.y)
                        * (1.0 - smoothstep(yF - aaY, yF + aaY, uv.y));
        vec3 oceanCol = sky;
        if (oceanMask > 0.001) {
          oceanCol = render3DOceanBand(uv, yH, yF, fullAspect, mainCx, t, ripGrad);
        }

        // B) Crystal-Clear Underwater Volume (below yF) — ZERO cloud reflections, pure light & water only!
        float underMask = smoothstep(yF - aaY, yF + aaY, uv.y);
        vec3 underCol = sky;
        if (underMask > 0.001) {
          float depth = clamp((uv.y - yF) / max(0.05, 1.0 - yF), 0.0, 1.0);

          // Pure luminous translucent turquoise-aqua water volume (Beer-Lambert depth absorption, zero sky/cloud image!)
          vec3 watTop = vec3(0.560, 0.935, 0.972); // bright sunlit translucent ice-aqua near surface
          vec3 watMid = vec3(0.310, 0.825, 0.918); // crystal shallow turquoise
          vec3 watBot = vec3(0.175, 0.675, 0.838); // clear sunlit shallow cerulean
          if (u_timeOfDay > 2.5) {
            watTop = vec3(0.16, 0.46, 0.66);
            watMid = vec3(0.10, 0.33, 0.53);
            watBot = vec3(0.055, 0.20, 0.38);
          } else if (u_timeOfDay > 1.5) {
            watTop = mix(watTop, vec3(0.74, 0.88, 0.92), 0.28);
          }

          underCol = mix(watTop, watMid, smoothstep(0.0, 0.52, depth));
          underCol = mix(underCol, watBot, smoothstep(0.44, 1.0, depth));

          // Soft bright underwater skylight scatter near the top of the water column (pure light, no cloud shapes)
          float topLightScatter = exp(-depth * 2.4) * (0.65 + 0.35 * smoothstep(0.95, 0.15, abs(uv.x - mainCx)));
          underCol += vec3(0.22, 0.30, 0.28) * topLightScatter * (u_timeOfDay > 2.5 ? 0.25 : 0.72);

          // 1) Silky diagonal underwater refracted sunbeams swinging with the wave crests
          float beamX = uv.x - (uv.y - yF) * 0.48 - ripGrad.x * 0.03;
          float b1 = pow(0.5 + 0.5 * sin(beamX * 19.0 - t * 0.82), 3.4);
          float b2 = pow(0.5 + 0.5 * sin(beamX * 31.0 + t * 0.54 + 1.3), 4.6);
          float focus = smoothstep(0.96, 0.04, abs(uv.x - mainCx)) * 0.65 + 0.40;
          float bFade = smoothstep(0.0, 0.10, depth) * (1.0 - depth * 0.26);
          underCol += vec3(0.74, 0.985, 1.0) * (b1 * 0.58 + b2 * 0.42) * focus * bFade * (u_timeOfDay > 2.5 ? 0.16 : 0.34);

          // 2) Dual counter-scrolling 1024px Doubao silk caustics with RGB prism & ripple refraction
          if (u_texReady.z > 0.5) {
            vec2 cBase = vec2(uv.x * fullAspect * 0.52, depth * 0.46) + ripGrad * 0.032;
            vec2 cUv1 = cBase + vec2(-t * 0.042, t * 0.022);
            vec2 cUv2 = cBase * 1.28 + vec2(t * 0.030 + 0.31, -t * 0.016 + 0.57);
            float cR = texture(u_causticsTex, cUv1 + vec2(0.004, 0.0)).r * 0.62
                     + texture(u_causticsTex, cUv2 + vec2(0.003, 0.0)).r * 0.38;
            float cG = texture(u_causticsTex, cUv1).r * 0.62
                     + texture(u_causticsTex, cUv2).r * 0.38;
            float cB = texture(u_causticsTex, cUv1 - vec2(0.004, 0.0)).r * 0.62
                     + texture(u_causticsTex, cUv2 - vec2(0.003, 0.0)).r * 0.38;
            float cFade = smoothstep(0.03, 0.24, depth);
            underCol += vec3(cR, cG, cB) * vec3(0.58, 0.94, 1.0) * cFade * (u_timeOfDay > 2.5 ? 0.12 : 0.24);
          }

          // 3) Subtle crystal inner-surface light glow right below the glass meniscus
          float subCrest = exp(-pow(depth * 9.5, 2.0));
          float troughShd = exp(-pow((depth - 0.09) * 13.0, 2.0));
          underCol = mix(underCol, underCol * 0.88, troughShd * 0.24);
          underCol += vec3(0.68, 0.98, 1.0) * subCrest * 0.20;

          // 4) 18 depth-layered anti-aliased specular rising bubbles
          float bub = renderShallowsBubbles(uv, yF, fullAspect, t);
          underCol += vec3(0.95, 1.0, 1.0) * bub * 0.58;
        }

        vec3 col = mix(sky, oceanCol, oceanMask);
        col = mix(col, underCol, underMask);

        // C) Anti-Aliased Crystal Glass Meniscus Rim (zero stair-step aliasing!)
        float df = uv.y - yF;
        float rimW = max(0.0028, aaY * 1.45);
        float crestCore = exp(-pow(df / rimW, 2.0));
        float crestR    = exp(-pow((df + rimW * 0.55) / (rimW * 1.45), 2.0));
        float crestB    = exp(-pow((df - rimW * 0.55) / (rimW * 1.45), 2.0));
        float glassFilm = exp(-pow((df + 0.0075) / 0.009, 2.0));
        float glint     = 0.50 + 0.50 * sin(uv.x * 12.5 - t * 1.25 + slope * 2.2);
        float darkLip   = exp(-pow((df - rimW * 1.35) / (rimW * 1.15), 2.0));

        col = mix(col, col * vec3(0.68, 0.88, 0.95), darkLip * 0.34);
        col += vec3(0.80, 0.98, 1.0) * glassFilm * (0.26 + 0.20 * glint);
        col += vec3(crestR * 0.11, crestCore * 0.13, crestB * 0.17) * (0.6 + 0.4 * glint);
        col = mix(col, vec3(0.985, 1.0, 1.0), clamp(crestCore * (0.72 + 0.22 * glint), 0.0, 0.94));

        // D) Smooth Sub-Pixel Twinkling Stars (Night/Starry) & Live Fine Rain Streaks
        if ((u_timeOfDay > 2.5 || u_weather > 2.5) && uv.y < yH - 0.02) {
          vec2 cell = floor(fullPx / 48.0);
          vec2 local = fract(fullPx / 48.0) - 0.5;
          float sh = hash21(cell);
          if (sh > 0.72) {
            vec2 off = (hash22(cell + 3.7) - 0.5) * 0.64;
            float sd = length(local - off) * 48.0;
            float r = mix(0.85, 1.75, fract(sh * 17.3));
            float core = exp(-sd * sd / (r * r));
            float tw = 0.55 + 0.45 * sin(t * (1.3 + fract(sh * 9.1) * 1.4) + sh * 50.0);
            float skyFade = smoothstep(yH - 0.02, 0.15, uv.y);
            col += vec3(0.92, 0.97, 1.0) * core * tw * skyFade * (u_timeOfDay > 2.5 ? 0.78 : 0.34);
          }
        }

        if (u_weather > 1.5 && u_weather < 2.5) {
          vec2 ruv = vec2(fullPx.x * 0.068 + fullPx.y * 0.017, fullPx.y * 0.012 - t * 5.2);
          float cid = floor(ruv.x);
          float fx = abs(fract(ruv.x) - 0.5);
          float rh = hash21(vec2(cid, floor(ruv.y * 0.32)));
          float streak = smoothstep(0.06, 0.0, fx) * smoothstep(0.80, 0.98, fract(ruv.y + rh * 11.0));
          col += vec3(0.86, 0.96, 1.0) * streak * 0.19 * (1.0 - underMask * 0.65);
        }

        return clamp(col, 0.0, 1.0);
      }

      // =======================================================================
      // 3. DEEP SEA: TRUE 3D RAYTRACED SNELL'S WINDOW + VOLUMETRIC GOD RAYS
      // =======================================================================
      vec3 renderDeepSea(vec2 duv, float fullAspect, float mainCx, float t) {
        vec2 ripGrad = evalInteractiveRipples(duv, fullAspect, t);

        // Clean velvet abyssal navy vertical gradient (ZERO full-screen spiderweb!)
        vec3 topC = vec3(0.095, 0.250, 0.415); // #18406A
        vec3 upC  = vec3(0.065, 0.172, 0.300); // #102C4D
        vec3 lowC = vec3(0.045, 0.122, 0.228); // #0C1F3A
        vec3 botC = vec3(0.030, 0.084, 0.166); // #08152A
        if (u_timeOfDay < 0.5) topC = vec3(0.11, 0.28, 0.45);
        else if (u_timeOfDay > 1.5 && u_timeOfDay < 2.5) topC = vec3(0.12, 0.23, 0.42);

        vec3 col = mix(topC, upC, smoothstep(0.0, 0.32, duv.y));
        col = mix(col, lowC, smoothstep(0.28, 0.68, duv.y));
        col = mix(col, botC, smoothstep(0.64, 1.0, duv.y));

        // 1) True Underwater Snell's Window looking UP at the 3D animated ocean surface (top ~28%)
        float surfMask = pow(smoothstep(0.28, 0.0, duv.y), 1.35);
        if (surfMask > 0.001) {
          float pz = 1.0 / (duv.y * 3.4 + 0.28);
          vec3 hit = vec3((duv.x - mainCx) * fullAspect * pz * 1.8, 0.0, pz * 2.4 + t * 0.35);
          float h0 = seaHeight(hit, t * 0.78);
          float eps = 0.08;
          vec3 nMacro = normalize(vec3(
            h0 - seaHeight(hit + vec3(eps, 0.0, 0.0), t * 0.78),
            eps * 1.4,
            h0 - seaHeight(hit + vec3(0.0, 0.0, eps), t * 0.78)
          ));
          vec3 nMicro = sampleMicroNormal(hit.xz * 0.85, t * 0.72);
          vec3 N = normalize(vec3(nMacro.x + nMicro.x * 0.55 + ripGrad.x * 0.4, 1.0, nMacro.z + nMicro.z * 0.55 + ripGrad.y * 0.4));

          vec3 incoming = normalize(vec3((duv.x - mainCx) * fullAspect * 0.72, 0.62 - duv.y * 1.6, 0.85));
          vec3 refr = refract(incoming, -N, IOR_WATER / IOR_AIR);
          float snellTrans = clamp(length(refr), 0.0, 1.0);
          float fresnel = mix(0.45, 1.0, pow(1.0 - clamp(dot(-N, -incoming), 0.0, 1.0), 3.0));
          float windowOpen = (1.0 - fresnel) * snellTrans;

          float waveHighlight = smoothstep(0.18, 0.88, h0) * 0.65 + smoothstep(-0.2, 0.45, N.x + N.z) * 0.35;
          float centerEnv = exp(-pow((duv.x - mainCx) * 1.25, 2.0));
          vec3 skyTransmit = vec3(0.32, 0.74, 0.94) * (0.45 + 0.85 * waveHighlight);
          col += skyTransmit * surfMask * (0.28 + 0.72 * windowOpen) * (0.44 + 0.56 * centerEnv) * 0.58;
        }

        // 2) Live Volumetric Diagonal Tyndall God Rays coupled to 1024px silk caustics & overhead waves!
        float rayVert = smoothstep(0.76, 0.04, duv.y) * smoothstep(0.0, 0.05, duv.y);
        if (rayVert > 0.001) {
          float fanX = (duv.x - mainCx) / (1.0 + duv.y * 0.88) - duv.y * 0.085 - ripGrad.x * 0.015;
          float wave1 = 0.5 + 0.5 * sin(fanX * 20.5 + t * 0.48 + sin(fanX * 7.2 - t * 0.30) * 0.85);
          float wave2 = 0.5 + 0.5 * sin(fanX * 33.0 - t * 0.36 + 1.9);
          float rayShape = pow(wave1, 2.2) * 0.68 + pow(wave2, 2.9) * 0.42;

          if (u_texReady.z > 0.5) {
            float cMod = texture(u_causticsTex, vec2(fanX * 1.35 + t * 0.032, 0.25 + t * 0.016)).r;
            rayShape = rayShape * (0.74 + 0.64 * cMod);
          }

          float horizEnv = exp(-pow((fanX + 0.01) * 1.85, 2.0));
          float depthSoft = mix(1.0, 0.58, smoothstep(0.08, 0.68, duv.y));
          vec3 rayTint = (u_timeOfDay > 1.5 && u_timeOfDay < 2.5)
            ? vec3(0.40, 0.60, 0.82)
            : vec3(0.30, 0.72, 0.96);
          col += rayTint * rayShape * horizEnv * rayVert * depthSoft * 0.56;
        }

        // 3) Sparse softly drifting deep-sea bokeh motes & rising micro-bubbles across full window
        float motes = 0.0;
        for (int i = 0; i < 16; i++) {
          float fi = float(i);
          float seed = fi * 19.37 + 5.4;
          float mx = 0.04 + fract(sin(seed * 78.23) * 43758.5453) * 0.92;
          float speed = 0.010 + fract(seed * 0.31) * 0.014;
          float life = fract(fract(seed * 0.63) + t * speed);
          float my = 1.0 - life;
          float sway = sin(t * 0.85 + seed * 2.7) * 0.012;
          vec2 d = vec2((duv.x - mx - sway) * fullAspect, duv.y - my);
          float dist = length(d);
          float rad = 0.0018 + fract(seed * 0.47) * 0.0024;
          float glow = exp(-dist * dist / (rad * rad));
          float fade = smoothstep(0.0, 0.16, life) * smoothstep(1.0, 0.78, life);
          motes += glow * fade;
        }
        col += vec3(0.48, 0.82, 1.0) * motes * 0.26;

        float vig = 1.0 - 0.14 * clamp(pow((duv.x - 0.5) * 1.6, 2.0) + max(0.0, duv.y - 0.25) * 0.40, 0.0, 1.0);
        return clamp(col * vig, 0.0, 1.0);
      }

      void main() {
        vec2 tl = vec2(v_uv.x, 1.0 - v_uv.y);
        float t = u_time * (0.22 + 0.78 * u_motionAmp);

        vec4 mr = u_mainRect;
        float mainCx = clamp(0.5 * (mr.x + mr.z), 0.25, 0.75);
        vec2 fullPx = tl * u_res;
        float fullAspect = u_res.x / max(u_res.y, 1.0);

        vec3 shallowsOut = vec3(0.0);
        if (u_theme < 0.99) {
          shallowsOut = renderShallowsScene(tl, fullPx, fullAspect, mainCx, t);
        }

        vec3 deepOut = vec3(0.0);
        if (u_theme > 0.01) {
          deepOut = renderDeepSea(tl, fullAspect, mainCx, t);
        }

        outColor = vec4(mix(shallowsOut, deepOut, u_theme), 1.0);
      }
    `;

    const compile = (type: number, src: string): WebGLShader => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      this.shaders.push(sh);
      return sh;
    };

    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    gl.useProgram(prog);
    this.program = prog;

    const buf = gl.createBuffer();
    this.buffer = buf;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.textures = [
      this.createFallbackTex(0, false),
      this.createFallbackTex(1, false),
      this.createFallbackTex(2, true),
      this.createFallbackTex(3, true),
    ];

    this.uTime = gl.getUniformLocation(prog, "u_time");
    this.uTheme = gl.getUniformLocation(prog, "u_theme");
    this.uTimeOfDay = gl.getUniformLocation(prog, "u_timeOfDay");
    this.uWeather = gl.getUniformLocation(prog, "u_weather");
    this.uMotionAmp = gl.getUniformLocation(prog, "u_motionAmp");
    this.uRes = gl.getUniformLocation(prog, "u_res");
    this.uMainRect = gl.getUniformLocation(prog, "u_mainRect");
    this.uTexReady = gl.getUniformLocation(prog, "u_texReady");
    this.uRipples = gl.getUniformLocation(prog, "u_ripples");
    this.uSamplers = [
      gl.getUniformLocation(prog, "u_cloudsHero"),
      gl.getUniformLocation(prog, "u_cloudsCirrus"),
      gl.getUniformLocation(prog, "u_causticsTex"),
      gl.getUniformLocation(prog, "u_normalTex"),
    ];
  }

  private onResize = (): void => this.resize();

  private onPointerMove = (e: PointerEvent): void => {
    if (this.motion === "calm") return;
    const now = performance.now();
    if (now - this.lastMoveRippleAt < 220) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (w <= 0 || h <= 0) return;
    const nx = e.clientX / w;
    const ny = e.clientY / h;
    // Trigger gentle ripple when pointer glides over the lower water zone (shallows) or upper god-rays (deep)
    if ((this.theme === "shallows" && ny > 0.68) || (this.theme === "deep" && ny < 0.42)) {
      this.lastMoveRippleAt = now;
      this.addRipple(nx, ny, 0.72);
    }
  };

  private onPointerDown = (e: PointerEvent): void => {
    if (this.motion === "calm") return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    if (w <= 0 || h <= 0) return;
    const nx = e.clientX / w;
    const ny = e.clientY / h;
    const targetY = this.theme === "shallows" ? Math.max(0.76, ny) : ny;
    this.addRipple(nx, targetY, 1.0);
  };

  private onBlur = (): void => {
    if (!this.autoFreeze || this.motion === "calm") return;
    if (this.blurTimer !== null) window.clearTimeout(this.blurTimer);
    this.blurTimer = window.setTimeout(() => {
      this.frozenByBlur = true;
      this.syncLoop();
      this.emitStats();
    }, 3000);
  };

  private onFocus = (): void => {
    if (this.blurTimer !== null) window.clearTimeout(this.blurTimer);
    if (this.frozenByBlur) {
      this.frozenByBlur = false;
      this.syncLoop();
      this.emitStats();
    }
  };

  private onVisibilityChange = (): void => {
    if (typeof document === "undefined" || this.destroyed) return;
    const hidden = document.visibilityState === "hidden";
    if (hidden === this.frozenByVisibility) return;
    this.frozenByVisibility = hidden;
    if (!hidden) this.renderSingleFrame();
    this.syncLoop();
    this.emitStats();
  };

  private bindEvents(): void {
    window.addEventListener("resize", this.onResize);
    window.addEventListener("blur", this.onBlur);
    window.addEventListener("focus", this.onFocus);
    window.addEventListener("pointermove", this.onPointerMove, { passive: true });
    window.addEventListener("pointerdown", this.onPointerDown, { passive: true });
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibilityChange);
    }
  }

  public setMainRect(rect: MainRectNorm): void {
    this.mainRect = rect;
    this.renderSingleFrame();
  }

  public resize(): void {
    if (!this.gl) return;
    const scale = this.getScale();
    // Native HiDPI physical pixel rendering (up to 2x DPR) eliminates stair-step aliasing on 2K/4K displays!
    const dpr = Math.min(window.devicePixelRatio || 1, 2.0);
    const w = Math.max(480, Math.floor(window.innerWidth * scale * dpr));
    const h = Math.max(300, Math.floor(window.innerHeight * scale * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl.viewport(0, 0, w, h);
    }
    this.renderSingleFrame();
  }

  public setState(
    next: Partial<Pick<OceanEngineOptions, "theme" | "timeOfDay" | "weather" | "motion" | "autoFreeze">>
  ): void {
    if (next.theme !== undefined) this.theme = next.theme;
    if (next.timeOfDay !== undefined) this.timeOfDay = next.timeOfDay;
    if (next.weather !== undefined) this.weather = next.weather;
    if (next.motion !== undefined) {
      this.motion = next.motion;
      this.resize();
    }
    if (next.autoFreeze !== undefined) this.autoFreeze = next.autoFreeze;
    if (!this.autoFreeze && this.frozenByBlur) {
      if (this.blurTimer !== null) window.clearTimeout(this.blurTimer);
      this.blurTimer = null;
      this.frozenByBlur = false;
    }
    this.renderSingleFrame();
    this.syncLoop();
    this.emitStats();
  }

  public renderSingleFrame(): void {
    const gl = this.gl;
    if (!gl || !this.program) return;
    gl.useProgram(this.program);
    for (let i = 0; i < 4; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.textures[i]);
      gl.uniform1i(this.uSamplers[i], i);
    }
    gl.uniform4f(this.uTexReady, this.texReady[0], this.texReady[1], this.texReady[2], this.texReady[3]);
    gl.uniform4fv(this.uRipples, this.ripples);
    gl.uniform1f(this.uTime, this.elapsed);
    gl.uniform1f(this.uTheme, this.theme === "deep" ? 1 : 0);
    gl.uniform1f(this.uTimeOfDay, { dawn: 0, day: 1, sunset: 2, night: 3 }[this.timeOfDay]);
    gl.uniform1f(this.uWeather, { clear: 0, cloudy: 1, rain: 2, starry: 3 }[this.weather]);
    gl.uniform1f(this.uMotionAmp, this.motion === "calm" ? 0 : this.motion === "vivid" ? 1.35 : 1.0);
    gl.uniform2f(this.uRes, this.canvas.width, this.canvas.height);
    gl.uniform4f(
      this.uMainRect,
      this.mainRect.left,
      this.mainRect.top,
      this.mainRect.right,
      this.mainRect.bottom
    );
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  private cancelFrameSchedule(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.sleepTimerId !== null) {
      window.clearTimeout(this.sleepTimerId);
      this.sleepTimerId = null;
    }
  }

  private scheduleNextTick(now: number, interval: number): void {
    if (!this.running || this.rafId !== null || this.sleepTimerId !== null) return;
    const remaining = this.lastFrameTs + interval - now;
    if (remaining > 8) {
      const delay = Math.max(1, Math.floor(remaining - 2));
      this.sleepTimerId = window.setTimeout(() => {
        this.sleepTimerId = null;
        if (this.running && this.rafId === null) {
          this.rafId = requestAnimationFrame(this.tick);
        }
      }, delay);
      return;
    }
    this.rafId = requestAnimationFrame(this.tick);
  }

  private tick = (ts: number): void => {
    this.rafId = null;
    if (!this.running) return;
    const interval = this.getTargetIntervalMs();
    if (ts - this.lastFrameTs >= interval - 2.5) {
      const dt = Math.min((ts - (this.lastFrameTs || ts)) / 1000, 0.1);
      this.lastFrameTs = ts;
      this.elapsed += dt;
      this.renderSingleFrame();
      this.frameCount++;
      if (ts - this.fpsWindowStart >= 1000) {
        this.currentFps = Math.round((this.frameCount * 1000) / (ts - this.fpsWindowStart));
        this.frameCount = 0;
        this.fpsWindowStart = ts;
        this.emitStats();
      }
    }
    this.scheduleNextTick(ts, interval);
  };

  private syncLoop(): void {
    const shouldRun =
      this.motion !== "calm" &&
      !this.frozenByBlur &&
      !this.frozenByVisibility &&
      this.gl !== null;
    if (shouldRun && !this.running) {
      this.running = true;
      this.lastFrameTs = performance.now();
      this.fpsWindowStart = performance.now();
      this.frameCount = 0;
      this.rafId = requestAnimationFrame(this.tick);
    } else if (!shouldRun && this.running) {
      this.running = false;
      this.currentFps = 0;
      this.cancelFrameSchedule();
    }
  }

  private emitStats(): void {
    if (!this.onStats) return;
    const scale = this.getScale();
    this.onStats({
      fps: this.running ? this.currentFps || this.getTargetFps() : 0,
      frozen: this.frozenByBlur || this.frozenByVisibility || this.motion === "calm",
      res: `${this.canvas.width}×${this.canvas.height}`,
      scale: `${scale.toFixed(2)}x`,
    });
  }

  public destroy(): void {
    this.destroyed = true;
    this.running = false;
    this.cancelFrameSchedule();
    if (this.blurTimer !== null) window.clearTimeout(this.blurTimer);
    window.removeEventListener("resize", this.onResize);
    window.removeEventListener("blur", this.onBlur);
    window.removeEventListener("focus", this.onFocus);
    window.removeEventListener("pointermove", this.onPointerMove);
    window.removeEventListener("pointerdown", this.onPointerDown);
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    if (this.gl) {
      const gl = this.gl;
      gl.useProgram(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      for (const tex of this.textures) {
        if (tex) gl.deleteTexture(tex);
      }
      for (const sh of this.shaders) gl.deleteShader(sh);
      if (this.buffer) gl.deleteBuffer(this.buffer);
      if (this.program) gl.deleteProgram(this.program);
      // Release the underlying GPU context immediately on view unmount/theme switch.
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
    this.textures = [null, null, null, null];
    this.shaders = [];
    this.buffer = null;
    this.gl = null;
    this.program = null;
  }
}
