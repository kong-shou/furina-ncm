//! Global hotkeys (play/pause, previous, next, like) with customizable bindings.
//!
//! Parsing (`parse_hotkey`) and binding resolution (`build_bindings`) are pure and unit
//! tested. On Windows a dedicated message-loop thread registers the chords through
//! `RegisterHotKey` and dispatches `WM_HOTKEY` to a callback.

use crate::api::models::HotkeySettings;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum HotkeyAction {
    TogglePlay,
    Prev,
    Next,
    Like,
}

impl HotkeyAction {
    pub const ALL: [HotkeyAction; 4] = [
        HotkeyAction::TogglePlay,
        HotkeyAction::Prev,
        HotkeyAction::Next,
        HotkeyAction::Like,
    ];

    /// Stable id used in events / logs.
    pub fn id(self) -> &'static str {
        match self {
            HotkeyAction::TogglePlay => "toggle_play",
            HotkeyAction::Prev => "prev",
            HotkeyAction::Next => "next",
            HotkeyAction::Like => "like",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            HotkeyAction::TogglePlay => "播放 / 暂停",
            HotkeyAction::Prev => "上一首",
            HotkeyAction::Next => "下一首",
            HotkeyAction::Like => "红心",
        }
    }
}

/// Normalized key chord: modifiers + Windows virtual-key code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct HotkeySpec {
    pub ctrl: bool,
    pub alt: bool,
    pub shift: bool,
    pub win: bool,
    pub vk: u32,
}

impl HotkeySpec {
    #[cfg(windows)]
    pub fn modifiers(&self) -> u32 {
        let mut m = 0u32;
        if self.alt {
            m |= 0x0001;
        }
        if self.ctrl {
            m |= 0x0002;
        }
        if self.shift {
            m |= 0x0004;
        }
        if self.win {
            m |= 0x0008;
        }
        m
    }

    /// Canonical display string, e.g. `Ctrl+Alt+Left`.
    pub fn canonical(&self) -> String {
        let mut parts: Vec<&str> = Vec::new();
        if self.ctrl {
            parts.push("Ctrl");
        }
        if self.alt {
            parts.push("Alt");
        }
        if self.shift {
            parts.push("Shift");
        }
        if self.win {
            parts.push("Win");
        }
        let key = vk_name(self.vk);
        parts.push(&key);
        parts.join("+")
    }
}

fn vk_name(vk: u32) -> String {
    match vk {
        0x20 => "Space".into(),
        0x25 => "Left".into(),
        0x26 => "Up".into(),
        0x27 => "Right".into(),
        0x28 => "Down".into(),
        0x0D => "Enter".into(),
        0x1B => "Escape".into(),
        0x09 => "Tab".into(),
        0x24 => "Home".into(),
        0x23 => "End".into(),
        0x21 => "PageUp".into(),
        0x22 => "PageDown".into(),
        0x2D => "Insert".into(),
        0x2E => "Delete".into(),
        0x08 => "Backspace".into(),
        0xB3 => "MediaPlayPause".into(),
        0xB0 => "MediaNextTrack".into(),
        0xB1 => "MediaPrevTrack".into(),
        0xB2 => "MediaStop".into(),
        0x70..=0x87 => format!("F{}", vk - 0x70 + 1),
        0x30..=0x39 => ((vk as u8) as char).to_string(),
        0x41..=0x5A => ((vk as u8) as char).to_string(),
        other => format!("0x{other:02X}"),
    }
}

fn key_to_vk(token: &str) -> Option<u32> {
    let lower = token.to_ascii_lowercase();
    let vk = match lower.as_str() {
        "space" | "空格" => 0x20,
        "left" | "leftarrow" => 0x25,
        "up" | "uparrow" => 0x26,
        "right" | "rightarrow" => 0x27,
        "down" | "downarrow" => 0x28,
        "enter" | "return" => 0x0D,
        "escape" | "esc" => 0x1B,
        "tab" => 0x09,
        "home" => 0x24,
        "end" => 0x23,
        "pageup" | "pgup" => 0x21,
        "pagedown" | "pgdn" => 0x22,
        "insert" | "ins" => 0x2D,
        "delete" | "del" => 0x2E,
        "backspace" | "back" => 0x08,
        "mediaplaypause" | "playpause" => 0xB3,
        "medianexttrack" | "nexttrack" => 0xB0,
        "mediaprevtrack" | "prevtrack" => 0xB1,
        "mediastop" | "stop" => 0xB2,
        "-" | "minus" => 0xBD,
        "=" | "equal" | "plus" => 0xBB,
        "[" | "bracketleft" => 0xDB,
        "]" | "bracketright" => 0xDD,
        "," | "comma" => 0xBC,
        "." | "period" => 0xBE,
        "/" | "slash" => 0xBF,
        "`" | "backquote" => 0xC0,
        _ => {
            if lower.len() == 1 {
                let ch = lower.as_bytes()[0];
                if ch.is_ascii_lowercase() {
                    return Some((ch - b'a' + b'A') as u32);
                }
                if ch.is_ascii_digit() {
                    return Some(ch as u32);
                }
            }
            if let Some(rest) = lower.strip_prefix('f') {
                if let Ok(n) = rest.parse::<u32>() {
                    if (1..=24).contains(&n) {
                        return Some(0x70 + n - 1);
                    }
                }
            }
            return None;
        }
    };
    Some(vk)
}

