# furina_flat 资产清单 — 扁平赛璐璐二次元芙宁娜主题

**Status: done** · 更新：2026-12-29（**v2**：按用户提供的《原神》官方 PV 截图重绘并替换沙龙三小只：乌瑟勋爵 / 海薇玛夫人 / 谢贝蕾妲小姐） · 范围：`<repo>`

11 张 RGBA 透明底 WebP 已全部生成、抠图、目检与页面实拍验收通过，供
`prototype/furina-flat-theme.html` 直接加载（白昼剧场 `pneuma` / 星夜独舞 `ousia` 两套主题）。
成品同名同步于 `assets/furina_flat/` 与 `public/assets/furina_flat/`（字节与 sha256 逐一相同）。

> **v2 范围说明**：本轮只重画并替换 `salon_usher.webp`、`salon_chevalmarin.webp`、`salon_crabaletta.webp` 三张（按用户官方 PV 截图参考：`refs/user_salon_trio_clean.png` + 3 张单人特写 `refs/user_ref_usher_octopus.png`、`refs/user_ref_chevalmarin_seahorse.png`、`refs/user_ref_crabaletta_crab.png`）。其余 8 张（hero_day / hero_night / chibi_play / chibi_pause / chibi_poke / chibi_empty / chibi_peek / salon_singer）**完全保留未动**，sha256 与 v1 一致（见下表）。同时更正角色对应关系：**海薇玛夫人＝水海马（chevalmarin）**、**谢贝蕾妲小姐＝重甲蟹（crabaletta）**（v1 清单里这两行的名称写反了，已改）。

---

## 1. 官方参考调研要点

开始生图前用联网图片/网页搜索核对过官方设定，参考图存于 `refs/`：15 张联网检索图 + 2 张对照拼图（`_sheet1.png`、`_sheet2.png`）+ v2 用户提供的《原神》官方 PV 截图 5 张（总图 `user_salon_trio_clean.png`、整帧 `user_salon_official_pv.jpg`、三张单人特写 `user_ref_usher_octopus.png`、`user_ref_chevalmarin_seahorse.png`、`user_ref_crabaletta_crab.png`）：

| 类别 | 文件 | 核对的设定要点 |
|---|---|---|
| 白衣长发（Pneuma 形态） | `ref_pneuma_white_longhair_1.jpg`、`ref_pneuma_white_longhair_2.jpg`、`ref_pneuma_close_portrait.jpg` | 银白长发带浅水蓝挑染、头顶呆毛；白底金边枫丹礼服、白色泡泡袖、浅水蓝领结 + 蓝宝石胸针、金蓝小皇冠/水滴发饰、腰侧浅蓝蝴蝶结 |
| 深蓝礼服短发（Ousia 形态） | `ref_ousia_dark_short_1.jpg`、`ref_ousia_official_reveal.jpg` | 银白带水蓝挑染齐肩微卷短发；右偏深蓝迷你小礼帽（浅水蓝缎带、金色尖冠饰、蓝花 + 白羽）；深蓝金扣宫廷短燕尾外套、白领结/白马甲、腰间浅蓝蝴蝶结 |
| 异色水滴瞳 | `ref_eyes_closeup.jpg`、`ref_eyes_closeup_2.jpg` | 观者左眼亮水蓝虹膜 + 深蓝滴状瞳孔，观者右眼深蓝/紫蓝虹膜 + 浅青滴状瞳孔，瞳孔内带水滴高光 |
| Q 版参考 | `ref_chibi_cake_wink.jpg`、`ref_chibi_cake_eat.jpg`、`ref_chibi_hat_head.jpg`、`ref_chibi_sheet.jpg` | 二头身圆润大圆头、大眼、小呆毛、迷你礼帽；官方表情包里有眯眼吃草莓蛋糕、眨眼、叉腰鼓腮等戏剧化表情 |
| 沙龙成员（v2 以用户官方 PV 截图为准） | 联网检索：`ref_salon_stage_official.jpg`、`ref_salon_trailer.jpg`、`ref_salon_fanart_group.jpg`、`ref_salon_crab.jpg`；用户官方 PV 截图：`user_salon_trio_clean.png`、`user_salon_official_pv.jpg`、`user_ref_usher_octopus.png`、`user_ref_chevalmarin_seahorse.png`、`user_ref_crabaletta_crab.png` | **乌瑟勋爵**＝超高深蓝绅士礼帽（帽身正中浅水蓝水滴形感叹号纹：上水滴下圆点；浅水蓝帽带；帽檐两端卷翘上扬）+ 深蓝小脸配纯白交叉眉纹/弯弯眯眼与白色八字绅士翘胡子 + 垂落的深蓝至浅蓝燕尾状触手（水蓝星光质感）。**海薇玛夫人**＝蓝白水光小海马：头顶深蓝蝴蝶结 + 正中亮青小圆珠；白色脸颊配弯弯闭眼长睫毛温柔微笑、额心白色水滴纹；深蓝扇贝花边小斗篷 + 白色小肚皮 + 两只小白手乖巧合在胸前 + 背后半透明浅蓝小翼 + 向内卷曲的海马尾巴。**谢贝蕾妲小姐**＝圆滚滚晶莹水蓝重甲蟹：头顶超大蓬松白色荷叶边蕾丝女仆帽（内衬水蓝扇贝纹）；甲壳正面深蓝波浪状笑脸纹路（+ 白色小叉腮红）；白蓝相间圆润大蟹钳，其中一只系深蓝星光蝴蝶结；白色荷叶边肚皮。**众水的歌者**＝带金冠的水蓝水精灵（伴小气泡）。三小只均为清澈晶莹的水蓝 + 深蓝 + 纯白水元素生物，**不含任何橙色**（PV 总图下方那只橙色野外螃蟹不属于沙龙成员，严禁入画） |

