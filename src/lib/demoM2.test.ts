import { describe, expect, it } from "vitest";
import {
  COVER_BREEZE,
  COVER_DEEP_NIGHT,
  COVER_GARDEN,
  DEFAULT_COVER_URL,
  DEMO_DAILY_TRACKS,
  DEMO_PLAYLISTS,
  DEMO_TRACKS,
} from "./demo";
import {
  createDemoDownloads,
  demoArtistAlbums,
  demoArtistAllSongs,
  demoArtistDetail,
  demoArtistSongs,
  demoArtistTopSongs,
  demoCounts,
  demoSearch,
  demoSuggest,
  estimateTrackBytes,
} from "./demoM2";

describe("demo covers · 4 张枫丹水光封面分配", () => {
  it("uses all four covers across demo tracks", () => {
    const covers = new Set(DEMO_TRACKS.map((t) => t.cover_url));
    expect(covers.size).toBe(4);
    for (const c of [DEFAULT_COVER_URL, COVER_GARDEN, COVER_DEEP_NIGHT, COVER_BREEZE]) {
      expect(covers.has(c)).toBe(true);
      expect(DEMO_TRACKS.filter((t) => t.cover_url === c).length).toBeGreaterThanOrEqual(3);
    }
  });

  it("assigns distinct covers to the curated playlists and mixes daily covers", () => {
    const playlistCovers = DEMO_PLAYLISTS.map((p) => p.cover_url);
    expect(new Set(playlistCovers).size).toBe(4);
    expect(DEMO_PLAYLISTS.find((p) => p.name.includes("庭院"))?.cover_url).toBe(COVER_GARDEN);
    expect(DEMO_PLAYLISTS.find((p) => p.name.includes("深海"))?.cover_url).toBe(COVER_DEEP_NIGHT);
    expect(DEMO_PLAYLISTS.find((p) => p.name.includes("微风"))?.cover_url).toBe(COVER_BREEZE);
    expect(new Set(DEMO_DAILY_TRACKS.map((t) => t.cover_url)).size).toBeGreaterThanOrEqual(3);
  });

  it("attaches demo artist ids so artist links can jump to artist pages", () => {
    const la = DEMO_TRACKS.find((t) => t.title.includes("La Vaguelette"));
    expect(la?.artists?.map((a) => a.id)).toContain(1001);
    expect(la?.artists?.map((a) => a.id)).toContain(1002);
    expect(la?.cover_url).toBe(DEFAULT_COVER_URL);
  });
});

describe("demoM2 · 综合搜索 / 联想", () => {
  it("returns counts for every tab and only fills the requested kind", () => {
    const res = demoSearch("枫丹", "song", 20, 0);
    expect(res.song_count).toBeGreaterThan(0);
    expect(res.artist_count).toBeGreaterThanOrEqual(1);
    expect(res.album_count).toBeGreaterThanOrEqual(3);
    expect(res.playlist_count).toBeGreaterThanOrEqual(1);
    expect(res.songs.length).toBe(Math.min(20, res.song_count));
    expect(res.artists).toHaveLength(0);
    expect(res.albums).toHaveLength(0);
    expect(res.playlists).toHaveLength(0);
    expect(res.kind).toBe("song");
  });

  it("paginates songs without duplicates and reports has_more", () => {
    const page1 = demoSearch("枫丹", "song", 5, 0);
    expect(page1.songs).toHaveLength(5);
    expect(page1.has_more).toBe(true);
    const page2 = demoSearch("枫丹", "song", 5, 5);
    expect(page2.songs).toHaveLength(5);
    const ids = new Set([...page1.songs, ...page2.songs].map((t) => t.id));
    expect(ids.size).toBe(10);
    const last = demoSearch("枫丹", "song", 5, page1.song_count - 2);
    expect(last.has_more).toBe(false);
  });

  it("filters artists / albums / playlists by localized keywords", () => {
    const artists = demoSearch("枫丹", "artist", 20, 0);
    expect(artists.artists.map((a) => a.name)).toContain("枫丹歌剧院合唱团");
    const albums = demoSearch("深海", "album", 20, 0);
    expect(albums.albums.map((a) => a.name)).toContain("Thalassa");
    const playlists = demoSearch("微风", "playlist", 20, 0);
    expect(playlists.playlists.map((p) => p.name)).toContain("水线之上的微风");
  });

  it("returns empty results for blank or unmatched keywords", () => {
    const blank = demoSearch("  ", "song");
    expect(blank.song_count + blank.artist_count + blank.album_count + blank.playlist_count).toBe(0);
    const none = demoSearch("zzzz-unknown", "song");
    expect(none.songs).toHaveLength(0);
    expect(demoCounts("zzzz-unknown")).toEqual({ song: 0, artist: 0, album: 0, playlist: 0 });
  });

  it("suggests mixed keyword / artist / song items capped at 8", () => {
    const items = demoSuggest("枫丹");
    expect(items.length).toBeGreaterThanOrEqual(3);
    expect(items.length).toBeLessThanOrEqual(8);
    expect(items.some((i) => i.kind === "artist" && i.keyword === "枫丹歌剧院合唱团")).toBe(true);
    expect(items.some((i) => i.keyword === "枫丹庭院的午后")).toBe(true);
    expect(demoSuggest("")).toEqual([]);
  });

  it("accepts traditional Chinese and full-width / case-folded keywords", () => {
    const tradSongs = demoSearch("楓丹", "song", 20, 0);
    expect(tradSongs.song_count).toBe(demoSearch("枫丹", "song", 20, 0).song_count);
    expect(tradSongs.song_count).toBeGreaterThan(0);
    expect(demoSearch("楓丹", "artist", 20, 0).artists.map((a) => a.name)).toContain("枫丹歌剧院合唱团");

    const tradPlaylists = demoSearch("深海星光夜曲", "playlist", 20, 0);
    expect(tradPlaylists.playlists.length).toBe(1);
    expect(demoSearch("深海的夜曲", "playlist").playlists.length).toBe(0);
    expect(demoSearch("水線之上的微風", "playlist").playlists.map((p) => p.name)).toContain("水线之上的微风");

    expect(demoSuggest("楓丹").some((i) => i.keyword === "枫丹庭院的午后")).toBe(true);
    expect(demoSearch("ＬＡ　ＶＡＧＵＥＬＥＴＴＥ", "song").songs.length).toBeGreaterThan(0);
  });
});

