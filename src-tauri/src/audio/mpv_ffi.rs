//! Runtime dynamic loader for `libmpv-2.dll`.
//!
//! `allow(dead_code)`: the full 9-symbol FFI surface (command / observe / wait_event
//! / property helpers) is part of the M1 skeleton and will be wired in M2.
//!
//! FurinaNCM never links against libmpv at build time: the DLL is loaded at runtime
//! via `libloading` from the executable directory or a `libs/` sub-directory.
//! When the DLL (or one of the 9 required symbols) is missing, the loader degrades
//! gracefully and the UI keeps working in offline / silent state-machine mode.
#![allow(dead_code)]

use libloading::{Library, Symbol};
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::path::{Path, PathBuf};
use std::ptr::NonNull;
use std::sync::Arc;

// ---------------------------------------------------------------------------
// libmpv C ABI (subset of client.h)
// ---------------------------------------------------------------------------

pub const MPV_FORMAT_NONE: c_int = 0;
pub const MPV_FORMAT_STRING: c_int = 1;
pub const MPV_FORMAT_FLAG: c_int = 3;
pub const MPV_FORMAT_INT64: c_int = 4;
pub const MPV_FORMAT_DOUBLE: c_int = 5;

pub const MPV_EVENT_NONE: c_int = 0;
pub const MPV_EVENT_SHUTDOWN: c_int = 1;
pub const MPV_EVENT_START_FILE: c_int = 6;
pub const MPV_EVENT_END_FILE: c_int = 7;
pub const MPV_EVENT_FILE_LOADED: c_int = 8;
pub const MPV_EVENT_IDLE: c_int = 11;
pub const MPV_EVENT_PLAYBACK_RESTART: c_int = 21;
pub const MPV_EVENT_PROPERTY_CHANGE: c_int = 22;

/// Minimal layout of `mpv_event` (stable C ABI since libmpv 1.x).
#[repr(C)]
#[derive(Debug, Clone, Copy)]
pub struct MpvEvent {
    pub event_id: c_int,
    pub error: c_int,
    pub reply_userdata: u64,
    pub data: *mut c_void,
}

type MpvCreateFn = unsafe extern "C" fn() -> *mut c_void;
type MpvInitializeFn = unsafe extern "C" fn(*mut c_void) -> c_int;
type MpvSetOptionStringFn =
    unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int;
type MpvCommandFn =
    unsafe extern "C" fn(*mut c_void, *const *const c_char) -> c_int;
type MpvSetPropertyStringFn =
    unsafe extern "C" fn(*mut c_void, *const c_char, *const c_char) -> c_int;
type MpvGetPropertyFn = unsafe extern "C" fn(
    *mut c_void,
    *const c_char,
    c_int,
    *mut c_void,
) -> c_int;
type MpvObservePropertyFn =
    unsafe extern "C" fn(*mut c_void, u64, *const c_char, c_int) -> c_int;
type MpvWaitEventFn = unsafe extern "C" fn(*mut c_void, f64) -> *const MpvEvent;
type MpvFreeFn = unsafe extern "C" fn(*mut c_void);
type MpvTerminateDestroyFn = unsafe extern "C" fn(*mut c_void);

/// Core libmpv entry points FurinaNCM requires.
struct MpvApi {
    // Keep the loaded library alive for as long as the symbols are referenced.
    _lib: Library,
    create: MpvCreateFn,
    initialize: MpvInitializeFn,
    set_option_string: MpvSetOptionStringFn,
    command: MpvCommandFn,
    set_property_string: MpvSetPropertyStringFn,
    get_property: MpvGetPropertyFn,
    observe_property: MpvObservePropertyFn,
    wait_event: MpvWaitEventFn,
    free: MpvFreeFn,
    terminate_destroy: MpvTerminateDestroyFn,
}

