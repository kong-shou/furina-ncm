//! Dedicated hidden Win32 HWND host that keeps Windows SMTC (System Media Transport
//! Controls) alive even after the main WebView2 window is destroyed on close.
//!
//! Full production SMTC implementation:
//! - Attaches `SystemMediaTransportControls` to the hidden Win32 HWND via
//!   `ISystemMediaTransportControlsInterop::GetForWindow` on a WinRT-initialized STA thread.
//! - Mirrors track metadata + real-time active lyric line (`♪ <lyric>`) while preserving
//!   true artist/album in `AlbumArtist` / `AlbumTitle`.
//! - Renders album cover artwork thumbnails (`DisplayUpdater::SetThumbnail`) from local
//!   disk cache (`InMemoryRandomAccessStream`) or remote HTTPS URI, cached by key so
//!   lyric updates never reload artwork.
//! - Publishes live timeline progress (`UpdateTimelineProperties` + `PlaybackRate`) and
//!   handles bi-directional seek requests (`PlaybackPositionChangeRequested`) alongside
//!   Play / Pause / Next / Previous / Stop hardware & flyout media buttons.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

/// Metadata snapshot mirrored into SMTC and the tray tooltip.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SmtcMetadata {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub lyric_line: Option<String>,
    pub cover_path: Option<String>,
    pub cover_url: Option<String>,
    pub playing: bool,
    pub has_track: bool,
}

impl SmtcMetadata {
    pub fn idle() -> Self {
        Self::default()
    }

    pub fn for_track(title: &str, artist: &str, album: &str, playing: bool) -> Self {
        Self {
            title: title.to_string(),
            artist: artist.to_string(),
            album: album.to_string(),
            lyric_line: None,
            cover_path: None,
            cover_url: None,
            playing,
            has_track: !title.trim().is_empty(),
        }
    }

    pub fn with_lyric(mut self, lyric_line: Option<String>) -> Self {
        self.lyric_line = lyric_line
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        self
    }

    pub fn with_cover(mut self, cover_path: Option<String>, cover_url: Option<String>) -> Self {
        self.cover_path = cover_path.filter(|s| !s.trim().is_empty());
        self.cover_url = cover_url.filter(|s| !s.trim().is_empty());
        self
    }

    /// Subtitle displayed on SMTC's artist slot: real-time lyric when playing and available,
    /// otherwise the track's real artist name.
    pub fn display_artist_line(&self) -> String {
        if self.playing {
            if let Some(line) = self.lyric_line.as_deref() {
                return format!("♪ {line}");
            }
        }
        self.artist.clone()
    }

    /// Album line shown in SMTC metadata: preserves real artist alongside album whenever
    /// the primary artist slot is displaying real-time lyrics.
    pub fn display_album_line(&self) -> String {
        if self.playing && self.lyric_line.is_some() {
            match (self.artist.trim().is_empty(), self.album.trim().is_empty()) {
                (false, false) => format!("{} · {}", self.artist.trim(), self.album.trim()),
                (false, true) => self.artist.trim().to_string(),
                _ => self.album.clone(),
            }
        } else {
            self.album.clone()
        }
    }
}

/// Live timeline snapshot sent to SMTC (`UpdateTimelineProperties`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct SmtcTimeline {
    pub position_ms: u64,
    pub duration_ms: u64,
    pub playing: bool,
}

/// Buttons and seek actions forwarded from SMTC (and reusable for tray / hotkeys).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SmtcButton {
    Play,
    Pause,
    Toggle,
    Next,
    Previous,
    Stop,
    Seek(u64),
}

/// SMTC / WinRT duration ticks are 100ns units, i.e. 10_000 ticks per millisecond.
const TICKS_PER_MS: i64 = 10_000;

/// Convert an SMTC-requested position (100ns ticks) into milliseconds.
/// Negative requests should never happen; they collapse to `0` instead of wrapping.
pub fn seek_ticks_to_ms(ticks: i64) -> u64 {
    (ticks.max(0) / TICKS_PER_MS) as u64
}