原型页 `prototype/furina-flat-theme.html` 的摆放位与配色（决定了构图与朝向）：

- `.app-frame` 最大 1280×760；主立绘框 **224×174**，贴横幅底边并向上"破框"（所以 hero 图底部必须齐平、顶留 6px 余量、人物面向略偏左）。
- 左下 Q 版卡 `.chibi-dock` **约 112×102**；歌词面板右下"扒边"位 `.peeking-chibi` **104×62**（底对齐面板底边）；空状态贴 `#emptyChibiSlot` **164×164**；进度条滑块沙龙骑手 **30×30 金边圆框内 26×26 图**（页面已把它从 22px 放大到 30px 方便展示细节）。
- 配色：白昼剧场 `#F5FAFF / #1C6FE3 / #C9A55C`；星夜独舞 `#0F1A2E / #4AA8FF / #DEC07C`，故所有成品都分别在浅底 `#F5FAFF` 与深底 `#0F1A2E` 上复核了边缘。
- 交互：`#btnPneuma` / `#btnOusia` 切换主题（pneuma 显示歌者、ousia 显示乌瑟）；`#btnSalonCycle` 轮换四成员；`#btnPlayPause` 切换 chibi_play ↔ chibi_pause；点 `#chibiDock` 触发 chibi_poke 2.2s；`#btnToggleEmpty` / `#btnLeaveEmpty` 切换空状态 chibi_empty。页面用 `mountArt()` 自动把 `<img>` 塞入容器替换 SVG fallback，加载 `../assets/furina_flat/*.webp`。

---

## 2. 成品清单（11 张 RGBA WebP，RGBA 8-bit，`quality=95, method=6, alpha_quality=100`）

