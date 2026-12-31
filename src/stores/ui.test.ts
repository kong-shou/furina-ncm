import { beforeEach, describe, expect, it } from "vitest";
import { useUiStore } from "./ui";

const initialUiState = useUiStore.getState();

describe("ui store · search navigation history", () => {
  beforeEach(() => {
    useUiStore.setState({
      ...initialUiState,
      nav: "daily",
      artistId: null,
      artistSeedName: "",
      searchSeed: "",
      history: [
        { nav: "daily", artistId: null, artistSeedName: "", searchSeed: "" },
      ],
      historyIndex: 0,
    });
  });

  it("openSearchLive pushes a single entry while typing and updates it in place", () => {
    const { openSearchLive } = useUiStore.getState();
    for (const value of ["f", "fo", "foc", "foca"]) {
      openSearchLive(value);
    }
    const state = useUiStore.getState();
    expect(state.nav).toBe("search");
    expect(state.searchSeed).toBe("foca");
    expect(state.history.length).toBe(2);
    expect(state.historyIndex).toBe(1);
    expect(state.history[1]?.searchSeed).toBe("foca");

    // Same value is a no-op (keeps history identity stable).
    const historyRef = state.history;
    openSearchLive("foca");
    expect(useUiStore.getState().history).toBe(historyRef);

    // Back returns to the original daily entry in one step.
    useUiStore.getState().goBack();
    const back = useUiStore.getState();
    expect(back.nav).toBe("daily");
    expect(back.historyIndex).toBe(0);
  });

  it("openSearch still pushes a distinct entry for explicit new searches", () => {
    const { openSearch } = useUiStore.getState();
    openSearch("first");
    openSearch("second");
    const state = useUiStore.getState();
    expect(state.searchSeed).toBe("second");
    expect(state.history.length).toBe(3);
    expect(state.history.map((h) => h.searchSeed)).toEqual(["", "first", "second"]);
    expect(state.historyIndex).toBe(2);
  });

  it("tracks directional navigation across sidebar peers, artist drill-down, and history traversal", () => {
    const store = useUiStore.getState();
    store.navigate("playlists");
    expect(useUiStore.getState().navDirection).toBe("down");

    useUiStore.getState().navigate("daily");
    expect(useUiStore.getState().navDirection).toBe("up");

    useUiStore.getState().openArtist(1001, "HOYO-MiX");
    expect(useUiStore.getState().navDirection).toBe("forward");

    useUiStore.getState().goBack();
    expect(useUiStore.getState().navDirection).toBe("back");
    expect(useUiStore.getState().nav).toBe("daily");

    useUiStore.getState().goForward();
    expect(useUiStore.getState().navDirection).toBe("forward");
    expect(useUiStore.getState().nav).toBe("artist");
  });
});