/// Clamp a seek target into `0..=max_ms` (max_ms 0 = unknown duration pins to 0) so an
/// out-of-range request from the OS flyout can never reach the engine.
pub fn clamp_seek_position_ms(requested_ms: u64, max_ms: u64) -> u64 {
    requested_ms.min(max_ms)
}

/// Map a `PlaybackPositionChangeRequested` tick value into the engine-facing button event,
/// with the seek target already clamped against the last published timeline length.
pub fn map_seek_request(ticks: i64, max_ms: u64) -> SmtcButton {
    SmtcButton::Seek(clamp_seek_position_ms(seek_ticks_to_ms(ticks), max_ms))
}

/// Deduplicates repeated metadata pushes so the host thread only applies changes.
#[derive(Debug, Default, Clone)]
pub struct SmtcTracker {
    last: Option<SmtcMetadata>,
}

impl SmtcTracker {
    /// Returns `Some(meta)` only when it differs from the last applied snapshot.
    pub fn update(&mut self, meta: SmtcMetadata) -> Option<SmtcMetadata> {
        if self.last.as_ref() == Some(&meta) {
            return None;
        }
        self.last = Some(meta.clone());
        Some(meta)
    }

    pub fn last(&self) -> Option<&SmtcMetadata> {
        self.last.as_ref()
    }
}

/// Throttles timeline updates: emits immediately on play/pause, duration change, or seek
/// drift (> 1200ms), and refreshes every 2000ms during steady playback.
#[derive(Debug, Default, Clone)]
pub struct SmtcTimelineTracker {
    last: Option<(SmtcTimeline, u64)>,
}

