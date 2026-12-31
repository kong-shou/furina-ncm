/**
 * 轻量本地搜索归一化（零依赖纯函数）：
 * 1. 全角转半角 + 大小写折叠；
 * 2. 中文简繁互通（紧凑高频繁→简字表，双向匹配）；
 * 3. 日文片假名/平假名互通 + 黑本式罗马音转写（罗马音检索假名曲目）。
 */

/**
 * 紧凑繁→简字表：每 2 个字符为一组「繁体→简体」。
 * 仅收录曲库检索常见的繁体/异体字形，不包含简繁同形字。
 */
const TRAD_TO_SIMP_PAIRS = [
  "愛爱礙碍襖袄壩坝罷罢擺摆敗败辦办闆板絆绊幫帮綁绑鎊镑謗谤剝剥飽饱寶宝報报幣币閉闭邊边變变標标錶表別别賓宾濱滨餅饼撥拨缽钵駁驳補补佈布",
  "財财參参蠶蚕慚惭慘惨燦灿倉仓艙舱層层攙搀讒谗饞馋纏缠產产闡阐顫颤場场嘗尝長长償偿腸肠廠厂暢畅鈔钞車车徹彻塵尘陳陈襯衬稱称",
  "懲惩誠诚騁骋癡痴遲迟沖冲蟲虫寵宠疇畴躊踌籌筹綢绸醜丑櫥橱廚厨鋤锄雛雏礎础處处觸触傳传瘡疮闖闯創创鎚锤純纯綽绰辭辞詞词賜赐聰聪叢丛",
  "湊凑竄窜錯错達达帶带貸贷擔担單单膽胆彈弹當当擋挡黨党蕩荡檔档搗捣島岛禱祷導导盜盗燈灯鄧邓敵敌滌涤遞递締缔顛颠點点墊垫電电澱淀釣钓",
  "調调諜谍疊叠釘钉頂顶訂订東东動动凍冻棟栋鬥斗獨独讀读賭赌鍛锻斷断緞缎兌兑隊队對对噸吨鈍钝頓顿墮堕鵝鹅額额訛讹惡恶餓饿兒儿爾尔餌饵貳贰",
  "發发罰罚閥阀煩烦範范販贩飯饭訪访紡纺飛飞廢废費费紛纷墳坟奮奋憤愤糞粪豐丰風风瘋疯鋒锋馮冯縫缝諷讽鳳凤膚肤輻辐撫抚輔辅賦赋復复複复負负",
  "訃讣婦妇該该鈣钙蓋盖乾干幹干趕赶岡冈剛刚崗岗綱纲鋼钢個个給给龔龚宮宫鞏巩貢贡溝沟構构購购夠够蠱蛊顧顾剮剐關关觀观館馆慣惯貫贯廣广規规",
  "歸归龜龟閨闺軌轨櫃柜貴贵劊刽輥辊滾滚鍋锅國国過过駭骇韓韩漢汉號号闔阖賀贺鶴鹤轟轰紅红後后壺壶護护滬沪戶户畫画劃划話话懷怀壞坏歡欢環环",
  "還还換换喚唤煥焕渙涣黃黄謊谎揮挥輝辉毀毁匯汇會会賄贿穢秽繪绘葷荤渾浑夥伙獲获貨货禍祸擊击機机積积饑饥譏讥雞鸡績绩緝缉極极輯辑級级擠挤",
  "幾几薊蓟劑剂濟济計计記记際际繼继紀纪夾夹莢荚頰颊賈贾鉀钾價价駕驾殲歼監监堅坚箋笺間间艱艰緘缄繭茧檢检鹼碱揀拣撿捡簡简儉俭減减薦荐檻槛",
  "鑒鉴踐践賤贱見见鍵键艦舰劍剑餞饯漸渐濺溅澗涧將将漿浆蔣蒋槳桨獎奖講讲醬酱膠胶澆浇驕骄嬌娇攪搅鉸铰矯矫僥侥腳脚餃饺繳缴絞绞階阶節节傑杰",
  "潔洁結结誡诫屆届緊紧錦锦僅仅謹谨進进晉晋燼烬盡尽儘尽勁劲荊荆莖茎鯨鲸驚惊經经頸颈靜静鏡镜糾纠廄厩舊旧駒驹舉举據据鋸锯懼惧劇剧鵑鹃絹绢",
  "絕绝鈞钧軍军駿骏開开凱凯顆颗殼壳課课墾垦懇恳摳抠庫库褲裤誇夸塊块儈侩寬宽礦矿曠旷況况虧亏巋岿窺窥潰溃擴扩闊阔蠟蜡臘腊來来萊莱賴赖蘭兰",
  "攔拦欄栏爛烂濫滥藍蓝灘滩壇坛嘆叹歎叹湯汤濤涛謄誊騰腾體体題题屜屉條条鐵铁廳厅聽听銅铜統统頭头圖图塗涂團团頹颓蛻蜕脫脱鴕鸵馱驮駝驼橢椭",
  "窪洼襪袜彎弯灣湾頑顽萬万網网韋韦違违圍围為为濰潍維维偉伟偽伪緯纬謂谓衛卫溫温聞闻紋纹穩稳問问甕瓮撾挝蝸蜗渦涡窩窝臥卧嗚呜誣诬無无蕪芜",
  "吳吴塢坞霧雾務务誤误錫锡犧牺襲袭習习銑铣戲戏細细蝦虾轄辖峽峡俠侠狹狭廈厦嚇吓鮮鲜纖纤鹹咸賢贤銜衔閑闲閒闲顯显險险現现獻献縣县餡馅羨羡",
  "憲宪線线鄉乡詳详響响項项蕭萧銷销曉晓嘯啸協协挾挟攜携脅胁諧谐寫写瀉泻謝谢鋅锌釁衅興兴洶汹鏽锈繡绣虛虚噓嘘鬚须須须許许敘叙緒绪續续軒轩",
  "懸悬選选癬癣絢绚學学勳勋詢询尋寻馴驯訓训訊讯遜逊壓压鴉鸦鴨鸭啞哑亞亚訝讶煙烟鹽盐嚴严顏颜閻阎豔艳艷艳厭厌硯砚彥彦諺谚驗验鴦鸯楊杨揚扬",
  "瘍疡陽阳癢痒養养樣样謠谣搖摇遙遥瑤瑶藥药爺爷頁页業业葉叶醫医頤颐遺遗儀仪蟻蚁藝艺億亿憶忆義义詣诣議议誼谊譯译異异陰阴銀银飲饮隱隐櫻樱嬰婴",
  "鷹鹰應应纓缨瑩莹螢萤營营熒荧蠅蝇贏赢穎颖喲哟擁拥傭佣踴踊優优憂忧郵邮鈾铀猶犹遊游輿舆魚鱼漁渔娛娱與与嶼屿語语籲吁禦御獄狱譽誉預预鴛鸳淵渊",
  "轅辕園园員员圓圆緣缘遠远願愿約约躍跃鑰钥嶽岳粵粤悅悦閱阅雲云鄖郧勻匀隕陨運运蘊蕴韻韵雜杂災灾載载攢攒暫暂贊赞讚赞髒脏臟脏鑿凿棗枣竈灶擇择",
  "則则澤泽賊贼贈赠紮扎軋轧鍘铡閘闸詐诈齋斋債债氈毡盞盏斬斩嶄崭棧栈戰战綻绽張张漲涨帳帐賬账脹胀趙赵蟄蛰轍辙這这偵侦幀帧癥症爭争掙挣睜睁猙狰",
  "鉦钲證证織织職职執执紙纸摯挚擲掷幟帜質质滯滞鐘钟鍾钟終终種种腫肿眾众謅诌軸轴皺皱晝昼驟骤豬猪諸诸誅诛燭烛囑嘱貯贮鑄铸築筑註注駐驻專专磚砖",
  "轉转賺赚樁桩莊庄裝装妝妆壯壮狀状錐锥贅赘墜坠綴缀諄谆準准濁浊茲兹資资漬渍蹤踪綜综總总縱纵鄒邹詛诅組组鑽钻",
  "戀恋衝冲聲声樂乐誰谁讓让傷伤淚泪離离從从麼么嗎吗買买賣卖歲岁華华麗丽難难雖虽隨随齡龄濕湿熱热鬧闹禮礼樓楼樹树橋桥權权槍枪殺杀殘残氣气",
  "滅灭滿满潛潜漣涟瀾澜靈灵訴诉說说討讨論论貧贫窮穷輕轻辯辩農农適适釋释釀酿鈴铃鐺铛閃闪順顺頻频颯飒飄飘餘余馳驰驅驱罵骂驛驿魯鲁鱗鳞鴻鸿麥麦麵面",
  "龐庞兩两臨临審审屬属帥帅師师憐怜撲扑掃扫損损攝摄數数療疗確确簽签納纳縮缩羅罗聯联係系繫系夢梦喬乔",
  "時时們们馬马鳥鸟龍龙門门覺觉視视書书筆笔請请認认識识裡里於于賽赛輸输勝胜綠绿錢钱針针臉脸髮发雙双隻只碼码絡络絲丝練练編编鳴鸣齒齿領领類类颱台",
  "榮荣勞劳慶庆祕秘灑洒濃浓測测湧涌淨净媽妈設设詩诗試试談谈謎谜責责貪贪貼贴貿贸賞赏賠赔趨趋跡迹軟软較较輛辆輪轮連连遼辽邁迈鄰邻銘铭鎮镇鑑鉴閣阁闢辟陸陆",
  "飢饥飾饰駛驶鬆松齊齐楓枫嵐岚嶺岭",
].join("");