/// Parse strings like `Ctrl+Alt+Space`, `Ctrl+Shift+Left`, `Alt+F5`.
/// Requires at least one modifier (prevents hijacking plain typing keys).
pub fn parse_hotkey(input: &str) -> Result<HotkeySpec, String> {
    let raw = input.trim();
    if raw.is_empty() {
        return Err("快捷键不能为空".to_string());
    }
    let tokens: Vec<&str> = raw.split('+').map(str::trim).collect();
    if tokens.iter().any(|t| t.is_empty()) {
        return Err(format!("快捷键格式无效：{input}"));
    }
    let mut spec = HotkeySpec {
        ctrl: false,
        alt: false,
        shift: false,
        win: false,
        vk: 0,
    };
    let mut mods_seen = 0;
    for (idx, token) in tokens.iter().enumerate() {
        let lower = token.to_ascii_lowercase();
        let is_last = idx + 1 == tokens.len();
        let mod_slot = match lower.as_str() {
            "ctrl" | "control" | "ctl" => Some(&mut spec.ctrl),
            "alt" | "option" => Some(&mut spec.alt),
            "shift" => Some(&mut spec.shift),
            "win" | "meta" | "super" | "cmd" => Some(&mut spec.win),
            _ => None,
        };
        if let Some(slot) = mod_slot {
            if *slot {
                return Err(format!("修饰键重复：{token}"));
            }
            // A modifier name can never be the key itself.
            if is_last {
                return Err(format!("缺少主键：{input}"));
            }
            *slot = true;
            mods_seen += 1;
            continue;
        }
        if !is_last {
            return Err(format!("无法识别的按键：{token}"));
        }
        let vk = key_to_vk(token).ok_or_else(|| format!("无法识别的按键：{token}"))?;
        spec.vk = vk;
    }
    if spec.vk == 0 {
        return Err(format!("缺少主键：{input}"));
    }
    if mods_seen == 0 {
        return Err("快捷键至少需要一个修饰键（Ctrl / Alt / Shift / Win）".to_string());
    }
    Ok(spec)
}

/// Resolve configured hotkeys into `(action, spec)` pairs. Empty strings mean "unbound".
/// Invalid non-empty bindings are returned as errors so the settings page can flag them.
pub fn build_bindings(settings: &HotkeySettings) -> Result<Vec<(HotkeyAction, HotkeySpec)>, String> {
    let entries = [
        (HotkeyAction::TogglePlay, settings.toggle_play.as_str()),
        (HotkeyAction::Prev, settings.prev.as_str()),
        (HotkeyAction::Next, settings.next.as_str()),
        (HotkeyAction::Like, settings.like.as_str()),
    ];
    let mut out = Vec::new();
    for (action, raw) in entries {
        let raw = raw.trim();
        if raw.is_empty() {
            continue;
        }
        let spec = parse_hotkey(raw).map_err(|e| format!("{}：{e}", action.label()))?;
        if let Some((other, _)) = out.iter().find(|(_, s): &&(HotkeyAction, HotkeySpec)| s == &spec) {
            return Err(format!(
                "{} 与 {} 使用了相同的快捷键 {}",
                action.label(),
                other.label(),
                spec.canonical()
            ));
        }
        out.push((action, spec));
    }
    Ok(out)
}

/// Validate a single user-supplied hotkey string, returning the canonical form.
pub fn validate_hotkey(input: &str) -> Result<String, String> {
    parse_hotkey(input).map(|s| s.canonical())
}

