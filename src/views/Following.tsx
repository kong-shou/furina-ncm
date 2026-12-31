import { useEffect, useMemo } from "react";
import { isTauri } from "../lib/env";
import type { ArtistSummary } from "../lib/models";
import { useFollowStore } from "../stores/follow";
import { useLibraryStore } from "../stores/library";
import { useUiStore } from "../stores/ui";
import styles from "./Following.module.css";

function seedOf(artist: ArtistSummary) {
  return {
    id: artist.id,
    name: artist.name,
    avatar_url: artist.avatar_url,
    alias: artist.alias,
    album_size: artist.album_size,
  };
}

export function Following() {
  const demoMode = useLibraryStore((s) => s.demoMode);
  const authStatus = useLibraryStore((s) => s.authStatus);
  const openLoginModal = useLibraryStore((s) => s.openLoginModal);
  const artists = useFollowStore((s) => s.artists);
  const users = useFollowStore((s) => s.users);
  const hydrated = useFollowStore((s) => s.hydrated);
  const error = useFollowStore((s) => s.error);
  const hydrate = useFollowStore((s) => s.hydrate);
  const setFollowed = useFollowStore((s) => s.setFollowed);
  const openArtist = useUiStore((s) => s.openArtist);

  useEffect(() => {
    if (!hydrated || (isTauri() && authStatus === "logged_in")) void hydrate();
  }, [hydrated, authStatus, hydrate]);

  const followedArtists = useMemo(() => artists.filter((a) => a.followed), [artists]);
  const discoverArtists = useMemo(() => artists.filter((a) => !a.followed), [artists]);

  const toggle = (artist: ArtistSummary) => {
    void setFollowed(seedOf(artist), !artist.followed);
  };

  return (
    <div className={styles.wrap}>
      <section className={styles.hero}>
        <div className={styles.heroBody}>
          <div className={styles.eyebrow}>FOLLOWING · 关注与收藏</div>
          <h1 className={styles.title}>关注与收藏歌手</h1>
          <p className={styles.desc}>
            收藏的歌手会出现在这里，点击头像或「主页」即可进入歌手主页查看热门单曲与专辑；取消或重新关注即时生效。
          </p>
          <div className={styles.badges}>
            <span className={styles.badgeAccent}>已收藏歌手 {followedArtists.length}</span>
            <span className={styles.badgeSoft}>关注用户 {users.length}</span>
            <span className={styles.badgeSoft}>
              {!isTauri() && demoMode
                ? "演示曲库 · 无需登录"
                : authStatus === "logged_in"
                  ? "网易云同步 · /artist/sublist"
                  : "扫码登录后同步"}
            </span>
          </div>
        </div>
        <div className={styles.heroActions}>
          <button
            type="button"
            className={styles.ghostBtn}
            onClick={() => void hydrate()}
            title="重新拉取关注列表"
          >
            刷新关注
          </button>
          {followedArtists[0] ? (
            <button
              type="button"
              className={styles.primaryBtn}
              onClick={() => openArtist(followedArtists[0]!.id, followedArtists[0]!.name)}
            >
              <span aria-hidden="true">▶</span>
              进入 {followedArtists[0]!.name}
            </button>
          ) : null}
        </div>
      </section>

      {error ? <div className={styles.errorBar}>{error}</div> : null}

      <div className={styles.columns}>
        <section className={styles.card}>
          <div className={styles.cardHead}>
            <div className={styles.cardTitle}>
              <span>收藏的歌手</span>
              <span className={styles.countBadge}>{followedArtists.length}</span>
            </div>
            <span className={styles.cardNote}>点击「主页」查看歌手详情</span>
          </div>
          <div className={styles.scroll}>
            {followedArtists.length === 0 ? (
              <div className={styles.empty}>
                {isTauri() && authStatus !== "logged_in" ? (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
                    <span>请先扫码登录网易云音乐，查看你收藏的歌手与关注列表。</span>
                    <button type="button" className={styles.primaryBtn} onClick={openLoginModal}>
                      扫码登录网易云音乐
                    </button>
                  </div>
                ) : (
                  "还没有收藏的歌手，可在搜索页或歌手主页点击关注添加。"
                )}
              </div>
            ) : (
              <div className={styles.artistList}>
                {followedArtists.map((artist) => (
                  <div key={artist.id} className={styles.artistRow}>
                    <button
                      type="button"
                      className={styles.avatarBtn}
                      onClick={() => openArtist(artist.id, artist.name)}
                      aria-label={`进入 ${artist.name} 主页`}
                    >
                      <img className={styles.avatar} src={artist.avatar_url} alt="" />
                    </button>
                    <div className={styles.artistMeta}>
                      <button
                        type="button"
                        className={styles.artistName}
                        onClick={() => openArtist(artist.id, artist.name)}
                        title={`查看 ${artist.name} 主页`}
                      >
                        {artist.name}
                      </button>
                      <span className={styles.artistAlias} title={artist.alias}>
                        {artist.alias || "暂无别名"}
                      </span>
                      <span className={styles.artistSub}>
                        {artist.album_size} 张专辑 · 已收藏
                      </span>
                    </div>
                    <div className={styles.rowActions}>
                      <button
                        type="button"
                        className={styles.rowPrimary}
                        onClick={() => openArtist(artist.id, artist.name)}
                      >
                        主页
                      </button>
                      <button
                        type="button"
                        className={styles.rowGhost}
                        onClick={() => toggle(artist)}
                        aria-label={`取消关注 ${artist.name}`}
                      >
                        取消关注
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </section>

        <div className={styles.sideCol}>
          <section className={styles.card}>
            <div className={styles.cardHead}>
              <div className={styles.cardTitle}>
                <span>发现更多歌手</span>
                <span className={styles.countBadge}>{discoverArtists.length}</span>
              </div>
              <span className={styles.cardNote}>一键关注</span>
            </div>
            <div className={styles.scrollSmall}>
              {discoverArtists.length === 0 ? (
                <div className={styles.emptySmall}>
                  {demoMode ? "演示歌手已全部收藏，可在左侧取消后再关注。" : "暂无更多推荐歌手。"}
                </div>
              ) : (
                <div className={styles.discoverList}>
                  {discoverArtists.map((artist) => (
                    <div key={artist.id} className={styles.discoverRow}>
                      <button
                        type="button"
                        className={styles.avatarBtn}
                        onClick={() => openArtist(artist.id, artist.name)}
                        aria-label={`进入 ${artist.name} 主页`}
                      >
                        <img className={styles.avatarSmall} src={artist.avatar_url} alt="" />
                      </button>
                      <div className={styles.artistMeta}>
                        <button
                          type="button"
                          className={styles.artistName}
                          onClick={() => openArtist(artist.id, artist.name)}
                        >
                          {artist.name}
                        </button>
                        <span className={styles.artistAlias}>{artist.alias || "暂无别名"}</span>
                      </div>
                      <button
                        type="button"
                        className={styles.followBtn}
                        onClick={() => toggle(artist)}
                        aria-label={`关注 ${artist.name}`}
                      >
                        + 关注
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className={styles.card}>
            <div className={styles.cardHead}>
              <div className={styles.cardTitle}>
                <span>关注用户</span>
                <span className={styles.countBadge}>{users.length}</span>
              </div>
              <span className={styles.cardNote}>/user/follows</span>
            </div>
            <div className={styles.scrollSmall}>
              <div className={styles.userList}>
                {users.map((user) => (
                  <div key={user.user_id} className={styles.userRow}>
                    <img className={styles.userAvatar} src={user.avatar_url} alt="" />
                    <div className={styles.userMeta}>
                      <span className={styles.userName} title={user.nickname}>
                        {user.nickname}
                      </span>
                      <span className={styles.userSign} title={user.signature}>
                        {user.signature}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}