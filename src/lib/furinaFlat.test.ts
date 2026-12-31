import { describe, expect, it } from "vitest";
import { SALON_MEMBER_IDS, type SalonMemberId } from "./models";
import {
  CHIBI_LINES,
  FLAT_ASSETS,
  getSalonMember,
  HERO_QUOTES_DAYLIGHT,
  HERO_QUOTES_MIDNIGHT,
  nextSalonMember,
  pickNextLine,
  SALON_MEMBERS,
} from "./furinaFlat";

describe("furinaFlat · 扁平二次元主题配置与交互工具", () => {
  it("exposes all 7 primary artwork slots and 4 Salon Solitaire member assets", () => {
    for (const path of Object.values(FLAT_ASSETS)) {
      expect(path.startsWith("/assets/furina_flat/")).toBe(true);
      expect(path.endsWith(".webp")).toBe(true);
    }
    expect(SALON_MEMBERS.map((m) => m.id)).toEqual([...SALON_MEMBER_IDS]);
    for (const m of SALON_MEMBERS) {
      expect(m.asset).toBe(`/assets/furina_flat/salon_${m.id}.webp`);
      expect(getSalonMember(m.id)).toEqual(m);
    }
  });

  it("cycles Salon Solitaire members in canonical order and wraps around", () => {
    let cur: SalonMemberId = SALON_MEMBER_IDS[0];
    const visited: SalonMemberId[] = [];
    for (let i = 0; i < SALON_MEMBER_IDS.length; i += 1) {
      visited.push(cur);
      cur = nextSalonMember(cur);
    }
    expect(visited).toEqual([...SALON_MEMBER_IDS]);
    expect(cur).toBe(SALON_MEMBER_IDS[0]);
  });

  it("rotates Furina quotes and chibi speeches without repeating the current line", () => {
    const q1 = HERO_QUOTES_DAYLIGHT[0]!;
    const q2 = pickNextLine(HERO_QUOTES_DAYLIGHT, q1);
    expect(q2).not.toBe(q1);
    expect(HERO_QUOTES_MIDNIGHT.length).toBeGreaterThanOrEqual(3);
    expect(pickNextLine(CHIBI_LINES.poke, CHIBI_LINES.poke[0])).toBe(CHIBI_LINES.poke[1]);
  });
});
