import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { AlbumLink } from "../components/AlbumLink";
import { AnchoredPopoverPortal } from "../components/AnchoredPopoverPortal";
import { ArtistLinks } from "../components/ArtistLinks";
import { LongPressHeartButton } from "../components/LongPressHeartButton";
import { openTrackMenuFromEvent } from "../components/TrackMenu";
import { useAnimatedPresence } from "../hooks/useAnimatedPresence";
import { useSlidingIndicator } from "../hooks/useSlidingIndicator";
import { MOTION_DURATIONS } from "../lib/motion";
import {
  COVER_GARDEN,
} from "../lib/demo";
import {
  DEMO_ALBUMS,
  DEMO_ARTISTS,
  DEMO_SEARCH_HOT,
  demoCounts,
  demoSearch,
  demoSuggest,
} from "../lib/demoM2";
import { isTauri } from "../lib/env";
import {
  QUALITY_LABEL,
  formatDuration,
  isLosslessGrade,
  type AlbumSummary,
  type ArtistSummary,
  type PlaylistSummary,
  type SearchKind,
  type SearchResult,
  type SuggestItem,
} from "../lib/models";
import {
  buildDownloadStatusMap,
  filterDownloadableTracks,
  getTrackDownloadStatus,
} from "../lib/trackActions";
import { useDownloadsStore } from "../stores/downloads";
import { useFollowStore } from "../stores/follow";
import { useLibraryStore } from "../stores/library";
import { usePlayerStore } from "../stores/player";
import { useUiStore } from "../stores/ui";
import styles from "./Search.module.css";

const PAGE_SIZE = 12;
const TABS: { kind: SearchKind; label: string; unit: string }[] = [
  { kind: "song", label: "单曲", unit: "首" },
  { kind: "artist", label: "歌手", unit: "位" },
  { kind: "album", label: "专辑", unit: "张" },
  { kind: "playlist", label: "歌单", unit: "个" },
];

type Counts = { song: number; artist: number; album: number; playlist: number };

const SUGGEST_KIND_LABEL: Record<string, string> = {
  keyword: "热词",
  artist: "歌手",
  song: "单曲",
};