impl MpvApi {
    unsafe fn load(lib: Library) -> Result<Arc<Self>, libloading::Error> {
        macro_rules! sym {
            ($name:literal, $ty:ty) => {{
                let s: Symbol<'_, $ty> = lib.get(concat!($name, "\0").as_bytes())?;
                *s
            }};
        }
        let create = sym!("mpv_create", MpvCreateFn);
        let initialize = sym!("mpv_initialize", MpvInitializeFn);
        let set_option_string = sym!("mpv_set_option_string", MpvSetOptionStringFn);
        let command = sym!("mpv_command", MpvCommandFn);
        let set_property_string = sym!("mpv_set_property_string", MpvSetPropertyStringFn);
        let get_property = sym!("mpv_get_property", MpvGetPropertyFn);
        let observe_property = sym!("mpv_observe_property", MpvObservePropertyFn);
        let wait_event = sym!("mpv_wait_event", MpvWaitEventFn);
        let free = sym!("mpv_free", MpvFreeFn);
        let terminate_destroy = sym!("mpv_terminate_destroy", MpvTerminateDestroyFn);

        Ok(Arc::new(Self {
            _lib: lib,
            create,
            initialize,
            set_option_string,
            command,
            set_property_string,
            get_property,
            observe_property,
            wait_event,
            free,
            terminate_destroy,
        }))
    }
}

// ---------------------------------------------------------------------------
// Fixed pure-audio configuration (see SPEC.md)
// ---------------------------------------------------------------------------

const MPV_CORE_OPTIONS: &[(&str, &str)] = &[
    ("idle", "yes"),
    ("terminal", "no"),
    ("force-window", "no"),
    ("vid", "no"),
    ("audio-display", "no"),
    ("ytdl", "no"),
    ("ao", "wasapi,"),
    ("mute", "no"),
    ("volume", "85"),
    ("gapless-audio", "yes"),
    ("prefetch-playlist", "yes"),
    ("cache", "yes"),
    ("demuxer-max-bytes", "50MiB"),
    ("demuxer-max-back-bytes", "20MiB"),
    ("referrer", "https://music.163.com/"),
    (
        "user-agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0",
    ),
    (
        "stream-lavf-o",
        "reconnect=1,reconnect_streamed=1,reconnect_delay_max=3",
    ),
];

// ---------------------------------------------------------------------------
// Loader
// ---------------------------------------------------------------------------

pub struct MpvLoader {
    api: Option<Arc<MpvApi>>,
    dll_path: Option<PathBuf>,
}

impl MpvLoader {
    /// Try to locate and load `libmpv-2.dll`. Never panics on failure.
    pub fn try_load() -> Self {
        let mut candidates = Vec::new();
        if let Ok(override_path) = std::env::var("FURINA_MPV_DLL") {
            if !override_path.trim().is_empty() {
                candidates.push(PathBuf::from(override_path));
            }
        }
        candidates.extend(candidate_paths());

        for path in candidates {
            if !path.is_file() {
                continue;
            }
            // SAFETY: loading a DLL executes its DllMain; we only load from trusted local paths.
            match unsafe { Library::new(&path) } {
                Ok(lib) => match unsafe { MpvApi::load(lib) } {
                    Ok(api) => {
                        return Self {
                            api: Some(api),
                            dll_path: Some(path),
                        };
                    }
                    Err(err) => {
                        eprintln!("[audio] libmpv symbol mismatch in {}: {err}", path.display());
                    }
                },
                Err(err) => {
                    eprintln!("[audio] failed to load {}: {err}", path.display());
                }
            }
        }
        eprintln!(
            "[audio] libmpv-2.dll not found; running in degraded state-machine mode (no audio output)"
        );
        Self {
            api: None,
            dll_path: None,
        }
    }

    pub fn is_loaded(&self) -> bool {
        self.api.is_some()
    }

    pub fn dll_path(&self) -> Option<&Path> {
        self.dll_path.as_deref()
    }

