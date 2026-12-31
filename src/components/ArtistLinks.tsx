import type { MouseEvent } from "react";
import { isTauri } from "../lib/env";
import type { Artist, Track } from "../lib/models";
import { useLibraryStore } from "../stores/library";
import { useUiStore } from "../stores/ui";
import styles from "./ArtistLinks.module.css";

export interface ResolvedArtistItem {
  id: number;
  name: string;
}

export interface ArtistInput {
  artist?: string;
  artists?: Artist[];
  artist_id?: number;
  artist_ids?: number[];
}

/**
 * Resolve clickable artist list for a Track:
 * 1) Prefer structured `artists: { id, name }[]`
 * 2) Pair `artist_ids` with split display names when `artists` is absent
 * 3) Fall back cleanly to single `artist_id` + `artist`
 */
export function resolveArtistItems(input: ArtistInput | null | undefined): ResolvedArtistItem[] {
  if (!input) return [];

  if (Array.isArray(input.artists) && input.artists.length > 0) {
    const cleaned = input.artists
      .map((a) => ({
        id: Number.isFinite(a?.id) && a.id > 0 ? a.id : 0,
        name: String(a?.name ?? "").trim(),
      }))
      .filter((a) => a.name.length > 0);
    if (cleaned.length > 0) return cleaned;
  }

  const rawName = String(input.artist ?? "").trim();

  if (Array.isArray(input.artist_ids) && input.artist_ids.length > 0) {
    const validIds = input.artist_ids.map((id) => (Number.isFinite(id) && id > 0 ? id : 0));
    const slashParts = rawName
      .split(/\s*\/\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
    const parts =
      slashParts.length === validIds.length
        ? slashParts
        : rawName
            .split(/\s*(?:\/|、|,|&)\s*/)
            .map((s) => s.trim())
            .filter(Boolean);
    if (parts.length > 0) {
      return parts.map((name, idx) => ({
        id: validIds[idx] ?? 0,
        name,
      }));
    }
  }

  if (!rawName) return [];
  const singleId =
    typeof input.artist_id === "number" && Number.isFinite(input.artist_id) && input.artist_id > 0
      ? input.artist_id
      : 0;
  return [{ id: singleId, name: rawName }];
}

export interface ArtistLinksProps {
  track?: Pick<Track, "artist" | "artists" | "artist_id" | "artist_ids"> | null;
  artists?: Artist[];
  artist?: string;
  artistId?: number;
  artistIds?: number[];
  disabled?: boolean;
  className?: string;
  buttonClassName?: string;
  separator?: string;
  emptyText?: string;
  onBeforeNavigate?: () => void;
}

/**
 * Shared inline multi-artist renderer. Splits collaborative tracks into individually
 * clickable buttons joined by ` / `, stops click/dblclick propagation to prevent
 * triggering row selection or double-click playback, and falls back gracefully when
 * only a single artist string or `artist_id` is available.
 */
export function ArtistLinks({
  track,
  artists,
  artist,
  artistId,
  artistIds,
  disabled = false,
  className,
  buttonClassName,
  separator = " / ",
  emptyText = "未知歌手",
  onBeforeNavigate,
}: ArtistLinksProps) {
  const openArtist = useUiStore((s) => s.openArtist);
  const openSearch = useUiStore((s) => s.openSearch);
  const demoMode = useLibraryStore((s) => s.demoMode);

  const items = resolveArtistItems({
    artist: artist ?? track?.artist,
    artists: artists ?? track?.artists,
    artist_id: artistId ?? track?.artist_id,
    artist_ids: artistIds ?? track?.artist_ids,
  });

  if (items.length === 0) {
    return (
      <span className={`${styles.root}${className ? ` ${className}` : ""}`}>
        <span className={styles.plain}>{emptyText}</span>
      </span>
    );
  }

  if (disabled) {
    const label = items.map((i) => i.name).join(separator);
    return (
      <span className={`${styles.root}${className ? ` ${className}` : ""}`} title={label}>
        <span className={styles.plain}>{label}</span>
      </span>
    );
  }

  const handleClick = (event: MouseEvent<HTMLButtonElement>, item: ResolvedArtistItem) => {
    event.stopPropagation();
    onBeforeNavigate?.();
    if (item.id > 0) {
      openArtist(item.id, item.name);
    } else if (!isTauri() && demoMode) {
      openArtist(1001, item.name);
    } else {
      openSearch(item.name);
    }
  };

  const stopBubble = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
  };

  return (
    <span className={`${styles.root}${className ? ` ${className}` : ""}`}>
      {items.map((item, idx) => (
        <span key={`${item.id}-${item.name}-${idx}`} className={styles.item}>
          {idx > 0 ? (
            <span className={styles.sep} aria-hidden="true">
              {separator}
            </span>
          ) : null}
          <button
            type="button"
            className={`${styles.link}${buttonClassName ? ` ${buttonClassName}` : ""}`}
            title={`查看歌手：${item.name}`}
            onClick={(event) => handleClick(event, item)}
            onDoubleClick={stopBubble}
          >
            {item.name}
          </button>
        </span>
      ))}
    </span>
  );
}