function SuggestIcon({ kind }: { kind: string }) {
  if (kind === "artist") {
    return (
      <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
        <circle cx="12" cy="8.2" r="3.6" fill="none" stroke="currentColor" strokeWidth="1.7" />
        <path d="M5.2 19.2c.8-3.3 3.4-5 6.8-5s6 1.7 6.8 5" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
      </svg>
    );
  }
  if (kind === "song") {
    return (
      <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
        <path d="M9.5 16.8V6.2l8-1.6v10.4" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="7" cy="17" r="2.6" fill="none" stroke="currentColor" strokeWidth="1.7" />
        <circle cx="15" cy="15.2" r="2.6" fill="none" stroke="currentColor" strokeWidth="1.7" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
      <circle cx="11" cy="11" r="6" fill="none" stroke="currentColor" strokeWidth="1.7" />
      <path d="m15.4 15.4 4.2 4.2" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
    </svg>
  );
}

export function Search() {
  const demoMode = useLibraryStore((s) => s.demoMode);
  const searchSeed = useUiStore((s) => s.searchSeed);
  const [query, setQuery] = useState(searchSeed);
  const [activeKind, setActiveKind] = useState<SearchKind>("song");
  const [hotKeywords, setHotKeywords] = useState<string[]>(isTauri() ? [] : DEMO_SEARCH_HOT);
  const [suggestions, setSuggestions] = useState<SuggestItem[]>([]);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [counts, setCounts] = useState<Partial<Counts>>({});
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedSongId, setSelectedSongId] = useState<number | null>(null);
  const downloadTasks = useDownloadsStore((s) => s.tasks);
  const setPlaylistView = useUiStore((s) => s.setPlaylistView);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const inputBoxRef = useRef<HTMLDivElement | null>(null);
  const suggestPopoverRef = useRef<HTMLDivElement | null>(null);
  const blurTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchSeqRef = useRef(0);
  // Explicit submits fire immediately; tag them so the 300ms debounce effect
  // does not issue a duplicate identical request right afterwards.
  const submittedRef = useRef<{ key: string; at: number } | null>(null);

  const playQueue = usePlayerStore((s) => s.playQueue);
  const currentTrackId = usePlayerStore((s) => s.currentTrack.id);
  const toggleLike = useLibraryStore((s) => s.toggleLike);
  const likedIds = useLibraryStore((s) => s.likedIds);
  const loadPlaylist = useLibraryStore((s) => s.loadPlaylist);
  const openArtist = useUiStore((s) => s.openArtist);
  const openAlbum = useUiStore((s) => s.openAlbum);
  const navigate = useUiStore((s) => s.navigate);
  const enqueue = useDownloadsStore((s) => s.enqueue);
  const followedIds = useFollowStore((s) => s.artists.filter((a) => a.followed).map((a) => a.id).join(","));
  const setFollowed = useFollowStore((s) => s.setFollowed);

  const followedSet = useMemo(
    () => new Set(followedIds.split(",").filter(Boolean).map(Number)),
    [followedIds]
  );

  // Global search-seed (hot keyword click / URL param).
  useEffect(() => {
    if (searchSeed) setQuery(searchSeed);
  }, [searchSeed]);

  // Fetch real NetEase trending search keywords on desktop mount.
  useEffect(() => {
    if (!isTauri()) {
      setHotKeywords(DEMO_SEARCH_HOT);
      return;
    }
    let cancelled = false;
    void invoke<string[]>("search_hot")
      .then((words) => {
        if (!cancelled && Array.isArray(words)) setHotKeywords(words);
      })
      .catch(() => {
        if (!cancelled) setHotKeywords([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const runSearch = useCallback(
    async (rawKeyword: string, kind: SearchKind, offset: number, append: boolean) => {
      const keyword = rawKeyword.trim();
      if (!keyword) {
        setResult(null);
        setCounts({});
        setError(null);
        return;
      }
      const seq = ++searchSeqRef.current;
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      try {
        if (isTauri()) {
          const res = await invoke<SearchResult>("search_cloud", {
            keywords: keyword,
            kind,
            limit: PAGE_SIZE,
            offset,
          });
          if (seq !== searchSeqRef.current) return;
          setResult((prev) => {
            if (!append || !prev) return res;
            return {
              ...res,
              songs: kind === "song" ? [...prev.songs, ...res.songs] : res.songs,
              artists: kind === "artist" ? [...prev.artists, ...res.artists] : res.artists,
              albums: kind === "album" ? [...prev.albums, ...res.albums] : res.albums,
              playlists: kind === "playlist" ? [...prev.playlists, ...res.playlists] : res.playlists,
            };
          });
          setCounts((prev) => ({
            ...prev,
            [kind]:
              kind === "song"
                ? res.song_count
                : kind === "artist"
                  ? res.artist_count
                  : kind === "album"
                    ? res.album_count
                    : res.playlist_count,
          }));
        } else {
          const res = demoSearch(keyword, kind, PAGE_SIZE, offset);
          if (seq !== searchSeqRef.current) return;
          setCounts(demoCounts(keyword));
          setResult((prev) => {
            if (!append || !prev) return res;
            return {
              ...res,
              songs: kind === "song" ? [...prev.songs, ...res.songs] : res.songs,
              artists: kind === "artist" ? [...prev.artists, ...res.artists] : res.artists,
              albums: kind === "album" ? [...prev.albums, ...res.albums] : res.albums,
              playlists: kind === "playlist" ? [...prev.playlists, ...res.playlists] : res.playlists,
            };
          });
        }
      } catch (err) {
        if (seq !== searchSeqRef.current) return;
        if (isTauri()) {
          setError(typeof err === "string" ? err : "搜索请求失败，请检查网络后重试");
          if (!append) {
            setResult({
              keyword,
              kind,
              songs: [],
              artists: [],
              albums: [],
              playlists: [],
              song_count: 0,
              artist_count: 0,
              album_count: 0,
              playlist_count: 0,
              has_more: false,
            });
          }
        } else {
          const res = demoSearch(keyword, kind, PAGE_SIZE, offset);
          setCounts(demoCounts(keyword));
          setResult(res);
          setError(typeof err === "string" ? err : "搜索请求失败");
        }
      } finally {
        if (seq === searchSeqRef.current) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    []
  );

  // Debounced suggestions (220ms).
  useEffect(() => {
    const keyword = query.trim();
    if (!keyword) {
      setSuggestions([]);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        if (isTauri()) {
          const items = await invoke<SuggestItem[]>("search_suggest", { keywords: keyword });
          if (!cancelled) setSuggestions(items.slice(0, 8));
        } else {
          if (!cancelled) setSuggestions(demoSuggest(keyword));
        }
      } catch {
        if (!cancelled) setSuggestions(isTauri() ? [] : demoSuggest(keyword));
      }
    }, 220);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query]);

  // Debounced search (300ms) — resets offset on keyword / tab change.
  useEffect(() => {
    const keyword = query.trim();
    if (!keyword) {
      setResult(null);
      setCounts({});
      setError(null);
      setLoading(false);
      return;
    }
    const timer = setTimeout(() => {
      const key = `${keyword}\u0000${activeKind}`;
      const submitted = submittedRef.current;
      if (submitted && submitted.key === key && Date.now() - submitted.at < 1200) {
        submittedRef.current = null;
        return;
      }
      void runSearch(keyword, activeKind, 0, false);
    }, 300);
    return () => clearTimeout(timer);
  }, [query, activeKind, runSearch]);

  // 点击搜索框以外的任何区域（标签页 / 行 / 侧栏）立即收起联想下拉：
  // pointerdown 阶段捕获，早于 blur 与 click，避免下拉层拦截对下方标签页的首次点击。
  useEffect(() => {
    if (!suggestOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const box = inputBoxRef.current;
      if (box && event.target instanceof Node && !box.contains(event.target)) {
        setSuggestOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [suggestOpen]);

  useEffect(
    () => () => {
      if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
    },
    []
  );

  const submitSearch = (keyword: string, keepSuggest = false) => {
    const trimmed = keyword.trim();
    submittedRef.current = trimmed ? { key: `${trimmed}\u0000${activeKind}`, at: Date.now() } : null;
    setQuery(trimmed);
    if (!keepSuggest) setSuggestOpen(false);
    if (trimmed) void runSearch(trimmed, activeKind, 0, false);
  };

  const countsFor = (kind: SearchKind): number | undefined => counts[kind];

  const tabs = useMemo(
    () =>
      TABS.map((tab) => {
        const count = countsFor(tab.kind);
        return {
          ...tab,
          badge: count === undefined ? "" : `${count}`,
        };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [counts]
  );

  const hasMore =
    result?.has_more ??
    (activeKind === "song"
      ? (result?.songs.length ?? 0) < (counts.song ?? 0)
      : activeKind === "artist"
        ? (result?.artists.length ?? 0) < (counts.artist ?? 0)
        : activeKind === "album"
          ? (result?.albums.length ?? 0) < (counts.album ?? 0)
          : (result?.playlists.length ?? 0) < (counts.playlist ?? 0));

  const loadMore = () => {
    if (!query.trim() || loadingMore) return;
    const currentCount =
      activeKind === "song"
        ? result?.songs.length ?? 0
        : activeKind === "artist"
          ? result?.artists.length ?? 0
          : activeKind === "album"
            ? result?.albums.length ?? 0
            : result?.playlists.length ?? 0;
    void runSearch(query, activeKind, currentCount, true);
  };

  const playSongAt = (index: number) => {
    const songs = result?.songs ?? [];
    if (songs.length === 0) return;
    void playQueue(songs, index, "normal");
  };

  const openPlaylist = async (pl: PlaylistSummary) => {
    await loadPlaylist(pl.id);
    setPlaylistView("detail");
    navigate("playlists");
  };

  const toggleFollowArtist = (artist: ArtistSummary) => {
    const followed = followedSet.has(artist.id);
    void setFollowed(
      {
        id: artist.id,
        name: artist.name,
        avatar_url: artist.avatar_url,
        alias: artist.alias,
        album_size: artist.album_size,
      },
      !followed
    );
  };

  const songs = result?.songs ?? [];
  const downloadStatusMap = useMemo(
    () => buildDownloadStatusMap(downloadTasks),
    [downloadTasks]
  );
  const downloadableSongs = useMemo(
    () => filterDownloadableTracks(songs, downloadTasks),
    [songs, downloadTasks]
  );
  const artists = result?.artists ?? [];
  const albums = result?.albums ?? [];
  const playlists = result?.playlists ?? [];
  const trimmedQuery = query.trim();
  const ready =
    Boolean(result) &&
    result?.kind === activeKind &&
    result?.keyword.toLowerCase() === trimmedQuery.toLowerCase();

  const tabsRef = useRef<HTMLDivElement | null>(null);
  const lastSuggestRef = useRef<SuggestItem[]>([]);
  if (suggestions.length > 0) lastSuggestRef.current = suggestions;
  const suggestVisible = suggestOpen && suggestions.length > 0;
  const suggestPresence = useAnimatedPresence(suggestVisible, {
    exitMs: MOTION_DURATIONS.dropdownExitMs,
  });

  // Dismiss suggestions cleanly on outside pointerdown (eliminates sluggish 140ms blur delay).
  useEffect(() => {
    if (!suggestVisible) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (inputBoxRef.current?.contains(target)) return;
      if (suggestPopoverRef.current?.contains(target)) return;
      setSuggestOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [suggestVisible]);
  const tabIndicator = useSlidingIndicator(tabsRef, activeKind, {
    orientation: "horizontal",
    deps: [counts.song, counts.artist, counts.album, counts.playlist],
  });

  return (
    <div className={styles.wrap}>
      <section className={styles.head}>
        <div className={styles.headTop}>
          <div>
            <div className={styles.eyebrow}>SEARCH · 网易云综合搜索</div>
            <h1 className={styles.title}>综合搜索</h1>
          </div>
          <span className={styles.modeBadge}>
            {!isTauri() && demoMode ? "演示曲库 · 本地检索" : "网易云在线 · 分标签分页"}
          </span>
        </div>

        {hotKeywords.length > 0 ? (
          <div className={styles.hotRow}>
            <span className={styles.hotLabel}>热门搜索</span>
            {hotKeywords.slice(0, 6).map((kw) => (
              <button
                key={kw}
                type="button"
                className={styles.hotChip}
                onClick={() => {
                  setSuggestOpen(false);
                  setQuery(kw);
                }}
              >
                {kw}
              </button>
            ))}
          </div>
        ) : null}

        <div className={styles.searchRow}>
          <div className={styles.inputBox} ref={inputBoxRef}>
            <span className={styles.inputIcon} aria-hidden="true">
              <SuggestIcon kind="keyword" />
            </span>
            <input
              ref={inputRef}
              className={styles.input}
              type="search"
              value={query}
              placeholder="搜索单曲、歌手、专辑或歌单（试试「枫丹」）"
              aria-label="搜索关键词"
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setQuery(event.target.value);
                setSuggestOpen(true);
              }}
              onFocus={() => {
                if (blurTimerRef.current) clearTimeout(blurTimerRef.current);
                if (query.trim()) setSuggestOpen(true);
              }}
              onBlur={(event) => {
                const next = event.relatedTarget as Node | null;
                if (
                  next &&
                  (inputBoxRef.current?.contains(next) || suggestPopoverRef.current?.contains(next))
                ) {
                  return;
                }
                setSuggestOpen(false);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  submitSearch(query);
                } else if (event.key === "Escape") {
                  setSuggestOpen(false);
                  inputRef.current?.blur();
                }
              }}
            />
            {query ? (
              <button
                type="button"
                className={styles.clearBtn}
                aria-label="清空搜索"
                onClick={() => {
                  setQuery("");
                  setSuggestions([]);
                  setSuggestOpen(false);
                  setResult(null);
                  setCounts({});
                  inputRef.current?.focus();
                }}
              >
                ✕
              </button>
            ) : null}
            <button
              type="button"
              className={styles.searchBtn}
              aria-label="搜索"
              onClick={() => submitSearch(query)}
            >
              搜索
            </button>

            {suggestPresence.mounted && lastSuggestRef.current.length > 0 ? (
              <AnchoredPopoverPortal
                anchorRef={inputBoxRef}
                popoverRef={suggestPopoverRef}
                fallbackWidth={460}
                placement="bottom"
                align="left"
                matchAnchorWidth
                gap={6}
                className={styles.suggestList}
                presenceState={suggestPresence.state}
                role="listbox"
                ariaLabel="搜索联想"
                onTransitionEnd={suggestPresence.onExitTransitionEnd}
              >
                <ul className={styles.suggestListInner}>
                  {lastSuggestRef.current.map((item, idx) => (
                    <li key={`${item.kind}-${item.keyword}-${idx}`} role="option" aria-selected="false">
                      <button
                        type="button"
                        className={styles.suggestItem}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          setSuggestions([]);
                          submitSearch(item.keyword);
                        }}
                      >
                        <span className={styles.suggestIcon}>
                          <SuggestIcon kind={item.kind} />
                        </span>
                        <span className={styles.suggestText}>{item.keyword}</span>
                        <span className={styles.suggestKind}>{SUGGEST_KIND_LABEL[item.kind] ?? "热词"}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </AnchoredPopoverPortal>
            ) : null}
          </div>
        </div>
      </section>

      <div ref={tabsRef} className={styles.tabs} role="tablist" aria-label="搜索结果分类">
        <span
          className={styles.tabIndicator}
          data-sliding-indicator="true"
          data-ready={tabIndicator.ready ? "true" : "false"}
          style={tabIndicator.style}
          aria-hidden="true"
        />
        {tabs.map((tab) => (
          <button
            key={tab.kind}
            type="button"
            role="tab"
            aria-selected={activeKind === tab.kind}
            className={styles.tab}
            data-indicator-key={tab.kind}
            data-active={activeKind === tab.kind ? "true" : "false"}
            onClick={() => {
              setSuggestOpen(false);
              // The one-shot "already submitted" marker only belongs to the
              // tab that issued it; switching away and back must search again.
              if (tab.kind !== activeKind) submittedRef.current = null;
              setActiveKind(tab.kind);
            }}
          >
            <span>{tab.label}</span>
            <span className={styles.tabCount}>{tab.badge || "-"}</span>
          </button>
        ))}
        <span className={styles.tabNote}>
          {result?.keyword && query.trim()
            ? loading
              ? "正在搜索…"
              : `“${result.keyword}” 共 ${result.song_count + result.artist_count + result.album_count + result.playlist_count} 条结果 · 双击曲目播放`
            : "输入关键词开始搜索"}
        </span>
        {activeKind === "song" && songs.length > 0 ? (
          <button
            type="button"
            className={styles.batchDlBtn}
            disabled={downloadableSongs.length === 0}
            title="将当前搜索结果中的未缓存曲目批量加入下载队列"
            onClick={() => void enqueue(downloadableSongs)}
          >
            ↓ {downloadableSongs.length > 0 ? `批量下载 (${downloadableSongs.length})` : "已全缓存 ✓"}
          </button>
        ) : null}
      </div>

      <section className={styles.panel} aria-live="polite">
        {!query.trim() ? (
          <div className={styles.discover}>
            <div className={styles.discoverCard}>
              <img className={styles.discoverCover} src={COVER_GARDEN} alt="" />
              <div className={styles.discoverBody}>
                <div className={styles.discoverTitle}>搜索发现</div>
                <p className={styles.discoverText}>
                  输入歌名、歌手或专辑关键词，实时联想会在输入时出现；结果按单曲、歌手、专辑、歌单四个
                  标签页分页展示，支持直接播放、红心、下载与跳转歌手主页。
                </p>
                <div className={styles.discoverChips}>
                  {hotKeywords.map((kw) => (
                    <button
                      key={kw}
                      type="button"
                      className={styles.hotChip}
                      onClick={() => setQuery(kw)}
                    >
                      {kw}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            {!isTauri() ? (
              <>
                <div className={styles.discoverArtists}>
                  {DEMO_ARTISTS.slice(0, 4).map((artist) => (
                    <button
                      key={artist.id}
                      type="button"
                      className={styles.artistMini}
                      onClick={() => openArtist(artist.id, artist.name)}
                    >
                      <img className={styles.artistMiniAvatar} src={artist.avatar_url} alt="" />
                      <span className={styles.artistMiniMeta}>
                        <span className={styles.artistMiniName}>{artist.name}</span>
                        <span className={styles.artistMiniSub}>{artist.alias}</span>
                      </span>
                    </button>
                  ))}
                </div>
                <div className={styles.discoverAlbums}>
                  {DEMO_ALBUMS.slice(0, 3).map((album) => (
                    <button
                      key={album.id}
                      type="button"
                      className={styles.discoverAlbum}
                      title={`查看专辑：${album.name}`}
                      onClick={() => openAlbum(album.id, album.name)}
                    >
                      <img className={styles.discoverAlbumCover} src={album.cover_url} alt="" />
                      <span className={styles.discoverAlbumName}>{album.name}</span>
                    </button>
                  ))}
                </div>
              </>
            ) : null}
          </div>
        ) : !ready ? (
          <div className={styles.empty}>正在搜索“{trimmedQuery}”…</div>
        ) : activeKind === "song" ? (
          songs.length === 0 ? (
            <div className={styles.empty}>
              <div>
                <div className={styles.emptyTitle}>未在单曲中找到「{result?.keyword ?? query.trim()}」</div>
                <div className={styles.emptySub}>换个关键词，或切换至歌手 / 专辑 / 歌单标签页看看。</div>
              </div>
            </div>
          ) : (
            <>
              <div className={styles.songHead}>
                <span>#</span>
                <span>曲目 / 歌手</span>
                <span>专辑</span>
                <span className={styles.right}>音质</span>
                <span className={styles.right}>时长</span>
                <span />
                <span />
                <span />
              </div>
              <div className={styles.songList}>
                {songs.map((track, index) => {
                  const active = track.id === currentTrackId;
                  const selected = track.id === selectedSongId;
                  const gold = isLosslessGrade(track.quality_label);
                  const dlState = getTrackDownloadStatus(track.id, downloadStatusMap);
                  const isLiked = likedIds.has(track.id);
                  return (
                    <div
                      key={track.id}
                      className={styles.songRow}
                      data-active={active ? "true" : "false"}
                      data-selected={selected ? "true" : "false"}
                      tabIndex={0}
                      onClick={() => setSelectedSongId(track.id)}
                      onDoubleClick={() => playSongAt(index)}
                      onContextMenu={(event) => {
                        openTrackMenuFromEvent(event, {
                          track,
                          source: "search",
                          onPlay: () => playSongAt(index),
                        });
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          playSongAt(index);
                        }
                      }}
                    >
                      <span className={styles.songIdx}>
                        {String(index + 1).padStart(2, "0")}
                      </span>
                      <span className={styles.songMain}>
                        <span className={styles.songTitle} title={track.title}>
                          {track.title}
                        </span>
                        <span className={styles.songSub}>
                          <ArtistLinks track={track} buttonClassName={styles.artistLink} />
                        </span>
                      </span>
                      <span className={styles.songAlbum} title={track.album}>
                        <AlbumLink track={track} emptyText="—" />
                      </span>
                      <span className={styles.quality} data-gold={gold ? "true" : "false"}>
                        {track.quality_label}
                      </span>
                      <span className={styles.duration}>{formatDuration(track.duration_ms)}</span>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        data-state={dlState}
                        aria-label={
                          dlState === "done"
                            ? `已缓存 ${track.title}`
                            : dlState === "active"
                              ? `正在下载 ${track.title}`
                              : `下载 ${track.title}`
                        }
                        title={
                          dlState === "done"
                            ? "已缓存离线（本地优先）"
                            : dlState === "active"
                              ? "下载队列进行中…"
                              : "加入离线下载队列（本地优先）"
                        }
                        onClick={(event) => {
                          event.stopPropagation();
                          if (dlState === "idle") void enqueue([track]);
                        }}
                        onDoubleClick={(event) => event.stopPropagation()}
                      >
                        {dlState === "done" ? "✓" : dlState === "active" ? "…" : "↓"}
                      </button>
                      <LongPressHeartButton
                        track={track}
                        liked={isLiked}
                        className={styles.heartBtn}
                        onToggle={(id) => void toggleLike(id)}
                      />
                      <button
                        type="button"
                        className={styles.moreBtn}
                        aria-label={`更多操作 ${track.title}`}
                        title="更多操作（右键菜单）"
                        onClick={(event) => {
                          openTrackMenuFromEvent(event, {
                            track,
                            source: "search",
                            onPlay: () => playSongAt(index),
                          });
                        }}
                        onDoubleClick={(event) => event.stopPropagation()}
                      >
                        ⋯
                      </button>
                    </div>
                  );
                })}
              </div>
            </>
          )
        ) : activeKind === "artist" ? (
          artists.length === 0 ? (
            <div className={styles.empty}>
              <div>
                <div className={styles.emptyTitle}>未找到匹配的歌手</div>
                <div className={styles.emptySub}>可切换至单曲或歌单标签页查看其它结果。</div>
              </div>
            </div>
          ) : (
            <div className={styles.artistGrid}>
              {artists.map((artist) => {
                const followed = followedSet.has(artist.id);
                return (
                  <div key={artist.id} className={styles.artistCard}>
                    <button
                      type="button"
                      className={styles.artistAvatarBtn}
                      onClick={() => openArtist(artist.id, artist.name)}
                      aria-label={`进入 ${artist.name} 主页`}
                    >
                      <img className={styles.artistAvatar} src={artist.avatar_url} alt="" />
                    </button>
                    <div className={styles.artistMeta}>
                      <button
                        type="button"
                        className={styles.artistName}
                        onClick={() => openArtist(artist.id, artist.name)}
                      >
                        {artist.name}
                      </button>
                      <span className={styles.artistAlias} title={artist.alias}>
                        {artist.alias || "暂无别名"}
                      </span>
                      <span className={styles.artistStats}>{artist.album_size} 张专辑</span>
                    </div>
                    <div className={styles.artistActions}>
                      <button
                        type="button"
                        className={styles.smallGhost}
                        onClick={() => openArtist(artist.id, artist.name)}
                      >
                        主页
                      </button>
                      <button
                        type="button"
                        className={styles.smallPrimary}
                        data-followed={followed ? "true" : "false"}
                        onClick={() => toggleFollowArtist(artist)}
                      >
                        {followed ? "已关注" : "+ 关注"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : activeKind === "album" ? (
          albums.length === 0 ? (
            <div className={styles.empty}>
              <div>
                <div className={styles.emptyTitle}>未找到匹配的专辑</div>
                <div className={styles.emptySub}>可切换至单曲或歌手标签页查看其它结果。</div>
              </div>
            </div>
          ) : (
            <div className={styles.albumGrid}>
              {albums.map((album) => (
                <AlbumCard key={album.id} album={album} onOpen={openAlbum} />
              ))}
            </div>
          )
        ) : playlists.length === 0 ? (
          <div className={styles.empty}>
            <div>
              <div className={styles.emptyTitle}>未找到匹配的歌单</div>
              <div className={styles.emptySub}>换个关键词试试「枫丹」「深海」或「微风」。</div>
            </div>
          </div>
        ) : (
          <div className={styles.playlistList}>
            {playlists.map((pl) => (
              <div key={pl.id} className={styles.playlistRow}>
                <img className={styles.playlistCover} src={pl.cover_url || COVER_GARDEN} alt="" />
                <div className={styles.playlistInfo}>
                  <span className={styles.playlistName} title={pl.name}>
                    {pl.name}
                  </span>
                  <span className={styles.playlistDesc} title={pl.description}>
                    {pl.track_count} 首 · by {pl.creator} · {pl.description}
                  </span>
                </div>
                <button
                  type="button"
                  className={styles.smallPrimary}
                  onClick={() => void openPlaylist(pl)}
                >
                  打开歌单
                </button>
              </div>
            ))}
          </div>
        )}

        {query.trim() && !loading && result && hasMore ? (
          <div className={styles.moreRow}>
            <button
              type="button"
              className={styles.moreBtn}
              disabled={loadingMore}
              onClick={loadMore}
            >
              {loadingMore ? "加载中…" : "加载更多"}
            </button>
          </div>
        ) : null}
      </section>

      {error ? (
        <div className={styles.errorBar}>
          <span>{error}</span>
        </div>
      ) : null}

      <div className={styles.footNote}>
        <span className={styles.footLeft}>
          {demoMode
            ? "演示模式：搜索结果来自本地演示曲库；登录后切换为网易云 /cloudsearch 实时检索。"
            : "搜索请求由 Rust 内核串行限流发送，分页偏移量与标签页类型一一对应。"}
        </span>
        <span className={styles.footRight}>
          {QUALITY_LABEL.hires} 及以上支持无损级金边徽标
        </span>
      </div>
    </div>
  );
}

function AlbumCard({
  album,
  onOpen,
}: {
  album: AlbumSummary;
  onOpen: (id: number, name?: string) => void;
}) {
  const year = album.publish_time > 0 ? new Date(album.publish_time).getFullYear() : null;
  return (
    <div
      className={styles.albumCard}
      role="button"
      tabIndex={0}
      title={`查看专辑：${album.name}`}
      onClick={() => onOpen(album.id, album.name)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen(album.id, album.name);
        }
      }}
    >
      <div className={styles.albumCoverFrame}>
        <img className={styles.albumCover} src={album.cover_url || COVER_GARDEN} alt="" />
      </div>
      <div className={styles.albumMeta}>
        <span className={styles.albumName} title={album.name}>
          {album.name}
        </span>
        <span className={styles.albumSub}>
          {year ? `${year} · ` : ""}
          {album.size} 首 · {album.company || "未知厂牌"}
        </span>
      </div>
    </div>
  );
}