| # | 文件 | 尺寸 | 体积 (B) | 定位模式 | 底行不透明像素 | alpha 零/半透明/实心 | 半透明边缘均值 `min(R,B)−G` | 封闭缝隙（已复核） | sha256 前 12 位 | 目检结论 |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | `hero_day.webp` | 720×560 | 153,788 | hero：顶留 6px、底齐平、水平居中 | 611 px | .465 / .038 / .497 | −14.41（无粉边） | 17,470 px / 30 处 | `648ada576333` | 白衣长发 + 浅水蓝挑染、金蓝小皇冠、金指挥棒（蓝晶尖）、微笑面向左，腰部以下齐平贴底；浅/深底均干净 |
| 2 | `hero_night.webp` | 720×560 | 97,432 | hero：顶留 6px、底齐平、水平居中 | 397 px | .645 / .019 / .336 | −0.90 | 5,575 px / 11 处 | `193d4c968fa0` | 深蓝燕尾礼服 + 短卷发 + 右偏迷你礼帽（金冠饰、蓝花、白羽）完整在画内；单手扶帽檐 + Wink；底齐平 |
| 3 | `chibi_play.webp` | 512×512 | 74,668 | center：四周 ≥12px | – | .590 / .021 / .390 | −3.93 | 133 px / 1 处 | `839372fa2e43` | 二头身蓝金耳机 + 举指挥棒打节拍，左右两颗扁平水蓝音符单独成连通域（3 个连通域：本体 + 2 音符） |
| 4 | `chibi_pause.webp` | 512×512 | 67,254 | center：四周 ≥12px | – | .612 / .017 / .371 | −0.96 | 229 px / 4 处 | `ef53a91439e0` | 开心眯眼双手捧草莓奶油小蛋糕，嘴角一点奶油；连帽顶迷你礼帽完整 |
| 5 | `chibi_poke.webp` | 512×512 | 64,830 | center：四周 ≥12px | – | .651 / .018 / .331 | +2.56 | 871 px / 8 处 | `0809693d8ab8` | 脸颊红扑扑、鼓嘴、双手叉腰傲娇，礼帽端正 |
| 6 | `chibi_peek.webp` | 512×320 | 48,508 | peek：左右各 ≥8px、顶留 6px、**底齐平** | 14 px（两只小手） | .532 / .023 / .445 | −0.63 | 0 | `0c7238de9d31` | 只露半个圆脑袋 + 两只水灵异色大眼 + 两只小手扒在最底行，底部无透明缝 |
| 7 | `chibi_empty.webp` | 512×512 | 60,600 | center：四周 ≥12px | – | .657 / .016 / .327 | +1.35 | 107 px / 2 处 | `df22919ff05d` | 双手捧金边空白小白瓷盘、眼眶含泪委屈眨眼；盘面无字无图案 |
| 8 | `salon_usher.webp` **（v2）** | 256×256 | 14,466 | center：左右 ≥10px、上下 10px（图 109×236 居中） | – | .745 / .024 / .232 | −12.70 | 0 | `75eda0c2db98` | **v2 按官方 PV 截图重绘**：乌瑟勋爵 —— 超高深蓝绅士礼帽（帽身正面浅水蓝水滴感叹号纹、浅蓝帽带、两端卷翘帽檐）、深蓝小脸 + 纯白交叉眉纹/弯弯眯眼 + 白色八字绅士翘胡子、垂落的深蓝→浅蓝燕尾状触手带星光闪点；深/浅底均无粉边 |
| 9 | `salon_chevalmarin.webp` **（v2）** | 256×256 | 16,628 | center：上下 10px（图 148×236 居中） | – | .689 / .026 / .285 | −16.58 | 0 | `1cd3745a4112` | **v2 按官方 PV 截图重绘**：海薇玛夫人（水海马）—— 蓝白水光小海马、头顶深蓝蝴蝶结 + 正中亮青小圆珠、白色脸颊弯弯闭眼长睫毛 + 温柔微笑、额心白水滴纹、深蓝扇贝边小斗篷、白色小肚皮、两只小白手合在胸前、背后半透明浅蓝小翼、卷曲海马尾巴 |
| 10 | `salon_crabaletta.webp` **（v2）** | 256×256 | 22,968 | center：左右 10px、上下 26px（图 236×204 居中） | – | .472 / .023 / .505 | −2.78 | 0 | `e1fd95a5f3fb` | **v2 按官方 PV 截图重绘**：谢贝蕾妲小姐（重甲蟹）—— 圆滚滚半透明水蓝重甲蟹、超大蓬松白色荷叶边蕾丝女仆帽（水蓝扇贝纹内衬）、甲壳深蓝波浪笑脸纹 + 白色小叉、白蓝大蟹钳 + 深蓝星光蝴蝶结、白色荷叶边肚皮 |
| 11 | `salon_singer.webp` | 256×256 | 22,512 | center：四周 ≥10px | – | .633 / .038 / .329 | −11.27 | 0 | `fab1273ea627` | 晶莹水蓝小水精灵 + 金色小冠 + 飘带，伴两枚小气泡（保留未动） |

> `alpha 零/半透明/实心` 为 `alpha<0.01 / 0.01≤alpha<0.99 / alpha≥0.99` 的面积占比。
> 所有 11 张四角 8×8 区域 `alpha` 最大值为 **0.0**（无角标、无文字、无杂尘）。
> `chibi_play` / `chibi_pause` 外套左襟各有一颗原画自带的小绿宝石扣饰，属服饰装饰，非抠图溢色。

原图与成品 sha256 一一核对：`public/assets/furina_flat/` 下 11 个同名文件与 `assets/furina_flat/` 完全一致（脚本校验）。

---

## 3. 原图（`raw/`，均为纯品红系单一背景、四角无角标）

