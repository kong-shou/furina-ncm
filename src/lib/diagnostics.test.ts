import { describe, expect, it } from "vitest";
import { createDefaultEqConfig } from "./eq";
import { buildDemoAudioDiagnostics, redactDiagnosticText } from "./diagnostics";

describe("diagnostics · 无声排查与脱敏报告", () => {
  it("detects zero volume and offers one-click restore action", () => {
    const report = buildDemoAudioDiagnostics({
      mpvLoaded: true,
      playing: true,
      hasTrack: true,
      volume: 0,
      audioExclusive: false,
      preferredDevice: "auto",
      activeDevice: "auto",
      activeDeviceLabel: "系统默认音频设备（自动）",
      deviceCount: 2,
      fallbackNotice: null,
      eq: createDefaultEqConfig(),
      replaygainMode: "no",
      playbackRate: 1,
      streamError: null,
      loggedIn: true,
    });
    expect(report.overall_status).toBe("error");
    const vol = report.checks.find((c) => c.id === "volume_mute");
    expect(vol?.status).toBe("error");
    expect(vol?.action).toBe("unmute_and_restore_volume");
  });

  it("detects WASAPI exclusive conflict and unplugged device fallback", () => {
    const report = buildDemoAudioDiagnostics({
      mpvLoaded: true,
      playing: true,
      hasTrack: true,
      volume: 0.85,
      audioExclusive: true,
      preferredDevice: "wasapi/{dac-missing}",
      activeDevice: "auto",
      activeDeviceLabel: "系统默认音频设备（自动）",
      deviceCount: 1,
      fallbackNotice: "WASAPI 独占被其他程序占用，已回退共享模式。",
      eq: createDefaultEqConfig(),
      replaygainMode: "track",
      playbackRate: 1.25,
      streamError: null,
      loggedIn: false,
    });
    expect(report.overall_status).toBe("warning");
    expect(report.checks.find((c) => c.id === "output_device")?.action).toBe("reset_device_to_auto");
    expect(report.checks.find((c) => c.id === "wasapi_exclusive")?.action).toBe("disable_exclusive");
  });

  it("redacts MUSIC_U, CSRF, Bearer tokens and OS usernames", () => {
    const dirty =
      "Cookie: MUSIC_U=super_secret_cookie_123; __csrf=abcd9876\nAuthorization: Bearer tok_xyz\nFile: C:\\Users\\alice\\Music\\test.flac";
    const clean = redactDiagnosticText(dirty);
    expect(clean).not.toContain("super_secret_cookie_123");
    expect(clean).not.toContain("abcd9876");
    expect(clean).not.toContain("tok_xyz");
    expect(clean).not.toContain("alice");
    expect(clean).toContain("<REDACTED>");
    expect(clean).toContain("<user>");
  });
});
