import { SALON_MEMBER_IDS, type SalonMemberId } from "./models";

export interface SalonMemberMeta {
  id: SalonMemberId;
  name: string;
  emoji: string;
  badgeLabel: string;
  asset: string;
  desc: string;
}

export const FLAT_ASSETS = {
  heroDay: "/assets/furina_flat/hero_day.webp",
  heroNight: "/assets/furina_flat/hero_night.webp",
  chibiPlay: "/assets/furina_flat/chibi_play.webp",
  chibiPause: "/assets/furina_flat/chibi_pause.webp",
  chibiPoke: "/assets/furina_flat/chibi_poke.webp",
  chibiPeek: "/assets/furina_flat/chibi_peek.webp",
  chibiEmpty: "/assets/furina_flat/chibi_empty.webp",
} as const;

export const SALON_MEMBERS: SalonMemberMeta[] = [
  {
    id: "usher",
    name: "乌瑟勋爵",
    emoji: "🐙",
    badgeLabel: "🐙 乌瑟勋爵",
    asset: "/assets/furina_flat/salon_usher.webp",
    desc: "戴礼帽的优雅章鱼绅士",
  },
  {
    id: "chevalmarin",
    name: "海薇玛夫人",
    emoji: "🐎",
    badgeLabel: "🐎 海薇玛夫人",
    asset: "/assets/furina_flat/salon_chevalmarin.webp",
    desc: "系着蝴蝶结的灵动海马",
  },
  {
    id: "crabaletta",
    name: "谢贝蕾妲小姐",
    emoji: "🦀",
    badgeLabel: "🦀 谢贝蕾妲小姐",
    asset: "/assets/furina_flat/salon_crabaletta.webp",
    desc: "戴蕾丝帽的元气重甲蟹",
  },
  {
    id: "singer",
    name: "众水的歌者",
    emoji: "💧",
    badgeLabel: "💧 众水的歌者",
    asset: "/assets/furina_flat/salon_singer.webp",
    desc: "柔和治愈的纯水精灵",
  },
];

export function getSalonMember(id: SalonMemberId): SalonMemberMeta {
  return SALON_MEMBERS.find((m) => m.id === id) ?? SALON_MEMBERS[0]!;
}

export function nextSalonMember(current: SalonMemberId): SalonMemberId {
  const idx = SALON_MEMBER_IDS.indexOf(current);
  return SALON_MEMBER_IDS[(idx + 1) % SALON_MEMBER_IDS.length] ?? "usher";
}

export const HERO_QUOTES_DAYLIGHT: readonly string[] = [
  "哼哼～今天歌单的压轴曲目可是我亲自挑的，快按下播放键吧！",
  "白昼的阳光洒在欧庇克莱歌剧院上，最适合配一杯红茶和好听的弦乐啦。",
  "这首曲子的高潮段落超级华丽，一定要戴好耳机听完哦！",
  "只要音乐还在响，舞台的帷幕就永远不会落下～",
];

export const HERO_QUOTES_MIDNIGHT: readonly string[] = [
  "星夜剧场开演！乌瑟勋爵已经就位，快把音量调大一点吧～",
  "嘘——深蓝帷幕下的独舞时间，这首歌只放给你一个人听哦。",
  "哼，居然敢戳本水神的礼帽？那今天必须多听三首我的歌单才行！",
  "灯光亮起的瞬间，连节拍都会在歌剧院里闪闪发光呢♪",
];

export const CHIBI_LINES = {
  play: [
    "♪ 跟着节拍挥舞指挥棒，这场演出绝不能冷场！",
    "♪ 旋律流淌起来了～沙龙成员们全员跟紧进度条！",
    "♪ 哼哼，这个音质听起来简直像坐在歌剧院第一排！",
  ],
  pause: [
    "暂停一下～先偷吃一口草莓小蛋糕再继续演出吧！",
    "中场休息时间！可不许把我晾在这里太久哦～",
    "小蛋糕补充体力中……随时准备重新登台！",
  ],
  poke: [
    "哇！干嘛突然戳我的帽子啦，发型会乱掉的！",
    "哼哼～被你发现我在偷偷打拍子啦？才没有害羞呢！",
    "再戳一下就罚你把《轻涟》再循环一遍哦♪",
  ],
  like: [
    "有眼光！这首我也超喜欢的，已经偷偷记进心动剧目啦♥",
    "叮咚～枫丹红心印章盖章成功！",
  ],
} as const;

export function pickNextLine(pool: readonly string[], current?: string): string {
  if (pool.length === 0) return "";
  if (pool.length === 1) return pool[0]!;
  const idx = current ? pool.indexOf(current) : -1;
  return pool[(idx + 1) % pool.length] ?? pool[0]!;
}

/** Lightweight DOM sparkle pop on interactive clicks (respects reduced motion / calm tier). */
export function spawnFlatSparkles(
  host: HTMLElement | null,
  symbols: readonly string[] = ["✦", "💧", "♪"]
): void {
  if (!host || typeof document === "undefined") return;
  if (document.documentElement.dataset.motion === "calm") return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const rect = host.getBoundingClientRect();
  for (let i = 0; i < 3; i += 1) {
    const el = document.createElement("span");
    el.textContent = symbols[i % symbols.length] ?? "✦";
    el.style.position = "absolute";
    el.style.left = `${Math.round(rect.width * (0.28 + i * 0.22))}px`;
    el.style.top = `${Math.round(rect.height * 0.28)}px`;
    el.style.pointerEvents = "none";
    el.style.fontSize = "13px";
    el.style.fontWeight = "700";
    el.style.color = "var(--gold-trim)";
    el.style.zIndex = "30";
    host.appendChild(el);
    const dx = (i - 1) * 24;
    const dy = -26 - i * 8;
    const anim = el.animate(
      [
        { opacity: 1, transform: "translate(0, 0) scale(0.75)" },
        { opacity: 0, transform: `translate(${dx}px, ${dy}px) scale(1.15)` },
      ],
      { duration: 740, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" }
    );
    anim.onfinish = () => el.remove();
    window.setTimeout(() => el.remove(), 820);
  }
}