| 原图 | 尺寸 | 体积 (B) | 说明 |
|---|---|---|---|
| `hero_day_raw.png` | 1741×1354 | 3,661,929 | 白衣长发举香槟金指挥棒、微笑回眸面向左 |
| `hero_night_raw.png` | 1741×1354 | 3,050,559 | v2 重绘：帽顶金冠饰与呆毛完整带边距（v1 帽顶被上缘裁切，已弃用） |
| `chibi_play_raw.png` | 1536×1536 | 2,959,456 | 耳机 + 指挥棒 + 两颗水蓝音符 |
| `chibi_pause_raw.png` | 1536×1536 | 2,827,882 | 眯眼吃草莓奶油蛋糕 |
| `chibi_poke_raw.png` | 1536×1536 | 3,189,796 | 鼓腮红脸叉腰 |
| `chibi_peek_raw.png` | 1942×1214 | 2,703,615 | 半脑袋 + 大眼 + 双手扒底边（底行原画自带裁切线） |
| `chibi_empty_raw.png` | 1536×1536 | 3,164,367 | 捧金边空白瓷盘委屈眨眼 |
| `salon_usher_raw.png` **（v2）** | 1536×1536 | 2,754,558 | 官方 PV 参考重绘：超高深蓝礼帽 + 水滴感叹号纹 + 白交叉眉/白八字翘胡 + 燕尾触手（品红底，四角 0 文字） |
| `salon_chevalmarin_raw.png` **（v2）** | 1536×1536 | 2,912,378 | 官方 PV 参考重绘：蓝白水海马 + 深蓝蝴蝶结亮青圆珠 + 深蓝花边斗篷 + 合十小白手 + 透明小翼（品红底，四角 0 文字） |
| `salon_crabaletta_raw.png` **（v2）** | 1536×1536 | 3,026,634 | 官方 PV 参考重绘：水蓝重甲蟹 + 白色蕾丝女仆帽 + 深蓝波浪笑脸纹 + 大钳深蓝星光蝴蝶结（品红底，四角 0 文字） |
| `salon_singer_raw.png` | 1536×1536 | 2,591,514 | 金冠水精灵 + 气泡 |

统一画风提示词方向：clean flat anime cel-shading, crisp dark-navy lineart, bright clear colors, pure magenta backdrop, zero text, zero watermark；角色身不出现品红/粉色服饰以避免与背景冲突。

---

## 4. 精加工流水线（`cutout_furina_flat.py`，numpy + Pillow，无 scipy/cv2 依赖）

1. **背景色场建模**：取 `s = min(R,B) − G`（品红度）直方图众数得背景品红度 `bg_s`，2 次多项式拟合逐像素背景色场 `B(x,y)`（残差约 1.5 灰阶），消除生图背景的轻微明暗渐变。
2. **柔性 Alpha 抠图**：`alpha = clip((bg_s·0.905 − s)/(bg_s·0.905 − 22), 0, 1)`，`alpha<0.05` 清零（去生图雾状残影），保留云边式柔和半透明过渡。
3. **反混合**：`F = (C − (1−α)·B)/α`，把半透明像素里混入的品红背景色扣掉。
4. **边缘去溢色（Color Decontamination）**：`α<0.985` 的边缘像素按距离权重把 G 提回、把 R/B 压回（`w_d = clip((0.985−α)/0.55, 0, 1)`），消除粉边；透明区隐藏 RGB 做 3×3 多次外扩 bleed（自 `α<0.30` 渐混），缩放/WebP 压缩时不再渗出底色。
5. **连通域去尘**：`alpha>0.15` 中面积 <48 px 的散点（`chibi_play` 64 个、`chibi_peek` 32 个等）一律清除。
6. **封闭洞处理**：`alpha<0.5` 且不与画布边界连通的区域，≤400 px 的小洞（发丝接缝、装饰缝）以周围颜色填实；更大的（发卷环、叉腰臂弯、蝴蝶结环、双马尾环内的透空）保留为真实镂空——见第 5 节复核。
7. **紧致裁剪 + 预乘 LANCZOS 缩放**：bbox 取 `α>0.5` 的实心轮廓外扩 3px 保留抗锯齿边；底齐平模式（hero / peek）**底边不外扩**，让画布最后一行落在实心像素上。
8. **画布摆放**：hero = 顶留 6px、底齐平、水平居中；peek = 左右 ≥8px、顶留 6px、底齐平；center = 四周留白（salon 10px，其余 12px）。
9. **导出**：WebP RGBA（`quality=95, method=6, alpha_quality=100`），写 `assets/furina_flat/` 并同步复制 `public/assets/furina_flat/`；同时输出浅底/深底/粉底/Alpha 诊断图（`__diag__/`，交付前已清理，重跑脚本会重建）。

