/* FurinaNCM OceanEngine — 独立纯 TS/JS 动效引擎（零 React 渲染周期，WebGL2 低分辨率 0.4x 30fps + 失焦 3s 冻结） */
export class OceanEngine {
  constructor(canvas, opts = {}) {
    this.canvas = canvas;
    this.theme = opts.theme || "shallows"; // "shallows" | "deep"
    this.timeOfDay = opts.timeOfDay || "day"; // "dawn" | "day" | "sunset" | "night"
    this.weather = opts.weather || "clear"; // "clear" | "cloudy" | "rain" | "starry"
    this.motion = opts.motion || "ripple"; // "calm" | "ripple" | "vivid"
    this.autoFreeze = opts.autoFreeze !== false;
    this.onStats = opts.onStats || null;

    this.gl = null;
    this.program = null;
    this.causticsTex = null;
    this.rafId = null;
    this.lastFrameTs = 0;
    this.elapsed = 0;
    this.running = false;
    this.frozenByBlur = false;
    this.blurTimer = null;
    this.frameCount = 0;
    this.fpsWindowStart = performance.now();
    this.currentFps = 0;

    this._initGL();
    this._bindEvents();
    this.resize();
    this.renderSingleFrame();
    this._syncLoop();
  }

  _getScale() {
    if (this.motion === "calm") return 0.35;
    if (this.motion === "vivid") return 0.65;
    return 0.42; // 轻涟默认 ~0.4x
  }

  _getTargetIntervalMs() {
    if (this.motion === "vivid") return 1000 / 60;
    return 1000 / 30; // 轻涟默认 30 FPS
  }

