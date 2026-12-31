import type { MouseEvent } from "react";
import { setWindowFullscreen } from "../lib/immersive";
import type { Track } from "../lib/models";
import { useUiStore } from "../stores/ui";
import styles from "./AlbumLink.module.css";

export interface AlbumLinkProps {
  track?: Pick<Track, "album" | "album_id"> | null;
  albumId?: number;
  album?: string;
  disabled?: boolean;
  className?: string;
  buttonClassName?: string;
  emptyText?: string;
  onBeforeNavigate?: () => void;
}

/**
 * Shared inline album link. Stops click / dblclick propagation so clicking an
 * album name inside a track row never triggers row selection or double-click
 * playback. Automatically exits fullscreen & collapses immersive playing page
 * before opening the Album detail view.
 */
export function AlbumLink({
  track,
  albumId,
  album,
  disabled = false,
  className,
  buttonClassName,
  emptyText = "",
  onBeforeNavigate,
}: AlbumLinkProps) {
  const openAlbum = useUiStore((s) => s.openAlbum);

  const rawName = String(album ?? track?.album ?? "").trim();
  const rawId = albumId ?? track?.album_id ?? 0;
  const resolvedId = Number.isFinite(rawId) && rawId > 0 ? rawId : 0;

  if (!rawName && resolvedId <= 0) {
    if (!emptyText) return null;
    return (
      <span className={`${styles.root}${className ? ` ${className}` : ""}`}>
        <span className={styles.plain}>{emptyText}</span>
      </span>
    );
  }

  const label = rawName || `专辑 #${resolvedId}`;

  if (disabled) {
    return (
      <span className={`${styles.root}${className ? ` ${className}` : ""}`} title={label}>
        <span className={styles.plain}>{label}</span>
      </span>
    );
  }

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    onBeforeNavigate?.();
    const ui = useUiStore.getState();
    if (ui.immersiveOpen) {
      if (ui.isFullscreen) {
        void setWindowFullscreen(false).then(ui.setFullscreen);
      }
      ui.beginCollapseImmersive();
    }
    openAlbum(resolvedId, rawName || label);
  };

  const stopBubble = (event: MouseEvent<HTMLElement>) => {
    event.stopPropagation();
  };

  return (
    <span className={`${styles.root}${className ? ` ${className}` : ""}`}>
      <button
        type="button"
        className={`${styles.link}${buttonClassName ? ` ${buttonClassName}` : ""}`}
        title={`查看专辑：${label}`}
        onClick={handleClick}
        onDoubleClick={stopBubble}
      >
        {label}
      </button>
    </span>
  );
}