复现命令（PowerShell，项目根目录）：

```powershell
python assets\furina_flat\cutout_furina_flat.py            # 全量 11 张（约 7–8 分钟，建议后台跑）
python assets\furina_flat\cutout_furina_flat.py hero_day   # 单张重跑
python assets\furina_flat\verify_furina_flat.py            # 自检，退出码 0 为全过
node scripts\capture-flat-theme.mjs                        # Playwright 双主题实拍
```

---

## 5. 自检结果（`verify_furina_flat.py`）

**RESULT: ALL CHECKS PASSED for 11 assets**（退出码 0；2026-12-29 清理诊断目录后复跑仍全过）

脚本检查项（逐张）：

- 文件存在；`public/assets/furina_flat/` 同名副本 sha256 一致；格式为 WEBP，模式 RGBA，尺寸等于目标尺寸。
- Alpha 有效性：透明区、半透明边、实心区占比均在合理区间（实心 >10%，避免空图/坏图）。
- 四角 8×8 区域 `alpha` 最大值 = 0（0 水印、0 文字、0 角标）。
- 构图：hero 与 peek 顶行为空、底行有实心像素（贴底齐平）；居中类四边均 ≥3px 不触边。
- 边缘去溢色：半透明边缘均值 `min(R,B)−G < 24`（负值或接近 0 = 已去粉）；透明区隐藏 RGB 同样不泛粉。
- 实心区 RGB 标准差 >25（非空白图）。
- 封闭透明区域复核（见下）。

### 5.1 "封闭透明区域"复核（曾被旧版脚本判 FAIL 的 10 项，已逐一放大目检）

旧版脚本简单要求"图内封闭透明区 = 0"，这对有发卷环、叉腰臂弯、蝴蝶结环的角色图属于误判。逐张放大复核（红=封闭透明，粉=外部背景，证据图见 `qa/holes_review_sheet1.png`、`qa/holes_review_sheet2.png`；全图红染总览 `qa/holes_overlay_all.png`）：

| 文件 | 封闭透明 | 实际位置（目检结论） |
|---|---|---|
| `hero_day` | 17,470 px / 30 处 | 双马尾发卷环内、臂弯与发束之间、腰后裙摆与发束夹缝——全是背景透空；白发/白衣/眼白内部 0 穿洞 |
| `hero_night` | 5,575 px / 11 处 | 扶帽手指缝、发卷与领口/肩章夹缝、燕尾下摆片间——真实透空 |
| `chibi_play` | 133 px / 1 处 | 举棒手臂下方与裙摆的夹缝 |
| `chibi_pause` | 229 px / 4 处 | 右侧发卷与脸颊/帽檐夹缝、左下衣摆与发梢小缝 |
| `chibi_poke` | 871 px / 8 处 | 叉腰两臂与腰身之间的三角缝、发卷与衣领夹缝（叉腰姿态必然透空） |
| `chibi_empty` | 107 px / 2 处 | 右侧发卷与衣领夹缝、盘沿下方小缝 |
| `salon_usher`（v2）/ `salon_chevalmarin`（v2）/ `salon_crabaletta`（v2）/ `salon_singer` / `chibi_peek` | 0 | —（v2 三只在 256 px 成品里封闭透明区均为 0：原图 usher 触手之间那处 1,533 raw px 的夹缝在成品中与外部背景连通，是正常透空而非封闭洞） |

结论：无一是白发、白衣、眼白或脸部被误抠穿洞；全部为美术上合理的背景透空。`verify_furina_flat.py` 的规则：**≥40 px 的连通封闭区视为结构透空（全部已目检）；<40 px 的零碎小缝（1–23 px）逐条列入 `REVIEWED_SMALL_GAPS` 回归白名单，任何新的、未复核的封闭透明区都会判 FAIL**；同时限制封闭透明总面积 < 画布 6%。v2 重绘三只后，已把 `salon_chevalmarin` 旧的 v1 白名单条目（20 px 卷发圈小孔）删除——三只新图不需要任何白名单条目。

### 5.2 目检记录（浅底 `#F5FAFF` / 深底 `#0F1A2E` 双底合成图 + Playwright 实拍）