    /// Create and initialise a new mpv handle with FurinaNCM's fixed pure-audio options.
    pub fn create_player(&self) -> Option<Mpv> {
        let api = self.api.clone()?;
        // SAFETY: all calls use the validated function pointers kept alive by `api`.
        unsafe {
            let handle = (api.create)();
            let handle = NonNull::new(handle)?;
            let ctx = handle.as_ptr();

            // IMPORTANT: libmpv requires init-time options (ao, vid, idle, cache,
            // referrer, user-agent) to be set BEFORE mpv_initialize().
            for (name, value) in MPV_CORE_OPTIONS {
                if let (Ok(name_c), Ok(value_c)) = (CString::new(*name), CString::new(*value)) {
                    let rc = (api.set_option_string)(ctx, name_c.as_ptr(), value_c.as_ptr());
                    if rc < 0 {
                        eprintln!("[audio] mpv_set_option_string({name}={value}) failed: {rc}");
                    }
                }
            }

            if (api.initialize)(ctx) < 0 {
                (api.terminate_destroy)(ctx);
                return None;
            }

            Some(Mpv { ctx: handle, api })
        }
    }
}

fn candidate_paths() -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            dirs.push(dir.to_path_buf());
            dirs.push(dir.join("libs"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        dirs.push(cwd.clone());
        dirs.push(cwd.join("libs"));
    }
    // Development convenience: `src-tauri/libs/libmpv-2.dll` when running cargo.
    let manifest_libs = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("libs");
    dirs.push(manifest_libs);

    let mut out = Vec::new();
    for dir in dirs {
        let candidate = dir.join("libmpv-2.dll");
        if !out.iter().any(|p: &PathBuf| p == &candidate) {
            out.push(candidate);
        }
    }
    out
}

// ---------------------------------------------------------------------------
// Mpv handle
// ---------------------------------------------------------------------------

/// A live libmpv client handle. Dropping it terminates and destroys the mpv core.
pub struct Mpv {
    ctx: NonNull<c_void>,
    api: Arc<MpvApi>,
}

// SAFETY: the libmpv client API is documented as thread-safe; `wait_event` must only
// be called from one thread at a time, which `PlayerEngine` guarantees via its mutex.
unsafe impl Send for Mpv {}
unsafe impl Sync for Mpv {}

impl Mpv {
    pub fn command(&self, args: &[&str]) -> c_int {
        let c_args: Vec<CString> = args
            .iter()
            .filter_map(|a| CString::new(*a).ok())
            .collect();
        if c_args.len() != args.len() {
            return -1;
        }
        let mut ptrs: Vec<*const c_char> = c_args.iter().map(|c| c.as_ptr()).collect();
        ptrs.push(std::ptr::null());
        // SAFETY: array is null-terminated and lives for the duration of the call.
        unsafe { (self.api.command)(self.ctx.as_ptr(), ptrs.as_ptr()) }
    }

    /// Load a URL/path (replaces current playlist) and start playback.
    pub fn load_file(&self, url: &str) -> c_int {
        self.command(&["loadfile", url, "replace"])
    }

    pub fn stop(&self) -> c_int {
        self.command(&["stop"])
    }

    pub fn set_option_string(&self, name: &str, value: &str) -> c_int {
        match (CString::new(name), CString::new(value)) {
            (Ok(n), Ok(v)) => {
                // SAFETY: both strings are valid NUL-terminated C strings.
                unsafe { (self.api.set_option_string)(self.ctx.as_ptr(), n.as_ptr(), v.as_ptr()) }
            }
            _ => -1,
        }
    }

    pub fn set_property_string(&self, name: &str, value: &str) -> c_int {
        match (CString::new(name), CString::new(value)) {
            (Ok(n), Ok(v)) => unsafe {
                (self.api.set_property_string)(self.ctx.as_ptr(), n.as_ptr(), v.as_ptr())
            },
            _ => -1,
        }
    }

