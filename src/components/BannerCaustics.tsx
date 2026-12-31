import { useEffect, useRef } from "react";
import { getGlobalMaxFps } from "../lib/rafScheduler";
import { useUiStore } from "../stores/ui";

const VS_SRC = `#version 300 es
in vec2 a_pos;
out vec2 v_uv;
void main() {
  v_uv = a_pos * 0.5 + 0.5;
  gl_Position = vec4(a_pos, 0.0, 1.0);
}
`;

// Real-time WebGL2 Sunlit Pool Banner:
// Combines Evan Wallace Jacobian refraction caustics (dFdx/dFdy area compression ratio)
// + dual-layer counter-scrolling 1024x1024 silk caustics texture + RGB chromatic dispersion
// + live interactive pointer ripples!
const FS_SRC = `#version 300 es
precision highp float;
in vec2 v_uv;
out vec4 outColor;

uniform float u_time;
uniform float u_theme;      // 0 = shallows, 1 = deep
uniform float u_motionAmp;  // 0 = calm, 1 = ripple, 1.35 = vivid
uniform vec2 u_res;
uniform sampler2D u_causticTex;
uniform float u_texReady;
uniform vec4 u_ripples[4];  // (x, y, birthTime, strength) in top-left UV

// Multi-wave water heightfield for real Snell refraction Jacobian focusing
float poolHeight(vec2 p, float t, vec2 uv, float aspect) {
  float h = 0.0;
  h += sin(dot(p, vec2(1.8, 1.2)) - t * 1.15) * 0.28;
  h += sin(dot(p, vec2(-1.4, 2.1)) - t * 0.95) * 0.22;
  h += sin(dot(p, vec2(2.9, -1.7)) + t * 1.35) * 0.14;
  h += sin(dot(p, vec2(-2.6, -2.2)) - t * 1.25) * 0.10;
  // Interactive pointer ripples
  for (int i = 0; i < 4; i++) {
    vec4 rip = u_ripples[i];
    if (rip.w > 0.001) {
      float age = u_time - rip.z;
      if (age >= 0.0 && age < 3.2) {
        float dist = length(vec2((uv.x - rip.x) * aspect, uv.y - rip.y));
        float front = age * 0.52;
        float env = exp(-abs(dist - front) * 14.0) * exp(-age * 1.15) * rip.w;
        h += sin((dist - front) * 42.0) * env * 0.42;
      }
    }
  }
  return h;
}

// Compute real Snell refraction Jacobian caustic intensity: oldArea / newArea (Evan Wallace physics!)
float jacobianCaustics(vec2 p, float t, vec2 uv, float aspect) {
  float eps = 0.04;
  float hC = poolHeight(p, t, uv, aspect);
  float hx = poolHeight(p + vec2(eps, 0.0), t, uv, aspect) - hC;
  float hy = poolHeight(p + vec2(0.0, eps), t, uv, aspect) - hC;
  vec3 N = normalize(vec3(-hx * 5.2, 1.0, -hy * 5.2));
  vec3 L = normalize(vec3(0.24, -1.0, 0.18));
  vec3 refr = refract(L, N, 1.0 / 1.333);
  vec2 projected = p + (refr.xz / max(0.2, -refr.y)) * 0.85;

  float oldArea = max(1e-6, length(dFdx(p)) * length(dFdy(p)));
  float newArea = max(1e-6, length(dFdx(projected)) * length(dFdy(projected)));
  float ratio = clamp(oldArea / newArea, 0.0, 4.0);
  return smoothstep(0.88, 2.35, ratio);
}

vec3 sampleSilkCaustics(vec2 p, float t) {
  // Dual counter-scrolling silk caustic layers with slight optical wave refraction + RGB prism
  vec2 warp = vec2(
    sin(p.y * 2.2 + t * 0.55) * 0.032,
    cos(p.x * 2.0 - t * 0.48) * 0.032
  );
  vec2 uv1 = p * 0.27 + warp + vec2(-t * 0.030, t * 0.018);
  vec2 uv2 = p * 0.38 - warp * 0.75 + vec2(t * 0.022 + 0.37, -t * 0.015 + 0.61);

  float r = texture(u_causticTex, uv1 + vec2(0.004, 0.002)).r * 0.72
          + texture(u_causticTex, uv2 + vec2(0.003, -0.002)).r * 0.46;
  float g = texture(u_causticTex, uv1).r * 0.72
          + texture(u_causticTex, uv2).r * 0.46;
  float b = texture(u_causticTex, uv1 - vec2(0.004, 0.002)).r * 0.72
          + texture(u_causticTex, uv2 - vec2(0.003, -0.002)).r * 0.46;

  // Star-knot intersection sparkle boost
  float c1 = texture(u_causticTex, uv1).r;
  float c2 = texture(u_causticTex, uv2).r;
  float sparkle = pow(clamp(c1 * c2 * 2.4, 0.0, 1.0), 1.8) * 0.55;
  return vec3(r, g, b) + vec3(sparkle);
}

void main() {
  vec2 uv = vec2(v_uv.x, 1.0 - v_uv.y);
  float aspect = u_res.x / max(u_res.y, 1.0);
  float t = u_time * (0.45 + 0.55 * u_motionAmp);

  // 3D perspective shallow-pool projection (denser near far top, broader toward bottom)
  float persp = mix(1.75, 0.76, uv.y);
  vec2 poolP = vec2((uv.x - 0.52) * aspect * persp, uv.y * 2.25 * persp);

  float phys = jacobianCaustics(poolP * 1.35, t, uv, aspect);
  vec3 silk = (u_texReady > 0.5)
    ? sampleSilkCaustics(poolP, t)
    : vec3(phys);

  // Blend real Snell Jacobian light compression + crisp 1024px silk caustic filaments
  vec3 caustic = mix(vec3(phys), silk * (0.76 + 0.55 * phys) + vec3(phys * 0.24), u_texReady);

  float swell = 0.5 + 0.5 * sin(poolP.x * 1.5 + poolP.y * 1.1 - t * 0.8);
  float sunPool = exp(-pow((uv.x - 0.60) * 1.45, 2.0) - pow((uv.y - 0.16) * 1.7, 2.0));

  // Shallows: extra-clear luminous crystal aqua pool (higher clarity, zero chalkiness)
  vec3 shTop = vec3(0.62, 0.90, 0.97);
  vec3 shMid = vec3(0.42, 0.79, 0.91);
  vec3 shBot = vec3(0.24, 0.60, 0.80);
  vec3 shBase = mix(shTop, shMid, smoothstep(0.0, 0.55, uv.y));
  shBase = mix(shBase, shBot, smoothstep(0.45, 1.0, uv.y));
  shBase += vec3(0.04, 0.08, 0.08) * (swell - 0.4) * 0.5 + vec3(0.09, 0.13, 0.13) * sunPool;
  vec3 shCol = shBase + caustic * vec3(0.48, 0.56, 0.60) * mix(0.48, 0.94, uv.x);

  // Deep sea: serene glowing cerulean pool matching ref_deep.jpg
  vec3 dpTop = vec3(0.11, 0.35, 0.54);
  vec3 dpMid = vec3(0.08, 0.26, 0.43);
  vec3 dpBot = vec3(0.05, 0.17, 0.31);
  vec3 dpBase = mix(dpTop, dpMid, smoothstep(0.0, 0.55, uv.y));
  dpBase = mix(dpBase, dpBot, smoothstep(0.45, 1.0, uv.y));
  dpBase += vec3(0.025, 0.07, 0.10) * (swell - 0.4) * 0.5 + vec3(0.06, 0.14, 0.19) * sunPool;
  vec3 dpCol = dpBase + caustic * vec3(0.26, 0.52, 0.62) * mix(0.36, 0.94, uv.x);

  outColor = vec4(clamp(mix(shCol, dpCol, u_theme), 0.0, 1.0), 1.0);
}
`;