- `hero_day`：白发 + 浅水蓝挑染、呆毛、金蓝小皇冠、异色水滴瞳、白底金边泡泡袖礼服、浅蓝领结 + 蓝宝石胸针、香槟金指挥棒（蓝晶尖）；腰部以下切平贴底；浅/深底边缘均无粉边，白发/袖口无洞。
- `hero_night`：v2 原图重抠后帽顶金冠饰、蓝花、白羽、呆毛全部在画内（顶 6px 余量）；右手扶帽檐、单眼 Wink；深蓝短燕尾 + 白领结 + 腰侧浅蓝蝴蝶结；底齐平。
- `chibi_play` / `chibi_pause` / `chibi_poke` / `chibi_empty`：二头身、大圆头、迷你礼帽完整；耳机、指挥棒、两颗音符、草莓奶油蛋糕、叉腰鼓腮、空白金边瓷盘均清晰；无溢色。
- `chibi_peek`：修正底边裁剪策略（底齐平模式底部不外扩 pad）后，两只小手落在画布最底行（第 320 行有 14 px 实心 + 抗锯齿），重跑自检通过；实拍中正好扒在歌词面板底边向上看。
- **沙龙三小只（v2，按官方 PV 截图重绘）**：
  - `salon_usher`（乌瑟勋爵）：超高深蓝绅士礼帽，帽身正面有浅水蓝水滴形感叹号纹（上水滴 + 下圆点），浅水蓝帽带，帽檐两端卷翘上扬；帽檐下深蓝小脸配纯白交叉眉纹、弯弯眯眼与白色八字绅士翘胡子；身体是多条垂落的深蓝→浅蓝渐变燕尾状触手，带细碎星光闪点与清透水光勾边。2× 放大（浅/深/白三底）目检无粉边、触手缝隙干净，见 `qa/salon_v2_zoom_light.png`、`qa/salon_v2_zoom_dark.png`。
  - `salon_chevalmarin`（海薇玛夫人，水海马）：蓝白水光小海马，头顶深蓝蝴蝶结 + 正中亮青色小圆珠；白色脸颊配弯弯闭眼的长睫毛与温柔微笑、额心白色水滴纹；深蓝扇贝花边小斗篷、白色小肚皮、两只小白手乖巧合在胸前、背后半透明浅蓝小翼、向内卷曲的海马尾巴（尾腹白条纹）。无粉边。
  - `salon_crabaletta`（谢贝蕾妲小姐，重甲蟹）：圆滚滚半透明水蓝重甲蟹，头顶超大蓬松白色荷叶边蕾丝女仆帽（内衬浅水蓝扇贝纹）；甲壳正面深蓝波浪状笑脸纹（旁带白色小叉）；白蓝相间圆润大蟹钳，其中一只系深蓝星光蝴蝶结；白色荷叶边肚皮。无粉边、白蕾丝边缘在深底上干净。
  - 三只均为清澈晶莹的水蓝 + 深蓝 + 纯白，**没有任何橙色**（未混入 PV 总图下方那只橙色野外螃蟹）。
  - 进度条滑块（30 px 金边圆框、内图 26 px）实拍放大目检（`visual-checks/flat_doubao/rider_zoom_v2.png`）：白昼歌者 → 乌瑟勋爵 → 海薇玛夫人 → 谢贝蕾妲小姐四枚逐一轮换均清晰可辨；星夜乌瑟深蓝礼帽在白底圆框（白昼）与深蓝圆框（星夜）上都可辨认（浅蓝帽带、感叹号纹、白胡子、浅蓝触手尖），名称徽章见 `rider_labels_v2.png`（乌瑟勋爵 / 海薇玛夫人 / 谢贝蕾妲小姐 / 众水的歌者，与原型页 `SALON_MEMBERS` 一致）。
- 四角与水印：11 张成品四角 alpha 全 0，无任何文字、签名、角标（v2 三张原图亦逐张四角检查 0 文字 0 水印）。

---

## 6. 原型页 CSS 修补（`prototype/furina-flat-theme.html`）

原页只有 SVG 的尺寸规则，真图 `<img>` 挂载后会按自然尺寸（512×320 / 512×512）撑爆版面；已补两段 CSS（仅样式，无逻辑改动）：

```css
/* .peeking-chibi 内（约 1283 行） */
.peeking-chibi svg,
.peeking-chibi img { display:block; width:100%; height:100%; object-fit:contain; object-position:center bottom; pointer-events:none; }

/* 空状态槽（约 1094 行） */
#emptyChibiSlot img { display:block; width:164px; height:164px; object-fit:contain; margin:0 auto; pointer-events:none; filter: drop-shadow(0 6px 10px rgba(28,111,227,.16)); }
```