const TRAD_TO_SIMP: Map<string, string> = (() => {
  const map = new Map<string, string>();
  for (let i = 0; i + 1 < TRAD_TO_SIMP_PAIRS.length; i += 2) {
    map.set(TRAD_TO_SIMP_PAIRS.charAt(i), TRAD_TO_SIMP_PAIRS.charAt(i + 1));
  }
  return map;
})();

/** 全角 ASCII / 全角空格 → 半角（配合 NFKC 兜底）。 */
export function fullWidthToHalfWidth(input: string): string {
  let out = "";
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code === 0x3000) {
      out += " ";
    } else if (code >= 0xff01 && code <= 0xff5e) {
      out += String.fromCharCode(code - 0xfee0);
    } else {
      out += ch;
    }
  }
  return out;
}

/** 繁体 → 简体（逐字映射，未知字符原样保留）。 */
export function simplifyChinese(input: string): string {
  let out = "";
  for (const ch of input) {
    out += TRAD_TO_SIMP.get(ch) ?? ch;
  }
  return out;
}

/** 片假名 → 平假名（Unicode 偏移 0x60），其余字符原样保留。 */
export function katakanaToHiragana(input: string): string {
  let out = "";
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    if (code >= 0x30a1 && code <= 0x30f6) {
      out += String.fromCharCode(code - 0x60);
    } else if (code === 0x30f7) {
      out += "わ";
    } else if (code === 0x30f8) {
      out += "ゐ";
    } else if (code === 0x30f9) {
      out += "ゑ";
    } else if (code === 0x30fa) {
      out += "を";
    } else {
      out += ch;
    }
  }
  return out;
}

