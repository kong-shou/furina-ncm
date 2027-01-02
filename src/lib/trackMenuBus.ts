import type { MouseEvent as ReactMouseEvent } from "react";
import type { CloudTrack, PlaylistSummary, Track } from "./models";

export type TrackMenuSource =
  | "daily" | "playlist" | "liked" | "album" | "artist"
  | "search" | "history" | "cloud" | "queue" | "simi";

export interface TrackMenuContext {
  track: Track;
  source: TrackMenuSource;
  playlistId?: number;
  playlist?: PlaylistSummary | null;
  cloudTrack?: CloudTrack;
  onPlay?: () => void;
  onNotice?: (msg: string) => void;
}

export interface TrackOverlaySnapshot {
  menu: { open: boolean; x: number; y: number; context: TrackMenuContext | null };
  addToPlaylist: { open: boolean; tracks: Track[]; initialCreateMode: boolean; onDone?: (msg: string) => void };
  simiSongs: { open: boolean; seedTrack: Track | null };
  toast: { id: number; message: string; tone: "info" | "success" | "error" } | null;
}

let state: TrackOverlaySnapshot = {
  menu: { open: false, x: 0, y: 0, context: null },
  addToPlaylist: { open: false, tracks: [], initialCreateMode: false },
  simiSongs: { open: false, seedTrack: null },
  toast: null,
};

let toastSeq = 0;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
const emit = () => { for (const l of listeners) l(); };

export const subscribeTrackOverlays = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const getTrackOverlaySnapshot = () => state;
export const hasTrackOverlayOpen = () => state.menu.open || state.addToPlaylist.open || state.simiSongs.open;

export function openTrackMenuAt(x: number, y: number, context: TrackMenuContext): void {
  state = { ...state, menu: { open: true, x, y, context } };
  emit();
}
export function openTrackMenu(e: ReactMouseEvent<HTMLElement>, ctx: TrackMenuContext): void {
  e.preventDefault(); e.stopPropagation(); openTrackMenuAt(e.clientX, e.clientY, ctx);
}
export function openTrackMenuFromButton(e: ReactMouseEvent<HTMLElement>, ctx: TrackMenuContext): void {
  e.preventDefault(); e.stopPropagation();
  const r = e.currentTarget.getBoundingClientRect();
  openTrackMenuAt(r.right, r.bottom + 4, ctx);
}
export function closeTrackMenu(): void {
  if (!state.menu.open) return;
  state = { ...state, menu: { ...state.menu, open: false } };
  emit();
}
export function openAddToPlaylistDialog(tracks: Track[], opts?: { initialCreateMode?: boolean; onDone?: (m: string) => void }): void {
  state = {
    ...state,
    menu: { ...state.menu, open: false },
    addToPlaylist: { open: true, tracks, initialCreateMode: Boolean(opts?.initialCreateMode), onDone: opts?.onDone },
  };
  emit();
}
export function closeAddToPlaylistDialog(): void {
  if (!state.addToPlaylist.open) return;
  state = { ...state, addToPlaylist: { ...state.addToPlaylist, open: false } };
  emit();
}
export function openSimiSongsDialog(seedTrack: Track): void {
  state = { ...state, menu: { ...state.menu, open: false }, simiSongs: { open: true, seedTrack } };
  emit();
}
export function closeSimiSongsDialog(): void {
  if (!state.simiSongs.open) return;
  state = { ...state, simiSongs: { ...state.simiSongs, open: false } };
  emit();
}
export function showAppToast(message: string, tone: "info" | "success" | "error" = "info", ms = 3000): void {
  const clean = message.trim();
  if (!clean) return;
  if (toastTimer) { clearTimeout(toastTimer); toastTimer = null; }
  const id = ++toastSeq;
  state = { ...state, toast: { id, message: clean, tone } };
  emit();
  toastTimer = setTimeout(() => {
    toastTimer = null;
    if (state.toast?.id === id) { state = { ...state, toast: null }; emit(); }
  }, ms);
}