同时 grep 确认原型页、脚本与清单内均无主题禁用字样。

---

## 7. Playwright 双主题实拍（`visual-checks/flat_doubao/`）

- 脚本：`scripts/capture-flat-theme.mjs`（playwright-core 1.66.1 + 本机 Chromium 内核，headless，viewport 1366×860，DSF 2，`prototype/furina-flat-theme.html`）。**v2 重绘后已重跑一遍**，全部 22 张实拍 PNG 与 `report.json` 均为最新结果。
- `report.json` 摘要：12 个交互步骤；`errors: []`；每步 `problemImgs` 均为 0；11 张资产全部在页面中真实挂载并按预期 `naturalWidth×naturalHeight` 解码（hero_day / hero_night 720×560，chibi_play / pause / poke / empty 512×512，chibi_peek 512×320，4 只 salon 256×256）。
- 关键挂载盒尺寸（CSS px）：`hero` 224×174 @ (749,127) 贴横幅底并向上破框；`chibi` 约 114×105；`chibi_peek` 104×62 @ (1202,706) 贴歌词面板底；`chibi_empty` 164×164 @ (554,391)；`salon rider` 图 26×26 @ (594,807)（30px 金边圆框内）。
- 实拍目检：白昼剧场（hero_day 破框出横幅顶、呆毛完整；chibi_play 耳机 + 音符完整；peek 扒边只露半个脑袋与异色大眼；歌者滑块）；星夜独舞（hero_night 礼帽金冠 + 呆毛高出横幅顶完整可见；乌瑟滑块；空状态 chibi_empty 深底无白边）；chibi_play ↔ chibi_pause ↔ chibi_poke 三态切换正常；空状态 `#emptyStage` 两主题排版居中无溢出；无裁头、无断手。
- **v2 滑块还原度放大目检**：从 `day_pneuma_player_salon*.png` / `night_ousia_player_salon*.png` 裁出 30px 滑块区域放大 3× 存为 `rider_zoom_v2.png`（5 格：白昼 歌者 / 乌瑟 / 海薇玛 / 谢贝蕾妲 + 星夜 乌瑟）与 `rider_labels_v2.png`（两主题各 3 次轮换的名称徽章）。结论：三小只在 30px 圆框里轮廓、主色与标志物（乌瑟的超高礼帽 + 白胡子、海马的深蓝蝴蝶结 + 亮青圆珠、重甲蟹的白蕾丝帽 + 波浪笑脸 + 深蓝蝴蝶结）均清晰可辨，未出现裁切或溢出圆框；徽章文字对应正确（乌瑟勋爵 / 海薇玛夫人 / 谢贝蕾妲小姐 / 众水的歌者）。

截图清单（22 张实拍 PNG + 2 张 v2 放大目检图 + `report.json`）：

| 主题 | 文件 |
|---|---|
| 白昼剧场 `pneuma` | `day_pneuma_home.png`、`day_pneuma_hero_banner.png`、`day_pneuma_lyric_peek.png`、`day_pneuma_player_salon.png`、`day_pneuma_player_salon_1.png`、`day_pneuma_player_salon_2.png`、`day_pneuma_player_salon_3.png`、`day_pneuma_chibi_play.png`、`day_pneuma_chibi_pause.png`、`day_pneuma_chibi_poke.png`、`day_pneuma_empty.png`、`day_pneuma_empty_stage.png` |
| 星夜独舞 `ousia` | `night_ousia_home.png`、`night_ousia_hero_banner.png`、`night_ousia_lyric_peek.png`、`night_ousia_player_salon.png`、`night_ousia_player_salon_1.png`、`night_ousia_player_salon_2.png`、`night_ousia_player_salon_3.png`、`night_ousia_chibi_play.png`、`night_ousia_empty.png`、`night_ousia_empty_stage.png` |
| 报告 | `report.json` |
| v2 滑块放大目检 | `rider_zoom_v2.png`、`rider_labels_v2.png` |

（`night_ousia_chibi_pause.png` / `night_ousia_chibi_poke.png` 未单独截，切换逻辑与白昼共用同一 DOM 与 `syncChibi()`，白昼已逐态实拍验证。）

---

## 8. 目录结构