const SINGLE_KANA: Record<string, string> = {
  あ: "a",
  い: "i",
  う: "u",
  え: "e",
  お: "o",
  か: "ka",
  き: "ki",
  く: "ku",
  け: "ke",
  こ: "ko",
  さ: "sa",
  し: "shi",
  す: "su",
  せ: "se",
  そ: "so",
  た: "ta",
  ち: "chi",
  つ: "tsu",
  て: "te",
  と: "to",
  な: "na",
  に: "ni",
  ぬ: "nu",
  ね: "ne",
  の: "no",
  は: "ha",
  ひ: "hi",
  ふ: "fu",
  へ: "he",
  ほ: "ho",
  ま: "ma",
  み: "mi",
  む: "mu",
  め: "me",
  も: "mo",
  や: "ya",
  ゆ: "yu",
  よ: "yo",
  ら: "ra",
  り: "ri",
  る: "ru",
  れ: "re",
  ろ: "ro",
  わ: "wa",
  ゐ: "wi",
  ゑ: "we",
  を: "wo",
  ん: "n",
  が: "ga",
  ぎ: "gi",
  ぐ: "gu",
  げ: "ge",
  ご: "go",
  ざ: "za",
  じ: "ji",
  ず: "zu",
  ぜ: "ze",
  ぞ: "zo",
  だ: "da",
  ぢ: "ji",
  づ: "zu",
  で: "de",
  ど: "do",
  ば: "ba",
  び: "bi",
  ぶ: "bu",
  べ: "be",
  ぼ: "bo",
  ぱ: "pa",
  ぴ: "pi",
  ぷ: "pu",
  ぺ: "pe",
  ぽ: "po",
  ゔ: "vu",
  ぁ: "a",
  ぃ: "i",
  ぅ: "u",
  ぇ: "e",
  ぉ: "o",
  ゃ: "ya",
  ゅ: "yu",
  ょ: "yo",
  ゎ: "wa",
};

