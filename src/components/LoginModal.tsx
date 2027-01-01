import { useEffect, useRef, type TransitionEventHandler } from "react";
import { createPortal } from "react-dom";
import { useInert, useLazyEntrance, type PresenceState } from "../hooks/useAnimatedPresence";
import { useLibraryStore } from "../stores/library";
import styles from "./LoginModal.module.css";

function IconClose() {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        d="M6 6l12 12M18 6 6 18"
      />
    </svg>
  );
}

function IconRefresh() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <path
        fill="none"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M20 11a8 8 0 1 0-2.3 6.3M20 5v6h-6"
      />
    </svg>
  );
}

function statusTone(code: number | undefined): "waiting" | "scanned" | "expired" | "error" {
  if (code === 802) return "scanned";
  if (code === 800 || code === -1) return "expired";
  if (code === 803) return "scanned";
  return "waiting";
}

export function LoginModal({
  presenceState = "open",
  onTransitionEnd,
}: {
  presenceState?: PresenceState;
  onTransitionEnd?: TransitionEventHandler<HTMLDivElement>;
}) {
  const effectiveState = useLazyEntrance(presenceState);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useInert(overlayRef, effectiveState === "closing");
  const loginOpen = useLibraryStore((s) => s.loginOpen);
  const closeLoginModal = useLibraryStore((s) => s.closeLoginModal);
  const qr = useLibraryStore((s) => s.qr);
  const qrStatus = useLibraryStore((s) => s.qrStatus);
  const qrLoading = useLibraryStore((s) => s.qrLoading);
  const createQr = useLibraryStore((s) => s.createQr);
  const pollQr = useLibraryStore((s) => s.pollQr);
  const authStatus = useLibraryStore((s) => s.authStatus);
  const profile = useLibraryStore((s) => s.profile);
  const logout = useLibraryStore((s) => s.logout);

  useEffect(() => {
    if (!loginOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        closeLoginModal();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [loginOpen, closeLoginModal]);

  useEffect(() => {
    if (!loginOpen || authStatus === "logged_in") return;
    const timer = window.setInterval(() => {
      void pollQr();
    }, 2200);
    return () => window.clearInterval(timer);
  }, [loginOpen, authStatus, pollQr]);

  if (!loginOpen && effectiveState !== "closing") return null;

  const loggedIn = authStatus === "logged_in" && profile !== null;
  const tone = statusTone(qrStatus?.code);
  const statusText = qrStatus?.status ?? (qrLoading ? "生成二维码中" : "等待扫码");

  const content = (
    <div
      ref={overlayRef}
      className={styles.overlay}
      data-state={effectiveState}
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && effectiveState !== "closing") closeLoginModal();
      }}
    >
      <div
        className={styles.panel}
        data-state={effectiveState}
        role="dialog"
        aria-modal="true"
        aria-label="扫码登录网易云音乐"
        onTransitionEnd={onTransitionEnd}
      >
        <header className={styles.head}>
          <div className={styles.headMain}>
            <span className={styles.headGlyph} aria-hidden="true">
              <svg viewBox="0 0 24 24" width="18" height="18">
                <path
                  fill="currentColor"
                  d="M12 3.2c3.6 4.2 6.2 7.3 6.2 10.4a6.2 6.2 0 1 1-12.4 0c0-3.1 2.6-6.2 6.2-10.4Zm0 4.6c-1.8 2.2-3.1 4-3.1 5.7a3.1 3.1 0 0 0 6.2 0c0-1.7-1.3-3.5-3.1-5.7Z"
                />
              </svg>
            </span>
            <div className={styles.headText}>
              <h2 className={styles.title}>
                {loggedIn ? "已登录网易云音乐" : "扫码登录网易云音乐"}
              </h2>
              <p className={styles.subtitle}>
                {loggedIn
                  ? "歌单、红心与每日推荐已与本机内核同步"
                  : "同步歌单、红心与每日推荐，登录态本机加密保存"}
              </p>
            </div>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            aria-label="关闭登录浮层"
            title="关闭"
            onClick={closeLoginModal}
          >
            <IconClose />
          </button>
        </header>

        {loggedIn ? (
          <div className={styles.profileBody}>
            <div className={styles.avatarFrame}>
              {profile.avatar_url ? (
                <img className={styles.avatar} src={profile.avatar_url} alt="" />
              ) : (
                <span className={styles.avatarFallback}>{profile.nickname.slice(0, 1)}</span>
              )}
            </div>
            <div className={styles.nickname}>{profile.nickname}</div>
            <div className={styles.vipLine}>
              {profile.vip_type > 0 ? "黑胶 VIP 会员" : "网易云音乐用户"} · UID {profile.user_id}
            </div>
            {profile.signature ? <p className={styles.signature}>{profile.signature}</p> : null}
            <div className={styles.footerBtns}>
              <button
                type="button"
                className={styles.ghostBtn}
                onClick={() => void logout()}
              >
                退出登录并回到演示曲库
              </button>
              <button type="button" className={styles.primaryBtn} onClick={closeLoginModal}>
                关闭
              </button>
            </div>
          </div>
        ) : (
          <div className={styles.qrBody}>
            <div className={styles.qrFrame}>
              {qr?.dataUrl ? (
                <img className={styles.qrImage} src={qr.dataUrl} alt="网易云音乐登录二维码" />
              ) : qrLoading ? (
                <div className={styles.qrSkeleton}>
                  <span className={styles.spinner} aria-hidden="true" />
                  <span>正在生成二维码…</span>
                </div>
              ) : (
                <div className={styles.qrSkeleton}>
                  <span>{qrStatus?.code === 800 ? "二维码已过期" : "二维码暂不可用"}</span>
                  <span>请点击下方刷新二维码</span>
                </div>
              )}
            </div>

            <div className={styles.statusRow} data-tone={tone}>
              <span className={styles.statusDot} aria-hidden="true" />
              <span className={styles.statusText}>{statusText}</span>
            </div>
            <p className={styles.statusMsg}>
              {qrStatus?.message ?? "请使用网易云音乐 App 扫描上方二维码登录。"}
            </p>

            <div className={styles.tips}>
              <span>打开网易云音乐 App</span>
              <span className={styles.tipSep}>·</span>
              <span>扫一扫</span>
              <span className={styles.tipSep}>·</span>
              <span>确认登录</span>
            </div>

            <div className={styles.footerBtns}>
              <button
                type="button"
                className={styles.ghostBtn}
                disabled={qrLoading}
                onClick={() => void createQr()}
              >
                <IconRefresh />
                {qrLoading ? "生成中…" : "刷新二维码"}
              </button>
              <button type="button" className={styles.primaryBtn} onClick={closeLoginModal}>
                先逛逛演示曲库
              </button>
            </div>
          </div>
        )}

        <footer className={styles.footNote}>
          <span className={styles.footDot} />
          <span>仅本机加密存储会话 · 所有接口请求由 Rust 常驻内核限流串行发送</span>
        </footer>
      </div>
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}