export function BannerCaustics({ className }: { className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const theme = useUiStore((s) => s.theme);
  const motion = useUiStore((s) => s.motion);
  const freezeOnBlur = useUiStore((s) => s.freezeOnBlur);
  const occluded = useUiStore((s) => s.immersiveOpen && s.immersivePhase !== "exiting");
  const stateRef = useRef({ theme, motion, freezeOnBlur, occluded });
  stateRef.current = { theme, motion, freezeOnBlur, occluded };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "low-power",
      preserveDrawingBuffer: false,
    });
    if (!gl) return;

    const compile = (type: number, src: string) => {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      return sh;
    };
    const vs = compile(gl.VERTEX_SHADER, VS_SRC);
    const fs = compile(gl.FRAGMENT_SHADER, FS_SRC);
    const prog = gl.createProgram()!;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));

    const uTime = gl.getUniformLocation(prog, "u_time");
    const uTheme = gl.getUniformLocation(prog, "u_theme");
    const uMotionAmp = gl.getUniformLocation(prog, "u_motionAmp");
    const uRes = gl.getUniformLocation(prog, "u_res");
    const uCausticTex = gl.getUniformLocation(prog, "u_causticTex");
    const uTexReady = gl.getUniformLocation(prog, "u_texReady");
    const uRipples = gl.getUniformLocation(prog, "u_ripples");

    let texReady = 0;
    let elapsed = 2.6;
    let lastTs = performance.now();
    let rafId: number | null = null;
    let sleepTimerId: number | null = null;
    let frozenByBlur = false;
    let frozenByVisibility = false;
    let blurTimer: number | null = null;
    let disposed = false;

    const ripples = new Float32Array(16);
    let rippleCursor = 0;
    let lastHoverRippleAt = 0;

    const addRipple = (x: number, y: number, strength: number) => {
      const i = (rippleCursor % 4) * 4;
      ripples[i] = x;
      ripples[i + 1] = y;
      ripples[i + 2] = elapsed;
      ripples[i + 3] = strength;
      rippleCursor += 1;
    };

    if (typeof Image !== "undefined") {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        if (disposed || !tex) return;
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
        texReady = 1;
        draw();
      };
      img.src = "/assets/water_caustics_1024.webp";
    }

    const resize = () => {
      const r = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2.0);
      const scale = stateRef.current.motion === "calm" ? 0.9 : 1.0;
      const w = Math.max(240, Math.floor((r.width || 480) * scale * dpr));
      const h = Math.max(96, Math.floor((r.height || 140) * scale * dpr));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
        gl.viewport(0, 0, w, h);
      }
    };

    const draw = () => {
      const { theme: th, motion: mo } = stateRef.current;
      gl.useProgram(prog);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(uCausticTex, 0);
      gl.uniform1f(uTexReady, texReady);
      gl.uniform1f(uTime, elapsed);
      gl.uniform1f(uTheme, th === "deep" ? 1 : 0);
      gl.uniform1f(uMotionAmp, mo === "calm" ? 0 : mo === "vivid" ? 1.35 : 1.0);
      gl.uniform2f(uRes, canvas.width, canvas.height);
      gl.uniform4fv(uRipples, ripples);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };

    const cancelScheduled = () => {
      if (rafId !== null) {
        cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (sleepTimerId !== null) {
        window.clearTimeout(sleepTimerId);
        sleepTimerId = null;
      }
    };

    const scheduleNext = (now: number, interval: number) => {
      if (disposed || rafId !== null || sleepTimerId !== null) return;
      const remaining = lastTs + interval - now;
      if (remaining > 8) {
        const delay = Math.max(1, Math.floor(remaining - 2));
        sleepTimerId = window.setTimeout(() => {
          sleepTimerId = null;
          const { motion: mo, occluded: isOccluded } = stateRef.current;
          if (!disposed && mo !== "calm" && !frozenByBlur && !frozenByVisibility && !isOccluded && rafId === null) {
            rafId = requestAnimationFrame(tick);
          }
        }, delay);
        return;
      }
      rafId = requestAnimationFrame(tick);
    };

    const tick = (ts: number) => {
      rafId = null;
      if (disposed) return;
      const { motion: mo, occluded: isOccluded } = stateRef.current;
      if (mo === "calm" || frozenByBlur || frozenByVisibility || isOccluded) {
        cancelScheduled();
        return;
      }
      const baseFps = mo === "vivid" ? 45 : 30;
      const globalCap = getGlobalMaxFps();
      const targetFps = globalCap !== null ? Math.min(baseFps, globalCap) : baseFps;
      const interval = 1000 / targetFps;
      if (ts - lastTs >= interval - 2.5) {
        const dt = Math.min((ts - lastTs) / 1000, 0.1);
        lastTs = ts;
        elapsed += dt;
        draw();
      }
      scheduleNext(ts, interval);
    };

    const ensureLoop = () => {
      if (stateRef.current.occluded) {
        cancelScheduled();
        return;
      }
      draw();
      if (
        stateRef.current.motion !== "calm" &&
        !frozenByBlur &&
        !frozenByVisibility &&
        rafId === null &&
        sleepTimerId === null
      ) {
        lastTs = performance.now();
        rafId = requestAnimationFrame(tick);
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const now = performance.now();
      if (now - lastHoverRippleAt < 260) return;
      const r = canvas.getBoundingClientRect();
      if (
        e.clientX >= r.left &&
        e.clientX <= r.right &&
        e.clientY >= r.top &&
        e.clientY <= r.bottom &&
        r.width > 0 &&
        r.height > 0
      ) {
        lastHoverRippleAt = now;
        addRipple((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height, 0.85);
      }
    };

    const onBlur = () => {
      if (!stateRef.current.freezeOnBlur || stateRef.current.motion === "calm") return;
      if (blurTimer !== null) window.clearTimeout(blurTimer);
      blurTimer = window.setTimeout(() => {
        frozenByBlur = true;
        cancelScheduled();
      }, 3000);
    };

    const onFocus = () => {
      if (blurTimer !== null) window.clearTimeout(blurTimer);
      if (frozenByBlur) {
        frozenByBlur = false;
        ensureLoop();
      }
    };

    const onResize = () => {
      resize();
      draw();
    };

    const onVisibilityChange = () => {
      const hidden = document.visibilityState === "hidden";
      if (hidden === frozenByVisibility) return;
      frozenByVisibility = hidden;
      if (hidden) {
        cancelScheduled();
      } else {
        ensureLoop();
      }
    };

    resize();
    ensureLoop();
    window.addEventListener("resize", onResize);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    document.addEventListener("visibilitychange", onVisibilityChange);

    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(onResize) : null;
    ro?.observe(canvas);

    const onSync = () => {
      resize();
      ensureLoop();
    };
    canvas.addEventListener("furina-sync", onSync);

    return () => {
      disposed = true;
      cancelScheduled();
      if (blurTimer !== null) window.clearTimeout(blurTimer);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("pointermove", onPointerMove);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      canvas.removeEventListener("furina-sync", onSync);
      ro?.disconnect();
      gl.useProgram(null);
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      gl.bindTexture(gl.TEXTURE_2D, null);
      if (tex) gl.deleteTexture(tex);
      if (buf) gl.deleteBuffer(buf);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      gl.deleteProgram(prog);
      gl.getExtension("WEBGL_lose_context")?.loseContext();
    };
  }, []);

  useEffect(() => {
    canvasRef.current?.dispatchEvent(new Event("furina-sync"));
  }, [theme, motion, freezeOnBlur, occluded]);

  return <canvas ref={canvasRef} className={className} aria-hidden="true" />;
}
