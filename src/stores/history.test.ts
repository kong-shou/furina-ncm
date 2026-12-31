import { beforeEach, describe, expect, it } from "vitest";
import { useHistoryStore } from "./history";

const initial = useHistoryStore.getState();

describe("history store (demo preview)", () => {
  beforeEach(() => {
    useHistoryStore.setState({ ...initial }, true);
  });

  it("seeds cloud, local, and rank views and supports switching & deleting local entries", async () => {
    const s = useHistoryStore.getState();
    expect(s.activeTab).toBe("cloud");
    expect(s.cloudEntries.length).toBeGreaterThan(0);
    expect(s.rankItems.length).toBeGreaterThan(0);
    expect(s.localEntries.length).toBeGreaterThan(0);

    await s.loadPlayRecord("all", true);
    expect(useHistoryStore.getState().rankPeriod).toBe("all");

    const targetId = useHistoryStore.getState().localEntries[0]!.id;
    const beforeCount = useHistoryStore.getState().localEntries.length;
    expect(await useHistoryStore.getState().deleteLocalEntry(targetId)).toBe(true);
    expect(useHistoryStore.getState().localEntries.length).toBe(beforeCount - 1);

    const cleared = await useHistoryStore.getState().clearLocalHistory();
    expect(cleared).toBe(beforeCount - 1);
    expect(useHistoryStore.getState().localEntries).toHaveLength(0);
  });
});