#[cfg(windows)]
mod imp {
    use std::sync::mpsc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::thread::{self, JoinHandle};
    use std::time::Duration;

    use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS, MOD_NOREPEAT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetMessageW, PeekMessageW, PostThreadMessageW, MSG, PM_NOREMOVE, WM_HOTKEY, WM_QUIT,
    };

    use super::{build_bindings, HotkeyAction};
    use crate::api::models::HotkeySettings;

    const HOTKEY_ID_BASE: i32 = 0x4600;

    /// Owns the hotkey message-loop thread; dropping it unregisters all chords.
    pub struct HotkeyManager {
        thread: Option<JoinHandle<()>>,
        thread_id: u32,
        requested: usize,
        registered: usize,
        conflicts: Vec<String>,
    }

    impl HotkeyManager {
        /// Stop any previous bindings (drop) and register the new ones.
        pub fn start(
            settings: &HotkeySettings,
            on_action: Arc<dyn Fn(HotkeyAction) + Send + Sync>,
        ) -> Result<Self, String> {
            if !settings.enabled {
                return Ok(Self::inactive());
            }
            let bindings = build_bindings(settings)?;
            if bindings.is_empty() {
                return Ok(Self::inactive());
            }
            let total_bindings = bindings.len();
            let (init_tx, init_rx) = mpsc::channel::<(u32, usize, Vec<String>)>();
            let cancelled = Arc::new(AtomicBool::new(false));
            let thread_cancelled = Arc::clone(&cancelled);
            let thread = thread::Builder::new()
                .name("furina-hotkeys".into())
                .spawn(move || {
                    // Ensure this thread owns a message queue before publishing its id.
                    let mut msg = MSG::default();
                    unsafe {
                        let _ = PeekMessageW(&mut msg, None::<&HWND>, 0, 0, PM_NOREMOVE);
                    }
                    let tid = unsafe { GetCurrentThreadId() };

                    let mut registered: Vec<(i32, HotkeyAction)> = Vec::new();
                    let mut conflicts: Vec<String> = Vec::new();
                    for (idx, (action, spec)) in bindings.iter().enumerate() {
                        let id = HOTKEY_ID_BASE + idx as i32;
                        let mods = HOT_KEY_MODIFIERS(spec.modifiers()) | MOD_NOREPEAT;
                        match unsafe { RegisterHotKey(None::<&HWND>, id, mods, spec.vk) } {
                            Ok(()) => registered.push((id, *action)),
                            Err(err) => {
                                let detail = format!(
                                    "{}（{}）已被其他程序占用",
                                    action.label(),
                                    spec.canonical()
                                );
                                eprintln!(
                                    "[hotkeys] 全局快捷键冲突：{detail}，已跳过该快捷键（{err}）"
                                );
                                conflicts.push(detail);
                            }
                        }
                    }
                    let actual = registered.len();
                    let send_ok = init_tx.send((tid, actual, conflicts)).is_ok();
                    if !send_ok || thread_cancelled.load(Ordering::SeqCst) {
                        // Startup timed out before this thread published its state:
                        // release any chords immediately instead of leaking a hidden
                        // message-loop thread.
                        for (id, _) in &registered {
                            let _ = unsafe { UnregisterHotKey(None::<&HWND>, *id) };
                        }
                        return;
                    }
                    eprintln!(
                        "[hotkeys] registered {}/{} global chords",
                        actual, total_bindings
                    );

                    let mut msg = MSG::default();
                    loop {
                        let ret = unsafe { GetMessageW(&mut msg, None::<&HWND>, 0, 0) };
                        if ret.0 <= 0 {
                            break;
                        }
                        if msg.message == WM_HOTKEY {
                            let id = msg.wParam.0 as i32;
                            if let Some((_, action)) = registered.iter().find(|(rid, _)| *rid == id) {
                                on_action(*action);
                            }
                        }
                    }
                    for (id, _) in &registered {
                        let _ = unsafe { UnregisterHotKey(None::<&HWND>, *id) };
                    }
                    eprintln!("[hotkeys] thread exit, chords unregistered");
                })
                .map_err(|e| format!("启动热键线程失败：{e}"))?;

            match init_rx.recv_timeout(Duration::from_secs(2)) {
                Ok((thread_id, registered, conflicts)) => Ok(Self {
                    thread: Some(thread),
                    thread_id,
                    requested: total_bindings,
                    registered,
                    conflicts,
                }),
                Err(_) => {
                    // Never join a worker that never published its message-queue id;
                    // signal it to exit immediately after it finishes registering.
                    cancelled.store(true, Ordering::SeqCst);
                    drop(thread);
                    Ok(Self::inactive())
                }
            }
        }

        fn inactive() -> Self {
            Self {
                thread: None,
                thread_id: 0,
                requested: 0,
                registered: 0,
                conflicts: Vec::new(),
            }
        }

        pub fn active_count(&self) -> usize {
            self.registered
        }

        pub fn requested_count(&self) -> usize {
            self.requested
        }

        pub fn conflicts(&self) -> &[String] {
            &self.conflicts
        }
    }

    impl Drop for HotkeyManager {
        fn drop(&mut self) {
            if self.thread_id != 0 {
                unsafe {
                    let _ = PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
                }
            }
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::sync::Arc;

    use super::HotkeyAction;
    use crate::api::models::HotkeySettings;

    pub struct HotkeyManager;

    impl HotkeyManager {
        pub fn start(
            _settings: &HotkeySettings,
            _on_action: Arc<dyn Fn(HotkeyAction) + Send + Sync>,
        ) -> Result<Self, String> {
            Ok(Self)
        }

        pub fn active_count(&self) -> usize {
            0
        }

        pub fn requested_count(&self) -> usize {
            0
        }

        pub fn conflicts(&self) -> &[String] {
            &[]
        }
    }
}

pub use imp::HotkeyManager;

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn parses_common_chords_and_canonicalizes() {
        let s = parse_hotkey("ctrl + alt + space").unwrap();
        assert!(s.ctrl && s.alt && !s.shift && !s.win);
        assert_eq!(s.vk, 0x20);
        assert_eq!(s.canonical(), "Ctrl+Alt+Space");

        let left = parse_hotkey("Ctrl+Alt+Left").unwrap();
        assert_eq!(left.vk, 0x25);
        assert_eq!(left.canonical(), "Ctrl+Alt+Left");

        let f = parse_hotkey("Shift+F12").unwrap();
        assert_eq!(f.vk, 0x70 + 11);
        assert_eq!(f.canonical(), "Shift+F12");

        let media = parse_hotkey("Win+Alt+MediaPlayPause").unwrap();
        assert!(media.win && media.alt);
        assert_eq!(media.vk, 0xB3);
        assert_eq!(media.canonical(), "Alt+Win+MediaPlayPause");

        let digit = parse_hotkey("Ctrl+Shift+7").unwrap();
        assert_eq!(digit.vk, 0x37);
        let letter = parse_hotkey("Alt+l").unwrap();
        assert_eq!(letter.vk, 0x4C);
        assert_eq!(letter.canonical(), "Alt+L");
        assert_eq!(parse_hotkey("Ctrl+PageUp").unwrap().vk, 0x21);
        assert_eq!(parse_hotkey("Ctrl+Esc").unwrap().vk, 0x1B);
    }

    #[test]
    fn rejects_invalid_chords() {
        assert!(parse_hotkey("").is_err());
        assert!(parse_hotkey("   ").is_err());
        assert!(parse_hotkey("Ctrl+").is_err());
        assert!(parse_hotkey("Ctrl+Alt").is_err(), "modifier-only chord");
        assert!(parse_hotkey("Space").is_err(), "requires a modifier");
        assert!(parse_hotkey("Ctrl+Ctrl+A").is_err(), "duplicate modifier");
        assert!(parse_hotkey("Ctrl+Alt+Foo").is_err(), "unknown key");
        assert!(parse_hotkey("Ctrl+F0").is_err());
        assert!(parse_hotkey("Ctrl+F25").is_err());
        assert!(parse_hotkey("Ctrl+Alt+Left+Right").is_err());
        assert!(parse_hotkey("Hyper+A").is_err());
    }

    #[test]
    fn default_bindings_resolve_to_four_actions() {
        let hk = HotkeySettings::default();
        let bindings = build_bindings(&hk).unwrap();
        assert_eq!(bindings.len(), 4);
        assert_eq!(bindings[0].0, HotkeyAction::TogglePlay);
        assert_eq!(bindings[0].1.canonical(), "Ctrl+Alt+Space");
        assert_eq!(bindings[1].1.canonical(), "Ctrl+Alt+Left");
        assert_eq!(bindings[2].1.canonical(), "Ctrl+Alt+Right");
        assert_eq!(bindings[3].1.canonical(), "Ctrl+Alt+L");
    }

    #[test]
    fn empty_bindings_are_allowed_and_duplicates_rejected() {
        let hk = HotkeySettings {
            enabled: true,
            toggle_play: "Ctrl+Alt+Space".into(),
            prev: "".into(),
            next: "Ctrl+Shift+N".into(),
            like: "".into(),
        };
        let bindings = build_bindings(&hk).unwrap();
        assert_eq!(bindings.len(), 2);

        let dup = HotkeySettings {
            enabled: true,
            toggle_play: "Ctrl+Alt+Space".into(),
            prev: "ctrl+alt+space".into(),
            next: "".into(),
            like: "".into(),
        };
        let err = build_bindings(&dup).unwrap_err();
        assert!(err.contains("相同"), "unexpected error: {err}");

        let bad = HotkeySettings {
            enabled: true,
            toggle_play: "Space".into(),
            ..HotkeySettings::default()
        };
        assert!(build_bindings(&bad).is_err());
    }

    #[test]
    fn action_ids_and_labels_are_stable() {
        assert_eq!(HotkeyAction::TogglePlay.id(), "toggle_play");
        assert_eq!(HotkeyAction::Prev.id(), "prev");
        assert_eq!(HotkeyAction::Next.id(), "next");
        assert_eq!(HotkeyAction::Like.id(), "like");
        assert_eq!(HotkeyAction::Like.label(), "红心");
        assert_eq!(validate_hotkey("alt+shift+p").unwrap(), "Alt+Shift+P");
        assert!(validate_hotkey("bad").is_err());
        assert_eq!(HotkeyAction::ALL.len(), 4);
    }

    #[cfg(windows)]
    #[test]
    fn disabled_or_unbound_settings_start_no_hotkey_thread() {
        let hk = HotkeySettings {
            enabled: false,
            ..HotkeySettings::default()
        };
        let mgr = HotkeyManager::start(&hk, Arc::new(|_| {})).unwrap();
        assert_eq!(mgr.active_count(), 0);
        drop(mgr);

        let hk = HotkeySettings {
            enabled: true,
            toggle_play: "".into(),
            prev: "".into(),
            next: "".into(),
            like: "".into(),
        };
        let mgr = HotkeyManager::start(&hk, Arc::new(|_| {})).unwrap();
        assert_eq!(mgr.active_count(), 0);
        drop(mgr);
    }

    #[cfg(windows)]
    #[test]
    fn manager_starts_and_stops_cleanly_with_fake_combination() {
        // Register a rarely used chord; if another app owns it registration is skipped
        // and the manager still starts with zero active chords.
        let hk = HotkeySettings {
            enabled: true,
            toggle_play: "Ctrl+Alt+Shift+F11".into(),
            prev: "".into(),
            next: "".into(),
            like: "".into(),
        };
        let mgr = HotkeyManager::start(&hk, Arc::new(|_| {})).unwrap();
        assert!(mgr.active_count() <= 1);
        drop(mgr); // must not hang: WM_QUIT ends the message loop
    }

    #[cfg(windows)]
    #[test]
    fn conflict_with_existing_chord_is_skipped_and_active_count_is_accurate() {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            RegisterHotKey, UnregisterHotKey, HOT_KEY_MODIFIERS, MOD_NOREPEAT,
        };

        let blocker = parse_hotkey("Ctrl+Alt+Shift+F9").unwrap();
        let mods = HOT_KEY_MODIFIERS(blocker.modifiers()) | MOD_NOREPEAT;
        let held = unsafe { RegisterHotKey(None::<&HWND>, 0x46F9, mods, blocker.vk) };
        if held.is_err() {
            // Another process already owns this rare chord; environment cannot test the conflict path.
            return;
        }
        let hk = HotkeySettings {
            enabled: true,
            toggle_play: "Ctrl+Alt+Shift+F9".into(),
            prev: "".into(),
            next: "".into(),
            like: "".into(),
        };
        let mgr = HotkeyManager::start(&hk, Arc::new(|_| {})).unwrap();
        assert_eq!(mgr.active_count(), 0, "occupied chord must not be counted as active");
        assert_eq!(mgr.requested_count(), 1);
        assert_eq!(mgr.conflicts().len(), 1, "conflict must be reported for UI hint");
        assert!(mgr.conflicts()[0].contains("Ctrl+Alt+Shift+F9"));
        assert!(mgr.conflicts()[0].contains("占用"));
        drop(mgr);
        let _ = unsafe { UnregisterHotKey(None::<&HWND>, 0x46F9) };
    }
}