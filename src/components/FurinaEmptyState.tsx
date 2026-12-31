import type { ReactNode } from "react";
import { FLAT_ASSETS } from "../lib/furinaFlat";
import { useUiStore } from "../stores/ui";
import styles from "./FurinaEmptyState.module.css";

interface FurinaEmptyStateProps {
  title?: string;
  description: string;
  action?: ReactNode;
  compact?: boolean;
}

/**
 * 扁平二次元主题下的空状态 Q 版芙芙贴纸（chibi_empty.webp）；
 * 在实时光学水波主题下自然退化为简洁通透文字提示。
 */
export function FurinaEmptyState({
  title,
  description,
  action,
  compact = false,
}: FurinaEmptyStateProps) {
  const isFlat = useUiStore((s) => s.visualStyle === "flat");
  return (
    <div className={styles.wrap} data-compact={compact ? "true" : "false"}>
      {isFlat ? (
        <img
          className={styles.sticker}
          src={FLAT_ASSETS.chibiEmpty}
          alt="Q版芙宁娜空态贴纸"
          draggable={false}
        />
      ) : null}
      {title ? <div className={styles.title}>{title}</div> : null}
      <p className={styles.desc}>{description}</p>
      {action ? <div className={styles.action}>{action}</div> : null}
    </div>
  );
}
