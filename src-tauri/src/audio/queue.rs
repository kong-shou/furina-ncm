//! Play queues: the normal queue and the heart-mode queue are structurally isolated
//! so switching modes never destroys the other queue's contents or cursor.

use rand::seq::SliceRandom;
use serde::{Deserialize, Serialize};

use crate::api::models::Track;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueueKind {
    #[default]
    Normal,
    Heart,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PlayMode {
    /// Play through the list, wrapping around at the end.
    #[default]
    Sequential,
    /// Repeat the current track.
    Single,
    /// Play through a true Fisher-Yates shuffled permutation of the queue.
    Shuffle,
}

#[derive(Debug, Clone, Default)]
struct SubQueue {
    tracks: Vec<Track>,
    /// Index of the current track in `tracks` (original order).
    cursor: Option<usize>,
    /// Fisher-Yates permutation of `0..tracks.len()` used in `PlayMode::Shuffle`.
    shuffle_order: Vec<usize>,
    /// Position of the current track inside `shuffle_order`.
    shuffle_cursor: Option<usize>,
}

impl SubQueue {
    fn set(&mut self, tracks: Vec<Track>, start: Option<usize>, mode: PlayMode) {
        self.tracks = tracks;
        self.cursor = if self.tracks.is_empty() {
            None
        } else {
            Some(start.unwrap_or(0).min(self.tracks.len() - 1))
        };
        self.shuffle_order.clear();
        self.shuffle_cursor = None;
        if mode == PlayMode::Shuffle {
            self.rebuild_shuffle();
        }
    }

    fn rebuild_shuffle(&mut self) {
        let len = self.tracks.len();
        if len == 0 {
            self.shuffle_order.clear();
            self.shuffle_cursor = None;
            return;
        }
        let cur = self.cursor.unwrap_or(0).min(len - 1);
        self.cursor = Some(cur);
        let mut rest: Vec<usize> = (0..len).filter(|&i| i != cur).collect();
        let mut rng = rand::thread_rng();
        rest.shuffle(&mut rng);

        let mut order = Vec::with_capacity(len);
        order.push(cur);
        order.extend(rest);

        // For 3+ tracks, avoid the rare case where Fisher-Yates yields exact sequential wrap order
        // so enabling shuffle always visibly reorders the upcoming list.
        if len >= 3 {
            let is_sequential = order
                .iter()
                .enumerate()
                .all(|(pos, &idx)| idx == (cur + pos) % len);
            if is_sequential {
                order.swap(1, len - 1);
            }
        }

        self.shuffle_order = order;
        self.shuffle_cursor = Some(0);
    }

    fn ensure_shuffle(&mut self) {
        if self.tracks.is_empty() {
            self.shuffle_order.clear();
            self.shuffle_cursor = None;
            return;
        }
        if self.shuffle_order.len() != self.tracks.len() || self.shuffle_cursor.is_none() {
            self.rebuild_shuffle();
        }
    }

    fn current(&self) -> Option<&Track> {
        let idx = self.cursor?;
        self.tracks.get(idx)
    }

    fn active_tracks(&self, mode: PlayMode) -> Vec<Track> {
        if mode == PlayMode::Shuffle && self.shuffle_order.len() == self.tracks.len() {
            self.shuffle_order
                .iter()
                .filter_map(|&idx| self.tracks.get(idx).cloned())
                .collect()
        } else {
            self.tracks.clone()
        }
    }

    fn next_index(&self, mode: PlayMode) -> Option<usize> {
        let len = self.tracks.len();
        if len == 0 {
            return None;
        }
        let cur = self.cursor.unwrap_or(0).min(len - 1);
        match mode {
            PlayMode::Single => Some(cur),
            PlayMode::Sequential => Some((cur + 1) % len),
            PlayMode::Shuffle => {
                if self.shuffle_order.len() == len {
                    let sc = self.shuffle_cursor.unwrap_or(0).min(len - 1);
                    let next_sc = (sc + 1) % len;
                    self.shuffle_order.get(next_sc).copied()
                } else {
                    Some((cur + 1) % len)
                }
            }
        }
    }

    fn advance(&mut self, mode: PlayMode) -> Option<Track> {
        let len = self.tracks.len();
        if len == 0 {
            return None;
        }
        match mode {
            PlayMode::Shuffle => {
                self.ensure_shuffle();
                let slen = self.shuffle_order.len();
                let sc = self.shuffle_cursor.unwrap_or(0).min(slen - 1);
                let next_sc = (sc + 1) % slen;
                self.shuffle_cursor = Some(next_sc);
                self.cursor = Some(self.shuffle_order[next_sc]);
                self.current().cloned()
            }
            PlayMode::Single | PlayMode::Sequential => {
                let next = self.next_index(mode)?;
                self.cursor = Some(next);
                self.current().cloned()
            }
        }
    }

    fn go_prev(&mut self, mode: PlayMode) -> Option<Track> {
        let len = self.tracks.len();
        if len == 0 {
            return None;
        }
        match mode {
            PlayMode::Shuffle => {
                self.ensure_shuffle();
                let slen = self.shuffle_order.len();
                let sc = self.shuffle_cursor.unwrap_or(0).min(slen - 1);
                let prev_sc = (sc + slen - 1) % slen;
                self.shuffle_cursor = Some(prev_sc);
                self.cursor = Some(self.shuffle_order[prev_sc]);
                self.current().cloned()
            }
            PlayMode::Single => {
                let cur = self.cursor.unwrap_or(0).min(len - 1);
                self.cursor = Some(cur);
                self.current().cloned()
            }
            PlayMode::Sequential => {
                let cur = self.cursor.unwrap_or(0).min(len - 1);
                let prev = (cur + len - 1) % len;
                self.cursor = Some(prev);
                self.current().cloned()
            }
        }
    }

    fn select_by_id(&mut self, id: u64, mode: PlayMode) -> bool {
        if mode == PlayMode::Shuffle && self.shuffle_order.len() == self.tracks.len() {
            if let Some(sc) = self
                .shuffle_order
                .iter()
                .position(|&idx| self.tracks.get(idx).is_some_and(|t| t.id == id))
            {
                self.shuffle_cursor = Some(sc);
                self.cursor = Some(self.shuffle_order[sc]);
                return true;
            }
            return false;
        }
        if let Some(pos) = self.tracks.iter().position(|t| t.id == id) {
            self.cursor = Some(pos);
            if self.shuffle_order.len() == self.tracks.len() {
                self.shuffle_cursor = self.shuffle_order.iter().position(|&idx| idx == pos);
            }
            true
        } else {
            false
        }
    }

    fn append_dedup(&mut self, incoming: Vec<Track>, mode: PlayMode) -> usize {
        let mut added = 0usize;
        for track in incoming {
            if track.id == 0 || self.tracks.iter().any(|t| t.id == track.id) {
                continue;
            }
            let new_idx = self.tracks.len();
            self.tracks.push(track);
            if mode == PlayMode::Shuffle && !self.shuffle_order.is_empty() {
                self.shuffle_order.push(new_idx);
            }
            added += 1;
        }
        if self.cursor.is_none() && !self.tracks.is_empty() {
            self.cursor = Some(0);
            if mode == PlayMode::Shuffle {
                self.rebuild_shuffle();
            }
        } else if mode == PlayMode::Shuffle && self.shuffle_order.len() != self.tracks.len() {
            self.rebuild_shuffle();
        }
        added
    }

    /// Remap `shuffle_order` after a single track was inserted into `tracks` at `at`.
    ///
    /// Every stored index `>= at` shifts by +1, and the new track's index (`at`) is spliced
    /// in right *after* the current position in play order, so the freshly inserted track
    /// becomes the immediate successor without moving `shuffle_cursor` itself.
    /// Does nothing when the shuffle permutation was already inconsistent (the caller
    /// rebuilds it later via `ensure_shuffle` / `rebuild_shuffle`).
    fn remap_shuffle_for_insert(&mut self, at: usize) {
        // After the caller pushed/inserted the track, a consistent permutation is
        // exactly one entry shorter than `tracks`.
        if self.shuffle_order.len() + 1 != self.tracks.len() || self.shuffle_order.is_empty() {
            return;
        }
        for idx in self.shuffle_order.iter_mut() {
            if *idx >= at {
                *idx += 1;
            }
        }
        let sc = self
            .shuffle_cursor
            .unwrap_or(0)
            .min(self.shuffle_order.len().saturating_sub(1));
        // `sc + 1 <= len`, so this is either a middle splice or a push at the tail.
        self.shuffle_order.insert(sc + 1, at);
    }

    /// Insert `incoming` right after the current track, deduplicating by track ID.
    /// An empty / cursor-less queue degrades to a plain append.
    fn insert_after_cursor(&mut self, incoming: Vec<Track>, mode: PlayMode) -> usize {
        if self.tracks.is_empty() || self.cursor.is_none() {
            return self.append_dedup(incoming, mode);
        }
        if mode == PlayMode::Shuffle {
            // Materialize a consistent permutation before remapping, otherwise the
            // "insert as immediate successor" intent would be lost by a later rebuild.
            self.ensure_shuffle();
        }
        let mut at = self.cursor.unwrap_or(0).min(self.tracks.len() - 1) + 1;
        let mut added = 0usize;
        for track in incoming {
            if track.id == 0 || self.tracks.iter().any(|t| t.id == track.id) {
                continue;
            }
            self.tracks.insert(at, track);
            self.remap_shuffle_for_insert(at);
            at += 1;
            added += 1;
        }
        if added > 0 && mode == PlayMode::Shuffle && self.shuffle_order.len() != self.tracks.len() {
            self.rebuild_shuffle();
        }
        added
    }

    /// Remove the single track with `track_id`, keeping cursor / shuffle permutation in sync.
    ///
    /// Cursor rules:
    /// - removing the current track: the successor that slid into the same slot becomes
    ///   current (clamped to the last index when the tail was removed);
    /// - removing a track before the cursor: cursor shifts left by one;
    /// - removing a track after the cursor: cursor is untouched;
    /// - emptying the queue clears the cursor.
    ///
    /// In `PlayMode::Shuffle` the "successor" means the next entry in play order, so the
    /// cursor is re-derived from the remapped permutation.
    fn remove_by_id(&mut self, track_id: u64, mode: PlayMode) -> bool {
        let Some(pos) = self.tracks.iter().position(|t| t.id == track_id) else {
            return false;
        };
        let old_len = self.tracks.len();
        let cursor_before = self.cursor;
        let shuffle_consistent = self.shuffle_order.len() == old_len && !self.shuffle_order.is_empty();
        let shuffle_cursor_before = self.shuffle_cursor;
        let removed_order_pos = self.shuffle_order.iter().position(|&i| i == pos);

        self.tracks.remove(pos);
        let new_len = self.tracks.len();

        self.cursor = match cursor_before {
            _ if new_len == 0 => None,
            None => None,
            Some(c) if c == pos => Some(pos.min(new_len - 1)),
            Some(c) if c > pos => Some(c - 1),
            Some(c) => Some(c),
        };

        if !shuffle_consistent {
            self.shuffle_order.clear();
            self.shuffle_cursor = None;
            return true;
        }

        self.shuffle_order.retain(|&i| i != pos);
        for idx in self.shuffle_order.iter_mut() {
            if *idx > pos {
                *idx -= 1;
            }
        }
        if new_len == 0 {
            self.shuffle_order.clear();
            self.shuffle_cursor = None;
            return true;
        }
        self.shuffle_cursor = match (shuffle_cursor_before, removed_order_pos) {
            // The current entry itself was dropped: the successor slides into the same slot.
            (Some(sc), Some(rp)) if rp == sc => Some(sc.min(new_len - 1)),
            (Some(sc), Some(rp)) if rp < sc => Some(sc - 1),
            (Some(sc), _) => Some(sc.min(new_len - 1)),
            (None, _) => None,
        };

        if mode == PlayMode::Shuffle {
            if let Some(idx) = self
                .shuffle_cursor
                .and_then(|sc| self.shuffle_order.get(sc).copied())
            {
                self.cursor = Some(idx);
            }
        }
        true
    }

    /// Reset every piece of queue state (tracks, cursor, permutation, permutation cursor).
    fn clear(&mut self) {
        self.tracks.clear();
        self.cursor = None;
        self.shuffle_order.clear();
        self.shuffle_cursor = None;
    }
}

#[derive(Debug, Clone)]
pub struct PlayQueue {
    normal: SubQueue,
    heart: SubQueue,
    active: QueueKind,
    mode: PlayMode,
    /// Queue-scoped "stop after the current track" switch (not a `PlayMode`).
    ///
    /// Set by the user, never cleared by `advance()`: the engine consumes it once when the
    /// current track finishes naturally and resets it itself.
    stop_after_current: bool,
}

impl Default for PlayQueue {
    fn default() -> Self {
        Self {
            normal: SubQueue::default(),
            heart: SubQueue::default(),
            active: QueueKind::Normal,
            mode: PlayMode::Sequential,
            stop_after_current: false,
        }
    }
}

impl PlayQueue {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_normal(&mut self, tracks: Vec<Track>, start_index: Option<usize>) {
        self.normal.set(tracks, start_index, self.mode);
        self.active = QueueKind::Normal;
    }

    /// Heart queue is isolated: setting it does not touch the normal queue cursor.
    pub fn set_heart(&mut self, tracks: Vec<Track>, current_track_id: Option<u64>) {
        let start = current_track_id.and_then(|id| {
            tracks.iter().position(|t| t.id == id).or(Some(0))
        });
        self.heart.set(tracks, start, self.mode);
        self.active = QueueKind::Heart;
    }

    pub fn set_active(&mut self, kind: QueueKind) {
        self.active = kind;
    }

    pub fn active_kind(&self) -> QueueKind {
        self.active
    }

    pub fn set_mode(&mut self, mode: PlayMode) {
        let entering_shuffle = mode == PlayMode::Shuffle && self.mode != PlayMode::Shuffle;
        self.mode = mode;
        if entering_shuffle {
            self.normal.rebuild_shuffle();
            self.heart.rebuild_shuffle();
        } else if mode == PlayMode::Shuffle {
            self.normal.ensure_shuffle();
            self.heart.ensure_shuffle();
        }
    }

    pub fn mode(&self) -> PlayMode {
        self.mode
    }

    fn active_queue(&self) -> &SubQueue {
        match self.active {
            QueueKind::Normal => &self.normal,
            QueueKind::Heart => &self.heart,
        }
    }

    fn active_queue_mut(&mut self) -> &mut SubQueue {
        match self.active {
            QueueKind::Normal => &mut self.normal,
            QueueKind::Heart => &mut self.heart,
        }
    }

    pub fn current(&self) -> Option<&Track> {
        self.active_queue().current()
    }

    /// Peek the next track without moving the cursor (used for ~15s preload).
    pub fn peek_next(&self) -> Option<&Track> {
        let q = self.active_queue();
        let idx = q.next_index(self.mode)?;
        q.tracks.get(idx)
    }

    /// Move the cursor forward according to play mode and return the new current track.
    pub fn advance(&mut self) -> Option<Track> {
        let mode = self.mode;
        self.active_queue_mut().advance(mode)
    }

    pub fn go_prev(&mut self) -> Option<Track> {
        let mode = self.mode;
        self.active_queue_mut().go_prev(mode)
    }

    pub fn normal_len(&self) -> usize {
        self.normal.tracks.len()
    }

    pub fn heart_len(&self) -> usize {
        self.heart.tracks.len()
    }

    pub fn current_id(&self) -> Option<u64> {
        self.current().map(|t| t.id)
    }

    /// Move the active queue cursor to `id` when present; returns false if absent.
    pub fn select_track_in_active(&mut self, id: u64) -> bool {
        let mode = self.mode;
        self.active_queue_mut().select_by_id(id, mode)
    }

    pub fn active_tracks(&self) -> Vec<Track> {
        self.active_queue().active_tracks(self.mode)
    }

    pub fn active_track_ids(&self) -> Vec<u64> {
        self.active_queue().tracks.iter().map(|t| t.id).collect()
    }

    pub fn active_len(&self) -> usize {
        self.active_queue().tracks.len()
    }

    /// True when the active cursor sits on the final track of the current play order
    /// (always false in `PlayMode::Single` or when the queue is empty).
    pub fn is_at_tail(&self) -> bool {
        if self.mode == PlayMode::Single {
            return false;
        }
        let q = self.active_queue();
        let len = q.tracks.len();
        if len == 0 {
            return false;
        }
        match self.mode {
            PlayMode::Single => false,
            PlayMode::Sequential => q.cursor == Some(len - 1),
            PlayMode::Shuffle => {
                if q.shuffle_order.len() == len {
                    q.shuffle_cursor == Some(len - 1)
                } else {
                    q.cursor == Some(len - 1)
                }
            }
        }
    }

    /// Append tracks to the active queue without duplicating existing track IDs
    /// or disturbing the current cursor.
    pub fn append_tracks(&mut self, tracks: Vec<Track>) -> usize {
        let mode = self.mode;
        self.active_queue_mut().append_dedup(tracks, mode)
    }

    /// Insert tracks so they play immediately after the current track ("play next").
    ///
    /// Empty queue degrades to `append_tracks`; tracks already present are skipped.
    /// Returns how many tracks were actually inserted. In `PlayMode::Single` the tracks are
    /// still inserted (the UI decides whether to hint), and `next_index` keeps repeating the
    /// current track because the cursor is untouched.
    pub fn insert_next(&mut self, tracks: Vec<Track>) -> usize {
        let mode = self.mode;
        self.active_queue_mut().insert_after_cursor(tracks, mode)
    }

    /// Remove one track from the active queue; returns false when it is not queued.
    pub fn remove_track(&mut self, track_id: u64) -> bool {
        let mode = self.mode;
        self.active_queue_mut().remove_by_id(track_id, mode)
    }

    /// Drop every track from the active queue (the other sub-queue is left untouched).
    pub fn clear(&mut self) {
        self.active_queue_mut().clear();
    }

    /// Arm / disarm "stop after the current track".
    pub fn set_stop_after_current(&mut self, on: bool) {
        self.stop_after_current = on;
    }

    pub fn stop_after_current(&self) -> bool {
        self.stop_after_current
    }

    /// Export bounded snapshots of both queues (capped around the active cursor so SQLite
    /// stays fast even for huge playlists).
    pub fn export_bounded(
        &self,
        max_per_queue: usize,
    ) -> (Vec<Track>, Option<usize>, Vec<Track>, Option<usize>, QueueKind, PlayMode) {
        let (nt, nc) = slice_subqueue(&self.normal, max_per_queue);
        let (ht, hc) = slice_subqueue(&self.heart, max_per_queue);
        (nt, nc, ht, hc, self.active, self.mode)
    }

    pub fn restore_state(
        &mut self,
        normal_tracks: Vec<Track>,
        normal_cursor: Option<usize>,
        heart_tracks: Vec<Track>,
        heart_cursor: Option<usize>,
        active: QueueKind,
        mode: PlayMode,
    ) {
        self.mode = mode;
        self.normal.set(normal_tracks, normal_cursor, mode);
        self.heart.set(heart_tracks, heart_cursor, mode);
        self.active = active;
    }

    /// Update the cached `liked` flag of every copy of `track_id` in both queues.
    /// Returns true when at least one stored track actually changed.
    pub fn set_track_liked(&mut self, track_id: u64, liked: bool) -> bool {
        let mut changed = false;
        for q in [&mut self.normal, &mut self.heart] {
            for t in q.tracks.iter_mut().filter(|t| t.id == track_id) {
                if t.liked != liked {
                    t.liked = liked;
                    changed = true;
                }
            }
        }
        changed
    }
}

fn slice_subqueue(q: &SubQueue, max_len: usize) -> (Vec<Track>, Option<usize>) {
    if q.tracks.is_empty() || max_len == 0 {
        return (Vec::new(), None);
    }
    if q.tracks.len() <= max_len {
        let cur = q.cursor.map(|c| c.min(q.tracks.len() - 1));
        return (q.tracks.clone(), cur);
    }
    let cur = q.cursor.unwrap_or(0).min(q.tracks.len() - 1);
    let half = max_len / 2;
    let mut start = cur.saturating_sub(half);
    if start + max_len > q.tracks.len() {
        start = q.tracks.len().saturating_sub(max_len);
    }
    let end = (start + max_len).min(q.tracks.len());
    (q.tracks[start..end].to_vec(), Some(cur.saturating_sub(start)))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(id: u64, title: &str) -> Track {
        Track {
            id,
            title: title.into(),
            artist: "HOYO-MiX".into(),
            artist_id: 0,
            artists: vec![],
            album: "Fontaine".into(),
            album_id: 0,
            cover_url: String::new(),
            duration_ms: 180_000,
            quality_label: "Hi-Res".into(),
            playable_qualities: vec!["hires".into(), "lossless".into(), "exhigh".into(), "standard".into()],
            max_playable_quality: Some("hires".into()),
            liked: false,
            fee: 0,
        }
    }

    fn sample_tracks() -> Vec<Track> {
        vec![track(1, "A"), track(2, "B"), track(3, "C")]
    }

    #[test]
    fn set_track_liked_updates_both_queues_and_reports_changes() {
        let mut q = PlayQueue::new();
        q.set_normal(sample_tracks(), Some(0));
        q.set_heart(vec![track(2, "B"), track(3, "C")], Some(0));

        assert!(q.set_track_liked(2, true));
        assert!(q.normal.tracks[1].liked);
        assert!(q.heart.tracks[0].liked);
        assert!(!q.normal.tracks[0].liked);
        // Same value again is a no-op so callers can skip re-emitting snapshots.
        assert!(!q.set_track_liked(2, true));
        assert!(q.set_track_liked(2, false));
        assert!(!q.heart.tracks[0].liked);
        assert!(!q.set_track_liked(99, true));
    }

    #[test]
    fn normal_and_heart_queues_are_isolated() {
        let mut q = PlayQueue::new();
        q.set_normal(sample_tracks(), Some(1));
        assert_eq!(q.current_id(), Some(2));

        // Setting heart queue must not disturb the normal queue.
        q.set_heart(vec![track(10, "H1"), track(20, "H2")], Some(20));
        assert_eq!(q.active_kind(), QueueKind::Heart);
        assert_eq!(q.current_id(), Some(20));
        assert_eq!(q.normal_len(), 3);
        assert_eq!(q.heart_len(), 2);
        // normal cursor stayed at index 1
        q.set_active(QueueKind::Normal);
        assert_eq!(q.current_id(), Some(2));
        q.set_active(QueueKind::Heart);
        assert_eq!(q.current_id(), Some(20));
    }

    #[test]
    fn append_tracks_deduplicates_and_preserves_cursor_and_shuffle() {
        let mut q = PlayQueue::new();
        q.set_normal(sample_tracks(), Some(1));
        assert_eq!(q.append_tracks(vec![track(2, "Dup"), track(4, "D")]), 1);
        assert_eq!(q.normal_len(), 4);
        assert_eq!(q.current_id(), Some(2));

        q.set_mode(PlayMode::Shuffle);
        assert_eq!(q.append_tracks(vec![track(5, "E"), track(1, "Dup")]), 1);
        assert_eq!(q.active_tracks().len(), 5);
        assert_eq!(q.current_id(), Some(2));
        assert!(!q.is_at_tail());

        // Advance to final track in Sequential mode -> is_at_tail() becomes true
        q.set_mode(PlayMode::Sequential);
        q.set_normal(sample_tracks(), Some(2));
        assert!(q.is_at_tail());
        // Single repeat mode never reports tail
        q.set_mode(PlayMode::Single);
        assert!(!q.is_at_tail());
    }

    #[test]
    fn sequential_advances_and_prev_wrap() {
        let mut q = PlayQueue::new();
        q.set_normal(sample_tracks(), Some(0));
        assert_eq!(q.peek_next().unwrap().id, 2);
        assert_eq!(q.advance().unwrap().id, 2);
        assert_eq!(q.advance().unwrap().id, 3);
        assert_eq!(q.advance().unwrap().id, 1);
        assert_eq!(q.go_prev().unwrap().id, 3);
    }

    #[test]
    fn single_mode_repeats_current_track() {
        let mut q = PlayQueue::new();
        q.set_normal(sample_tracks(), Some(1));
        q.set_mode(PlayMode::Single);
        assert_eq!(q.peek_next().unwrap().id, 2);
        assert_eq!(q.advance().unwrap().id, 2);
        assert_eq!(q.advance().unwrap().id, 2);
    }

    #[test]
    fn shuffle_never_returns_same_track_when_multiple_exist() {
        let mut q = PlayQueue::new();
        q.set_normal(sample_tracks(), Some(0));
        q.set_mode(PlayMode::Shuffle);
        for _ in 0..10 {
            let cur = q.current_id().unwrap();
            let next = q.advance().unwrap().id;
            assert_ne!(cur, next);
        }
    }

    #[test]
    fn shuffle_builds_permuted_active_tracks_and_follows_order_forward_and_back() {
        let mut q = PlayQueue::new();
        let list: Vec<Track> = (1..=8).map(|i| track(i, &format!("Song {i}"))).collect();
        q.set_normal(list.clone(), Some(2)); // current is track 3
        assert_eq!(q.current_id(), Some(3));

        q.set_mode(PlayMode::Shuffle);
        let shuffled: Vec<u64> = q.active_tracks().iter().map(|t| t.id).collect();
        assert_eq!(shuffled.len(), 8);
        assert_eq!(shuffled[0], 3, "current track stays first in shuffled order");
        assert_ne!(
            shuffled,
            vec![3, 4, 5, 6, 7, 8, 1, 2],
            "shuffled list must not equal sequential wrap order"
        );
        // Advancing visits every track in the exact shuffled order and matches peek_next
        for &expected_id in &shuffled[1..] {
            assert_eq!(q.peek_next().unwrap().id, expected_id);
            assert_eq!(q.advance().unwrap().id, expected_id);
        }
        // Going prev walks backward through the exact shuffled order
        assert_eq!(q.go_prev().unwrap().id, shuffled[shuffled.len() - 2]);

        // Selecting a track in shuffled queue jumps cursor without reshuffling
        assert!(q.select_track_in_active(shuffled[4]));
        assert_eq!(q.current_id(), Some(shuffled[4]));
        assert_eq!(
            q.active_tracks().iter().map(|t| t.id).collect::<Vec<_>>(),
            shuffled
        );

        // Switching back to sequential restores original order while keeping current track
        let current_before = q.current_id();
        q.set_mode(PlayMode::Sequential);
        assert_eq!(q.current_id(), current_before);
        assert_eq!(
            q.active_tracks().iter().map(|t| t.id).collect::<Vec<_>>(),
            vec![1, 2, 3, 4, 5, 6, 7, 8]
        );
    }

    #[test]
    fn heart_anchor_defaults_to_first_when_id_missing() {
        let mut q = PlayQueue::new();
        q.set_heart(vec![track(5, "X"), track(6, "Y")], Some(999));
        assert_eq!(q.current_id(), Some(5));
        q.set_heart(vec![], None);
        assert_eq!(q.current_id(), None);
        assert_eq!(q.advance(), None);
        assert_eq!(q.go_prev(), None);
    }

    fn ids(tracks: &[Track]) -> Vec<u64> {
        tracks.iter().map(|t| t.id).collect()
    }

    #[test]
    fn insert_next_sequential_places_tracks_right_after_current() {
        let mut q = PlayQueue::new();
        q.set_normal(sample_tracks(), Some(1)); // current: track 2
        assert_eq!(q.insert_next(vec![track(9, "N1"), track(8, "N2")]), 2);
        // Insertion order is preserved and both land immediately after the cursor.
        assert_eq!(ids(&q.active_tracks()), vec![1, 2, 9, 8, 3]);
        assert_eq!(q.current_id(), Some(2));
        assert_eq!(q.peek_next().map(|t| t.id), Some(9));
        assert_eq!(q.advance().map(|t| t.id), Some(9));
        assert_eq!(q.advance().map(|t| t.id), Some(8));
        assert_eq!(q.advance().map(|t| t.id), Some(3));
    }

    #[test]
    fn insert_next_single_mode_inserts_without_breaking_repeat() {
        let mut q = PlayQueue::new();
        q.set_normal(sample_tracks(), Some(0));
        q.set_mode(PlayMode::Single);
        assert_eq!(q.insert_next(vec![track(9, "N1")]), 1);
        assert_eq!(ids(&q.active_tracks()), vec![1, 9, 2, 3]);
        // Single mode keeps repeating the current track: the insert does not move the cursor.
        assert_eq!(q.current_id(), Some(1));
        assert_eq!(q.advance().map(|t| t.id), Some(1));
        assert_eq!(q.advance().map(|t| t.id), Some(1));
        // Leaving single mode restores the natural order, insert included.
        q.set_mode(PlayMode::Sequential);
        assert_eq!(q.advance().map(|t| t.id), Some(9));
    }

    #[test]
    fn insert_next_shuffle_remaps_permutation_after_current() {
        let mut q = PlayQueue::new();
        let list: Vec<Track> = (1..=5).map(|i| track(i, &format!("Song {i}"))).collect();
        q.set_normal(list, Some(2)); // current: track 3
        q.set_mode(PlayMode::Shuffle);
        let order_before = ids(&q.active_tracks());
        assert_eq!(order_before[0], 3);
        let expected_successor = order_before[1];
        assert_eq!(q.peek_next().map(|t| t.id), Some(expected_successor));

        assert_eq!(q.insert_next(vec![track(9, "N1")]), 1);
        let order_after = ids(&q.active_tracks());
        // New track becomes the immediate successor of the current one.
        assert_eq!(order_after, vec![3, 9, expected_successor, order_before[2], order_before[3], order_before[4]]);
        assert_eq!(q.current_id(), Some(3));
        // The permutation stays a valid permutation of the enlarged track list.
        let mut sorted = {
            let q_ref = q.active_queue();
            q_ref.shuffle_order.clone()
        };
        sorted.sort_unstable();
        assert_eq!(sorted, (0..6).collect::<Vec<usize>>());

        assert_eq!(q.peek_next().map(|t| t.id), Some(9));
        assert_eq!(q.advance().map(|t| t.id), Some(9));
        assert_eq!(q.advance().map(|t| t.id), Some(expected_successor));

        // Re-inserting an already queued track is a no-op.
        assert_eq!(q.insert_next(vec![track(3, "dup")]), 0);
    }

    #[test]
    fn insert_next_on_empty_queue_degrades_to_append_and_skips_duplicates() {
        let mut q = PlayQueue::new();
        assert_eq!(q.current_id(), None);
        assert_eq!(
            q.insert_next(vec![track(1, "A"), track(2, "B"), track(1, "A again")]),
            2
        );
        assert_eq!(ids(&q.active_tracks()), vec![1, 2]);
        assert_eq!(q.current_id(), Some(1));
        // Existing tracks (including the current one) are skipped.
        assert_eq!(q.insert_next(vec![track(1, "A"), track(3, "C")]), 1);
        assert_eq!(ids(&q.active_tracks()), vec![1, 3, 2]);
        // id 0 is treated as "unknown" and never queued.
        assert_eq!(q.insert_next(vec![track(0, "zero")]), 0);
    }

    #[test]
    fn remove_track_handles_current_previous_and_missing() {
        let mut q = PlayQueue::new();
        q.set_normal(
            vec![track(1, "A"), track(2, "B"), track(3, "C"), track(4, "D")],
            Some(2),
        );
        assert_eq!(q.current_id(), Some(3));

        // Removing a track behind the cursor keeps the current one.
        assert!(q.remove_track(4));
        assert_eq!(q.current_id(), Some(3));
        // Removing a track in front of the cursor shifts it left.
        assert!(q.remove_track(1));
        assert_eq!(ids(&q.active_tracks()), vec![2, 3]);
        assert_eq!(q.current_id(), Some(3));
        // Removing the current track moves to the track that took its place (clamped to tail).
        assert!(q.remove_track(3));
        assert_eq!(q.current_id(), Some(2));
        // Unknown IDs report false and change nothing.
        assert!(!q.remove_track(99));
        assert_eq!(ids(&q.active_tracks()), vec![2]);
        // Emptying the queue clears the cursor.
        assert!(q.remove_track(2));
        assert_eq!(q.current(), None);
        assert_eq!(q.advance(), None);
    }

    #[test]
    fn remove_track_in_shuffle_follows_play_order() {
        let mut q = PlayQueue::new();
        let list: Vec<Track> = (1..=5).map(|i| track(i, &format!("Song {i}"))).collect();
        q.set_normal(list, Some(0));
        q.set_mode(PlayMode::Shuffle);
        let order = ids(&q.active_tracks());
        let (a0, a1, a2, a3, a4) = (order[0], order[1], order[2], order[3], order[4]);
        assert_eq!(q.current_id(), Some(a0));

        // Dropping an upcoming track keeps the current one and the remaining play order.
        assert!(q.remove_track(a2));
        assert_eq!(q.current_id(), Some(a0));
        assert_eq!(ids(&q.active_tracks()), vec![a0, a1, a3, a4]);
        assert_eq!(q.advance().map(|t| t.id), Some(a1));
        assert_eq!(q.advance().map(|t| t.id), Some(a3));

        // Dropping the current track advances to its successor in play order.
        assert!(q.remove_track(a3));
        assert_eq!(q.current_id(), Some(a4));
        assert_eq!(q.active_tracks().len(), 3);
    }

    #[test]
    fn clear_resets_only_the_active_queue() {
        let mut q = PlayQueue::new();
        q.set_normal(sample_tracks(), Some(1));
        q.set_mode(PlayMode::Shuffle);
        q.set_heart(vec![track(70, "H1")], None);
        q.set_active(QueueKind::Normal);

        q.clear();
        assert_eq!(q.current(), None);
        assert_eq!(q.active_len(), 0);
        assert!(q.active_tracks().is_empty());
        assert!(q.active_track_ids().is_empty());
        assert_eq!(q.advance(), None);
        let normal = &q.normal;
        assert!(normal.shuffle_order.is_empty());
        assert_eq!(normal.shuffle_cursor, None);
        assert_eq!(normal.cursor, None);
        // The inactive sub-queue is untouched.
        assert_eq!(q.heart_len(), 1);
        // Re-appending after clear starts a fresh cursor.
        assert_eq!(q.append_tracks(vec![track(5, "E")]), 1);
        assert_eq!(q.current_id(), Some(5));
    }

    /// Assert the three-way invariant: `shuffle_order` is a permutation of `0..len`,
    /// `shuffle_cursor` indexes the entry that `cursor` points at, and both agree with
    /// `active_tracks()` (the user-visible play order).
    fn assert_shuffle_invariants(q: &PlayQueue, step: u64) {
        let sub = q.active_queue();
        if sub.tracks.is_empty() {
            assert_eq!(sub.cursor, None, "step {step}");
            return;
        }
        if sub.shuffle_order.is_empty() {
            // Permutation pending rebuild (only right after a clear); cursor must be legal.
            assert!(sub.cursor.unwrap() < sub.tracks.len(), "step {step}");
            return;
        }
        let mut perm = sub.shuffle_order.clone();
        perm.sort_unstable();
        assert_eq!(
            perm,
            (0..sub.tracks.len()).collect::<Vec<usize>>(),
            "step {step}: shuffle_order 不是 tracks 的排列"
        );
        let cur = sub.cursor.expect("cursor 必须存在");
        let sc = sub.shuffle_cursor.expect("shuffle_cursor 必须存在");
        assert!(sc < sub.shuffle_order.len(), "step {step}: shuffle_cursor 越界");
        assert_eq!(
            sub.shuffle_order[sc], cur,
            "step {step}: shuffle_cursor 与 cursor 失步"
        );
        assert_eq!(
            q.active_tracks()[sc].id,
            sub.tracks[cur].id,
            "step {step}: active_tracks 与 tracks 错位"
        );
    }

    #[test]
    fn shuffle_remap_survives_random_insert_remove_advance() {
        let mut q = PlayQueue::new();
        let seed_list: Vec<Track> = (1..=12).map(|i| track(i, &format!("S{i}"))).collect();
        q.set_normal(seed_list.clone(), Some(4));
        q.set_mode(PlayMode::Shuffle);
        let mut seed: u64 = 0x2545_F491_4F6C_DD1D;
        let mut roll = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };

        for step in 0..80u64 {
            assert_shuffle_invariants(&q, step);
            match roll() % 3 {
                0 => {
                    let id = 100 + step;
                    assert_eq!(q.insert_next(vec![track(id, &format!("N{id}"))]), 1);
                }
                1 => {
                    let ids: Vec<u64> = q.active_tracks().iter().map(|t| t.id).collect();
                    let victim = ids[(roll() as usize) % ids.len()];
                    assert!(q.remove_track(victim), "step {step}");
                }
                _ => {
                    q.advance();
                }
            }
            if q.active_len() == 0 {
                q.set_normal(seed_list.clone(), Some(0));
                q.set_mode(PlayMode::Shuffle);
            }
        }
        assert_shuffle_invariants(&q, 80);
    }

    #[test]
    fn stop_after_current_is_queue_state_surviving_advance() {
        let mut q = PlayQueue::new();
        assert!(!q.stop_after_current());
        q.set_normal(sample_tracks(), Some(0));
        q.set_stop_after_current(true);
        assert!(q.stop_after_current());
        // Advancing (natural or manual) must not clear the flag: the engine consumes it.
        q.advance();
        q.go_prev();
        q.set_mode(PlayMode::Shuffle);
        assert!(q.stop_after_current());
        q.set_stop_after_current(false);
        assert!(!q.stop_after_current());
    }
}