```
<repo>\
├─ assets\furina_flat\
│  ├─ MANIFEST.md                ← 本文件
│  ├─ hero_day.webp / hero_night.webp
│  ├─ chibi_play.webp / chibi_pause.webp / chibi_poke.webp / chibi_empty.webp / chibi_peek.webp
│  ├─ salon_usher.webp / salon_chevalmarin.webp / salon_crabaletta.webp / salon_singer.webp
│  ├─ cutout_furina_flat.py      抠图流水线（11 项 ASSETS 配置）
│  ├─ verify_furina_flat.py      自检脚本（含封闭透明区回归白名单）
│  ├─ raw\                      11 张品红底原图 *_raw.png（其中 3 张沙龙为 v2）
│  ├─ refs\                     官方参考：联网检索 15 张 + 2 张对照拼图 + 用户官方 PV 截图 5 张（user_*）
│  └─ qa\                       目检证据 5 张：封闭透明区复核 3 张（holes_review_sheet1/2.png、holes_overlay_all.png）+ 沙龙 v2 放大目检 2 张（salon_v2_zoom_light.png、salon_v2_zoom_dark.png）
├─ public\assets\furina_flat\   11 张同名成品 WebP（与上面字节/sha256 一致）
├─ prototype\furina-flat-theme.html（+2 段 img 尺寸 CSS；SALON_MEMBERS 已更正 海薇玛夫人=海马 / 谢贝蕾妲小姐=重甲蟹；滑块 30px）
├─ scripts\capture-flat-theme.mjs
└─ visual-checks\flat_doubao\   22 张实拍 PNG + 2 张滑块放大目检 PNG + report.json
```

临时目录 `assets/furina_flat/__diag__/`、`tmp_diag/`、`tmp_v2/`（存放过旧版 hero_night v1、旧版沙龙三只 v1 原图与调试图）均已清理；重跑抠图脚本会重建 `__diag__/`。

---

## 9. v2 变更记录（2026-12-29，官方 PV 截图重绘沙龙三小只）

| 项目 | v1（已弃用） | v2（现行） |
|---|---|---|
| `salon_usher` 乌瑟勋爵 | 金扣带礼帽 + 白领结的圆蓝章鱼（21,112 B，`9936258228cb`） | 超高深蓝礼帽（浅水蓝水滴感叹号纹、浅蓝帽带、卷翘帽檐）+ 白交叉眉纹/白八字翘胡的深蓝章鱼 + 燕尾状星光触手（**14,466 B，`75eda0c2db98`**） |
| `salon_chevalmarin` 海薇玛夫人 | 淡蓝海马 + 蓝金蝴蝶结（18,046 B，`53b567a9745a`；v1 清单曾误标为"谢贝蕾妲小姐"） | 蓝白水海马 + 深蓝蝴蝶结亮青圆珠 + 白脸闭眼长睫毛 + 深蓝扇贝斗篷 + 合十小白手 + 透明小翼（**16,628 B，`1cd3745a4112`**） |
| `salon_crabaletta` 谢贝蕾妲小姐 | 水蓝萌蟹 + 金冠 + 蓝色蝴蝶结（19,406 B，`d91e5ee0dfb4`；v1 清单曾误标为"海薇玛夫人"） | 圆滚滚水蓝重甲蟹 + 白色蕾丝女仆帽 + 深蓝波浪笑脸纹 + 白蓝大蟹钳 + 深蓝星光蝴蝶结（**22,968 B，`e1fd95a5f3fb`**） |
| 其余 8 张 | — | **完全未动**（hero_day `648ada576333`、hero_night `193d4c968fa0`、chibi_play `839372fa2e43`、chibi_pause `ef53a91439e0`、chibi_poke `0809693d8ab8`、chibi_peek `0c7238de9d31`、chibi_empty `df22919ff05d`、salon_singer `fab1273ea627` 全部与 v1 相同） |

v2 生图输入：参考图 3 张单人特写（经上传后作为图生图参考）——`user_ref_usher_octopus.png`、`user_ref_chevalmarin_seahorse.png`、`user_ref_crabaletta_crab.png`；生成后原图下载自 `https://aka.doubaocdn.com/s/rU9aCBBZaz`（usher）、`https://aka.doubaocdn.com/s/CL1KYYV8Vn`（chevalmarin）、`https://aka.doubaocdn.com/s/ghaP7d8b7k`（crabaletta），均为 1536×1536 RGB PNG 品红底；随后只对这三只执行 `python assets\furina_flat\cutout_furina_flat.py salon_usher salon_chevalmarin salon_crabaletta` 覆盖 `assets/furina_flat/` 与 `public/assets/furina_flat/`，再跑 `verify_furina_flat.py`（11 项全过，退出码 0）与 `node scripts\capture-flat-theme.mjs`（errors []、problems 0）。