describe("demoM2 · 歌手主页", () => {
  it("builds detail with real counts and albums", () => {
    const detail = demoArtistDetail(1001);
    expect(detail.name).toBe("HOYO-MiX");
    expect(detail.music_size).toBe(demoArtistAllSongs(1001).length);
    expect(detail.album_size).toBe(demoArtistAlbums(1001).albums.length);
    expect(detail.album_size).toBeGreaterThanOrEqual(4);
    expect(detail.brief_desc.length).toBeGreaterThan(8);
  });

  it("top songs respect the limit and full song list paginates", () => {
    const all = demoArtistAllSongs(1001);
    expect(all.length).toBeGreaterThan(10);
    expect(demoArtistTopSongs(1001, 50)).toHaveLength(all.length);
    expect(demoArtistTopSongs(1001, 3)).toHaveLength(3);

    const p1 = demoArtistSongs(1001, 10, 0);
    expect(p1.songs).toHaveLength(10);
    expect(p1.total).toBe(all.length);
    expect(p1.more).toBe(true);
    const p2 = demoArtistSongs(1001, 10, 10);
    expect(new Set([...p1.songs, ...p2.songs].map((t) => t.id)).size).toBe(
      p1.songs.length + p2.songs.length
    );
  });

  it("chorus-only artist falls back to curated albums and 晨露工坊 maps to Clair de Lune", () => {
    expect(demoArtistAlbums(1005).albums.map((a) => a.name)).toEqual(["Clair de Lune"]);
    const chorus = demoArtistAllSongs(1006);
    expect(chorus.length).toBeGreaterThan(0);
    expect(demoArtistAlbums(1006).albums.length).toBeGreaterThanOrEqual(1);
  });
});

describe("demoM2 · 演示下载数据", () => {
  it("seeds a mix of done (local_priority) and active/failed tasks", () => {
    const tasks = createDemoDownloads(1_700_000_000_000);
    const done = tasks.filter((t) => t.state === "done");
    expect(done.length).toBeGreaterThanOrEqual(4);
    for (const t of done) {
      expect(t.local_priority).toBe(true);
      expect(t.progress).toBe(1);
      expect(t.bytes).toBe(t.total_bytes);
      expect(t.path.endsWith(".flac")).toBe(true);
    }
    expect(tasks.some((t) => t.state === "running" && t.progress > 0 && t.progress < 1)).toBe(true);
    expect(tasks.some((t) => t.state === "queued")).toBe(true);
    const failed = tasks.find((t) => t.state === "failed");
    expect(failed?.error).toBeTruthy();
    expect(failed?.local_priority).toBe(false);
  });

  it("estimates larger files for higher quality tiers", () => {
    const ms = 200_000;
    expect(estimateTrackBytes(ms, "standard")).toBeLessThan(estimateTrackBytes(ms, "exhigh"));
    expect(estimateTrackBytes(ms, "exhigh")).toBeLessThan(estimateTrackBytes(ms, "lossless"));
    expect(estimateTrackBytes(ms, "lossless")).toBeLessThan(estimateTrackBytes(ms, "hires"));
    expect(estimateTrackBytes(ms, "hires")).toBeLessThan(estimateTrackBytes(ms, "jymaster"));
  });
});