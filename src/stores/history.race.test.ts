import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { DEMO_TRACKS } from "../lib/demo";
import type { PlayHistoryEntry, PlayHistoryPage, PlayRecordRankPage } from "../lib/models";
import { useHistoryStore } from "./history";

function setTauriEnv(on: boolean): void {
  const g = globalThis as unknown as { window?: Record<string, unknown> };
  if (!g.window) g.window = {};
  if (on) {
    g.window.__TAURI_INTERNALS__ = {};
  } else {
    delete g.window.__TAURI_INTERNALS__;
  }
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function historyEntry(id: number, title: string): PlayHistoryEntry {
  const base = DEMO_TRACKS[0]!;
  return {
    id,
    track: { ...base, id: 50_000 + id, title },
    played_at_ms: 1_700_000_000_000 + id,
    played_secs: 120,
    completed: true,
    source: "local",
  };
}

const initial = useHistoryStore.getState();

describe("history store · stale response races (BUG-06)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    setTauriEnv(true);
    useHistoryStore.setState({
      ...initial,
      activeTab: "cloud",
      dateFilter: "all",
      rankPeriod: "week",
      keyword: "",
      cloudEntries: [],
      cloudLoaded: false,
      cloudLoading: false,
      cloudError: null,
      localEntries: [],
      localTotal: 0,
      localLoaded: false,
      localLoading: false,
      localError: null,
      rankItems: [],
      rankLoadedPeriod: null,
      rankLoading: false,
      rankError: null,
    });
  });

  afterEach(() => {
    setTauriEnv(false);
  });

  it("switching rank period while the previous period is still loading starts a new request and ignores the stale response", async () => {
    const pending = new Map<string, Deferred<PlayRecordRankPage>>();
    invokeMock.mockImplementation((cmd: string, args: { period: string }) => {
      if (cmd !== "history_play_record") return Promise.resolve(null);
      const d = deferred<PlayRecordRankPage>();
      pending.set(args.period, d);
      return d.promise;
    });

    const pMonth = useHistoryStore.getState().loadPlayRecord("week");
    expect(useHistoryStore.getState().rankPeriod).toBe("week");
    expect(useHistoryStore.getState().rankLoading).toBe(true);

    // The UI calls setRankPeriod("all") before loading the newly selected tab.
    useHistoryStore.getState().setRankPeriod("all");
    const pYear = useHistoryStore.getState().loadPlayRecord("all");
    expect(pending.has("week")).toBe(true);
    expect(pending.has("all"), "new period must not be skipped while month is loading").toBe(true);

    const base = DEMO_TRACKS[0]!;
    pending.get("all")!.resolve({
      period: "all",
      total: 1,
      items: [{ rank: 1, play_count: 9, score: 99, track: { ...base, id: 70_001, title: "Year Track" } }],
    });
    await pYear;
    let s = useHistoryStore.getState();
    expect(s.rankPeriod).toBe("all");
    expect(s.rankLoadedPeriod).toBe("all");
    expect(s.rankItems[0]!.track.title).toBe("Year Track");
    expect(s.rankLoading).toBe(false);

    // Stale month response arrives late and must be discarded.
    pending.get("week")!.resolve({
      period: "week",
      total: 1,
      items: [{ rank: 1, play_count: 1, score: 1, track: { ...base, id: 70_002, title: "Stale Month Track" } }],
    });
    await pMonth;
    s = useHistoryStore.getState();
    expect(s.rankLoadedPeriod).toBe("all");
    expect(s.rankItems[0]!.track.title).toBe("Year Track");
    expect(s.rankLoading).toBe(false);
  });

  it("local history keyword search ignores an older out-of-order response", async () => {
    const pending: Deferred<PlayHistoryPage>[] = [];
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd !== "history_local_list") return Promise.resolve(null);
      const d = deferred<PlayHistoryPage>();
      pending.push(d);
      return d.promise;
    });

    useHistoryStore.getState().setKeyword("a");
    const pOld = useHistoryStore.getState().loadLocalHistory();
    useHistoryStore.getState().setKeyword("ab");
    const pNew = useHistoryStore.getState().loadLocalHistory();
    expect(pending).toHaveLength(2);

    // Newer query resolves first.
    pending[1]!.resolve({
      items: [historyEntry(2, "Newer Match")],
      total: 1,
      has_more: false,
      source: "local",
    });
    await pNew;
    expect(useHistoryStore.getState().localEntries[0]!.track.title).toBe("Newer Match");
    expect(useHistoryStore.getState().localLoading).toBe(false);

    // Older query resolves later with stale rows: must not overwrite.
    pending[0]!.resolve({
      items: [historyEntry(1, "Stale Match"), historyEntry(3, "Stale Match 2")],
      total: 2,
      has_more: false,
      source: "local",
    });
    await pOld;
    const s = useHistoryStore.getState();
    expect(s.localEntries).toHaveLength(1);
    expect(s.localEntries[0]!.track.title).toBe("Newer Match");
    expect(s.localTotal).toBe(1);
    expect(s.localLoading).toBe(false);
  });

  it("account reset/logout invalidates an in-flight cloud history response", async () => {
    let resolveCloud!: (value: PlayHistoryPage) => void;
    const pending = new Promise<PlayHistoryPage>((res) => {
      resolveCloud = res;
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "history_cloud_recent") return pending;
      return Promise.resolve(null);
    });

    const request = useHistoryStore.getState().loadCloudRecent(true);
    expect(useHistoryStore.getState().cloudLoading).toBe(true);
    useHistoryStore.getState().resetAccountData();
    expect(useHistoryStore.getState().cloudLoading).toBe(false);

    resolveCloud({
      items: [historyEntry(9, "Previous Account Track")],
      total: 1,
      has_more: false,
      source: "cloud",
    });
    await request;
    const s = useHistoryStore.getState();
    expect(s.cloudEntries).toEqual([]);
    expect(s.cloudLoaded).toBe(false);
    expect(s.cloudLoading).toBe(false);
  });
});