const DIGRAPH_KANA: Record<string, string> = {
  きゃ: "kya",
  きゅ: "kyu",
  きょ: "kyo",
  しゃ: "sha",
  しゅ: "shu",
  しょ: "sho",
  ちゃ: "cha",
  ちゅ: "chu",
  ちょ: "cho",
  にゃ: "nya",
  にゅ: "nyu",
  にょ: "nyo",
  ひゃ: "hya",
  ひゅ: "hyu",
  ひょ: "hyo",
  みゃ: "mya",
  みゅ: "myu",
  みょ: "myo",
  りゃ: "rya",
  りゅ: "ryu",
  りょ: "ryo",
  ぎゃ: "gya",
  ぎゅ: "gyu",
  ぎょ: "gyo",
  じゃ: "ja",
  じゅ: "ju",
  じょ: "jo",
  びゃ: "bya",
  びゅ: "byu",
  びょ: "byo",
  ぴゃ: "pya",
  ぴゅ: "pyu",
  ぴょ: "pyo",
  ふぁ: "fa",
  ふぃ: "fi",
  ふぇ: "fe",
  ふぉ: "fo",
  てぃ: "ti",
  でぃ: "di",
  うぃ: "wi",
  うぇ: "we",
  うぉ: "wo",
  しぇ: "she",
  じぇ: "je",
  ちぇ: "che",
  つぁ: "tsa",
  つぃ: "tsi",
  つぇ: "tse",
  つぉ: "tso",
};

function matchKanaAt(chars: string[], index: number): { romaji: string; len: number } | null {
  if (index + 1 < chars.length) {
    const pair = `${chars[index]!}${chars[index + 1]!}`;
    const digraph = DIGRAPH_KANA[pair];
    if (digraph !== undefined) return { romaji: digraph, len: 2 };
  }
  const single = SINGLE_KANA[chars[index]!];
  if (single !== undefined) return { romaji: single, len: 1 };
  return null;
}

