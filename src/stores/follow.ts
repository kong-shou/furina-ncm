import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { DEMO_ARTISTS, DEMO_FOLLOWED_USER_SEED, demoArtistSummary } from "../lib/demoM2";
import { isTauri } from "../lib/env";
import type { ArtistSummary, FollowedUser } from "../lib/models";
import { useLibraryStore } from "./library";

export interface FollowSeed {
  id: number;
  name: string;
  avatar_url?: string;
  alias?: string;
  album_size?: number;
}

interface FollowState {
  artists: ArtistSummary[];
  users: FollowedUser[];
  hydrated: boolean;
  error: string | null;
  hydrate: () => Promise<void>;
  reset: () => void;
  isFollowed: (artistId: number) => boolean;
  setFollowed: (artist: FollowSeed, follow: boolean) => Promise<void>;
}

const DESKTOP = isTauri();

function demoArtists(): ArtistSummary[] {
  return DEMO_ARTISTS.map((a) => ({ ...a }));
}

function demoUsers(): FollowedUser[] {
  return DEMO_FOLLOWED_USER_SEED.map((u) => ({ ...u }));
}

export const useFollowStore = create<FollowState>((set, get) => ({
  artists: DESKTOP ? [] : demoArtists(),
  users: DESKTOP ? [] : demoUsers(),
  hydrated: false,
  error: null,

  reset: () => {
    set({ artists: [], users: [], hydrated: false, error: null });
  },

  hydrate: async () => {
    if (!isTauri()) {
      const cur = get();
      set({
        artists: cur.artists.length > 0 ? cur.artists : demoArtists(),
        users: cur.users.length > 0 ? cur.users : demoUsers(),
        hydrated: true,
        error: null,
      });
      return;
    }
    if (useLibraryStore.getState().authStatus !== "logged_in") {
      set({ artists: [], users: [], hydrated: true, error: null });
      return;
    }
    try {
      const [artists, users] = await Promise.all([
        invoke<ArtistSummary[]>("artist_sublist"),
        invoke<FollowedUser[]>("user_follows").catch(() => [] as FollowedUser[]),
      ]);
      set({
        artists: artists.map((a) => ({ ...a, followed: true })),
        users,
        hydrated: true,
        error: null,
      });
    } catch (err) {
      set({
        hydrated: true,
        error: typeof err === "string" ? err : "同步关注列表失败",
      });
    }
  },

  isFollowed: (artistId) => {
    const found = get().artists.find((a) => a.id === artistId);
    return Boolean(found?.followed);
  },

  setFollowed: async (artist, follow) => {
    if (isTauri()) {
      if (useLibraryStore.getState().authStatus !== "logged_in") {
        set({ error: "请先扫码登录网易云音乐后再关注歌手" });
        useLibraryStore.getState().openLoginModal();
        return;
      }
      try {
        await invoke("toggle_follow", { artistId: artist.id, follow });
        await get().hydrate();
      } catch (err) {
        set({ error: typeof err === "string" ? err : "关注操作失败" });
      }
      return;
    }
    set((s) => {
      const exists = s.artists.some((a) => a.id === artist.id);
      if (exists) {
        return {
          artists: s.artists.map((a) => (a.id === artist.id ? { ...a, followed: follow } : a)),
        };
      }
      const seed = demoArtistSummary(artist.id) ?? {
        id: artist.id,
        name: artist.name,
        avatar_url: artist.avatar_url ?? "/assets/default_cover.webp",
        alias: artist.alias ?? "",
        album_size: artist.album_size ?? 0,
        followed: follow,
      };
      return { artists: [...s.artists, { ...seed, followed: follow }] };
    });
  },
}));