impl SmtcTimelineTracker {
    pub fn should_emit(&mut self, next: SmtcTimeline, now_ms: u64) -> bool {
        let Some((prev, prev_ts)) = self.last else {
            self.last = Some((next, now_ms));
            return true;
        };
        if prev.playing != next.playing || prev.duration_ms != next.duration_ms {
            self.last = Some((next, now_ms));
            return true;
        }
        let elapsed = now_ms.saturating_sub(prev_ts);
        let expected_pos = if prev.playing {
            prev.position_ms.saturating_add(elapsed)
        } else {
            prev.position_ms
        };
        let drift = next.position_ms.abs_diff(expected_pos);
        if drift > 1200 || (next.playing && elapsed >= 2000) || (!next.playing && drift > 250) {
            self.last = Some((next, now_ms));
            return true;
        }
        false
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum SmtcRequest {
    Meta(SmtcMetadata),
    Timeline(SmtcTimeline),
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::cell::RefCell;
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::sync::mpsc;
    use std::thread::{self, JoinHandle};
    use std::time::Duration;

    use windows::core::{HSTRING, PCWSTR};
    use windows::Foundation::{TimeSpan, TypedEventHandler, Uri};
    use windows::Media::{
        MediaPlaybackStatus, MediaPlaybackType, PlaybackPositionChangeRequestedEventArgs,
        SystemMediaTransportControls, SystemMediaTransportControlsButton,
        SystemMediaTransportControlsButtonPressedEventArgs,
        SystemMediaTransportControlsTimelineProperties,
    };
    use windows::Storage::Streams::{
        DataWriter, InMemoryRandomAccessStream, RandomAccessStreamReference,
    };
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::System::WinRT::{
        ISystemMediaTransportControlsInterop, RoGetActivationFactory, RoInitialize,
        RoUninitialize, RO_INIT_SINGLETHREADED,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DispatchMessageW, GetMessageW, PostMessageW,
        PostQuitMessage, RegisterClassW, TranslateMessage, UnregisterClassW, MSG, WM_APP,
        WM_CLOSE, WM_DESTROY, WNDCLASSW, WINDOW_EX_STYLE, WS_OVERLAPPED,
    };

    const WM_SMTC_SYNC: u32 = WM_APP + 1;

    thread_local! {
        static RUNTIME: RefCell<Option<SmtcRuntime>> = const { RefCell::new(None) };
    }

    struct SmtcRuntime {
        controls: SystemMediaTransportControls,
        tracker: SmtcTracker,
        last_thumb_key: Option<String>,
        cached_thumb: Option<RandomAccessStreamReference>,
        /// Longest seekable position from the last published timeline; seek requests from
        /// the OS flyout are clamped to it.
        max_seek_ms: Arc<AtomicU64>,
    }

    fn build_thumbnail(
        cover_path: Option<&str>,
        cover_url: Option<&str>,
    ) -> Option<RandomAccessStreamReference> {
        if let Some(path) = cover_path {
            if let Ok(bytes) = std::fs::read(Path::new(path)) {
                if !bytes.is_empty() && bytes.len() <= 8 * 1024 * 1024 {
                    if let Ok(stream) = InMemoryRandomAccessStream::new() {
                        if let Ok(writer) = DataWriter::CreateDataWriter(&stream) {
                            if writer.WriteBytes(&bytes).is_ok() {
                                if let Ok(store_op) = writer.StoreAsync() {
                                    let _ = store_op.get();
                                }
                                if let Ok(flush_op) = writer.FlushAsync() {
                                    let _ = flush_op.get();
                                }
                                let _ = writer.DetachStream();
                                let _ = stream.Seek(0);
                                if let Ok(thumb) = RandomAccessStreamReference::CreateFromStream(&stream) {
                                    return Some(thumb);
                                }
                            }
                        }
                    }
                }
            }
        }
        if let Some(url) = cover_url {
            let trimmed = url.trim();
            if trimmed.starts_with("https://") || trimmed.starts_with("http://") {
                if let Ok(uri) = Uri::CreateUri(&HSTRING::from(trimmed)) {
                    if let Ok(thumb) = RandomAccessStreamReference::CreateFromUri(&uri) {
                        return Some(thumb);
                    }
                }
            }
        }
        None
    }

    impl SmtcRuntime {
        unsafe fn attach(
            hwnd: HWND,
            on_button: Arc<dyn Fn(SmtcButton) + Send + Sync>,
            max_seek_ms: Arc<AtomicU64>,
        ) -> Result<Self, String> {
            let class = HSTRING::from("Windows.Media.SystemMediaTransportControls");
            let interop: ISystemMediaTransportControlsInterop = RoGetActivationFactory(&class)
                .map_err(|e| format!("RoGetActivationFactory failed: {e}"))?;
            let controls: SystemMediaTransportControls = interop
                .GetForWindow::<HWND, SystemMediaTransportControls>(hwnd)
                .map_err(|e| format!("GetForWindow failed: {e}"))?;

            let on_btn = on_button.clone();
            let handler = TypedEventHandler::<
                SystemMediaTransportControls,
                SystemMediaTransportControlsButtonPressedEventArgs,
            >::new(move |_sender, args| {
                let Some(args) = args.as_ref() else {
                    return Ok(());
                };
                let button = args.Button()?;
                let mapped = if button == SystemMediaTransportControlsButton::Play {
                    Some(SmtcButton::Play)
                } else if button == SystemMediaTransportControlsButton::Pause {
                    Some(SmtcButton::Pause)
                } else if button == SystemMediaTransportControlsButton::Next {
                    Some(SmtcButton::Next)
                } else if button == SystemMediaTransportControlsButton::Previous {
                    Some(SmtcButton::Previous)
                } else if button == SystemMediaTransportControlsButton::Stop {
                    Some(SmtcButton::Stop)
                } else {
                    None
                };
                if let Some(b) = mapped {
                    on_btn(b);
                }
                Ok(())
            });
            if let Err(err) = controls.ButtonPressed(&handler) {
                eprintln!("[smtc] ButtonPressed hook failed: {err}");
            }

            let on_seek = on_button;
            let seek_bound = max_seek_ms.clone();
            let seek_handler = TypedEventHandler::<
                SystemMediaTransportControls,
                PlaybackPositionChangeRequestedEventArgs,
            >::new(move |_sender, args| {
                let Some(args) = args.as_ref() else {
                    return Ok(());
                };
                if let Ok(ts) = args.RequestedPlaybackPosition() {
                    // Clamp against the last published MaxSeekTime so the flyout can never
                    // push an out-of-range position into the engine.
                    let max_ms = seek_bound.load(Ordering::Relaxed);
                    on_seek(map_seek_request(ts.Duration, max_ms));
                }
                Ok(())
            });
            if let Err(err) = controls.PlaybackPositionChangeRequested(&seek_handler) {
                eprintln!("[smtc] PlaybackPositionChangeRequested hook failed: {err}");
            }

            let _ = controls.SetIsEnabled(true);
            let _ = controls.SetIsPlayEnabled(true);
            let _ = controls.SetIsPauseEnabled(true);
            let _ = controls.SetIsNextEnabled(true);
            let _ = controls.SetIsPreviousEnabled(true);
            let _ = controls.SetIsStopEnabled(true);
            Ok(Self {
                controls,
                tracker: SmtcTracker::default(),
                last_thumb_key: None,
                cached_thumb: None,
                max_seek_ms,
            })
        }

        fn apply_meta(&mut self, meta: SmtcMetadata) {
            if self.tracker.update(meta.clone()).is_none() {
                return;
            }
            let thumb_key = meta
                .cover_path
                .clone()
                .or_else(|| meta.cover_url.clone());
            if thumb_key != self.last_thumb_key {
                self.last_thumb_key = thumb_key;
                self.cached_thumb =
                    build_thumbnail(meta.cover_path.as_deref(), meta.cover_url.as_deref());
            }

            let display_artist = meta.display_artist_line();
            let display_album = meta.display_album_line();

            if let Ok(updater) = self.controls.DisplayUpdater() {
                let _ = updater.SetType(MediaPlaybackType::Music);
                if let Ok(music) = updater.MusicProperties() {
                    let _ = music.SetTitle(&HSTRING::from(meta.title.as_str()));
                    let _ = music.SetArtist(&HSTRING::from(display_artist.as_str()));
                    let _ = music.SetAlbumArtist(&HSTRING::from(meta.artist.as_str()));
                    let _ = music.SetAlbumTitle(&HSTRING::from(display_album.as_str()));
                }
                if let Some(thumb) = self.cached_thumb.as_ref() {
                    let _ = updater.SetThumbnail(thumb);
                }
                let _ = updater.Update();
            }
            let status = if !meta.has_track {
                MediaPlaybackStatus::Stopped
            } else if meta.playing {
                MediaPlaybackStatus::Playing
            } else {
                MediaPlaybackStatus::Paused
            };
            let _ = self.controls.SetPlaybackStatus(status);
            let _ = self
                .controls
                .SetPlaybackRate(if meta.has_track && meta.playing { 1.0 } else { 0.0 });
        }

        fn apply_timeline(&mut self, tl: SmtcTimeline) {
            let Ok(props) = SystemMediaTransportControlsTimelineProperties::new() else {
                return;
            };
            let dur_ms = tl.duration_ms.max(tl.position_ms);
            let pos_ticks = (tl.position_ms.min(dur_ms) as i64).saturating_mul(TICKS_PER_MS);
            let end_ticks = (dur_ms as i64).saturating_mul(TICKS_PER_MS);
            // Remember the published seek ceiling so flyout seek requests can be clamped.
            self.max_seek_ms.store(dur_ms, Ordering::Relaxed);
            let _ = props.SetStartTime(TimeSpan { Duration: 0 });
            let _ = props.SetMinSeekTime(TimeSpan { Duration: 0 });
            let _ = props.SetEndTime(TimeSpan { Duration: end_ticks });
            let _ = props.SetMaxSeekTime(TimeSpan { Duration: end_ticks });
            let _ = props.SetPosition(TimeSpan { Duration: pos_ticks });
            let _ = self.controls.UpdateTimelineProperties(&props);
            let _ = self
                .controls
                .SetPlaybackRate(if tl.playing { 1.0 } else { 0.0 });
        }
    }

    unsafe extern "system" fn wnd_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_SMTC_SYNC {
            let requests: Vec<SmtcRequest> = match QUEUE.get().and_then(|q| q.lock().ok()) {
                Some(mut q) => q.drain(..).collect(),
                None => Vec::new(),
            };
            if !requests.is_empty() {
                RUNTIME.with(|cell| {
                    if let Some(runtime) = cell.borrow_mut().as_mut() {
                        for req in requests {
                            match req {
                                SmtcRequest::Meta(meta) => runtime.apply_meta(meta),
                                SmtcRequest::Timeline(tl) => runtime.apply_timeline(tl),
                            }
                        }
                    }
                });
            }
            return LRESULT(0);
        }
        if msg == WM_DESTROY {
            PostQuitMessage(0);
            return LRESULT(0);
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    /// Process-wide queue draining into the host thread (only one host exists per app).
    static QUEUE: std::sync::OnceLock<Arc<Mutex<VecDeque<SmtcRequest>>>> =
        std::sync::OnceLock::new();

    pub struct HiddenSmtcHost {
        pub hwnd_raw: isize,
        thread: Option<JoinHandle<()>>,
        queue: Arc<Mutex<VecDeque<SmtcRequest>>>,
        tracker: Mutex<SmtcTracker>,
        timeline_tracker: Mutex<SmtcTimelineTracker>,
        /// Seek ceiling mirrored into the host thread for clamping OS seek requests.
        max_seek_ms: Arc<AtomicU64>,
    }

    impl HiddenSmtcHost {
        pub fn create(on_button: Arc<dyn Fn(SmtcButton) + Send + Sync>) -> Self {
            let queue = Arc::new(Mutex::new(VecDeque::new()));
            let _ = QUEUE.set(queue.clone());
            let max_seek_ms = Arc::new(AtomicU64::new(0));
            let (tx, rx) = mpsc::channel::<isize>();
            let thread_queue = queue.clone();
            let thread_max_seek = max_seek_ms.clone();

            let handle = thread::Builder::new()
                .name("furina-smtc-host".into())
                .spawn(move || {
                    let ro_inited = unsafe { RoInitialize(RO_INIT_SINGLETHREADED).is_ok() };
                    let hwnd_raw = unsafe { create_hidden_window() };
                    let _ = tx.send(hwnd_raw);
                    if hwnd_raw == 0 {
                        if ro_inited {
                            unsafe { RoUninitialize() };
                        }
                        return;
                    }
                    let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
                    // Attach SMTC before entering the loop; failures degrade to a plain host.
                    match unsafe { SmtcRuntime::attach(hwnd, on_button, thread_max_seek) } {
                        Ok(rt) => {
                            eprintln!("[smtc] SystemMediaTransportControls attached to hidden host (lyrics + timeline + thumbnail)");
                            RUNTIME.with(|cell| *cell.borrow_mut() = Some(rt));
                        }
                        Err(err) => eprintln!("[smtc] SMTC attach failed (host stays alive): {err}"),
                    }
                    // Drain anything queued while the runtime was starting.
                    let pending: Vec<SmtcRequest> = thread_queue
                        .lock()
                        .map(|mut q| q.drain(..).collect())
                        .unwrap_or_default();
                    RUNTIME.with(|cell| {
                        if let Some(runtime) = cell.borrow_mut().as_mut() {
                            for req in pending {
                                match req {
                                    SmtcRequest::Meta(meta) => runtime.apply_meta(meta),
                                    SmtcRequest::Timeline(tl) => runtime.apply_timeline(tl),
                                }
                            }
                        }
                    });
                    unsafe { run_message_loop() };
                    RUNTIME.with(|cell| {
                        cell.borrow_mut().take();
                    });
                    if ro_inited {
                        unsafe { RoUninitialize() };
                    }
                });

            let handle = match handle {
                Ok(h) => h,
                Err(err) => {
                    eprintln!("[smtc] failed to spawn host thread: {err}");
                    return Self {
                        hwnd_raw: 0,
                        thread: None,
                        queue,
                        tracker: Mutex::new(SmtcTracker::default()),
                        timeline_tracker: Mutex::new(SmtcTimelineTracker::default()),
                        max_seek_ms,
                    };
                }
            };

            let hwnd_raw = rx.recv_timeout(Duration::from_secs(3)).unwrap_or(0);
            if hwnd_raw == 0 {
                eprintln!("[smtc] hidden HWND creation failed; SMTC host unavailable");
            } else {
                eprintln!("[smtc] hidden HWND ready: 0x{hwnd_raw:x}");
            }
            Self {
                hwnd_raw,
                thread: Some(handle),
                queue,
                tracker: Mutex::new(SmtcTracker::default()),
                timeline_tracker: Mutex::new(SmtcTimelineTracker::default()),
                max_seek_ms,
            }
        }

        /// Raw HWND value of the hidden host. Zero when unavailable.
        #[allow(dead_code)]
        pub fn hwnd(&self) -> isize {
            self.hwnd_raw
        }

        fn wake(&self) {
            if self.hwnd_raw != 0 {
                unsafe {
                    let _ = PostMessageW(
                        HWND(self.hwnd_raw as *mut core::ffi::c_void),
                        WM_SMTC_SYNC,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
            }
        }

        /// Push the latest metadata / active lyric / cover state into SMTC (deduplicated, non-blocking).
        pub fn sync(&self, meta: SmtcMetadata) -> bool {
            let changed = self
                .tracker
                .lock()
                .map(|mut t| t.update(meta.clone()).is_some())
                .unwrap_or(true);
            if !changed {
                return false;
            }
            if let Ok(mut q) = self.queue.lock() {
                q.retain(|r| !matches!(r, SmtcRequest::Meta(_)));
                q.push_back(SmtcRequest::Meta(meta));
            }
            self.wake();
            true
        }

        /// Push live timeline progress to SMTC (throttled & seek-aware, non-blocking).
        pub fn sync_timeline(&self, timeline: SmtcTimeline) -> bool {
            // Publish the seek ceiling immediately so a flyout seek arriving before the
            // host thread drains the queue is still clamped correctly.
            self.max_seek_ms.store(
                timeline.duration_ms.max(timeline.position_ms),
                Ordering::Relaxed,
            );
            let should = self
                .timeline_tracker
                .lock()
                .map(|mut t| t.should_emit(timeline, now_ms()))
                .unwrap_or(true);
            if !should {
                return false;
            }
            if let Ok(mut q) = self.queue.lock() {
                q.retain(|r| !matches!(r, SmtcRequest::Timeline(_)));
                q.push_back(SmtcRequest::Timeline(timeline));
            }
            self.wake();
            true
        }
    }

    impl Drop for HiddenSmtcHost {
        fn drop(&mut self) {
            if self.hwnd_raw != 0 {
                unsafe {
                    let _ = PostMessageW(
                        HWND(self.hwnd_raw as *mut core::ffi::c_void),
                        WM_CLOSE,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
            }
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }

    unsafe fn create_hidden_window() -> isize {
        let class_name: Vec<u16> = OsStr::new("FurinaNCM_SmtcHost\0")
            .encode_wide()
            .collect();
        let title: Vec<u16> = OsStr::new("FurinaNCM_SMTC\0").encode_wide().collect();

        let module = match GetModuleHandleW(None) {
            Ok(m) => m,
            Err(err) => {
                eprintln!("[smtc] GetModuleHandleW failed: {err}");
                return 0;
            }
        };
        let hinstance = HINSTANCE(module.0);

        let wc = WNDCLASSW {
            lpfnWndProc: Some(wnd_proc),
            hInstance: hinstance,
            lpszClassName: PCWSTR(class_name.as_ptr()),
            ..Default::default()
        };
        // RegisterClassW may return 0 if already registered in the same process (e.g. unit tests).
        let _ = RegisterClassW(&wc);

        match CreateWindowExW(
            WINDOW_EX_STYLE(0),
            PCWSTR(class_name.as_ptr()),
            PCWSTR(title.as_ptr()),
            WS_OVERLAPPED,
            0,
            0,
            0,
            0,
            None,
            None,
            hinstance,
            None,
        ) {
            Ok(hwnd) => hwnd.0 as isize,
            Err(err) => {
                eprintln!("[smtc] CreateWindowExW failed: {err}");
                let _ = UnregisterClassW(PCWSTR(class_name.as_ptr()), hinstance);
                0
            }
        }
    }

    unsafe fn run_message_loop() {
        let mut msg = MSG::default();
        loop {
            let ret = GetMessageW(&mut msg, None, 0, 0);
            if ret.0 <= 0 {
                break;
            }
            let _ = TranslateMessage(&msg);
            let _ = DispatchMessageW(&msg);
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;

    pub struct HiddenSmtcHost {
        tracker: Mutex<SmtcTracker>,
        timeline_tracker: Mutex<SmtcTimelineTracker>,
        max_seek_ms: Arc<AtomicU64>,
    }

    impl HiddenSmtcHost {
        pub fn create(_on_button: Arc<dyn Fn(SmtcButton) + Send + Sync>) -> Self {
            Self {
                tracker: Mutex::new(SmtcTracker::default()),
                timeline_tracker: Mutex::new(SmtcTimelineTracker::default()),
                max_seek_ms: Arc::new(AtomicU64::new(0)),
            }
        }

        pub fn hwnd(&self) -> isize {
            0
        }

        pub fn sync(&self, meta: SmtcMetadata) -> bool {
            self.tracker
                .lock()
                .map(|mut t| t.update(meta).is_some())
                .unwrap_or(false)
        }

        pub fn sync_timeline(&self, timeline: SmtcTimeline) -> bool {
            self.max_seek_ms.store(
                timeline.duration_ms.max(timeline.position_ms),
                Ordering::Relaxed,
            );
            self.timeline_tracker
                .lock()
                .map(|mut t| t.should_emit(timeline, now_ms()))
                .unwrap_or(false)
        }
    }
}

pub use imp::HiddenSmtcHost;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_constructors_track_presence_and_realtime_lyrics() {
        let idle = SmtcMetadata::idle();
        assert!(!idle.has_track);
        assert!(!idle.playing);

        let track = SmtcMetadata::for_track("La Vaguelette", "HOYO-MiX", "Fontaine OST", true)
            .with_lyric(Some("Ah, si je pouvais vivre dans l'eau".into()));
        assert!(track.has_track);
        assert!(track.playing);
        assert_eq!(track.artist, "HOYO-MiX");
        assert_eq!(
            track.display_artist_line(),
            "♪ Ah, si je pouvais vivre dans l'eau"
        );
        assert_eq!(track.display_album_line(), "HOYO-MiX · Fontaine OST");

        let paused = SmtcMetadata::for_track("La Vaguelette", "HOYO-MiX", "Fontaine OST", false)
            .with_lyric(Some("Ah, si je pouvais vivre dans l'eau".into()));
        assert_eq!(paused.display_artist_line(), "HOYO-MiX");
        assert_eq!(paused.display_album_line(), "Fontaine OST");

        let blank = SmtcMetadata::for_track("   ", "x", "y", true);
        assert!(!blank.has_track, "blank title must not be reported as a track");
    }

    #[test]
    fn tracker_only_emits_changes() {
        let mut tracker = SmtcTracker::default();
        let paused = SmtcMetadata::for_track("A", "Artist", "Album", false);
        assert_eq!(tracker.update(paused.clone()), Some(paused.clone()));
        assert_eq!(tracker.update(paused.clone()), None, "identical snapshot is skipped");

        let playing = SmtcMetadata::for_track("A", "Artist", "Album", true);
        assert_eq!(tracker.update(playing.clone()), Some(playing.clone()));
        assert_eq!(tracker.last(), Some(&playing));

        let with_lyric = playing.clone().with_lyric(Some("第一句歌词".into()));
        assert_eq!(tracker.update(with_lyric.clone()), Some(with_lyric.clone()));
        assert_eq!(tracker.update(with_lyric), None);

        let next = SmtcMetadata::for_track("B", "Artist", "Album", true);
        assert_eq!(tracker.update(next.clone()), Some(next));
        assert_eq!(tracker.update(SmtcMetadata::idle()), Some(SmtcMetadata::idle()));
        assert_eq!(tracker.update(SmtcMetadata::idle()), None);
    }

    #[test]
    fn timeline_tracker_throttles_steady_playback_and_catches_seeks() {
        let mut tt = SmtcTimelineTracker::default();
        let t0 = SmtcTimeline {
            position_ms: 0,
            duration_ms: 200_000,
            playing: true,
        };
        assert!(tt.should_emit(t0, 10_000));
        // 500ms later, normal progression -> skip
        assert!(!tt.should_emit(
            SmtcTimeline {
                position_ms: 500,
                duration_ms: 200_000,
                playing: true,
            },
            10_500
        ));
        // Seek jump (+40s) -> emit immediately
        assert!(tt.should_emit(
            SmtcTimeline {
                position_ms: 40_500,
                duration_ms: 200_000,
                playing: true,
            },
            10_750
        ));
        // 2s steady heartbeat -> emit
        assert!(tt.should_emit(
            SmtcTimeline {
                position_ms: 42_500,
                duration_ms: 200_000,
                playing: true,
            },
            12_750
        ));
        // Pause transition -> emit immediately
        assert!(tt.should_emit(
            SmtcTimeline {
                position_ms: 42_600,
                duration_ms: 200_000,
                playing: false,
            },
            12_850
        ));
    }

    #[test]
    fn host_sync_dedupes_and_accepts_updates() {
        let host = HiddenSmtcHost::create(Arc::new(|_| {}));
        let _ = host.hwnd();
        let m1 = SmtcMetadata::for_track("T1", "A1", "AL1", true);
        assert!(host.sync(m1.clone()));
        assert!(!host.sync(m1.clone()), "duplicate sync is ignored");
        let m2 = SmtcMetadata::for_track("T1", "A1", "AL1", true)
            .with_lyric(Some("实时歌词测试".into()));
        assert!(host.sync(m2));
        assert!(host.sync_timeline(SmtcTimeline {
            position_ms: 12_000,
            duration_ms: 180_000,
            playing: true,
        }));
        drop(host);
    }

    #[test]
    fn seek_ticks_convert_to_ms_and_never_go_negative() {
        assert_eq!(seek_ticks_to_ms(0), 0);
        assert_eq!(seek_ticks_to_ms(TICKS_PER_MS), 1);
        assert_eq!(seek_ticks_to_ms(42_500 * TICKS_PER_MS), 42_500);
        // A request below zero (or a torn value) must not wrap into a huge position.
        assert_eq!(seek_ticks_to_ms(-1), 0);
        assert_eq!(seek_ticks_to_ms(i64::MIN), 0);
    }

    #[test]
    fn seek_position_is_clamped_to_the_published_duration() {
        // In range: untouched.
        assert_eq!(clamp_seek_position_ms(42_500, 180_000), 42_500);
        // Past the end: pinned to the duration, never beyond.
        assert_eq!(clamp_seek_position_ms(999_999, 180_000), 180_000);
        assert_eq!(clamp_seek_position_ms(u64::MAX, 180_000), 180_000);
        // Unknown duration (no timeline published yet): pinned to 0 so libmpv never gets
        // an out-of-range position.
        assert_eq!(clamp_seek_position_ms(5_000, 0), 0);
        assert_eq!(clamp_seek_position_ms(0, 0), 0);
        // 0 is always a legal seek target.
        assert_eq!(clamp_seek_position_ms(0, 180_000), 0);
    }

    #[test]
    fn position_change_request_maps_to_clamped_seek_button() {
        // PlaybackPositionChangeRequested -> SmtcButton::Seek(ms) with clamping applied.
        assert_eq!(map_seek_request(0, 180_000), SmtcButton::Seek(0));
        assert_eq!(
            map_seek_request(90_000 * TICKS_PER_MS, 180_000),
            SmtcButton::Seek(90_000)
        );
        // Out-of-range request is clamped to the known duration.
        assert_eq!(
            map_seek_request(500_000 * TICKS_PER_MS, 180_000),
            SmtcButton::Seek(180_000)
        );
        // Negative tick value collapses to 0 rather than wrapping.
        assert_eq!(
            map_seek_request(-5_000 * TICKS_PER_MS, 180_000),
            SmtcButton::Seek(0)
        );
        // No timeline known yet: seek to 0 instead of an arbitrary position.
        assert_eq!(map_seek_request(30_000 * TICKS_PER_MS, 0), SmtcButton::Seek(0));
    }
}