    pub fn pause(&self, paused: bool) -> c_int {
        self.set_property_string("pause", if paused { "yes" } else { "no" })
    }

    pub fn set_volume(&self, volume: f32) -> c_int {
        let clamped = volume.clamp(0.0, 1.0) * 100.0;
        self.set_property_string("volume", &format!("{clamped:.2}"))
    }

    pub fn seek_seconds(&self, seconds: f64) -> c_int {
        let target = format!("{:.3}", seconds.max(0.0));
        self.command(&["seek", &target, "absolute"])
    }

    /// Read the JSON array of available audio output devices (`audio-device-list`).
    pub fn audio_device_list_json(&self) -> Option<String> {
        self.get_property_string("audio-device-list")
    }

    /// Hot-switch the active audio output device (`audio-device`, e.g. `"auto"` or `"wasapi/{guid}"`).
    pub fn set_audio_device(&self, device_id: &str) -> c_int {
        self.set_property_string("audio-device", device_id)
    }

    /// Reinitialize the active audio output (e.g. after toggling `audio-exclusive` or fallback).
    pub fn reload_audio_output(&self) -> c_int {
        self.command(&["ao-reload"])
    }

    /// Read a numeric property as f64 via `MPV_FORMAT_DOUBLE` (no allocation to free).
    pub fn get_property_f64(&self, name: &str) -> Option<f64> {
        let name_c = CString::new(name).ok()?;
        let mut value: f64 = 0.0;
        // SAFETY: `value` points to a properly aligned f64 matching MPV_FORMAT_DOUBLE.
        let rc = unsafe {
            (self.api.get_property)(
                self.ctx.as_ptr(),
                name_c.as_ptr(),
                MPV_FORMAT_DOUBLE,
                (&mut value as *mut f64).cast(),
            )
        };
        (rc >= 0).then_some(value)
    }

    /// Read a boolean flag property via `MPV_FORMAT_FLAG`.
    pub fn get_property_flag(&self, name: &str) -> Option<bool> {
        let name_c = CString::new(name).ok()?;
        let mut value: c_int = 0;
        // SAFETY: `value` points to a properly aligned c_int matching MPV_FORMAT_FLAG.
        let rc = unsafe {
            (self.api.get_property)(
                self.ctx.as_ptr(),
                name_c.as_ptr(),
                MPV_FORMAT_FLAG,
                (&mut value as *mut c_int).cast(),
            )
        };
        (rc >= 0).then_some(value != 0)
    }

    /// Read a signed 64-bit integer property via `MPV_FORMAT_INT64`.
    pub fn get_property_i64(&self, name: &str) -> Option<i64> {
        let name_c = CString::new(name).ok()?;
        let mut value: i64 = 0;
        // SAFETY: `value` points to a properly aligned i64 matching MPV_FORMAT_INT64.
        let rc = unsafe {
            (self.api.get_property)(
                self.ctx.as_ptr(),
                name_c.as_ptr(),
                MPV_FORMAT_INT64,
                (&mut value as *mut i64).cast(),
            )
        };
        (rc >= 0).then_some(value)
    }

