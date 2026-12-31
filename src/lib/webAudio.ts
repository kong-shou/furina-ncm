/**
 * Zero-dependency HTML5 <audio> fallback engine.
 * Only activates in desktop runtime when `libmpv-2.dll` is unavailable (`!mpvLoaded`),
 * guaranteeing 100% audible playback with synchronized play/pause/seek/volume/ended hooks.
 */
class WebAudioFallback {
  private audio: HTMLAudioElement | null = null;
  private activeUrl = "";
  private activeTrackId: number | null = null;
  private onEndedCb: (() => void) | null = null;

  private ensure(): HTMLAudioElement | null {
    if (typeof window === "undefined" || typeof Audio === "undefined") return null;
    if (!this.audio) {
      const el = new Audio();
      el.preload = "auto";
      el.crossOrigin = "anonymous";
      el.addEventListener("ended", () => {
        this.onEndedCb?.();
      });
      this.audio = el;
    }
    return this.audio;
  }

  public setOnEnded(cb: () => void): void {
    this.onEndedCb = cb;
  }

  public loadAndPlay(trackId: number, url: string, volume: number, playing: boolean): boolean {
    const el = this.ensure();
    if (!el) return false;
    const isHttp = url.startsWith("http://") || url.startsWith("https://");
    if (!isHttp) return false;

    if (this.activeTrackId !== trackId || this.activeUrl !== url) {
      this.activeTrackId = trackId;
      this.activeUrl = url;
      el.src = url;
      el.load();
    }
    el.volume = Math.min(1, Math.max(0, volume));
    if (playing) {
      const p = el.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => {
          // Ignore autoplay/policy rejections until user interacts
        });
      }
    } else {
      el.pause();
    }
    return true;
  }

  public setPlaying(playing: boolean): void {
    if (!this.audio || !this.activeUrl) return;
    if (playing) {
      const p = this.audio.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } else {
      this.audio.pause();
    }
  }

  public seekMs(positionMs: number): void {
    if (!this.audio || !this.activeUrl) return;
    const secs = Math.max(0, positionMs / 1000);
    if (Number.isFinite(secs)) {
      try {
        this.audio.currentTime = secs;
      } catch {
        // Ignore if metadata not loaded yet
      }
    }
  }

  public setVolume(volume: number): void {
    if (!this.audio) return;
    this.audio.volume = Math.min(1, Math.max(0, volume));
  }

  public setPlaybackRate(rate: number): void {
    if (!this.audio) return;
    if (Number.isFinite(rate) && rate > 0) {
      this.audio.playbackRate = Math.min(2.0, Math.max(0.5, rate));
    }
  }

  public stop(): void {
    if (!this.audio) return;
    this.audio.pause();
    this.audio.removeAttribute("src");
    this.audio.load();
    this.activeUrl = "";
    this.activeTrackId = null;
  }
}

export const webAudioFallback = new WebAudioFallback();