  _initGL() {
    const gl = this.canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: "low-power",
      preserveDrawingBuffer: true
    });
    if (!gl) {
      console.warn("WebGL2 unavailable, falling back to CSS backdrop");
      return;
    }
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
      precision mediump float;
      in vec2 v_uv;
      out vec4 outColor;

      uniform float u_time;
      uniform float u_theme;      // 0.0 = shallows, 1.0 = deep
      uniform float u_timeOfDay;  // 0=dawn, 1=day, 2=sunset, 3=night
      uniform float u_weather;    // 0=clear, 1=cloudy, 2=rain, 3=starry
      uniform vec2 u_res;
      uniform sampler2D u_caustics;
      uniform float u_hasTex;

      float hash(vec2 p) {
        return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
      }

      float noise(vec2 p) {
        vec2 i = floor(p);
        vec2 f = fract(p);
        f = f * f * (3.0 - 2.0 * f);
        return mix(
          mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
          mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x),
          f.y
        );
      }

      float sampleCaustic(vec2 uv, float t) {
        vec2 uv1 = uv * 1.9 + vec2(t * 0.022, -t * 0.015);
        vec2 uv2 = uv * 2.5 + vec2(-t * 0.018, t * 0.024);
        if (u_hasTex > 0.5) {
          float c1 = texture(u_caustics, uv1).r;
          float c2 = texture(u_caustics, uv2).g;
          return pow(min(c1, c2) * 1.35 + (c1 + c2) * 0.25, 1.5);
        }
        float n1 = abs(noise(uv1 * 6.0) - 0.5);
        float n2 = abs(noise(uv2 * 6.0) - 0.5);
        return pow(clamp(1.0 - (n1 + n2) * 2.2, 0.0, 1.0), 3.0);
      }

      vec3 getSkyColor(vec2 uv) {
        // 0=dawn, 1=day, 2=sunset, 3=night
        vec3 topDay = vec3(0.46, 0.72, 0.96);
        vec3 botDay = vec3(0.84, 0.93, 1.00);
        vec3 topDawn = vec3(0.55, 0.70, 0.92);
        vec3 botDawn = vec3(0.95, 0.85, 0.84);
        vec3 topSet = vec3(0.32, 0.45, 0.74);
        vec3 botSet = vec3(0.96, 0.72, 0.62);
        vec3 topNight = vec3(0.05, 0.11, 0.23);
        vec3 botNight = vec3(0.11, 0.21, 0.38);

        vec3 topC = topDay;
        vec3 botC = botDay;
        if (u_timeOfDay < 0.5) { topC = topDawn; botC = botDawn; }
        else if (u_timeOfDay < 1.5) { topC = topDay; botC = botDay; }
        else if (u_timeOfDay < 2.5) { topC = topSet; botC = botSet; }
        else { topC = topNight; botC = botNight; }

        if (u_weather > 0.5 && u_weather < 1.5) {
          topC = mix(topC, vec3(0.68, 0.76, 0.85), 0.35);
          botC = mix(botC, vec3(0.82, 0.87, 0.92), 0.30);
        } else if (u_weather > 1.5 && u_weather < 2.5) {
          topC = mix(topC, vec3(0.36, 0.46, 0.58), 0.48);
          botC = mix(botC, vec3(0.56, 0.66, 0.77), 0.42);
        }
        return mix(botC, topC, smoothstep(0.15, 0.98, uv.y));
      }

      void main() {
        vec2 uv = v_uv;
        float aspect = u_res.x / max(u_res.y, 1.0);
        vec2 p = vec2((uv.x - 0.5) * aspect, uv.y);

        // --- SHALLOWS (80% sky + 20% tilted meniscus water) ---
        vec3 sky = getSkyColor(uv);

        // Sun / Moon soft glow
        vec2 sunPos = vec2(0.45, 0.82);
        if (u_timeOfDay < 0.5) sunPos = vec2(-0.38, 0.56);
        else if (u_timeOfDay > 1.5 && u_timeOfDay < 2.5) sunPos = vec2(0.50, 0.42);
        else if (u_timeOfDay > 2.5) sunPos = vec2(0.32, 0.80);

        float sunDist = length(p - sunPos);
        vec3 sunColor = (u_timeOfDay > 2.5) ? vec3(0.86, 0.92, 1.0) :
                        (u_timeOfDay > 1.5) ? vec3(1.0, 0.78, 0.55) :
                        vec3(1.0, 0.97, 0.88);
        float glowStrength = (u_weather > 0.5 && u_weather < 2.5) ? 0.16 : 0.42;
        sky += sunColor * exp(-sunDist * 3.4) * glowStrength;
        sky += sunColor * smoothstep(0.085, 0.015, sunDist) * (u_timeOfDay > 2.5 ? 0.45 : 0.35);

        // Starry sparkles on night/starry
        if (u_timeOfDay > 2.5 || u_weather > 2.5) {
          vec2 sg = floor(uv * vec2(120.0, 68.0));
          float sh = hash(sg);
          if (sh > 0.985 && uv.y > 0.25) {
            float tw = 0.5 + 0.5 * sin(u_time * 2.2 + sh * 80.0);
            sky += vec3(0.9, 0.95, 1.0) * tw * 0.75;
          }
        }

        // Tilted 5-degree waterline near bottom 20%
        float tilt = (uv.x - 0.5) * 0.087; // ~5 deg
        float wave = sin(uv.x * 7.5 + u_time * 1.15) * 0.0085
                   + sin(uv.x * 13.0 - u_time * 0.82) * 0.004;
        float waterY = 0.205 + tilt + wave;

        // Shallow water region
        vec3 shallowTop = vec3(0.32, 0.71, 0.92);
        vec3 shallowBot = vec3(0.11, 0.40, 0.69);
        if (u_timeOfDay > 2.5) {
          shallowTop = vec3(0.09, 0.26, 0.46);
          shallowBot = vec3(0.03, 0.10, 0.22);
        } else if (u_timeOfDay > 1.5) {
          shallowTop = mix(shallowTop, vec3(0.38, 0.56, 0.78), 0.35);
        }
        vec3 shallowCol = mix(shallowBot, shallowTop, clamp(uv.y / max(waterY, 0.01), 0.0, 1.0));
        float cShallow = sampleCaustic(vec2(uv.x * aspect, uv.y * 2.4), u_time);
        shallowCol += vec3(0.62, 0.90, 1.0) * cShallow * 0.34;

        // Meniscus highlight ribbon
        float edgeDist = abs(uv.y - waterY);
        float meniscus = exp(-edgeDist * 140.0);
        float subMask = smoothstep(waterY + 0.005, waterY - 0.006, uv.y);
        vec3 shallowsScene = mix(sky, shallowCol, subMask);
        shallowsScene += vec3(0.88, 0.97, 1.0) * meniscus * 0.68;

        // Rain ripples on waterline
        if (u_weather > 1.5 && u_weather < 2.5 && subMask > 0.5) {
          float rip = sin((uv.x * 28.0) - u_time * 4.5) * exp(-abs(uv.y - waterY) * 28.0);
          shallowsScene += vec3(0.75, 0.92, 1.0) * max(rip, 0.0) * 0.22;
        }

        // --- DEEP (full underwater + Tyndall god rays + caustics) ---
        vec3 deepTop = vec3(0.07, 0.23, 0.42);
        vec3 deepBot = vec3(0.025, 0.06, 0.125);
        if (u_timeOfDay < 0.5) deepTop = vec3(0.11, 0.28, 0.46);
        else if (u_timeOfDay > 1.5 && u_timeOfDay < 2.5) deepTop = vec3(0.12, 0.20, 0.38);
        else if (u_timeOfDay > 2.5) deepTop = vec3(0.04, 0.13, 0.26);

        vec3 deepCol = mix(deepBot, deepTop, pow(uv.y, 1.25));

        // God rays from top surface
        float rayX = (uv.x - 0.38) * 1.15 - (1.0 - uv.y) * 0.28;
        float rays = sin(rayX * 14.0 + u_time * 0.35) * 0.5 + 0.5;
        rays *= sin(rayX * 6.5 - u_time * 0.22) * 0.5 + 0.5;
        float rayMask = smoothstep(0.12, 1.0, uv.y) * (1.0 - abs(uv.x - 0.5) * 1.1);
        vec3 rayTint = (u_timeOfDay > 1.5 && u_timeOfDay < 2.5) ? vec3(0.85, 0.72, 0.58) : vec3(0.38, 0.72, 0.98);
        deepCol += rayTint * pow(rays, 2.2) * max(rayMask, 0.0) * 0.28;

        // Upper caustics shimmer
        float cDeep = sampleCaustic(vec2(uv.x * aspect * 0.85, uv.y * 1.35), u_time * 0.85);
        deepCol += vec3(0.38, 0.78, 1.0) * cDeep * smoothstep(0.22, 0.98, uv.y) * 0.28;

        vec3 finalCol = mix(shallowsScene, deepCol, u_theme);
        outColor = vec4(finalCol, 1.0);
      }
    `;

    const compile = (type, src) => {
      const sh = gl.createShader(type);
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
        console.error(gl.getShaderInfoLog(sh));
      }
      return sh;
    };

    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    gl.useProgram(prog);
    this.program = prog;

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "a_pos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.uTime = gl.getUniformLocation(prog, "u_time");
    this.uTheme = gl.getUniformLocation(prog, "u_theme");
    this.uTimeOfDay = gl.getUniformLocation(prog, "u_timeOfDay");
    this.uWeather = gl.getUniformLocation(prog, "u_weather");
    this.uRes = gl.getUniformLocation(prog, "u_res");
    this.uHasTex = gl.getUniformLocation(prog, "u_hasTex");
    this.uCaustics = gl.getUniformLocation(prog, "u_caustics");

    // Load seamless 512x512 caustics texture generated by Doubao
    this.hasTex = 0.0;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.REPEAT);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      this.causticsTex = tex;
      this.hasTex = 1.0;
      this.renderSingleFrame();
    };
    img.src = "../assets/caustics_512.webp";
  }

  _bindEvents() {
    this._onResize = () => this.resize();
    this._onBlur = () => {
      if (!this.autoFreeze || this.motion === "calm") return;
      clearTimeout(this.blurTimer);
      this.blurTimer = setTimeout(() => {
        this.frozenByBlur = true;
        this._syncLoop();
        this._emitStats();
      }, 3000);
    };
    this._onFocus = () => {
      clearTimeout(this.blurTimer);
      if (this.frozenByBlur) {
        this.frozenByBlur = false;
        this._syncLoop();
        this._emitStats();
      }
    };
    window.addEventListener("resize", this._onResize);
    window.addEventListener("blur", this._onBlur);
    window.addEventListener("focus", this._onFocus);
  }

  resize() {
    if (!this.gl) return;
    const scale = this._getScale();
    const w = Math.max(160, Math.floor(window.innerWidth * scale));
    const h = Math.max(90, Math.floor(window.innerHeight * scale));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl.viewport(0, 0, w, h);
    }
    if (this.motion === "calm") this.renderSingleFrame();
  }

  setState(next = {}) {
    if (next.theme !== undefined) this.theme = next.theme;
    if (next.timeOfDay !== undefined) this.timeOfDay = next.timeOfDay;
    if (next.weather !== undefined) this.weather = next.weather;
    if (next.motion !== undefined) {
      this.motion = next.motion;
      this.resize();
    }
    if (next.autoFreeze !== undefined) this.autoFreeze = next.autoFreeze;
    this.renderSingleFrame();
    this._syncLoop();
    this._emitStats();
  }

  _timeIdx() {
    return { dawn: 0, day: 1, sunset: 2, night: 3 }[this.timeOfDay] ?? 1;
  }

  _weatherIdx() {
    return { clear: 0, cloudy: 1, rain: 2, starry: 3 }[this.weather] ?? 0;
  }

  renderSingleFrame() {
    const gl = this.gl;
    if (!gl || !this.program) return;
    gl.useProgram(this.program);
    gl.uniform1f(this.uTime, this.elapsed);
    gl.uniform1f(this.uTheme, this.theme === "deep" ? 1.0 : 0.0);
    gl.uniform1f(this.uTimeOfDay, this._timeIdx());
    gl.uniform1f(this.uWeather, this._weatherIdx());
    gl.uniform2f(this.uRes, this.canvas.width, this.canvas.height);
    gl.uniform1f(this.uHasTex, this.hasTex);
    if (this.causticsTex) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.causticsTex);
      gl.uniform1i(this.uCaustics, 0);
    }
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }

  _tick = (ts) => {
    if (!this.running) return;
    const interval = this._getTargetIntervalMs();
    if (ts - this.lastFrameTs >= interval - 1) {
      const dt = Math.min((ts - (this.lastFrameTs || ts)) / 1000, 0.1);
      this.lastFrameTs = ts;
      this.elapsed += dt;
      this.renderSingleFrame();
      this.frameCount++;
      if (ts - this.fpsWindowStart >= 1000) {
        this.currentFps = Math.round((this.frameCount * 1000) / (ts - this.fpsWindowStart));
        this.frameCount = 0;
        this.fpsWindowStart = ts;
        this._emitStats();
      }
    }
    this.rafId = requestAnimationFrame(this._tick);
  };

  _syncLoop() {
    const shouldRun = this.motion !== "calm" && !this.frozenByBlur && !!this.gl;
    if (shouldRun && !this.running) {
      this.running = true;
      this.lastFrameTs = performance.now();
      this.fpsWindowStart = performance.now();
      this.frameCount = 0;
      this.rafId = requestAnimationFrame(this._tick);
    } else if (!shouldRun && this.running) {
      this.running = false;
      this.currentFps = 0;
      if (this.rafId) cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  _emitStats() {
    if (!this.onStats) return;
    this.onStats({
      fps: this.motion === "calm" ? 0 : (this.frozenByBlur ? 0 : this.currentFps),
      frozen: this.frozenByBlur,
      res: `${this.canvas.width}×${this.canvas.height}`,
      scale: this._getScale().toFixed(2) + "x"
    });
  }

  destroy() {
    this.running = false;
    if (this.rafId) cancelAnimationFrame(this.rafId);
    clearTimeout(this.blurTimer);
    window.removeEventListener("resize", this._onResize);
    window.removeEventListener("blur", this._onBlur);
    window.removeEventListener("focus", this._onFocus);
  }
}
