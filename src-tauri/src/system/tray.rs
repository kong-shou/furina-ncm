//! System tray: show / rebuild the main window, control playback and quit the app.
//!
//! The tray is the resident entry point of FurinaNCM: destroying the main window
//! only releases WebView2 — the tray and the Rust audio kernel stay alive.
//! M2 adds a live "now playing" line, a dynamic play/pause label, prev/next items
//! and a tooltip that mirrors the current track.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

use crate::audio::engine::PlayerEngine;
use crate::state::AppState;
use crate::system::smtc::SmtcMetadata;

pub const MAIN_WINDOW_LABEL: &str = "main";
const TOOLTIP_IDLE: &str = "FurinaNCM · 枫丹水光";

/// Snapshot of what the tray currently displays (used to avoid redundant menu updates).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
struct TrayShown {
    playing: bool,
    now_playing: String,
}

/// Handle to the live tray icon + dynamic menu items (managed by Tauri).
pub struct TrayHandle<R: Runtime> {
    tray: TrayIcon<R>,
    toggle_item: MenuItem<R>,
    now_item: MenuItem<R>,
    shown: Mutex<TrayShown>,
}

impl<R: Runtime> TrayHandle<R> {
    /// Sync tray labels/tooltip with playback metadata. Returns `true` when something changed.
    pub fn sync(&self, meta: &SmtcMetadata) -> bool {
        let now_line = if meta.has_track {
            if meta.artist.trim().is_empty() {
                meta.title.clone()
            } else {
                format!("{} — {}", meta.title, meta.artist)
            }
        } else {
            "未在播放".to_string()
        };
        let desired = TrayShown {
            playing: meta.has_track && meta.playing,
            now_playing: now_line.clone(),
        };
        let changed = match self.shown.lock() {
            Ok(mut shown) => {
                if *shown == desired {
                    false
                } else {
                    *shown = desired.clone();
                    true
                }
            }
            Err(_) => true,
        };
        if !changed {
            return false;
        }
        let _ = self.toggle_item.set_text(if desired.playing { "暂停" } else { "播放" });
        let _ = self.now_item.set_text(format!("♪ {now_line}"));
        let tooltip = if meta.has_track {
            format!("FurinaNCM · {now_line}")
        } else {
            TOOLTIP_IDLE.to_string()
        };
        let _ = self.tray.set_tooltip(Some(tooltip));
        true
    }

    /// Read the currently displayed state (for diagnostics/tests).
    #[allow(dead_code)]
    pub fn current(&self) -> (bool, String) {
        self.shown
            .lock()
            .map(|s| (s.playing, s.now_playing.clone()))
            .unwrap_or((false, String::new()))
    }
}

fn handle_playback_action<R: Runtime>(app: &AppHandle<R>, action: &str) {
    let Some(engine) = app.try_state::<Arc<PlayerEngine>>() else {
        eprintln!("[tray] {action} ignored: PlayerEngine not managed yet");
        return;
    };
    match action {
        "toggle" => {
            let snap = engine.toggle_play();
            if snap.playing {
                if let (Some(state), Some(track)) =
                    (app.try_state::<AppState>(), snap.current_track.as_ref())
                {
                    if !state.is_consumed(track.id) || !engine.has_active_media() {
                        state.clear_consumed();
                        crate::commands::player::consume_play_source_at(
                            app,
                            &state,
                            &engine,
                            track.id,
                            snap.position_ms,
                        );
                    }
                }
            }
            eprintln!("[tray] toggle_play -> playing={}", snap.playing);
            crate::commands::player::emit_player_state(app, &snap);
            crate::commands::player::save_player_memory(app, &engine);
        }
        "next" | "prev" => {
            if let Some(state) = app.try_state::<AppState>() {
                state.clear_consumed();
            }
            let snap = if action == "next" {
                engine.next_track()
            } else {
                engine.prev_track()
            };
            if let Some(state) = app.try_state::<AppState>() {
                if let Some(track) = snap.current_track.as_ref() {
                    crate::commands::player::consume_play_source(app, &state, &engine, track.id);
                }
            }
            crate::commands::player::emit_player_state(app, &snap);
            crate::commands::player::save_player_memory(app, &engine);
        }
        _ => {}
    }
}

pub fn create_tray<R: Runtime>(
    app: &AppHandle<R>,
    explicit_exit: Arc<AtomicBool>,
) -> tauri::Result<Arc<TrayHandle<R>>> {
    let show_item = MenuItem::with_id(app, "show", "显示主界面", true, None::<&str>)?;
    let now_item = MenuItem::with_id(app, "now", "♪ 未在播放", false, None::<&str>)?;
    let toggle_item = MenuItem::with_id(app, "toggle", "播放", true, None::<&str>)?;
    let prev_item = MenuItem::with_id(app, "prev", "上一首", true, None::<&str>)?;
    let next_item = MenuItem::with_id(app, "next", "下一首", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let separator_top = PredefinedMenuItem::separator(app)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出 FurinaNCM", true, None::<&str>)?;
    let menu = Menu::with_items(
        app,
        &[
            &now_item,
            &separator_top,
            &toggle_item,
            &prev_item,
            &next_item,
            &separator,
            &show_item,
            &quit_item,
        ],
    )?;

    let mut builder = TrayIconBuilder::new()
        .tooltip(TOOLTIP_IDLE)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(move |app_handle, event| match event.id().as_ref() {
            "show" => ensure_main_window(app_handle),
            "toggle" => handle_playback_action(app_handle, "toggle"),
            "prev" => handle_playback_action(app_handle, "prev"),
            "next" => handle_playback_action(app_handle, "next"),
            "quit" => {
                explicit_exit.store(true, Ordering::SeqCst);
                if let Some(engine) = app_handle.try_state::<Arc<PlayerEngine>>() {
                    crate::commands::player::save_player_memory(app_handle, &engine);
                    engine.shutdown();
                }
                app_handle.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                ensure_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let tray = builder.build(app)?;
    Ok(Arc::new(TrayHandle {
        tray,
        toggle_item,
        now_item,
        shown: Mutex::new(TrayShown::default()),
    }))
}

/// Show the existing main window, or rebuild it from scratch with a fresh WebView2
/// if it was destroyed when the user closed it.
pub fn ensure_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        return;
    }

    match WebviewWindowBuilder::new(app, MAIN_WINDOW_LABEL, WebviewUrl::App("index.html".into()))
        .title("FurinaNCM")
        .inner_size(1280.0, 800.0)
        .min_inner_size(980.0, 640.0)
        .decorations(false)
        .resizable(true)
        .center()
        .build()
    {
        Ok(win) => {
            let _ = win.show();
            let _ = win.set_focus();
            eprintln!("[tray] main window rebuilt");
        }
        Err(err) => {
            eprintln!("[tray] failed to rebuild main window: {err}");
        }
    }
}