/** 假名 → 黑本式罗马音（非假名字符原样保留）。 */
export function kanaToRomaji(input: string): string {
  const chars = Array.from(katakanaToHiragana(input));
  let out = "";
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i]!;
    if (ch === "っ") {
      const next = matchKanaAt(chars, i + 1);
      const head = next?.romaji.charAt(0) ?? "";
      if (head && /[bcdfghjklmnpqrstvwxyz]/.test(head)) out += head;
      i += 1;
      continue;
    }
    if (ch === "ー") {
      const vowel = out.match(/[aeiou](?=[^aeiou]*$)/);
      if (vowel) out += vowel[0];
      i += 1;
      continue;
    }
    const matched = matchKanaAt(chars, i);
    if (matched) {
      out += matched.romaji;
      i += matched.len;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

/** 长音/双元音松散化：toukyou → tokyo、raamen → ramen、sensei → sense。 */
function relaxRomaji(input: string): string {
  return input
    .replace(/ou/g, "o")
    .replace(/oo/g, "o")
    .replace(/uu/g, "u")
    .replace(/aa/g, "a")
    .replace(/ii/g, "i")
    .replace(/ee/g, "e")
    .replace(/ei/g, "e");
}

const SEPARATOR_RE = /[\s'’\-·・_]+/g;
const KANA_RE = /[\u3040-\u309f]/;
const LATIN_ONLY_RE = /^[a-z0-9\s'’\-·・_]+$/;

const NORMALIZE_CACHE_LIMIT = 10_000;
const HAYSTACK_CACHE_LIMIT = 12_000;
const PREPARED_QUERY_CACHE_LIMIT = 64;

const normalizeCache = new Map<string, string>();

/** Bounded memo for `normalizeSearchText` (pure function of the input string). */
export function clearSearchNormalizeCaches(): void {
  normalizeCache.clear();
  haystackCache.clear();
  preparedQueryCache.clear();
}

/** Diagnostic sizes for cache regression tests. */
export function searchNormalizeCacheSizes(): { normalize: number; haystack: number; query: number } {
  return {
    normalize: normalizeCache.size,
    haystack: haystackCache.size,
    query: preparedQueryCache.size,
  };
}

/** 综合归一化：NFKC/全角转半角 → 片假名转平假名 → 繁转简 → 小写。 */
export function normalizeSearchText(input: string): string {
  if (!input) return "";
  const cached = normalizeCache.get(input);
  if (cached !== undefined) return cached;
  const half = fullWidthToHalfWidth(input.normalize("NFKC"));
  const result = simplifyChinese(katakanaToHiragana(half)).toLowerCase();
  if (normalizeCache.size >= NORMALIZE_CACHE_LIMIT) normalizeCache.clear();
  normalizeCache.set(input, result);
  return result;
}

interface PreparedQuery {
  norm: string;
  compact: string;
  romaji: string;
  relaxedRomaji: string;
  latinOnly: boolean;
}

const preparedQueryCache = new Map<string, PreparedQuery | null>();

function prepareQuery(query: string): PreparedQuery | null {
  const cached = preparedQueryCache.get(query);
  if (cached !== undefined) return cached;
  const compute = (): PreparedQuery | null => {
    const trimmed = query.trim();
    if (!trimmed) return null;
    const norm = normalizeSearchText(trimmed);
    if (!norm) return null;
    const compact = norm.replace(SEPARATOR_RE, "");
    const romaji = kanaToRomaji(norm);
    return {
      norm,
      compact,
      romaji,
      relaxedRomaji: relaxRomaji(romaji),
      latinOnly: compact.length > 0 && LATIN_ONLY_RE.test(norm),
    };
  };
  const prepared = compute();
  if (preparedQueryCache.size >= PREPARED_QUERY_CACHE_LIMIT) {
    const oldest = preparedQueryCache.keys().next().value;
    if (oldest !== undefined) preparedQueryCache.delete(oldest);
  }
  preparedQueryCache.set(query, prepared);
  return prepared;
}

interface PreparedHaystack {
  h: string;
  hCompact: string;
  hasKana: boolean;
}

const haystackCache = new Map<string, PreparedHaystack>();

/** Cache normalized haystack fields so typing a query only computes the query side. */
function prepareHaystack(haystack: string): PreparedHaystack {
  const cached = haystackCache.get(haystack);
  if (cached !== undefined) return cached;
  const h = normalizeSearchText(haystack);
  const prepared: PreparedHaystack = {
    h,
    hCompact: h.replace(SEPARATOR_RE, ""),
    hasKana: KANA_RE.test(h),
  };
  if (haystackCache.size >= HAYSTACK_CACHE_LIMIT) haystackCache.clear();
  haystackCache.set(haystack, prepared);
  return prepared;
}

function matchPrepared(haystack: string, q: PreparedQuery): boolean {
  if (!haystack) return false;
  const { h, hCompact, hasKana } = prepareHaystack(haystack);
  if (!h) return false;
  if (h.includes(q.norm)) return true;
  if (q.compact && q.compact !== q.norm && hCompact.includes(q.compact)) return true;

  if (q.latinOnly) {
    if (!hasKana) return false;
    const hRomaji = kanaToRomaji(h);
    if (hRomaji.includes(q.compact)) return true;
    return relaxRomaji(hRomaji).includes(q.compact);
  }

  // 假名（或日中混排）查询 → 尝试命中拉丁/罗马音曲名。
  if (q.romaji !== q.norm) {
    const hRelaxed = relaxRomaji(h);
    if (h.includes(q.romaji) || hRelaxed.includes(q.romaji)) return true;
    if (q.relaxedRomaji !== q.romaji) {
      if (h.includes(q.relaxedRomaji) || hRelaxed.includes(q.relaxedRomaji)) return true;
    }
  }
  if (hasKana) {
    const hRomaji = kanaToRomaji(h);
    if (hRomaji.includes(q.romaji)) return true;
    if (relaxRomaji(hRomaji).includes(q.relaxedRomaji)) return true;
  }
  // 日文汉字 + 假名混排：尝试对两侧都转写后比较。
  if (q.romaji !== q.norm && hasKana) {
    const hRomaji = kanaToRomaji(h);
    if (hRomaji.includes(q.romaji) || relaxRomaji(hRomaji).includes(q.relaxedRomaji)) return true;
  }
  return false;
}

/**
 * 归一化查询匹配：空查询视为命中；支持简繁互通、全半角/大小写折叠、
 * 片假名↔平假名互通、罗马音↔假名互通。
 */
export function matchesNormalizedQuery(haystack: string, query: string): boolean {
  const prepared = prepareQuery(query);
  if (!prepared) return true;
  return matchPrepared(haystack, prepared);
}

/** 多字段辅助匹配：任一字段命中即返回 true；空查询返回 true。 */
export function matchesAnyNormalizedField(
  fields: ReadonlyArray<string | null | undefined>,
  query: string
): boolean {
  const prepared = prepareQuery(query);
  if (!prepared) return true;
  for (const field of fields) {
    if (field && matchPrepared(field, prepared)) return true;
  }
  return false;
}