    /// Read a UTF-8 string property via `MPV_FORMAT_STRING` and immediately release
    /// the libmpv-allocated buffer with `mpv_free`.
    pub fn get_property_string(&self, name: &str) -> Option<String> {
        let name_c = CString::new(name).ok()?;
        let mut ptr: *mut c_char = std::ptr::null_mut();
        // SAFETY: `ptr` receives a heap C-string allocated by libmpv when `rc >= 0`,
        // which we copy and release via `mpv_free` unconditionally if non-null.
        let rc = unsafe {
            (self.api.get_property)(
                self.ctx.as_ptr(),
                name_c.as_ptr(),
                MPV_FORMAT_STRING,
                (&mut ptr as *mut *mut c_char).cast(),
            )
        };
        if ptr.is_null() {
            return None;
        }
        let result = if rc >= 0 {
            Some(unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() })
        } else {
            None
        };
        unsafe { (self.api.free)(ptr.cast()) };
        result
    }

    pub fn observe_property(&self, userdata: u64, name: &str, format: c_int) -> c_int {
        match CString::new(name) {
            Ok(n) => unsafe {
                (self.api.observe_property)(self.ctx.as_ptr(), userdata, n.as_ptr(), format)
            },
            Err(_) => -1,
        }
    }

    /// Block up to `timeout_secs` for the next mpv event (copied by value).
    pub fn wait_event(&self, timeout_secs: f64) -> Option<MpvEvent> {
        // SAFETY: the returned pointer is owned by mpv and valid until the next wait_event call.
        let ptr = unsafe { (self.api.wait_event)(self.ctx.as_ptr(), timeout_secs) };
        if ptr.is_null() {
            return None;
        }
        let ev = unsafe { *ptr };
        (ev.event_id != MPV_EVENT_NONE).then_some(ev)
    }

    pub fn event_name(event_id: c_int) -> &'static str {
        match event_id {
            MPV_EVENT_SHUTDOWN => "shutdown",
            MPV_EVENT_START_FILE => "start-file",
            MPV_EVENT_END_FILE => "end-file",
            MPV_EVENT_FILE_LOADED => "file-loaded",
            MPV_EVENT_IDLE => "idle",
            MPV_EVENT_PLAYBACK_RESTART => "playback-restart",
            MPV_EVENT_PROPERTY_CHANGE => "property-change",
            _ => "other",
        }
    }
}

#[allow(dead_code)]
pub fn cstr_to_string(ptr: *const c_char) -> String {
    if ptr.is_null() {
        return String::new();
    }
    unsafe { CStr::from_ptr(ptr).to_string_lossy().into_owned() }
}

