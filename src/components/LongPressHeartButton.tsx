import type { ReactNode } from "react";
import { useLongPress } from "../hooks/useLongPress";
import type { Track } from "../lib/models";
import { openAddToPlaylistModal } from "./AddToPlaylistModal";

export interface LongPressHeartButtonProps {
  /** 当前曲目（长按添加到歌单时使用） */
  track: Track | null;
  liked: boolean;
  /** 短按切换喜欢状态 */
  onToggle: (trackId: number) => void;
  className?: string;
  disabled?: boolean;
  title?: string;
  /** 默认渲染 ♥ / ♡；传入图标节点时使用自定义图标 */
  children?: ReactNode;
  /** 长按触发阈值，默认 450ms */
  thresholdMs?: number;
}

/**
 * 可复用长按红心按钮：
 * - 短按：与原红心逻辑完全一致，立即切换喜欢；
 * - 长按（默认 450ms）：弹出歌单选择弹窗，松手时吞掉本次 click 不切换红心；
 * - 行内操作按钮：自动阻止 click / dblclick / pointerdown 冒泡，避免误触发整行播放。
 */
export function LongPressHeartButton({
  track,
  liked,
  onToggle,
  className,
  disabled = false,
  title,
  children,
  thresholdMs = 450,
}: LongPressHeartButtonProps) {
  const handlers = useLongPress({
    thresholdMs,
    disabled: disabled || !track,
    stopPropagation: true,
    onLongPress: () => {
      if (track && track.id > 0) {
        openAddToPlaylistModal({ tracks: [track], mode: "heart" });
      }
    },
    onShortClick: () => {
      if (track && track.id > 0) onToggle(track.id);
    },
  });

  return (
    <button
      type="button"
      className={className}
      disabled={disabled || !track}
      data-liked={liked ? "true" : "false"}
      aria-label={liked ? "取消喜欢" : "喜欢"}
      aria-pressed={liked}
      title={
        title ?? (liked ? "取消喜欢（长按可添加到歌单）" : "喜欢（长按可添加到歌单）")
      }
      {...handlers}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {children ?? (liked ? "♥" : "♡")}
    </button>
  );
}