impl Drop for Mpv {
    fn drop(&mut self) {
        // SAFETY: `ctx` is a valid mpv handle created by `create_player`, dropped once.
        unsafe { (self.api.terminate_destroy)(self.ctx.as_ptr()) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "live check: loads libmpv-2.dll and resolves a real playable NetEase audio URL"]
    async fn live_mpv_load_and_song_url_resolve() {
        let loader = MpvLoader::try_load();
        assert!(
            loader.is_loaded(),
            "libmpv-2.dll must load from src-tauri/libs or exe dir"
        );
        let dll_path = loader.dll_path().unwrap().display().to_string();
        let player = loader
            .create_player()
            .expect("libmpv create_player must succeed");
        assert!(player.set_volume(0.8) >= 0);

        let data_dir = crate::api::client::default_data_dir();
        let api = crate::api::client::ApiClient::new(&data_dir);
        // Try a real track from daily recommend if logged in, otherwise fallback to public track 1901371647 / 347230.
        let mut candidates = vec![1901371647u64, 347230u64, 186016u64];
        if api.is_logged_in() {
            if let Ok(daily) = crate::api::music::recommend_songs(&api).await {
                if let Some(first) = daily.first() {
                    candidates.insert(0, first.id);
                }
            }
        }
        let mut resolved = None;
        for id in candidates {
            if let Ok(tu) = crate::api::music::song_url_v1(&api, id, "exhigh").await {
                if let Some(u) = tu.url.clone() {
                    resolved = Some((id, tu.level, tu.br, u));
                    break;
                }
            }
        }
        let (id, level, br, url) = resolved.expect("must resolve at least one real playable URL");
        // Verify libmpv accepts loadfile (paused so CI/test stays silent)
        player.pause(true);
        let rc = player.load_file(&url);
        println!(
            "LIVE AUDIO CHECK: dll={} track_id={} level={} br={} mpv_load_rc={} url_host={}",
            dll_path,
            id,
            level,
            br,
            rc,
            url.split('/').nth(2).unwrap_or("unknown")
        );
        assert!(rc >= 0, "mpv load_file returned error {rc}");
        player.stop();
    }

    #[tokio::test]
    #[ignore = "live integration check against music.163.com public & discovery endpoints"]
    async fn live_netease_production_endpoints() {
        let dir = std::env::temp_dir().join(format!(
            "furina-live-prod-{}",
            std::process::id()
        ));
        let _ = std::fs::create_dir_all(&dir);
        let api = crate::api::client::ApiClient::new(&dir);

        // 1) Hot search keywords
        let hot = crate::api::music::search_hot(&api)
            .await
            .expect("search_hot should succeed");
        assert!(!hot.is_empty(), "search_hot should return real trending keywords");
        println!("LIVE HOT SEARCH ({}): {:?}", hot.len(), &hot[..hot.len().min(5)]);

        // 2) Cloud search (songs + artists)
        let songs_res = crate::api::music::cloud_search(&api, "HOYO-MiX", "song", 5, 0)
            .await
            .expect("cloud_search song should succeed");
        assert!(!songs_res.songs.is_empty(), "cloud_search should return real songs");
        let first_song = &songs_res.songs[0];
        println!(
            "LIVE SEARCH SONG: id={} title={} artist={}",
            first_song.id, first_song.title, first_song.artist
        );

        let artists_res = crate::api::music::cloud_search(&api, "HOYO-MiX", "artist", 5, 0)
            .await
            .expect("cloud_search artist should succeed");
        assert!(!artists_res.artists.is_empty(), "cloud_search artist should return results");
        let artist_id = artists_res.artists[0].id;

        // 3) Search suggest
        let suggest = crate::api::music::search_suggest(&api, "周杰伦")
            .await
            .expect("search_suggest should succeed");
        assert!(!suggest.is_empty(), "search_suggest should return suggestions");
        println!("LIVE SUGGEST ({}): {}", suggest.len(), suggest[0].keyword);

        // 4) Artist detail + top songs + songs + albums
        let detail = crate::api::music::artist_detail(&api, artist_id)
            .await
            .expect("artist_detail should succeed");
        assert_eq!(detail.id, artist_id);
        let top = crate::api::music::artist_top_songs(&api, artist_id, Some(10))
            .await
            .expect("artist_top_songs should succeed");
        assert!(!top.is_empty(), "artist_top_songs should not be empty");
        let page = crate::api::music::artist_songs(&api, artist_id, 10, 0, "hot")
            .await
            .expect("artist_songs should succeed");
        assert!(!page.songs.is_empty(), "artist_songs should not be empty");
        let albums = crate::api::music::artist_albums(&api, artist_id, 10, 0)
            .await
            .expect("artist_albums should succeed");
        assert!(!albums.albums.is_empty(), "artist_albums should not be empty");
        println!(
            "LIVE ARTIST: id={} name={} top={} albums={}",
            detail.id,
            detail.name,
            top.len(),
            albums.albums.len()
        );

        // 5) Lyric fetch (real YRC/LRC)
        let lyric = crate::api::music::lyric_new(&api, 1901371647)
            .await
            .expect("lyric_new should succeed");
        assert!(!lyric.lines.is_empty(), "lyric_new should return real lyric lines");
        println!(
            "LIVE LYRIC: source={} lines={} has_translation={}",
            lyric.source,
            lyric.lines.len(),
            lyric.has_translation
        );

        // 6) Playable stream URL
        let track_url = crate::api::music::song_url_v1(&api, 1901371647, "exhigh")
            .await
            .expect("song_url_v1 should succeed");
        assert!(track_url.url.is_some(), "song_url_v1 should return playable URL");
        println!(
            "LIVE SONG URL: id={} level={} br={}",
            track_url.id, track_url.level, track_url.br
        );

        let _ = std::fs::remove_dir_all(&dir);
    }
}