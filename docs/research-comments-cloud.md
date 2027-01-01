# FurinaNCM 评论功能与音乐云盘只读调研报告

> 调研对象：`D:\Gemini work\FurinaNCM`，分支 `main`，基线提交 `2ce45ac8aafcbbeeeb5fb2272b57dd756d6558e5`（2027-01-01 11:16:21 +08:00）。
>
> 调研方式：仓库静态阅读 + Rust/React 调用链核对 + 第三方公开逆向资料交叉核对。**没有连接真实网易云账号，没有执行上传、评论写入或任何联网冒烟；没有修改 `src/`、`src-tauri/`，没有执行 `git commit` / `git push`。** 本文件是唯一交付物。
>
> 证据口径：
> - 仓库事实以基线提交为准，格式为 `相对路径:行号`。
> - 调研开始时工作树干净；调研期间（13:15–13:19）检测到其他并行操作产生的未提交修改：`DELIVERY.md`、`src/components/ImmersiveBackdrop.module.css`、`LyricPanel.{tsx,module.css}`、`PlayerBar.{tsx,module.css}`。这些改动不是本任务产生的，本报告未将其作为结论依据，也未回滚它们；若这些文件后续行号变化，以 `git show 2ce45ac8:<path>` 为准。
> - 网易云评论和部分云盘接口没有面向个人开发者的稳定官方公开契约，公开资料均为逆向/社区实现。文中“已核实”指“已对公开源码/文档静态核实”，不等于官方保证；所有写操作、真实响应字段、上限和风控码都必须用测试账号联调确认。

## 0. 核心结论

1. **评论功能在仓库中完全不存在。** `src/`、`src-tauri/src/`、测试、类型、命令注册、设计文档均无歌曲/歌单/专辑/MV 评论、热门评论、楼层回复、点赞、发表或删除实现；命中的 `comment/reply/thread` 都是注释、歌词翻译、MPV 回调、线程或 CSS 命名。
2. **评论接口只能作为“非契约接口”接入。** 推荐首版只做匿名只读：`/comment/new`（新版统一列表，按推荐/热门/最新排序）+ `/comment/floor`（楼层），统一规范化到内部 DTO；写操作后置，且必须登录、显式确认、失败保留草稿、不得自动重试。图片评论没有核实到标准字段，首版不做；表情先按正文原样显示。
3. **FurinaNCM 现有 `post_eapi` 不能直接当作 NCM 的完整 eapi 实现使用。** 仓库实现只做路径+参数的 eapi 加密，目标域名为 `interface.music.163.com`；公开 NCM 4.34.1 的 eapi 还会在明文中放设备/会话 `header`、使用 App UA、目标为 `interfacepc.music.163.com`。接新版评论接口前要么补齐这层适配并回归现有搜索回退，要么先用旧 weapi 只读接口。
4. **音乐云盘不是“从零开始”，而是“有可用骨架、缺生产级闭环”。** 已有列表/容量、单曲删除、手工匹配、串行上传队列、MD5 秒传、NOS 4 MiB 分片、发布入库、Windows 多选文件对话框、双主题页面和演示状态机；但**没有云盘专用播放取流、取消匹配、批量删除/匹配、队列持久化、断点续传、自动重试、配额硬校验、全量搜索/排序、本地-cloud 关联**。
5. **云盘最该先修的不是“再加功能”，而是“如实反馈结果 + 状态一致”。** 响应 `code` / `matched` / `needUpload` 多处采用宽松缺省；`cloud_match` 已匹配但详情失败时前端仍显示成功；删除失败时弹窗仍关闭；成功 toast 不会自动消失；云盘 store 没有请求序号且存在 `offset = tracks.length` 漂移；`refresh` 在已加载超过 100 首时会截断列表。附带的 `cloud_match` 覆盖旧匹配无警告、匹配后云盘文件音质标签被官方标签覆盖、播放链路丢失“这是云盘文件”的来源语义，都会让用户误判。
6. **云盘推荐分期：**
   - **P0（先做，低风险）**：严格响应校验、如实 toast/删除失败、请求代次、取消匹配、区分“改绑/取消匹配”、不覆盖云盘文件音质标签、容量/文件入队预检。
   - **P1（MVP）**：当前已加载列表的搜索/筛选/排序、行多选与批量删除确认、全量搜索的显式入口、匹配建议、队列去重与格式拒绝、自动重试开关、失败定位。
   - **P2（核心体验）**：云盘音源播放与音质回退、来源徽标、取消/重试真实协作、持久化恢复、上传事件推送、与本地曲库/下载索引关联。
   - **P3（进阶）**：分片续传、批量匹配/批量删除 API（先联调确认）、自动匹配高置信候选、封面/元数据编辑、迁移旧数据与观测指标。

---

# A. 评论功能

## A1. 当前仓库核查

### A1.1 结论表

| 检查项 | 结果 | 说明 |
|---|---|---|
| 评论类型/接口封装 | 无 | 无 `Comment` / `CommentPage` / `CommentItem` / `comments.rs` |
| Tauri 命令与注册 | 无 | `src-tauri/src/commands/mod.rs:1-7` 只有 auth/cloud/discover/downloads/library/player/settings；`main.rs:680-772` 注册列表无评论命令 |
| Zustand store / 组件 / 菜单入口 | 无 | `src/stores` 无 comments；`src/components`、`src/views` 无评论页或面板 |
| 评论数/评论入口字段 | 无 | `Track`、专辑、歌单、云盘模型均未暴露评论数或 comment thread id |
| API 端点 | 无 | `SPEC.md:137-157` 的接口映射无 comment 端点；`src-tauri/src/api/music.rs` 无评论请求 |
| 测试 | 无 | 无评论 Rust/TS 测试或 fixture |
| 文档/TODO/占位 | 无 | README、DESIGN、ROADMAP、AGENT_MAP、HANDOVER、DELIVERY 均无评论功能规划或占位 |
| i18n | 无 | 无 i18n 依赖/资源；现有文案全部内联中文，新增评论直接遵循这一风格 |

容易误判的命中：

- `src-tauri/src/audio/mpv_ffi.rs:43` 的 `reply_userdata` 是 libmpv 事件回调字段；
- `src-tauri/src/audio/eq.rs:716` 的 `# only comment`、`lyric/ttml.rs:235` 的 XML comment、`storage/playlist_backup.rs:523,543,549` 的 M3U 注释行都与社交评论无关；
- `src/` 中大量 `preview` 包含 `review` 子串；`thread` 命中均为线程（如 `main.rs:434,457`）；
- `installer/furina-ncm.iss:60-61` 的 `Comment:` 是 Inno Setup 快捷方式元数据。

**影响：** 评论是纯新增模块，需要从 `api/comment.rs`、`commands/comment.rs`、`models.rs`、`main.rs` 注册、前端 store/面板一路新建，不能复用已有“半成品”。

### A1.2 现有调用风格（新模块应遵循）

- **环境分流：** 组件/store 先用 `isTauri()`（`src/lib/env.ts:1-3`）判断桌面端；非 Tauri 浏览器走 demo 回退。
- **直接 invoke：** 没有统一前端 API 层；如 `src/stores/cloud.ts:94,153,203,360,408`、`src/views/Cloud.tsx:172-177`，直接 `invoke<T>("snake_case_command", { camelCaseArg })`。
- **返回类型：** Rust 端返回 `Result<Model, String>`；序列化字段沿用 snake_case（如 `CloudPage.used_bytes`、`CloudUploadTask.song_id`），前端 TS 类型与之一致。**新的评论模型也应保持 snake_case 返回字段，命令参数仍由 Tauri 做 camelCase ↔ snake_case 映射。**
- **竞态守卫：** 数据请求组件通常用 requestId/seq；例如 `src/stores/history.ts` 的请求序号写法。云盘 store 反而缺失，见 B1.10。
- **Rust 命令：** 模块在 `commands/mod.rs` 声明；`main.rs:680-772` 的 `tauri::generate_handler!` 追加命令名；自定义命令不需要逐条写 capabilities。
- **网络层：** `ApiClient::post_weapi/post_eapi/post_linuxapi`（`src-tauri/src/api/client.rs:222-295`）共享同一个 320 ms 启动间隔闸门（`client.rs:81-87,198-207`）。评论若走同一 ApiClient，翻页/点赞/搜索会与播放 URL 解析共享限速锁，必须避免 UI 连续翻页或输入联想放大请求。

## A2. 网易云评论 API 工程要点（非官方，必须联调）

### A2.1 资料版本与可信度

- 主要参考 NCM（`NeteaseCloudMusicApi`）4.34.1 的 npm 包源码/文档（社区维护的逆向 HTTP 包装，2026 仍可用且非网易官方）。
- 用 NCM 4.34.1、2025 年备份镜像、go-musicfox 2026 评论方案、hana-music-api schema、NeriPlayer mapper 相互校验。
- **版本差异确实存在：**
  - eapi 域名：4.34.1 为 `interfacepc.music.163.com`，旧镜像为 `interface.music.163.com`；
  - 写接口：NCM 仍走 weapi 旧 `/api/resource/comments/{add,reply,delete}`；2026 第三方客户端记录新版写操作优先走 xeapi/interface3，失败回退 weapi；
  - 网页抓包还出现 `/weapi/comment/resource/comments/get`，与 NCM `/comment/new` 不是同一路径。暂不作为 MVP 依赖。
- 因此下面写“主路径”时，指的是 **NCM 4.34.1 当前实现的参考路径**，不是官方稳定契约。

### A2.2 资源类型与 threadId 前缀

来源：NCM 4.34.1 `util/config.json`、`module/comment_new.js`。

| `type` | threadId 前缀 | 资源 | FurinaNCM 现状 |
|---:|---|---|---|
| 0 | `R_SO_4_` | 歌曲 | `Track` 已有 id，可立即接 |
| 1 | `R_MV_5_` | MV | 仓库无 MV 视图（`ROADMAP_TODO.md:198-220` 仍是 P3/不做范围），可后置 |
| 2 | `A_PL_0_` | 歌单 | 有歌单详情；联调优先取详情返回的 `commentThreadId` 校验 |
| 3 | `R_AL_3_` | 专辑 | 有 `Album` 视图，可接 |
| 4 | `A_DJ_1_` | 电台节目 | 本项目无电台页面，暂不支持 |
| 5 | `R_VI_62_` | 视频 | 暂不支持 |
| 6 | `A_EV_2_` | 动态；需完整 threadId | 暂不支持 |
| 7 | `A_DR_14_` | 电台 | 暂不支持 |

注意：另有第三方 Android 实测把歌单写作 `R_PL_5_`，与 NCM 的 `A_PL_0_` 冲突；缺少同一请求上下文，不能据此推翻 NCM。**最稳妥的实现是：资源详情若带 `commentThreadId` 就用它，否则按 NCM 表拼接；首次联调记录实际 threadId。**

### A2.3 读取接口

#### （1）新版统一列表：`/comment/new`

NCM 本地路由 `/comment/new`；源码 `module/comment_new.js` 内部请求 `/api/v2/resource/comments`，默认 `crypto` 走 eapi。4.34.1 实际目标为 `https://interfacepc.music.163.com/eapi/v2/resource/comments`，旧版为 `interface.music.163.com`。请求为 form：`params=<大写HEX>`。

明文主体（NCM 4.34.1）：

```json
{
  "threadId": "R_SO_4_<id>",
  "pageNo": 1,
  "showInner": true,
  "pageSize": 20,
  "cursor": "0",
  "sortType": 99
}
```

- `sortType`: `99` 推荐（NCM 把传入的 `1` 归一化为 `99`）；`2` 热度；`3` 最新/按时间。
- 第一页：`pageNo=1`、`sortType=99|2` 可不传/由包装器生成 cursor；`sortType=3` NCM 默认 `cursor="0"`。
- 推荐/热度的 NCM 包装器会合成 `cursor = (pageNo-1)*pageSize` 或 `normalHot#...`，**业务代码不要自己拼**；只递增 `pageNo`。
- 最新排序：后续页必须把上一页响应的 `data.cursor` 传回，且最好由返回的游标决定；同时页码递增。
- 典型响应：`data.comments[]`、`data.cursor`、`data.hasMore`、`data.totalCount`，部分场景可能有 `data.hotComments`。旧根结构兼容见 A2.4。
- 阅读通常不要求登录；**匿名可读是社区文档标注，仍需在目标的当前服务端确认。**

#### （2）旧版分类列表（weapi，可用于兼容/兜底）

NCM 的本地路由与内部路径对应如下；内部 `/api/...` 经 weapi 包装后实际发到 `music.163.com/weapi/...`：

| 功能 | 内部 weapi 路径 | 请求字段 |
|---|---|---|
| 歌曲评论 | `/weapi/v1/resource/comments/R_SO_4_{id}` | `rid=<id>`、`limit`、`offset`、`beforeTime` |
| 专辑评论 | `/weapi/v1/resource/comments/R_AL_3_{id}` | 同上 |
| 歌单评论 | `/weapi/v1/resource/comments/A_PL_0_{id}` | 同上 |
| MV 评论 | `/weapi/v1/resource/comments/R_MV_5_{id}` | 同上 |
| 独立热门 | `/weapi/v1/resource/hotcomments/{threadId}` | `rid=<id>`、`limit`、`offset`、`beforeTime` |

参数默认：`limit=20`、`offset=0`、`beforeTime=0`。旧响应可能是根级 `comments` / `hotComments`，分页为 `total` / `more` / `moreHot`；`hotComments` 在越界页等场景可能缺失，不应强依赖。

#### （3）楼层回复：`/comment/floor`

NCM 内部路径 `/weapi/resource/comment/floor/get`，weapi；请求字段：

```json
{
  "parentCommentId": 1438569889,
  "threadId": "R_SO_4_<id>",
  "time": -1,
  "limit": 20
}
```

- 首屏 `time` 可省略或按 NCM 模块默认 `-1`；go-musicfox 文档示例首屏为 `0/空`，存在资料差异，**首屏实际值需要联调**。
- 后续页传上一页的 `time` 或响应 `data.time`；兼容实现也读取 `data.cursor`。
- 响应：`data.comments[]`、`data.more` 或 `data.hasMore`、`data.time` 或 `data.cursor`、`data.totalCount`。
- 楼中楼只有一层：顶层评论 + 回复列表；`beReplied` 只是“回复 @谁”的引用上下文，不是可无限展开的树。

#### （4）为阅读 API 准备的最小适配器

建议新建 `api/comment.rs`，把协议差异全部收在内部：

- 入参只有 `CommentResourceKind + resourceId + CommentSort + opaque cursor + limit`；
- 优先新版统一列表（如果已完成 eapi 适配），失败按“鉴权/风控不重试，其他结构/路径失败才降级”回退旧 weapi；
- 榜单结果统一映射成 `CommentPage`；旧根/新 `data` 两种响应都解析；
- 按 `commentId` 去重，游标不前进、空页、`has_more=false` 都停止；
- 页大小首版固定 `20`，不要假设 100/1000 的上限；公开资料对上限互相矛盾。

### A2.4 评论字段与兼容映射

综合 NCM/新 schema/go-musicfox mapper，当前可依赖的字段如下（均为“社区观察”，不是官方 schema）：

| 上游字段 | 类型 | 规范化建议 |
|---|---|---|
| `commentId` | number，可能超过 JS 安全整数 | Rust `u64`；TS 中若展示/作为 key，优先字符串化保存，命令参数用 number 时注意超大 id |
| `content` | string | 原样保留纯文本；**只做纯文本渲染或严格分词，不解释 HTML** |
| `time` | 毫秒时间戳 | `i64`；前端用本地时区格式化；`timeStr` 可选，不作为主依据 |
| `likedCount` | number | 非负整数，缺失为 0 |
| `liked` | bool/缺失 | 匿名/旧接口缺失为 false |
| `replyCount` | number，可能缺失 | 优先顶层 `replyCount`，缺失回退 `showFloorComment.replyCount`，仍缺失为 0 |
| `showFloorComment` | 可选对象 | 可读取 `replyCount`/`showReplyCount`；是否含预览回复数组待联调，首版不依赖预览 |
| `ipLocation` | 对象 `{location, userId}`；旧数据可能是 string | 统一取 `location` 字符串，空则空串；**只展示省级属地，不要声称完整 IP，也不要用它做风控/地理推断** |
| `user.userId` | number | `u64`；用于判断“是否本人评论”，缺失按 0 |
| `user.nickname` | string | 空值显示“已注销用户”或“未知用户” |
| `user.avatarUrl` | string | 空值用本地默认占位；仅加载 `https` 或受控域名，失败回退 |
| `vipRights` / `avatarDetail` / `followed` / `mutual` / `pendantData` 等 | 可选 | 首版不展示/不做会员画像，减少不必要的数据依赖 |
| `beReplied[]` | 引用数组 | 取 `beRepliedCommentId`、`content`、`user.nickname`、`status`；`status=-5`/内容空视为已删除；只作引用提示 |
| `parentCommentId` | number | 顶层通常 0、楼层>0；是否所有接口都返回待联调 |
| `richContent` | 可选 string | 格式不明；**不能假定是图片数组**，首版忽略 |
| `status` | number | 第三方常见 -5 表示已删除；其他值语义未核实，不做强判断 |
| 图片字段 | **未核实** | 社区 mapper 没有网易云评论图片数组；NCM `/comment` 写参数也只有 `content`。**首版按不支持图片处理**，不能编造 `pictures` 字段 |

其他：

- **表情：** 网易云正文常见 `[名称]` 文本占位符（如 `[大哭]`），不是独立字段；旧 59 项映射表已跟不上新表情。首版直接把 `content` 原文渲染为用户可见文本，后续可做“白名单映射到本地/官方表情资源，未知原样保留”。不要因为识别表情而丢失方括号文本。
- **时间：** `time` 按毫秒处理；`timeStr` 可能是“刚刚/昨天”等展示文本，不能用于分页（分页用 `time`/`cursor`）。相对时间在 UI 层基于本机时间计算，并定期刷新；渲染层测试固定时间。
- **楼层回复：** 回复对象可用 `beReplied[0].user.nickname` 显示“回复 @xxx”，但楼层列表里的父子关系以 `parentCommentId` 和接口为准；空楼层不能一直显示“加载中”。
- **文本安全：** React 默认转义，禁止 `dangerouslySetInnerHTML`；评论中的链接、@、`[表情]` 解析必须是生成 React 节点的白名单 tokenizer，不允许直接把 UGC 当 HTML/JSX。

### A2.5 分页语义与坑

1. **旧的 offset 分页不稳定：** `limit/offset` 在评论持续新增、热评变化、同一评论被移动时会重复/漏项；NCM 文档说超过 5000 条时用 `before`（上游 `beforeTime`，取上一页最后一条 `time`），社区另称旧接口 offset 有 1000 上限。**阈值和上限均待联调确认**，适配器不要硬编码某个数字。
2. **新版三种排序不共用游标：** `sortType=3` 的 cursor 来自响应；`sortType=99/2` 由包装器按 `pageNo` 合成。切换 tab 必须清空旧 cursor、旧列表、旧请求代次。
3. **楼层首屏差异：** NCM 默认 `time=-1`，go-musicfox 文档写 0/空；社区数据存在 `data.time` 与 `data.cursor` 两种。**首屏值作为待联调项；后续只采用该次响应字段。**
4. **停止条件：** 空页、`has_more=false`、响应无有效游标、游标与上次相同、本页去重后没有新增（避免死循环）；`has_more=true` 但空页最多重试一次并提示。
5. **页大小：** 默认 20；公开资料关于最大 100/1000 的说法不一致，首版不放大。
6. **本地状态：** 每次列表刷新重新从第一页取，写操作之后仅重取受影响页；回复成功的刷新保留楼层展开状态；缓存用 `(resource kind,id,sort)` 作 key，切换资源不得串数据。

### A2.6 写操作接口（后置，功能开关默认关闭）

| 操作 | NCM 路由/参数 | 上游 weapi（旧路径） | 备注 |
|---|---|---|---|
| 点赞 | `/comment/like`：`id/type/cid/t=1` | `/weapi/v1/comment/like`：`threadId/commentId` | 必须登录 |
| 取消赞 | `/comment/like`：同上，`t=0` | `/weapi/v1/comment/unlike` | 必须登录 |
| 发表 | `/comment`：`t=1`、`id/type/content` | `/weapi/resource/comments/add`：`threadId/content` | 必须登录；风控失败率高 |
| 回复 | `/comment`：`t=2`、`id/type/commentId/content` | `/weapi/resource/comments/reply`：`threadId/commentId/content` | 回复对象是目标评论 id；不是新建另一棵树 |
| 删除 | `/comment`：`t=0`、`id/type/commentId` | `/weapi/resource/comments/delete`：`threadId/commentId` | 仅本人评论；需二次确认；服务端最终校验 |

注：

- 上游 `threadId` 对歌曲/专辑/歌单/MV 为“前缀+id”；对动态直接传完整 threadId。评论 DTO 不暴露动态。
- NCM 4.34.1 仍用旧 weapi 写；2026 社区客户端记录新写操作可能走 **xeapi / `interface3.music.163.com`**，并受易盾 token / CheckToken 影响。**在目标账号验证前，不把自动发表评论作为首发核心能力。**
- 145 字/140 字限制：社区客户端普遍在输入层限制 140 字；服务端实际限制、字符 vs 字节 vs grapheme、表情占位符如何计数均待联调。前端按用户感知字符（grapheme）计数、后端再做一次保守 `chars().count() <= 140` 校验；不要按 UTF-8 字节截断（会切坏中文/emoji）。服务端若返回超长错误，直接显示可读提示。
- 删除返回、点赞返回的精确 JSON 字段未统一核实：后端只承诺“成功/业务错误 + 可选最新计数”，不凭猜测构造新计数；前端乐观更新后，以刷新当前页/接口返回为准。

### A2.7 weapi / eapi 与登录态

**weapi（FurinaNCM 已有）：**

- POST `https://music.163.com/weapi/<path>`；form `params=<Base64>&encSecKey=<hex>`；
- 加密对象是 JSON，含 `csrf_token`；FurinaNCM `client.rs:209-249` 会把 Cookie 里的 `__csrf` 注入 body 与 URL query，再调用 `crypto::weapi_encrypt`。
- `MUSIC_U` + `__csrf` 是登录关键；评论读通常不需要登录，点赞/写必须登录。

**eapi（FurinaNCM 目前只实现了一部分）：**

- 4.34.1 目标 `https://interfacepc.music.163.com/eapi/...`（旧版 `interface.music.163.com`）；form 只有 `params=<大写HEX>`；
- 公开实现会在明文 JSON 注入 `header`：`osver/deviceId/os/appver/versioncode/.../__csrf/channel/requestId`，有 `MUSIC_U` 时还要带 `MUSIC_U`，并使用 App UA；部分实现可选 `e_r`、`NMTID`、`X-antiCheatToken`。
- 仓库 `post_eapi`（`client.rs:261-277`）只是 `crypto::eapi_encrypt(url, &params)` 后向 `interface.music.163.com` 发 form；`crypto.rs:216-224` 无 `header` 组装，默认 UA 为桌面 Web UA（`client.rs:58-72`）。**所以接 `/eapi/v2/resource/comments` 前要新增/扩展 eapi 传输：**
  - 不要改坏现有 `post_eapi` 的搜索回退调用；
  - 为评论实现带设备头/App UA/可能 NMTID 的专用发送函数或给 `ApiClient` 增加 `post_eapi_app`，并加只发往测试 fixture 的单元测试；
  - 目标域名和是否必须 `header` 以目标环境实测为准。
- 若希望评论首版严格不改传输层：先只接旧 weapi 的列表/热门/楼层（读路径验证容易），暂不承诺“最新排序”和写操作；eapi 适配完成后切换统一列表。

**登录态要求：**

| 操作 | 预期登录要求 | 处理 |
|---|---|---|
| 列表/热门/最新/楼层 | 通常匿名可读 | 不强制登录；若真实响应要求登录，显示空态 + 登录入口，不反复重试 |
| 点赞/取消赞 | 必须 | 未登录不发送；打开登录弹窗（`library` store 已有 `openLoginModal`） |
| 发表/回复/删除 | 必须 | 登录前禁用输入；删除仅自己评论；错误码 301 统一引导登录 |

`MUSIC_A` 是游客 token，不等于登录，不能用于写操作。不要把 `MUSIC_U` 下发给 WebView；沿用 `client.rs` 的 DPAPI 会话存储。

### A2.8 频控、风控码与错误文案

没有网易官方公开的评论 QPS/日限额；以下为公开资料与实测记录的常见码，**不是完整错误码字典**：

| 业务 `code` | 公开证据含义 | 评论模块处理建议 |
|---:|---|---|
| `200` | 成功 | 正常解析 |
| `301` | 未登录调用需登录接口；或登录后错误缓存 | 清相关缓存/引导重新登录，不自动重试 |
| `400` | 参数/资源 id 错误；未登录且需验证也可能出现 | 检查 kind/id/commentId/内容；提示“内容或资源参数无效”，不要当作网络失败重试 |
| `250` | 写评论风控/“风险提示”，2026 实测与 CheckToken 有关 | **不自动重试**；保留输入草稿；提示稍后、换网络或去官方 App 完成验证 |
| `-460` / `460` | `Cheating`：公开 issue 指向频率、Cookie/设备、境外 IP、请求地址或客户端版本 | 停止批量请求；降低频率/等待；检查登录态与客户端适配；不要反复打 |
| `405` | 社区插件将其列为风控码并做退避（公开记录有限） | 至少按限流处理，退避并暂停自动加载，具体语义待联调 |
| `503` | 登录/请求过频或 IP 高频（NCM 文档通用提示） | 指数退避 + 抖动；暂停自动重试；用户可手动重试 |
| `502` / `404` | 包装器网络错误；或资源不存在/不可见 | 网络错误提示重连；404 显示空态/资源不可见，避免空转翻页 |
| `50000005` | 仓库搜索重试注释提到的风控类码，并非评论专属 | 仅记录为待确认；不要假定评论会返回 |

**工程设计：**

- 沿用 `ApiClient` 的全局 320 ms 启动间隔作为底线，但评论翻页/联想**必须单飞**（同一时刻最多一个 in-flight）；不要因用户快速切换/滚动产生请求风暴。
- 只对**可安全重试的只读网络错误**（超时/连接失败/5xx 且非 301/400/250/460）做最多 1–2 次指数退避 + 抖动；写操作失败**不自动重试**，避免重复评论/重复点赞。
- 风控码（250/460/405/503）自动重试只会加重风险：显示状态，暂停自动翻页/自动刷新，用户手动触发才再试。
- 写操作串行：同一时刻全局最多一个评论写入请求；成功后刷新受影响的数据，不并发补发。
- 登录页未完成时，不把 `MUSIC_U` 空值当作游客可写；`is_logged_in()` 判断沿用 `client.rs:90-95`。
- 记录错误时不能打印 Cookie、`MUSIC_U`、完整响应头；错误消息只给简短可读文本。

### A2.9 必须联调的清单（不要靠假设实现）

1. `music.163.com` / `interfacepc` / `interface` 当前哪个域名、哪个版本实际可用；`/eapi/v2/resource/comments` 的最终 URL 和 `header` 要求。
2. 歌曲/专辑/歌单/MV `threadId` 实测值，尤其歌单是 `A_PL_0_` 还是其他；
3. `/comment/new` 在匿名、登录两种状态下的 `data.comments/hotComments/totalCount/hasMore/cursor` 真实形态；
4. `sortType=3` 下一页游标到底取 `data.cursor` 还是最后一条 `time`（二者通常一致，实测为准）；
5. 楼层首屏 `time` 用 `-1`、`0` 还是省略；后续字段 `data.time`/`data.cursor`/`more`/`hasMore`；
6. `ipLocation` 对象/字符串两种形态；`replyCount` 顶层/`showFloorComment` 回退；
7. 评论图片、`richContent`、表情占位符、@ 的实际返回；首版不做图片/富文本；
8. 写操作 weapi/xeapi 哪个可用；点赞返回字段；发表/回复/删除具体成功 code 与错误 msg；
9. 140 字限制真实计数口径；敏感词/审核/验证码触发形态；
10. 页大小上限、旧接口 offset 上限、beforeTime 生效阈值；
11. 风控码在目标账号的真实行为（是否出现 250/460/405/503/301）与冷却时间；
12. 匿名读是否需要 `_ntes_nuid`/设备 cookie 或游客 token；FurinaNCM 当前 `ApiClient` 是否满足。

未完成以上联调前，不应把评论功能标成“已稳定”，也不应把写接口暴露为无风险操作。

## A3. 评论功能设计（结合 FurinaNCM）

### A3.1 产品范围与分期

| 阶段 | 范围 | 为什么 |
|---|---|---|
| **MVP（首版建议）** | 歌曲评论面板；推荐/热门/最新三 tab 或先热门/最新；只读列表；20 条/页；按需展开一层楼层回复；空/错误/重试；双主题；当前播放入口；从专辑/歌单进入可后接 | 只读接口已验证较多、无写风控；先建立可稳定展示的阅读体验 |
| **MVP+ / P1** | 登录后点赞/取消赞；发表/回复（≤140 字，草稿）；删除自己的评论（二次确认）；登录引导；写操作开关 | 用户价值高但风控/审核/路径变化风险最大，单独灰度 |
| **P2** | 歌曲/专辑/歌单完整入口；MV 评论（等 MV 页出现）；回复分页缓存；排序偏好；搜索/跳到评论（如产品需要）；复制评论 | 扩展场景，仍需控制请求频率 |
| **P3** | 表情映射面板；图片评论（仅联调证明支持后）；@/通知/举报/抱一抱/热评墙；跨设备草稿 | 依赖未核实字段或网易社区功能，不应进首版 |

> 建议把“能写”而不是“能看”设为灰度开关：读评论即使 eapi/weapi 某一路失败也可回退；写接口一旦触发风控，仅关闭写按钮即可，不拖垮整个面板。

### A3.2 入口、布局与交互

**入口（按优先级）**

1. **当前播放：** PlayerBar 的右侧工具区加评论按钮（气泡图标 + `总数` 可选）；点击打开右侧评论面板。沉浸播放页的控件区也提供同一按钮，不替换歌词主视区。
2. **歌曲/专辑/歌单：** 在详情页的操作区加“评论”；云盘曲目行可放“评论”到“更多”菜单，不占主行。
3. **MV：** 仓库当前无 MV 视图，不创建空入口。

**桌面端面板形态**

- 右侧 `Drawer`，建议宽 `min(420px, calc(100vw - 32px))`，顶部对齐内容区，底部不遮住 72px 播放条；窄窗口 `< 900px` 时改为底部/全宽抽屉。
- 面板层级低于登录弹窗（现有 LoginModal `z-index: 125`），不覆盖播放控制；打开时保留当前播放，不暂停、不卸载 PlayerBar/DOM。
- **不要用全屏 opaque 背景、实时 `backdrop-filter` 或额外重动画**：遵守 `DESIGN.md:134-137`，使用现有 `--bg-surface`/`--bg-modal`、`--glass-border`、`--text-secondary`、`--accent`、`--gold-border`、`--shadow-subtle` 等 token；深/浅 + flat/ocean 自动适配。
- **面板结构：**
  - Header：`评论`、目标曲名 - 歌手、关闭按钮；
  - Tab：`推荐` / `热门` / `最新`（若用旧接口，则可先 `热门`/`最新`，不要显示无数据来源的 tab）；
  - 计数：`共 N 条评论`；加载中显示骨架/小状态，不显示假数据；
  - List：20 条/页虚拟滚动（`@tanstack/react-virtual` 已在依赖），评论头像 36–40px、昵称/正文/时间/IP、点赞、回复按钮；
  - “查看 N 条回复”在评论项下按需展开；楼层内单页 20 条，逐页“查看更多回复” + “收起”；回复显示 `回复 @昵称`；
  - 底部/顶部“加载更多”（或接近底部手动按钮），避免一次性无限滚动触发风控；滚动到底是否自动加载由单飞与限频控制；
  - Empty：复用 `FurinaEmptyState`；未登录读空态不伪装成“无评论”。
- **双主题细节：** 正文用 `--text-primary`，时间/IP/辅助信息用 `--text-secondary` 或 `--text-muted`；点赞激活用 `--heart-active`；焦点环用 `--accent`；不要新增硬编码主题颜色，不要用颜色作为唯一状态提示。
- **动效：** 复用 `useAnimatedPresence` + `MOTION_DURATIONS`；只对 opacity/transform 做入场，不引入无限循环骨架动画；`data-motion="calm"`、暂停/隐藏页不跑 rAF。列表增长不要整页闪动。
- **Esc 层级：** App 的全局 Esc 只在有 `aria-modal="true"` 等顶层弹窗时不折叠沉浸页（`src/App.tsx:375-418`）。评论抽屉作为 `role="dialog"` 有 `aria-modal="true"` 时必须自己处理 Esc 并阻止冒泡/加入单次消费栈；不能既让全局折叠沉浸页又把焦点留在抽屉里。若做成非模态侧栏，则需明确声明并处理 Esc 归沉浸页的行为。

**交互规则**

- **目标跟随：** 默认“跟随当前播放”；用户从专辑/歌单打开时切换为“锁定该资源”，顶部显示可关闭的资源 chip。切歌时默认清理旧目标，使用新 `resourceKind/resourceId` 重新请求；若用户希望评论固定不跟随，提供明确按钮而不是悄悄保留。
- **Tab 切换：** 立即清空旧列表并作废旧请求（request seq++），显示新 tab loading；不要把“推荐”的结果暂时放在“最新”下面。
- **列表刷新：** 首次进入加载第 1 页；切歌/切资源重置；刷新保持当前 tab，但清游标重取；写操作成功后只刷新初次页或受影响楼层。
- **加载更多：** `has_more` 且有有效游标才显示；加载中禁用；失败保留已有列表和“重试加载更多”；不要因一次失败清空全页。
- **点赞（P1）：** 未登录先弹登录；登录后采用乐观更新（填色+计数±1），同时只允许一个 in-flight；失败回滚并短暂提示（例如 `aria-live` 状态），不假装成功。服务器返回计数与本地不一致时，以返回值为准；没有可信返回就重新取当前页。
- **发表/回复（P1）：** 底部输入区（或面板底部固定 composer），140 字按 grapheme 计数；空白/全空白禁用；发送中锁定按钮，防双击重复提交；成功后清空草稿、刷新列表并滚动到新评论（若返回 id 可定位）；失败保留内容并展示服务端可读 msg，绝不清空用户输入。`Ctrl+Enter`（或明确按钮）提交，`Enter` 在单行输入框可提交，但输入法组合态不得提交。
- **删除（P1）：** 仅本人评论显示删除按钮；二次确认文案明确“不可撤销”；成功后移除或重新拉取；失败保持弹窗和输入状态，不允许静默消失。
- **草稿：** P1 可在 store 中按 `(resourceKey, replyTo)` 暂存未提交文本；是否 localStorage 持久化另评估（隐私/退出清理）。
- **复制评论：** 便利功能，可用 `navigator.clipboard`；不进入首版核心路径。
- **无评论/受限：** 空列表与接口错误分开；版权/不可见资源、被风控、未登录三种状态文案不能混淆。

### A3.3 数据结构（Rust / TS）

原则：**后端做协议规范化，前端不碰上游字段和路径**；返回 snake_case（与现有 Cloud 模型一致），命令参数在 JS 侧 camelCase。以下为建议结构，未落盘修改仓库：

```rust
// src-tauri/src/api/models.rs（追加）
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub enum CommentResourceKind {
    Song,
    Mv,
    Playlist,
    Album,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CommentSort {
    Recommended,
    Hot,
    Latest,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct CommentAuthor {
    pub user_id: u64,
    pub nickname: String,
    pub avatar_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct CommentReplyRef {
    pub comment_id: u64,
    pub user_id: u64,
    pub nickname: String,
    pub content: String,
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct CommentItem {
    pub comment_id: u64,
    pub content: String,
    pub created_at_ms: i64,
    pub liked_count: u32,
    pub liked: bool,
    pub reply_count: u32,
    pub ip_location: String,
    pub author: CommentAuthor,
    pub replied_to: Vec<CommentReplyRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct CommentPage {
    pub items: Vec<CommentItem>,
    pub total: u64,
    pub has_more: bool,
    /// 不透明游标；空表示无下一页；前端只负责回传，不解析其内部格式。
    pub next_cursor: Option<String>,
    pub sort: CommentSort,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct CommentMutationResult {
    pub comment_id: Option<u64>,
    pub liked: Option<bool>,
    pub liked_count: Option<u32>,
}
```

说明：

- `CommentSort` 需要 `Copy` 以便做 key；若前端展示时缺失，默认 `Hot` 或 `Recommended`，不要无默认导致反序列化失败。
- `CommentPage.next_cursor` 是不透明字符串，协议适配器可存原 `cursor`/`time`/offset 混合形式；前端禁用 `cursor` 内部结构猜测。
- `reply_to` 的已删除判断由后端按 `status`/空内容映射；如果联调发现字段不同，只改 mapper，不改前端。
- API 层可以先定义私有 `RawComment` 并全部 `Option` 解析，再映射成上面的稳定模型；严禁直接 `#[serde(rename = "commentId")]` 绑定多种版本造成一处缺失整个响应反序列化失败。

TS 类型（`src/lib/models.ts`，建议新增）：

```ts
export type CommentResourceKind = "song" | "mv" | "playlist" | "album";
export type CommentSort = "recommended" | "hot" | "latest";

export interface CommentAuthor {
  user_id: number;
  nickname: string;
  avatar_url: string;
}

export interface CommentReplyRef {
  comment_id: number;
  user_id: number;
  nickname: string;
  content: string;
  deleted: boolean;
}

export interface CommentItem {
  comment_id: number;
  content: string;
  created_at_ms: number;
  liked_count: number;
  liked: boolean;
  reply_count: number;
  ip_location: string;
  author: CommentAuthor;
  replied_to: CommentReplyRef[];
}

export interface CommentPage {
  items: CommentItem[];
  total: number;
  has_more: boolean;
  next_cursor: string | null;
  sort: CommentSort;
}
```

> TS `number` 与 Rust `u64`：评论 id 在网易云可能很大，但当前仓库的 Track/Cloud 也直接用 number。若联调发现超过 `Number.MAX_SAFE_INTEGER`，应把 id 改为字符串（前端 key/命令参数也字符串）；不要用 `parseInt` 后精度丢失再写回。MVP 先以实际样本确认 id 范围。

### A3.4 Rust 命令与模块边界

建议文件：

- `src-tauri/src/api/comment.rs`：协议路径、weapi/eapi 参数、响应解析、字段规范化、错误翻译；纯 mapper 单元测试放在同文件 `#[cfg(test)]`。
- `src-tauri/src/commands/comment.rs`：薄命令层、参数校验/登录检查、调用 api 层、返回稳定模型。
- `src-tauri/src/api/models.rs`：上述评论 DTO。
- `src-tauri/src/commands/mod.rs`、`src-tauri/src/api/mod.rs`：`pub mod comment;`。
- `src-tauri/src/main.rs`：`use commands::comment::{...}` 并在 `generate_handler!` 注册。
- 前端：`src/stores/comments.ts`（或 `useCommentsPanel` hook）+ `src/components/CommentsPanel.tsx` + 可选 `CommentComposer`/`CommentItem`；`src/lib/models.ts` 加类型。`src/lib/demoComments.ts` 只在浏览器 demo 需要时提供静态数据，不要混进生产读取路径。

命令草案：

```rust
#[tauri::command]
pub async fn comment_list(
    state: State<'_, AppState>,
    resource_kind: CommentResourceKind,
    resource_id: u64,
    sort: CommentSort,
    cursor: Option<String>,
    limit: Option<u32>,
) -> Result<CommentPage, String>;

#[tauri::command]
pub async fn comment_replies(
    state: State<'_, AppState>,
    resource_kind: CommentResourceKind,
    resource_id: u64,
    parent_comment_id: u64,
    cursor: Option<String>,
    limit: Option<u32>,
) -> Result<CommentPage, String>;

#[tauri::command]
pub async fn comment_publish(
    state: State<'_, AppState>,
    resource_kind: CommentResourceKind,
    resource_id: u64,
    content: String,
    reply_to_comment_id: Option<u64>,
) -> Result<CommentMutationResult, String>;

#[tauri::command]
pub async fn comment_like(
    state: State<'_, AppState>,
    resource_kind: CommentResourceKind,
    resource_id: u64,
    comment_id: u64,
    liked: bool,
) -> Result<CommentMutationResult, String>;

#[tauri::command]
pub async fn comment_delete(
    state: State<'_, AppState>,
    resource_kind: CommentResourceKind,
    resource_id: u64,
    comment_id: u64,
) -> Result<bool, String>;
```

命令层规则：

- `comment_list` / `comment_replies`：不要求登录；校验 `resource_id > 0`、`parent_comment_id > 0`、`limit.clamp(1, 20)`（首版硬上限 20）；`resource_kind` 只开放 Song/Playlist/Album，MV 先返回明确“暂不支持”或只在 UI 入口不出现，避免误传错类型。
- `comment_publish`：先 `is_logged_in()`；`trim()` 后为空拒绝；长度≤140（按字符/grapheme 的安全口径在前后端都校验）；`reply_to_comment_id` 有值即回复，无值即发表；写操作串行；错误原样返回经映射后的可读文本。
- `comment_like`：先登录；`comment_id > 0`；后端自己决定调用 like/unlike，不接受前端传 `t` 字符串。
- `comment_delete`：先登录；仅发送删除请求，服务端 `code` 非 200 返回错误；不因本地“看起来是本人”就跳过服务端校验。
- 所有 api 层请求最终走 `ApiClient`（或评论专用、受控 eapi 传输），不要把 Cookie 重写到前端，也不要新建一个不受速率闸门约束的 reqwest client。

### A3.5 分页与状态机（前端）

建议 `comments` store 以资源为 key：

```ts
type CommentTarget = {
  kind: CommentResourceKind;
  id: number;
  title: string;
  subtitle?: string;
  coverUrl?: string;
};

type CommentListState = {
  targetKey: string;          // `${kind}:${id}`
  sort: CommentSort;
  items: CommentItem[];
  total: number;
  nextCursor: string | null;
  hasMore: boolean;
  loading: boolean;           // 首屏/切换 tab
  loadingMore: boolean;
  error: string | null;
  requestSeq: number;         // 响应落地前比对，过期丢弃
  replyPages: Record<string, {
    items: CommentItem[];
    cursor: string | null;
    hasMore: boolean;
    loading: boolean;
    error: string | null;
    expanded: boolean;
  }>;
};
```

- 使用 requestSeq（类似 `src/stores/history.ts` 的请求代次），每次切换 target/tab/刷新递增；`await` 后 `if (seq !== current) return`。这比仅比较 targetKey 更稳。
- `loadMore` 只允许一个 in-flight；不要在 `loading` 时再次触发。
- 列表去重用 `comment_id`，保留首次出现顺序；`total` 取响应总数，不用 `items.length` 冒充总数。
- 回复楼层以父评论 id 为 key；展开时懒加载；收起可保留缓存；刷新顶层评论后若父评论仍在，可保留已加载回复，否则清理。
- 写操作返回后：发表/回复成功后清 composer 草稿，把刷新请求排入单飞队列；点赞只更新目标评论并保留滚动位置；删除成功后从顶层/楼层列表同时移除，并更新 total（如何时显示）。
- 退出登录/切换账号时清空评论 store（与云盘统一策略）。不要保留上一位用户的 `liked` 状态或未发送草稿。

### A3.6 可访问性与视觉验收

- `Drawer` 有 `role="dialog"`、`aria-modal="true"`、`aria-labelledby`；打开时移到面板首个可聚焦控件，关闭后焦点归还触发按钮；不要用 `aria-modal` 却没有焦点管理。
- 列表 `role="list"`/评论 `article` 或等效语义；点赞是带 `aria-pressed` 的 button，不是可点击 div；图标加 `aria-hidden` 或可见文本。
- 头像 `alt=""`（装饰）或“用户昵称的头像”；不要只靠颜色表示已点赞；时间/IP 用 `time` 和普通文本；错误/成功状态用可读文本 `role="status"` / `role="alert"`。
- Tab 用 `role="tablist"`/`tab`/`tabpanel`，键盘左右切换；初始焦点在选中 tab 或面板标题，不要抢走播放器空格键。
- 视觉验收至少覆盖：四套 style/theme 组合、1280×800 与 1024×700、长昵称/超长无空格评论/多行 emoji/多语言、空列表/加载/失败/限流/未登录/无更多/楼层展开/回复输入禁用/删除确认；`data-motion=calm` 与暂停态无持续动画；无实时 `backdrop-filter`。

### A3.7 测试与验收

**离线单元测试（必须，不依赖网络/账号）：**

- 资源前缀映射（Song/MV/Playlist/Album）和 `thread_id` 格式；
- 新/旧根结构规范化；缺失 `user`、`ipLocation` 缺失/对象/字符串、`replyCount` 两层回退、`beReplied` 删除引用、表情 `[大哭]` 原样保留；
- 游标处理：最新排序从 `data.cursor` 取、推荐/热度只递增 pageNo、楼层 `more/hasMore`/`time|cursor` 兼容、空页/游标不前进停止；
- 计时：毫秒 `time` 格式化为固定时区测试夹具；不把 `timeStr` 当逻辑字段；
- 文本安全：HTML 标签/脚本/控制字符原样作为文本显示或过滤，不执行；超长内容截断在 UI 层并可展开，不截断原始数据；
- 写命令参数：`reply_to` 有无决定 add/reply，delete/like 的 `commentId` 字段正确；140 字边界、空白、emoji grapheme；
- 错误码翻译：301→登录态、250/460/405→风控暂停、400→参数、网络→可重试；
- 请求代次：旧请求晚返回不会覆盖新 target/tab；`loadMore` 失败不清空已有数据；重复请求不重复追加。

**接口契约测试（默认跳过/需显式环境变量与测试账号）：**

- 只读烟雾：歌曲 + 专辑 + 歌单各取第一页，输出脱敏后的响应结构摘要（不能把 Cookie 写入日志）；记录 threadId、字段差异、hasMore/游标。
- 楼层空/单条/多条；匿名读和登录读对比 `liked`、`likedCount`；
- 写操作首轮由人工在测试账号上执行，只依赖显式测试开关；不要放进普通 CI，也不要用真实用户账号。

**验收：** 只读版在匿名与登录下均可展示/分页/展开楼层；错误不会伪成功；ApiClient 限速未被绕开；双主题与沉浸层不崩布局；不产生写请求直到功能开关打开并通过联调。

---

# B. 音乐云盘功能

## B1. 现有实现全景（基线 `2ce45ac8`）

### B1.1 文件与命令地图

| 层 | 文件/位置 | 现有职责 |
|---|---|---|
| 云盘 IPC | `src-tauri/src/commands/cloud.rs:23-89,130-179` | `cloud_list/delete/match/upload_enqueue/upload_list/upload_cancel/upload_retry/pick_audio_files`，Windows 原生多选对话框 |
| 云盘协议 | `src-tauri/src/api/cloud.rs:1-1591` | 列表/容量映射、删除、匹配、上传检查、NOS token/分片、info/v2、pub/v2、内存上传状态机与单测 |
| 模型 | `src-tauri/src/api/models.rs:568-651` | `CloudTrack`、`CloudPage`、`CloudMatchResult`、`CloudUploadTask` |
| 网络会话 | `src-tauri/src/api/client.rs` | DPAPI 会话、Cookie/CSRF、weapi/eapi、全局 320ms 启动间隔（`client.rs:81-87,198-207,222-295`） |
| 启动/注册 | `src-tauri/src/main.rs:20,25-27,407-412,700-707` | `CloudUploadManager` 常驻 worker + 8 个命令注册 |
| 播放取流 | `src-tauri/src/commands/player.rs:124-220,391-417`、`api/music.rs:413-547`、`main.rs:130-163`、`state.rs:157-212` | 通用本地优先/预加载/按需 URL；云盘无专属 PlaySource |
| 前端 store | `src/stores/cloud.ts:27-495` | 状态、800ms 上传轮询、调用 IPC、demo 回退 |
| 前端类型 | `src/lib/models.ts:783-853` | `CloudTrack/CloudPage/CloudMatchResult/CloudUploadTask` |
| 页面 | `src/views/Cloud.tsx:76-775`、`Cloud.module.css` | 头部/容量/上传队列/列表/匹配弹窗/删除确认；响应式 |
| demo | `src/lib/demoCloud.ts:1-692` | 演示曲目、映射、匹配、上传状态机、样例任务 |
| 测试 | `api/cloud.rs:1195-1591`（12 个 Rust 单测）、`commands/cloud.rs:181-221`（3 个）、`src/lib/demoCloud.test.ts`、`src/stores/cloud.test.ts`、`scripts/visual-check.mjs` | 详见 B1.8 |

### B1.2 数据模型

`CloudTrack`（`api/models.rs:572-598`）已有：

- `song_id`（云盘条目真实操作 ID）、`matched_song_id`（官方匹配 ID，0=未匹配）、`simple_song_id`（simpleSong id）；
- 标题/歌手/专辑/封面/时长/文件名/大小/码率/格式（小写扩展名）/展示用 `quality_label`/`added_at`（毫秒）/`uploaded: bool`；
- `bitrate` 单位为 bps（注释 `models.rs:585`），来自响应；无码率时按扩展名回退标签（`api/cloud.rs:93-103`）。

`CloudUploadTask`（`models.rs:623-651`）暴露：路径、大小、MD5、元数据、状态（queued/hashing/checking/uploading/publishing/done/failed/cancelled）、0–1 进度、已传字节/片数、总片数、`mode`（空/instant/nos）、`song_id`、错误、更新时间。

注意：模型只存在 Rust 内存结构/网络返回中，**没有任何云盘 SQLite 表**（`src-tauri/src/storage/db.rs` 无 cloud 表；`settings` 仅在侧栏模块名中引用 cloud）。上传任务也在 `CloudUploadCore.tasks` 内存数组中（`api/cloud.rs:741-746`），应用进程退出即丢失。

### B1.3 列表与容量

`cloud_list` → `require_uid` → `user_cloud`（`commands/cloud.rs:13-33`）：

- 参数 `limit` 默认 30（`CLOUD_PAGE_LIMIT=30`），后端 clamp 到 1..100（`api/cloud.rs:24-25,284-298`）；`offset` 默认 0。
- 端点：`POST /weapi/v1/user/cloud`，body `{limit,offset}`（`api/cloud.rs:288-296`）。公开 NCM 4.34.1 新模块 `user_cloud.js` 使用的是 `/api/v1/cloud/get`（weapi 后为 `/weapi/v1/cloud/get`）；两者是版本差异，**真实账号需验证当前路径和响应**。
- 列表键按 `data → allSongs → cloudSongs → songs` 第一个数组取（`api/cloud.rs:242-247`）。
- 容量：`count`、`used_bytes = size || usedSize`、`total_bytes = maxSize || totalSize`（`api/cloud.rs:249-259`）。
- `has_more`：优先布尔 `hasMore`；否则 tracks 非空且 `count>0` 时按 `offset + tracks.len() < count` 推算；`count==0` 或空列表直接 false（`api/cloud.rs:260-271`）。**若真实响应没有 count/hasMore，满页也不会继续；若 hasMore 是数字/字符串，不会解析为 true。**
- 单曲映射（`api/cloud.rs:115-239`）：`song_id` 依次取 `songId → cloudSongId → simpleSong.id`；`title` 依次 `songName → simpleSong.name → fileName`；artist 从 `simpleSong.ar/artists[].name` 用 ` / ` 连接；album；封面 `songCover → simpleSong.al.picUrl` 并把 http 升 https；`file_type` 从 `fileType` 小写或文件名扩展名，缺省 mp3；`duration_ms` 取 `simpleSong.dt → duration`；`matched_song_id` 取 `matchedSongId`；`added_at` 秒/毫秒按 `raw<1e10` ×1000（`api/cloud.rs:105-112,219`）。
- `quality_label` 仅展示用途：按 bitrate 阈值 ≥1,999,000 超清母带 / ≥999,000 Hi-Res / ≥500,000 无损 FLAC / ≥256,000 极高 / 否则标准（`api/cloud.rs:79-91`）；bitrate=0 时按扩展名推断（`93-103`）。**它不代表实际播放解码格式，也没有参与取流选择。**

### B1.4 上传：入队 → 秒传/NOS → 发布

**1）选择与入队**

- 前端 `pickAndEnqueue` 调 `cloud_pick_audio_files` 多选原生对话框，再调 `cloud_upload_enqueue`（`src/stores/cloud.ts:252-271`）。
- 对话框过滤 `mp3;flac;wav;m4a;aac;ogg;opus`，但还提供“所有文件 (*.*)”（`commands/cloud.rs:153-155`）；没有 `hwndOwner` 所有者窗口（可能被遮挡，Windows 行为待实机）。
- `cloud_upload_enqueue`（`commands/cloud.rs:51-68`）：只检查 `manager.is_logged_in()`（MUSIC_U 非空），trim/去空，不检查 uid、文件存在、扩展、大小、时长、配额、重复；空列表返回快照。
- `CloudUploadCore::enqueue`（`api/cloud.rs:753-795`）：文件名取 basename，大小来自 `metadata()`（失败为 0），title 取文件 stem，`total_chunks = nos_chunk_ranges(size, NOS_CHUNK_SIZE=4 MiB).len()`；新任务插入 `tasks[0]`（UI 最新在前），worker 用 `rposition("queued")` 取最旧任务（FIFO，`812-820`）。
- id：`cu-{now:x}-{seq:x}`；`seq` 进程内递增。

**2）串行 worker（`api/cloud.rs:985-999`）**

- `CloudUploadManager` 持有 `Arc<ApiClient>` + 独立 `reqwest::Client`（180s 总超时/10s 连接，`900-905`）+ `Mutex<CloudUploadCore>` + `Notify`；启动时 `tauri::async_runtime::spawn(manager.run_worker())`（`main.rs:407-412`）。
- `notified().await` → `while let Some(task)=take_next_queued()`；每个任务按 `run_task` 执行；Err 写入 `failed` + `error`（`991-996`）；已取消任务的迟到回调由 `update_live` 忽略（`825-838`）。

**3）`run_task` 主链（`api/cloud.rs:1001-1188`）**

| 阶段 | 行为与端点 | 关键细节 |
|---|---|---|
| 前置 | 检查登录、`path.is_file()`、文件 size>0 | 空文件直接失败；不验证扩展/内容格式 |
| 元数据 + 哈希 | `read_local_audio_meta`（lofty，`461-498`）、`md5_file_hex`（流式 64 KiB，`501-513`） | 元数据失败回退文件名/未知歌手/“音乐云盘”；同步阻塞读文件发生在 async worker 内 |
| 秒传检查 | `POST /weapi/cloud/upload/check`，body `{bitrate, ext, length: duration_ms, md5, songId:0, version:1}`（`529-538,1039-1045`） | `needUpload=true` 或 `songId=0` → 走 NOS；否则 `Instant{song_id}`（`540-559`） |
| 秒传命中 | 跳至发布：`mode="instant"`、progress 0.74、uploaded_bytes=file_size、chunks=total | 不发 NOS；后续直接 `pub/v2` |
| NOS token | `POST /weapi/nos/token/alloc`，body `{bucket:"jd-musicrep-privatecloud-audio-public", ext, filename, local:false, nos_product:3, type:"audio", md5, offset:0, size}`（`561-573,1074-1080`） | `map_nos_alloc` 兼容 `result/data/顶层`，取 `bucket/objectKey|object_key/token|nosToken/resourceId`；objectKey/token 空则报错（`583-618`） |
| NOS 分片 | 对 `(offset,len)` 以 4 MiB 切分（`649-663`），逐个 POST `https://nosup-hz1.126.net/{bucket}/{objectKey}?offset=..&complete=..&version=1.0[&context=..]`（`626-647`） | header `x-nos-token` + `Content-Type`（`1103-1108`）；非 2xx 报 HTTP status；JSON 响应里的 `context` 透传下一片（`1115-1121`）；末片 `complete=true`；每片后更新进度 `0.16+0.66*ratio`（≤0.82） |
| 登记入库 | `POST /weapi/upload/cloud/info/v2`：`{md5, songid:0, filename, song:title, album, artist, bitrate[, resourceId]}`（`666-691,1138-1153`） | 取 `data.songId|data.id|顶层 songId`，无则报错（`693-706`） |
| 发布 | `POST /weapi/cloud/pub/v2`：`{songid}`（`708-710,1171-1174`） | `map_pub_v2` 检查顶层 `code`、`data.code`、`data=false`（`712-725`）；成功置 `done`、progress=1 |

**4）取消/重试（`api/cloud.rs:840-873,942-965`）**

- 取消：只把非终态改为 `cancelled`，error=null；worker 在每次 await 之后用 `is_live(id)` 检查，从而尽快退出（`1046-1048,1081-1083,1090-1092,1128-1130,1135-1136,1154-1155,1164-1165,1175-1177`）。
- 不能中断正在 await 的 HTTP 请求，也不删除 NOS 已上传对象；在 info/pub 请求在飞时取消，服务端可能已登记/发布而本地仍是 cancelled。
- 重试：仅 failed/cancelled → queued，progress/bytes/chunks/mode/song_id/md5/error 清空（`853-873`）；下一次从 MD5 重算、重新检查并重传全部分片，**没有断点续传**，没有自动重试/退避。

**5）前后端轮询**

- 前端只在存在活动任务时每 800ms `invoke("cloud_upload_list")`（`src/stores/cloud.ts:91-118`）；新 `done` 触发一次 `refresh()`（`96-102`）。
- 没有 Tauri 事件推送；轮询失败吞异常（`103-105`）；如果云端列列表最终一致性延迟，`done` 后那一次刷新可能看不到新歌。

### B1.5 删除、匹配与搜索

**删除（单曲）：**

- `cloud_delete(song_id)` 要求登录+uid；`song_id=0` 拒绝（`commands/cloud.rs:35-39`、`api/cloud.rs:320-323`）。
- POST `/weapi/cloud/del` body `{songIds:[song_id]}`（`api/cloud.rs:304-306`）。
- `map_delete_response`：`json_ok` → 若 `data` 为 boolean 返回；否则 `success` 为 boolean 返回；**否则默认 true**（`308-317`）。
- 前端删除成功：从 `tracks` 移除、`count-1`、`usedBytes - file_size`、`hasMore` 不变（`src/stores/cloud.ts:401-439`）；不重新拉服务端列表，不调整正在播放的队列/当前曲。
- 删除确认弹窗（`src/views/Cloud.tsx:698-772`）二次确认；但 `confirmDelete` 无论 `ok` 真假都关闭弹窗（`238-249`），失败只写顶部 errorBar，可能被误认为已删除。

**匹配：**

- `cloud_match(cloud_song_id,target_song_id)` 要求登录+uid（`commands/cloud.rs:41-49`）；目标或云盘 id 为 0 拒绝（`api/cloud.rs:396-400`）——**因此当前无法取消匹配（公开接口约定传 `adjustSongId:0`）**。
- POST `/weapi/cloud/user/song/match` body `{userId, songId: cloud_song_id, adjustSongId: target_song_id}`（`334-340,402-407`）。
- 响应映射 `map_match_response`（`344-386`）：优先 `data` 对象；`matched` 取 data 或顶层，缺失则默认 `code==200`；目标 id 依次从 `data.as/songId/matchedSongId/targetId/resp.as` 找 >0，找不到且 `code==200 && matched` 时回退为请求的 `target_song_id`；标记 matched 需 `code==200 && matched_flag && matched_id>0`。
- 成功后 `song_detail` 补全官方曲目信息；详情失败仅追加到 message，`track=None` 仍返回 `Ok`（`409-419`）。
- 前端匹配成功后 `applyCloudMatch` 只在 `matched && track` 时合并标题/歌手/专辑/封面/时长/官方 `quality_label`（`src/lib/demoCloud.ts:265-280`、`src/stores/cloud.ts:360-369`），并会用官方字段覆盖云盘原标签。Cloud.tsx 只看 `res.matched` 就提示成功并关窗（`219-236`），所以详情失败时 UI 显示成功但列表没有更新（状态分裂）。
- 候选搜索：匹配弹窗输入（去前导 #）→ 280ms 防抖 → `search_cloud(keywords, kind:"song", limit:6, offset:0)`（`src/views/Cloud.tsx:155-189`）；`search_cloud` 走 `api/music.rs::cloud_search`（`1359-1458`，先 weapi cloudsearch，空结果再换关键词，eapi 兜底）。**不是云盘专用搜索；没有按当前歌名/歌手预填；纯数字 ID 是作为关键词搜索，而非直接按 id 精确查（是否命中取决于服务端）。**
- 公开 NCM/社区记录确认取消匹配可把 `adjustSongId` 设为 `0`（`/cloud/match?uid=...&sid=...&asid=0`）；具体成功响应和是否需额外字段需真实账号验证。

### B1.6 播放与音质回退（关键缺口）

**现状链路：**

- `playCloudTrack(songId)` 用当前 store 中已加载的云盘列表 `tracks.map(cloudTrackToTrack)` 组成队列，从点击行开始调用全局 `playerStore.playQueue(queue, idx, "normal")`（`src/stores/cloud.ts:441-447`）。
- `cloudTrackToTrack` 决定 `id = matched_song_id > 0 ? matched_song_id : song_id`（`src/lib/demoCloud.ts:201-213`）。
- `playQueue` 调 `player_play_tracks`；后端按通用 Track id 进入 PlaySource 解析：本地离线文件优先（按 track_id 查 `downloads` 表），否则预加载缓存，否则 `music::song_url_v1(api, track_id, engine.quality())`（`commands/player.rs:124-220`、`state.rs:207-212`、`main.rs:130-163`）。
- `song_url_v1` 对请求等级按 `jymaster → hires → lossless → exhigh → standard` 逐级向 `/weapi/song/enhance/player/url/v1` 请求；全无 URL 时再用旧 `/weapi/song/enhance/player/url` 按 br 999000/320000/128000 尝试（`api/music.rs:413-547`）。这是**通用官方曲库 URL 回退**，不区分云盘，也不知道云盘文件的原生 bitrate/格式。

**可确认的风险：**

- 已匹配曲目进入播放器时用的是 `matched_song_id`，即官方曲库 id；后端取流只认识这个 id，没有 `PlaySource::Cloud`、没有云盘文件 URL 专用命令、也没有 `cloud_song_id` 字段随 Track 进入队列。按现有代码，**无法保证播放的是用户上传的云盘文件**；最终是播放云盘原文件还是官方版本取决于服务端对 id 的解释/账号权限，需联调确认。至少 UI 的“播放云盘曲目”语义没有在代码中兑现。
- 未匹配曲目用云盘 `song_id` 直接打官方 `song_url_v1`；没有对“这个 id 在官方 URL 接口不可用”的专门处理，可能显示“版权受限/当前账号无权播放”，而不是“云盘未匹配”。
- 通用音质回退只在官方接口内生效；不按云盘文件的真实 bitrate/格式返回或展示，也不显示“已从 Hi-Res 回退到无损/极高”的来源。匹配成功后 `applyCloudMatch` 还会把 `quality_label` 替换为官方标签，和文件本身信息混淆。
- `song_url_v1` 首个 v1 请求网络 `Err` 会直接 `?` 中断，后续等级/旧接口兜底都不会尝试（`api/music.rs:426-435`）；若所有候选无 URL 则返回 `Ok(TrackUrl{url:None})`，调用方统一显示“版权受限或当前账号无权播放”，网络/风控失败与版权不可得被混为一谈（`api/music.rs:535-546`、`commands/player.rs:196-204`）。
- 预加载缓存 `state.preloads` 以 track_id 为键、无 TTL、无音质维度；本地优先解析只看 `downloads` 表（按 id），云盘与本地下载没有单独关联层（`state.rs:157-212`）。
- 当前的播放队列是点击时的 `tracks` 快照（仅已加载的分页）；后续 `loadMore` 不会扩展已开始的队列；删除/匹配后队列里旧条目不会更新。

### B1.7 前端页面、状态与视觉

**已实现：**

- 入口：`src/App.tsx:59,78,652-653` 注册云盘懒加载视图与侧栏“音乐云盘”；退出登录/切换 demo 时重置云盘 store（`App.tsx:468-484`）。
- 页面 hero：「上传本地音频」/「刷新云盘」；未登录时按钮替换为「扫码登录网易云音乐」；桌面未登录空态使用 `FurinaEmptyState`（`Cloud.tsx:264-303,431-444`）。
- 容量卡：`role="meter"`、百分比、已用/总容量、曲目数、已匹配数（只统计当前已加载 tracks）、活跃上传数（`Cloud.tsx:191-194,305-331`）；`pct = total>0 ? min(100,used/total*100) : 0`。
- 上传队列：状态图标、模式 chip、进度条、状态行、取消活动任务、重试 failed/cancelled、done 标记（`Cloud.tsx:28-67,340-421`）；`cloudUploadStatusLine` 在 `src/lib/demoCloud.ts:663-688`。
- 曲目列表：序号/播放中 `PlayingBars`、封面、标题按钮、歌手/专辑、音质徽标（无损金边）、大小、匹配徽标、匹配曲库/删除按钮；双击行或点标题播放；加载更多（`Cloud.tsx:446-522`）。
- 匹配弹窗、删除确认弹窗均使用 `useAnimatedPresence`、`role="dialog"`、`aria-modal="true"`、Esc 关闭、遮罩点击关闭（`Cloud.tsx:532-772`）；CSS 遵循现有 `--bg-surface` 等 token，不使用实时 backdrop-filter。
- 双主题/多动效：由根 `data-style` / `data-theme` / `data-motion` 驱动（`src/App.tsx:674`、`tokens.css:38-112,114-154,166-255`）；`DESIGN.md:27-41,124-137` 规定语义色、金边和性能红线。

**前端缺口（确认不存在或代码可证）：**

1. **无搜索/排序/筛选 UI 或 store 字段**：`Cloud.tsx:104-128` 只有 toast/弹窗状态；`stores/cloud.ts:27-49` 无 keyword/sort/filter；列表完全按服务端返回顺序渲染（`Cloud.tsx:447-517`）。
2. **无批量操作**：每行只有单个「匹配曲库」「删除」（`Cloud.tsx:491-514`）；无多选 checkbox、批量删除、批量匹配、批量下载。
3. **无与本地曲库/下载索引关联**：`CloudTrack` 只用于展示、匹配合并和播放映射；本地扫描索引（`download/local_library.rs:56-64` 的 `LocalScanIndexEntry{track_id,size,mtime_ms,path}`）与云盘无交叉查询；下载索引只在通用本地优先播放时按 track_id 命中，且匹配/未匹配的映射不一致。
4. **无拖拽上传**：只走原生文件对话框，没有 drop 事件。
5. **无云盘下载/歌单/详情/评论入口**：没有调用下载 manager 把云盘文件保存，也没有加入歌单/复制链接/更多菜单。
6. **封面缓存文案未落地**：Cloud 页脚提到 `cover_cache_remote`（`Cloud.tsx:527-529`），但仓库没有实际调用该命令的路径；行内直接使用远端 `cover_url`。
7. **toast 不会自动消失**：`heroNote = toast ?? ...`，只有点击上传时 `setToast(null)`（`Cloud.tsx:251-262`）；匹配/删除成功后的提示会一直占据 hero 说明，直到下一次上传或刷新页面。
8. **删除失败静默关窗**：`confirmDelete` 在 `ok=false` 时仍 `setDeleteTarget(null)`（`Cloud.tsx:243-248`）；错误只出现在顶部 errorBar，失败感弱。
9. **异步竞态/分页截断**：云盘 store 没有 history 那样的 `cloudRequestId`；`refresh` 在已加载 >100 首时用 `limit=Math.max(30, tracks.length)` 但后端 clamp 到 100，然后整体替换 tracks（`stores/cloud.ts:196-250`、`api/cloud.rs:289`），会丢已加载的第 101+ 首；`loadMore` 以 `tracks.length` 作 offset，在去重/删除/刷新截断后可能重复/漏项。`AGENT_MAP.md:53` 所写 `cloudRequestId` 实际不存在（只有 history store 有）。
10. **匹配数与总数不一致**：`count` 用服务端总数（`stores/cloud.ts:158`），`matchedCount` 只统计当前 `tracks`（`Cloud.tsx:191`），分页场景 heroNote/容量卡的“已匹配 X 首”不是全量统计。
11. **`has_more` 仅靠 count 兜底**：若 API 返回无 count/hasMore（或字段为字符串/数字），可能提前停止加载（`api/cloud.rs:260-271`）；删除后 count/offset 变化也未重新对齐。
12. **错误吞没**：上传轮询 `catch {}`（`stores/cloud.ts:103-105`）；候选搜索失败直接设为空候选（`Cloud.tsx:179-181`），用户会误以为“搜不到”。
13. **无可访问焦点陷阱/焦点归还**：两个 modal 的 Esc 同时关闭所有 target（`Cloud.tsx:138-149`），候选 `role="option"` 是 button 无方向键导航（`Cloud.tsx:634-664`）；首版评论/后续云盘可复用弹窗但需补。

### B1.8 测试覆盖（静态核对）

**Rust：**

- `api/cloud.rs:1195-1591` 共 12 个单测：列表/容量/匹配字段映射（`1209-1299`）；删除参数与映射（`1301-1309`）；匹配参数与映射（`1311-1339`）；MD5 向量及文件（`1341-1353`）；秒传检查映射（`1355-1372`）；NOS alloc/URL/分片范围（`1374-1417`）；info/pub 映射（`1419-1437`）；音频元数据回退（`1439-1455`）；上传状态机串行/FIFO/取消/重试（`1457-1527`）；manager enqueue/cancel/retry（`1529-1564`）；未登录/文件缺失时失败标记（`1566-1590`）。
- `commands/cloud.rs:181-221` 共 3 个：多选缓冲解析。
- `api/client.rs:599-724` 有 6 个会话/CSRF 相关测试（影响云盘登录态）。
- **缺失：** 无任何 HTTP mock/集成测试覆盖真实 `run_task` 成功链路、check→alloc→分片 context→info→pub 时序、取消/重试竞态、NOS 非 2xx/业务错误、`run_worker` 转移、`cloud_list/delete/match` 命令本身、`user_cloud` 实际路由、`song_url_v1` 各回退路径、`cloud_search` 降级。`manager_marks_task_failed...` 最终只走“未登录”分支，文件缺失分支和 worker 状态转移未测（`1566-1590` 的注释也承认快照仍 hashing）。

**前端：**

- `src/lib/demoCloud.test.ts` 共 11 个 `it`：容量/质量标签、映射、匹配、上传状态机、demo 分片等，全部是演示/纯函数。
- `src/stores/cloud.test.ts` 7 个 `it`：demo hydrate、入队、取消/重试、匹配、删除、播放队列、reset；只跑非 Tauri 演示状态。
- `scripts/visual-check.mjs:1323-1542` 的浏览器 smoke 覆盖演示态取消/重试、秒传、NOS 分片、匹配、删除、播放与双主题截图；不是桌面真实 IPC/真实网易云。
- **缺失：** 无 React 组件测试（`*.test.tsx` 0 个），无桌面登录态集成测试，无真实账号上传/秒传/匹配/删除/播放验证，无真实 API fixture 录制。

### B1.9 文档与基线漂移

- `README.md:30` 写删除 `/weapi/user/cloud/del`、匹配 `/weapi/cloud/match`，而代码实际为 `/weapi/cloud/del`（`api/cloud.rs:325`）和 `/weapi/cloud/user/song/match`（`api/cloud.rs:404`）。**未联调前不能判定哪份是最新正确路径；文档/代码至少有一处漂移。**
- `README.md:29` 写 `/weapi/v1/user/cloud`，与代码一致；NCM 4.34.1 的 `user_cloud.js` 为 `/api/v1/cloud/get`（weapi 后 `/weapi/v1/cloud/get`），需核实。
- `AGENT_MAP.md:53` 声称云盘有 `cloudRequestId`，实际云盘 store 没有该字段（只有 `history.ts` 有请求序号）。
- `AGENT_MAP.md:35` 把云盘描述为“点击播放并替换全局队列”，但没有记录 B1.6 的来源语义缺口。
- 这些漂移不会阻止运行，却会误导后续开发/审计；修复代码后应同步文档，但本次只读任务不改它们。

### B1.10 云盘缺陷/风险清单

> 置信度：**高**=代码路径直接可证；**中**=代码风险确定但触发依赖真实响应；**待联调**=协议/产品行为需测试账号确认。

| # | 等级 | 问题与证据 | 影响 | 建议 |
|---:|---|---|---|---|
| 1 | 高 | `json_ok`/match/pub 只按 i64 读 `code`，缺失 code 默认 200；`map_match_response` 缺 matched 时默认 true，找不到 id 回退请求目标；`map_delete_response` 缺字段时 true；`map_upload_check` 缺 needUpload 且 songId>0 会走秒传（`api/cloud.rs:51-63,308-317,344-386,540-559,712-725`） | 服务端返回字符串 code/畸形对象/业务失败时可能被报成功，进而扣容量、提示成功或跳过上传 | P0：统一严格业务码读取（number/string）+ 仅接受明确成功字段；不确定一律报错并刷新；按真实 fixture 补测试 |
| 2 | 高 | `cloud_match` matched=true 但 `song_detail` 失败仍返回 Ok、track=None；前端只看 matched 并关窗；`applyCloudMatch` 无 track 不合并（`api/cloud.rs:409-419`、`stores/cloud.ts:364-369`、`Cloud.tsx:219-236`） | 用户看到“已匹配”但列表仍是旧 id/封面，播放仍走旧 id；需刷新页面才恢复 | P0：详情失败不影响绑定事实，但返回后强制 `refresh()`；或成功后用 `cloud_list` 重取；UI 不假装列表已更新 |
| 3 | 高 | 删除失败时 `confirmDelete` 仍关窗，只有 errorBar（`Cloud.tsx:238-249`）；成功 toast 永不自动清除（`256-262,251-254`） | 用户误判已删除/已匹配；页面顶部长期停留旧提示 | P0：失败留在 modal 显示错误；toast 3–5s 自动消失并可手动关闭；状态用独立 `role=status` |
| 4 | 高 | `cloud_match` 不允许 target=0；UI 无取消匹配，且已匹配仍可无提示覆盖（`api/cloud.rs:396-400`；`Cloud.tsx:492-502,676-691`） | 错误匹配无法纠正；误触会覆盖原官方绑定 | P1（小改）：新增 `cloud_unmatch`（`adjustSongId=0`，需联调）；已匹配按钮改为「改绑」并加风险确认；取消匹配二次确认 |
| 5 | 高 | 无云盘专用取流/来源字段；已匹配映射为官方 id，未匹配用云盘 id 打通用 URL；`applyCloudMatch` 覆盖 `quality_label`（`demoCloud.ts:201-213,278`、`music.rs:413-547`） | 无法确认播放的是上传文件；匹配后音质徽标与真实文件不一致；失败提示混同版权问题 | P2（需协议验证）：Track 增加来源/云盘 id，新增 `PlaySource::Cloud` 或专用解析；展示“云盘原文件/官方回退”；保留 `file_quality_label` 与官方标签两个字段；先联调 URL 行为 |
| 6 | 高 | 上传任务/进度仅内存，重启丢全部任务；无持久化/恢复（`api/cloud.rs:741-746,892-897`） | 退出应用后上传历史消失，用户无法知道哪些已成功；重装/托盘退出无恢复 | P2：SQLite 任务表（非核心文件表）+ 启动恢复/把进行中任务标记 interrupted；P3 再考虑续传 |
| 7 | 高 | 取消仅改本地状态，无法中断在飞请求；info/pub 请求在飞时取消，服务端可能已成功；retry 从零开始且会重新 MD5/全分片（`api/cloud.rs:840-873,1090-1177`） | “已取消”不等于云端回滚；大文件重试昂贵；可能在未预期时已入库 | P1：UI 文案明确“停止等待/不会删除已上传对象”；P2：用 `tokio_util::sync::CancellationToken`/select 协作取消；仅允许发布前取消；P3：持久化 stage/context 并确认 NOS 续传 |
| 8 | 中高 | `refresh` 超 100 首截断 + `loadMore offset=tracks.length` 漂移；无 requestSeq，旧响应可覆盖登出/新账号（`stores/cloud.ts:131-250`、`App.tsx:468-484`） | 列表丢项/重复/切账号串数据；大云盘第二页后错位 | P0：requestSeq/代次；刷新不要超过 100 的假设，改为逐页增量或保留已有后缀；删除/去重后由服务端返回下一页 offset 或 refetch |
| 9 | 中高 | 文件入队不校验扩展/大小/存在/配额/重复；对话框允许所有文件；`ext_from_path` 非法扩展回退 mp3（`commands/cloud.rs:51-68,153-155`；`api/cloud.rs:438-444,753-795`） | 任意文件被当 mp3 上传；空/不存在文件才在 worker 失败；重复上传浪费配额/时间；无法在入队时给可读错误 | P1：入队只接受允许扩展（按联调结果维护 allowlist）、存在/可读/size>0；按 (path,size,mtime) 去重；配额软警告；错误直接返回或 task 立即 failed |
| 10 | 中高 | 容量仅展示、不预检；`used_bytes/total_bytes` 来自响应且 total=0 时 pct=0；无 85/95% 预警；删除后本地扣减非权威（`Cloud.tsx:193-194,305-331`；`stores/cloud.ts:408-419`） | 上传到配额上限才失败；容量显示可能和服务端漂移；用户无剩余空间提示 | P1：显示剩余容量/警告态；对队列非秒传字节数估算提示（明确“秒传可能不占”）；删除/上传完成后以 `cloud_list` 刷新权威容量 |
| 11 | 中高 | NOS 分片错误检测只看 HTTP 2xx；不检查响应业务码/`success:false`；`context` 只在 JSON parse 成功时更新；URL 未编码 `context/objectKey`（`api/cloud.rs:626-647,1112-1121`） | 分片服务返回 HTTP 200 但业务失败时继续后续片/发布，或丢 context 导致后续失败；特殊字符破坏 URL | P1/P2：按协议文档校验分片响应；非末片缺 context 视为错误；用 `Url`/query_pairs 构造并编码；联调确认 NOS 响应 schema |
| 12 | 中 | 同步 `md5_file_hex`/`read_file_range`/metadata 在 async runtime 内执行，4 MiB 读块与全文件 MD5 会阻塞 worker/运行时线程；进度 0→0.14 无哈希阶段细分（`api/cloud.rs:501-513,727-735,1016-1018,1102`） | 大文件卡运行时/进度条长时间不动；影响同运行时其他异步任务 | P2：`spawn_blocking`/专用 blocking 线程做 IO/hash；哈希分块回报进度；前端显示“计算 MD5”进度（不一定要精确） |
| 13 | 中 | `post_weapi` 的 320ms 闸门是 ApiClient 全局；云盘批量操作/候选联想会与播放 URL、歌词、搜索共用启动锁；无退避/429/风控区分（`client.rs:81-87,198-207`；`api/cloud.rs:51-63`） | 上传/批量匹配期间播放取流变慢或超时；风控时无退避继续请求 | P1/P2：低优先级后台队列与播放关键请求分离速率预算；只读云盘保底 320ms，批量加串行/退避；写/风险码不重试 |
| 14 | 中 | `song_url_v1` 首个 v1 网络错误直接返回 Err，不尝试其他等级/旧接口；最终无 URL 返回 Ok(None)，调用方统称“版权受限”；结果不区分网络/风控/无版权（`api/music.rs:426-435,478-546`、`commands/player.rs:196-204`） | 弱网/限流时误显示版权问题；云盘歌曲失败原因不可诊断 | P2：把错误分层为 `Network/Risk/NoUrl/Forbidden`；网络 Err 允许对下一等级/旧接口重试一次；UI 显示可重试/切换音质/查看诊断 |
| 15 | 中 | 上传检查缺 `needUpload` 时按 false；`needUpload` 字符串、code 字符串、`data` 包裹等未兼容；`pub` 的 `data` 形态仅支持少数（`api/cloud.rs:540-559,712-725`） | 协议返回形态变化时误判秒传或误报成功；秒传可能带 0 id 不发布 | P1：fixture 覆盖 number/string/缺失；无明确成功不发布；对确认的 pub 响应加严格测试 |
| 16 | 中 | `cloud_list` 的 `/weapi/v1/user/cloud` 与 NCM 4.34.1 `/weapi/v1/cloud/get` 路径不一致；删除/匹配 README 路径与代码不一致；`seed` 不验证当前接口 | 某版本线上云端返回 404/空列表，或被误判无云盘 | 联调 P0：真实账号对三个核心读命令做一次最小烟雾；以真实响应为准统一 `api/cloud.rs` 与 README |
| 17 | 中 | `cloud_search` 首个端点/变体网络错误直接 `?`，只有空结果才换关键词/端点；匹配候选只取 6 条且不预填当前歌曲（`api/music.rs:1359-1395`；`Cloud.tsx:155-189`） | 网络抖动时匹配候选为空误以为无结果；找不到正确版本 | P1：候选预填 歌名+歌手、搜索失败与空结果区分、可重试；P2 加建议评分与时长校正 |
| 18 | 中 | `cloud_delete` 只单曲，`build_del_params` 已是数组但无批量入口；无批量取消/重试/匹配/清队列（`api/cloud.rs:304-306`、`commands/cloud.rs:35-49`） | 批量整理几十首只能逐条点，易出错/请求密集 | P1：前端多选+顺序调用单删，显示阶段与部分失败；P2：联调数组 `songIds` 后加批量命令（分块、逐项结果） |
| 19 | 中 | 云盘列表无服务端搜索/排序参数；`added_at` 不参与排序；无当前筛选/排序 UI；基于已加载数据的筛选并不等于全库 | 用户找不到老歌；按“最近添加/未匹配/无损”无法整理 | P1：先加载集内搜索/筛选/排序 UI 标明范围；P2：显式“载入全部”/云端搜索命令（顺序分页，支持取消），再考虑服务端搜索 |
| 20 | 中 | 云盘与本地下载/扫描/歌单无关联；未匹配只按元数据无校验；匹配后队列仍是旧快照（`stores/cloud.ts:441-447`、`demoCloud.ts:201-213`；本地索引见 B1.7） | 不知道云盘歌是否本地已有；重复占空间；删除当前云盘项后队列仍指旧项 | P2：匹配 id 与 downloads.track_id 关联显示“本地已下载”；同 canonical 元数据/可选 MD5 生成只读重复报告；不在重复工具中自动删云盘 |
| 21 | 低中 | `read_local_audio_meta` 仅读 primary/first tag，时长/码率为 0 仍继续 check；bitrate 单位依赖 lofty kbps×1000，若实际语义不同秒传不会命中（`api/cloud.rs:461-498,529-538,1043`） | 元数据空白/单位差异导致秒传失败走全量上传；无法预填正确信息 | P1/P2：联调确认 check 的 length/bitrate 单位；入队前元数据预览；保留 NOS 降级 |
| 22 | 低中 | `client.rs:298-304` 的 `truncate` 按字节切片 `&s[..max]`，HTTP 错误体含中文且切点落在多字节字符中间可能 panic（`post_weapi` 非 2xx 分支调用） | 罕见情况下错误处理本身崩溃/任务卡住 | P0 小修：按 `char_indices` 安全截断或取 `chars().take(max)`；加非 ASCII 测试 |
| 23 | 低中 | `has_more`、`uploaded = file_size>0`、`added_at` 等对缺失/异常类型过度推断；`normalize_add_time` 假设秒<1e10（`api/cloud.rs:105-112,236,260-271`） | 不同服务端字段形态下列表提前停止/标签错；`uploaded` 不能完全等同真实文件 | 联调确认后改 mapper；不依赖 `uploaded` 做删除/播放决策 |
| 24 | 低 | `cloud_upload_enqueue`/cancel/retry 对空路径/未知 task 静默返回快照；Manager `Mutex` 中毒后 `snapshot` 返回空；无事件推送（`commands/cloud.rs:51-89`、`api/cloud.rs:918-979`、`stores/cloud.ts:91-118`） | 用户点取消/重试无反馈；异常后队列消失且任务卡死；800ms 轮询开销 | P1：命令返回明确 Ok/Err 或包含结果；P3：事件推送 `furina://cloud-upload` + 事件兜底轮询 |
| 25 | 待联调 | 真实响应路径（`/user/cloud` vs `/cloud/get`）、`size/maxSize` 单位/零值、`songId` 与 `cloudSongId` 语义、秒传 `needUpload` 缺省、取消匹配 `asid=0`、批量 `songIds` 是否支持、云盘曲目 URL 解析方式、NOS host/token/Content-MD5/context 细节、配额计算是否含秒传 | 结论不可只凭当前离线代码确定 | 按 B5 的联调清单逐项录 fixture；不要先按假设改协议 |

## B2. 日常使用缺口与进阶能力分析

### B2.1 上传、格式与分片

- **当前：** 仅 `enqueue(paths)`；扩展名靠路径/选择器，允许所有文件；无大小上限、无元数据编辑、无并发文件（单 worker 串行）、无暂停、无分片断点、取消不撤销云端对象、失败无自动重试。分片固定 4 MiB，context 串行传递；重试从第一片开头。
- **日常缺口：** 用户选了错误文件后才在 worker 失败；大文件哈希/上传长时间无阶段反馈；网络抖动需要手动重试；应用退出后队列全丢；云盘实际支持格式/大小上限未知。
- **进阶方向：**
  - 规则前端化：可配置/可测试的扩展白名单（以联调结果为准），空文件/不可读/无权限入队即失败；显示“不会上传：格式不支持/未选择文件”。
  - 上传前元数据预览（标题/歌手/专辑/时长/码率/文件大小/预计模式），允许编辑后再入队；保留“无标签用文件名”的现有回退。
  - 进度分阶段：hashing/checking/uploading/publishing 分离；上传进度用字节/片数，hash 可只显示阶段避免假百分比；节流为事件或较低频轮询。
  - P2 `spawn_blocking` + 取消令牌；取消语义说明：未开始/已排队会直接取消，已开始只“停止后续”，已发布需另行删除；发布前确认/发布后刷新核对。
  - P3 持久化任务与断点续传（先小规模验证 NOS 续传是否可用；否则只保留历史并安全重传）。不要先承诺“断点续传”而不验证服务端是否允许。

### B2.2 自动匹配、手动匹配、解绑与重匹配

- **当前：** 只能手填正整数官方 id 或从最多 6 条搜索结果选；匹配成功后覆盖官方元数据；无取消匹配；重复点“匹配曲库”可直接覆盖；没有自动匹配、建议排序、冲突检测或“保持云盘原名/封面”选项。
- **需要区分三件事：**
  1. **自动建议**：本地根据云盘标题/歌手/时长/文件信息生成候选并排序，必须用户确认；
  2. **手动匹配/改绑**：用户选官方 id；改绑前明确提示将替换已有绑定，并显示原绑定→新绑定；
  3. **取消匹配**：向服务端传 `adjustSongId=0`（公开资料已验证的约定，需真实账号确认）；成功后把 `matched_song_id` 清零，重新以云盘文件信息显示，不删除云盘文件。
- **匹配判定：** 标题/歌手归一化（可复用 `src/lib/searchNormalize.ts`）、时长差（≤约 3 秒为强信号，仍需确认）、专辑、歌手集合重叠、文件名/ID3；同分多候选时不要自动选。展示每个候选的 id/标题/歌手/专辑/时长/封面；禁止自动绑定低置信候选。
- **重复占用：** 同一个官方目标 id 被多个云盘条目绑定的风险由服务端/UI 检查；至少在前端加载集内警告“已有云盘曲目绑定此 id”，不要只手填 ID 盲绑。
- **质量标签：** 匹配只是“元数据关联”，不是“文件变为官方音质”。保留 `file_quality_label`（来自云盘文件）、另存 `catalog_quality_label`（官方曲目），UI 分开显示；不要让官方标签覆盖文件标签。
- **返回状态：** 匹配后尽快以服务端列表刷新为准；详情补全失败不是匹配失败，但 UI 必须显示“已绑定，正在刷新资料/资料暂不可用”，不可两者状态不一致。

### B2.3 容量提示与配额

- 当前只展示已用/总量/百分比，无剩余容量、分级预警、上传前检查。`total_bytes=0` 用 0% 也不对（未知≠0）。
- 建议：容量卡显示“剩余 X”；≥85% 警告、≥95% 危险/建议清理；`total==0` 显示“容量未知”，不画假进度；把队列中未完成任务的总大小作为“预计峰值新增”，并注明秒传/服务端去重可能不占空间；上传完成后以服务端容量为权威。不要仅凭本地估算硬拒绝所有上传（秒传可能不占用；但可以提示并让用户确认）。
- 删除成功后也应刷新服务端容量；本地扣减只做即时乐观反馈，失败要回滚，不能把 `data: true` 当唯一真相（见 P0）。

### B2.4 云盘音质回退与播放源

- **先确认产品目标：** “云盘”功能的价值是播放用户自己的文件，而不是用官方 id 去放官方版本。需要把“云盘源”和“官方匹配源”建模成两条可选择/可回退的路径。
- **建议策略（必须联调确认 URL 接口语义后）：**
  - 云盘曲目 → 先解析云盘原文件（保留原始 `cloud_song_id`、真实格式/码率/质量标签）；
  - 若云盘文件 URL 失败/不可得，且有官方匹配 → 回退官方曲目（按用户设置的音质档位走现有 `song_url_v1` 的降级）；
  - 无匹配且云盘 URL 不可得 → 明确显示“云盘文件无法播放/未匹配”，不要谎称版权限制；
  - UI 标识实际音源：“云盘原文件 / 官方回退”，以及回退音质；沉浸页/歌词/下载/统计仍使用原云盘 track id 还是官方 id 要定义（不建议悄悄换 id 导致歌词/历史错配）。
- **实现注意：** `Track` 模型要带源类型/云盘 id/官方 id（或播放队列单独携带来源结构）；`PlaySource` 增加云盘分支；预加载缓存键至少含来源/质量，并有 TTL 或过期重试；`downloads` 本地优先仍可按官方 id 命中，但要明确优先级（本地下载 > 云盘原文件 > 官方流？由产品决定并记录）。在 URL 契约未验证前，先如实标记“当前仅按通用官方 URL 解析”，不要把 P2 当作已实现。

### B2.5 批量操作

- 当前无多选；后端删除参数虽包成 `songIds:[single]`，不能据此假定支持多项。
- **先做安全批处理：** 前端行首 checkbox + 全选当前已加载/清除选择；批量栏显示“已选 N 首/总大小”；批量删除走顺序单删队列（每首 320ms 限速、单项成功/失败记录、可中断、部分失败汇总），复用单曲删除确认；不并行轰炸。
- **后做原生批处理：** 联调确认 `songIds` 多项是否支持后，后端 `cloud_delete_many(ids)` 分块（例如 20–50，按联调限制）并返回逐 id 结果；服务端若只支持部分成功，不能只返回 bool。
- **批量匹配不建议“一键绑定”：** 只做批量生成候选/导出待确认列表；自动匹配绑定风险高（版本/时长/同歌名不同歌手）。
- 批量取消/重试上传：先在前端对选中任务顺序调用现有命令，等待 result；随后做批量取消令牌。

### B2.6 搜索、排序、筛选

- 当前无服务端搜索参数，也无前端工具栏；`cloud_list` 只有 `limit/offset`。
- 首版前端工具栏：搜索歌名/歌手/专辑/文件名（用现有 `searchNormalize` 做中英文/简繁/全半角归一化）；筛选全部/未匹配/已匹配/无损/标准；排序最近添加、标题、歌手、文件大小、时长。
- **范围要诚实：** 仅已加载数据时显示“已加载 N / 共 M 首”，不要把局部筛选当全云盘搜索。需要按 `added_at` 等排序且全量时，可加显式“载入全部云盘”动作：顺序分页（每页 100，受 320ms 闸门与退避），取消按钮，合并去重；或在契约确认有云端搜索接口后走服务端。全量加载会放大请求/内存，不应自动在进入页面时触发。
- 与筛选组合时保留当前 “hasMore/offset” 状态，筛选不改变服务端页游标；全量合并数据后再分页只做本地虚拟列表。

### B2.7 本地与云盘去重/关联

- **强关联：** `matched_song_id` 与 `downloads.track_id`/本地库 track_id 相等 → 可标“本地已有”；通用本地优先播放已按 track_id 命中。注意未匹配的云盘 id 不能冒充官方 id。
- **弱关联：** 未匹配云盘条目与本地扫描条目按归一化 title+artist、专辑、时长容差、文件大小/格式比对；只用于“可能重复”的只读报告，不能自动删任何一边。
- **内容强关联：** 本地文件 MD5 与云盘上传 MD5 是最强等值，但当前本地扫描索引只存 `track_id,size,mtime_ms,path`（`download/local_library.rs:56-64`），不存 MD5；对候选少量按需 hash 并缓存，避免全库扫描。云盘只返回上传任务里的 md5（未持久化）；从云盘列表拿不到历史文件 MD5。
- UI：云盘行显示“本地已下载/本地索引有/可能重复”；本地曲库/离线下载页可反链云盘（若需要）；重复报告只给操作建议，标清“移出本地索引”与“从云盘删除”是不同动作，绝不在一个确认里混合。

### B2.8 API 风控与失败重试

- 现有网络层没有重试/退避/错误分类，只有 320ms 启动间隔；上传 NOS 分片绕过 ApiClient 的速率闸门（独立 reqwest，`api/cloud.rs:900-905`），可能由外部网关限制而非 320ms 保护。
- 建议把云盘操作分三类：
  1. **只读/可重试：** 列表/详情/搜索/匹配候选，网络超时、5xx、非风控业务码 → 最多 2 次指数退避+抖动；尊重 320ms 底限，不并发轰炸；取消/切换账号立即作废。
  2. **幂等写（视联调）：** 删除/取消匹配、匹配改绑——重试仍可能重复请求，前端按结果刷新，不自动无脑重试；返回业务码 301/250/460/405 时停止并提示。
  3. **上传阶段：** 秒传检查/发布/入库需确认幂等性；网络超时后不能确定服务端是否已登记/发布，重试前应先查/刷新云盘（若无法查询，则提示用户核对，不要重复发布）。`NOS` 分片重试同一 offset/相同 context 的安全性需实测，不能先假设幂等。
- 失败应带阶段（取列表/秒传检查/NOS 分片/登记/发布）与可操作建议（重试/重新登录/稍后/检查网络/清理）；不要只展示英文 `network error`。
- 只在真正可重试场景自动；风控类（对应评论错误表中的 250/460/405/503，以及云盘可能返回的风控码）不自动重试。不得为了绕过风控改 IP/伪造设备指纹；这是产品稳定性问题，不是绕过检测的任务。

### B2.9 持久化、事件与隐私

- 上传任务应持久化最小状态：id、源路径、文件名、size、mtime、MD5（可空）、阶段、已传字节/片数、context（仅当协议支持安全续传）、song_id、错误、创建/更新时间；不持久化 token/Cookie。启动后恢复历史，进行中任务标记 `interrupted`，由用户手动重试；只有验证可续传后才从上次 offset 续。
- 用 Tauri 事件推送进度（`furina://cloud-upload`），仍保留低频 resync 兜底，替代 800ms 轮询；事件 payload 不含路径以外的敏感信息，路径也不写日志。前端关闭/托盘退出后内核仍运行是现有架构能力，但最终退出仍会丢内存队列；持久化可解决。
- 退出登录/切换账号时清空/隔离当前账号列表、上传任务、预加载缓存与已选集合；禁止把上一账号的 `MUSIC_U`/URL/任务结果混到新账号。

## B3. 分期改造方案

### P0：先把“说真话/不丢状态”修好（小改动，收益最高）

目标：不新增协议依赖，消除会让用户误判的 bug，为后续改动稳住遥测/状态。

1. **严格业务响应解析（`api/cloud.rs`）**
   - `json_ok` 支持 number/string code，仅接受明确成功码；缺 code 不当 200，除非有经过 fixture 验证的端点。
   - `map_delete_response` 只接受明确的 `data=true` / `success=true`（或联调确认的 code 200 规则），不再默认 true。
   - `map_match_response` 不在缺字段时推断 matched；不要把 `data.songId`（若实测可能是云盘 id）无条件当官方 id，按 fixture 确定优先级。
   - `map_pub_v2`/`map_upload_info`/`map_upload_check` 对 string bool/缺字段不猜成功；`needUpload` 缺失时按联调结果决定，首版宁愿走 NOS 真上传，也不要错走秒传。
2. **结果 UI 如实反馈（`Cloud.tsx`、`stores/cloud.ts`）**
   - 删除失败不关 modal，显示行内错误；按钮 loading 期间防重。
   - toast 用带 timeout 的状态（3–5s 自动清）+ 手动关闭，不再占 `heroNote` 永久。
   - `cloud_match` matched 后若 `track=None`，仍视为已绑定但调用 `refresh()`；成功提示写“已绑定，刷新资料中/资料暂不可用”，不要关闭后展示旧封面。
3. **store 竞态与分页稳健性**
   - 增加 `requestSeq`（hydrate/refresh/loadMore/删除/匹配各自或统一 epoch）；登出 `resetDemo` 后旧响应丢弃。
   - `refresh` 分开处理：不要一次请求 `max(30, tracks.length)` 后整体替换；最多请求一页/或逐页合并保留已加载后缀；最简单 P0 是 `refresh` 重置到第一页（30 条）并清 `hasMore` 后重新加载，明确不回退已加载大列表，后续再做增量刷新。
   - `loadMore` 记录服务端 `offset` 或基于首页 offset 递增，删除/去重后如果集合变动过大则 refetch；按 `song_id` 去重，`hasMore` 保留。
4. **文档不漂移**：更新 README 的云盘路径（待联调后）、AGENT_MAP 去掉不存在的 `cloudRequestId`，同时记录新行为；本次只读不执行。
5. **小修：** `truncate` 按字符安全截断；未知 task/空 paths 给出明确错误或至少提示（若改签名需同步前端）。

**验收：** 失败响应不再显示成功；删除失败留在弹窗；toast 自动消失；并发 hydrate/refresh 不串账号；>100 首不会因刷新截断；现有 Rust/前端测试更新后全过。

### P1：日常可用 MVP（中等改动）

1. **取消匹配/改绑 UI + `cloud_unmatch` 命令**
   - API：POST match with `adjustSongId=0`；真实账号联调成功响应和 `matched_song_id` 清空后的列表状态。
   - 前端：已匹配项显示「取消匹配」「改绑」；改绑二次提示替换旧 ID；取消匹配二次确认；统一刷新列表/队列。
2. **工具栏：搜索/筛选/排序（已加载集合）+ 明确范围**
   - 在 `Cloud.tsx` 曲目 cardHead 下加 toolbar，沿用 `History.tsx:474-499` 的搜索+filter pill 视觉；搜索输入防抖，纯前端过滤；显示“已加载 N / 共 M”；无结果空态区分“无云盘曲目”与“筛选无结果”。
   - 排序：最近添加（`added_at` desc）、标题、歌手、大小、时长；默认保持服务端顺序，UI 标注“当前加载顺序”。
   - 后续加「载入全部」按页拉取，单独按钮，不默认自动。
3. **批量删除安全版**
   - 行首 checkbox，选中集合，批量栏显示数量和总大小；复用删除确认弹窗，确认后顺序调用 `cloud_delete`（每项结果记录，失败保留失败项与错误），期间可取消后续；全部成功后刷新/更新容量。原生批量 `cloud_delete_many` 待 `songIds` 多项契约验证后再做。
4. **容量/入队预检**
   - 容量卡加剩余、85%/95% 警示态；`total=0` “容量未知”；上传队列汇总预计新增（仅非 instant/待执行任务；标注秒传可能不占）；超容量只警告/确认，不硬拒。
   - 入队扩展白名单/存在可读/size>0/路径去重（同路径同 size 跳过或 warning）；错误进入任务 error 或命令 Err，不能再静默。
5. **匹配体验**
   - 打开弹窗时用当前歌名+歌手预填搜索；区分“搜索失败”与“无结果”，失败可重试；结果显示时长/专辑以便人工核对；不自动绑定。
   - 改绑/匹配成功后始终 refresh 目标条目/第一页，修复 track=None 分裂；保留文件质量标签（见 P0/P2 UI 字段）。
6. **可读错误与轮询**
   - 错误映射至少区分网络/登录/风控/参数/配额/NOS 阶段；轮询失败在 UI 显示“状态同步中断，点此重试”而不是吞掉；`newly done` 刷新失败保留按钮可重试。

**验收：** 可搜索/筛选/排序已加载列表；批量删除逐项可追踪；取消匹配/改绑流程真实可用；入队错误有反馈；容量预警/剩余可见；匹配候选合理且无静默状态分裂。

### P2：核心播放、可靠性与本地联动（中大型）

1. **云盘播放来源与音质策略（先契约测试）**
   - 验证 `song/url/v1` 对云盘 id 的返回行为及匹配 id 的差异；验证成功后增加 `Cloud` PlaySource/`Track` 来源字段（或队列内旁路结构，避免大规模结构迁移）。
   - 解析顺序建议：本地下载（同 id）→ 云盘原文件 → 官方匹配回退 → 错误；将实际来源/音质/回退原因写入 `stream_level`/snapshot 并显示在 PlayerBar/沉浸页。
   - 保持 `file_quality_label` 与 `catalog_quality_label`；音质设置请求官方回退时仍走 `song_url_v1` 降级链，但 UI 标明实际音质。预加载缓存加 TTL/来源/质量键；登出清缓存。
2. **上传/删除任务可靠性**
   - 用协作取消令牌/select 中断 HTTP 等待；取消只在发布前承诺可停止，发布请求在飞时提示“处理中，可能已入库”并自动核对。
   - `spawn_blocking` 处理 hash/读文件；NOS 响应业务码/context 校验；URL 通过 `url` 构造器编码；按顺序串行每个文件的分片。
   - 可重试网络错误自动退避一次（上传阶段先验证幂等），失败详情分阶段；SSE/事件推送进度。
   - SQLite 任务历史与重启恢复（最小：保存历史+中断标记；续传仅在验证 NOS 可用后）。
3. **本地-cloud 重复/关联**
   - 已匹配 id ↔ downloads/local track id 显示本地徽标/离线优先说明；只读重复报告（规范标题/歌手/时长）并可选计算少量 MD5；分开展示“移出本地索引/从云盘删除”，绝不自动删。
4. **全量云盘索引**
   - 选择“载入全部”时顺序拉取所有页（批量大小按契约测试），节流/取消；SQLite 或内存索引按账号+uid 隔离；支持全库搜索/排序/筛选，显示加载进度/部分失败。若后续确认云端搜索 API，可替换为服务端搜索。

### P3：进阶能力（值得做但不阻塞日常）

- 分片级断点续传与上传并发度设置（单个文件仍必须保持 NOS context 顺序；多文件并发需实测风控后放量）。
- 原生批量 API（删除、重试、取消）按服务端能力落地，逐项结果与限流策略。
- 自动匹配候选评分、同曲不同版本冲突提示、封面/标签编辑后上传、重复文件合并建议。
- 歌单/本地曲库/云盘互相跳转、云盘下载到本地（复用 DownloadManager 或新增专用取流，需避免假设 URL）、云盘封面本地缓存、听歌统计归属规范。
- 详情/操作历史/撤销删除（若服务端可恢复）与上传任务诊断面板。

## B4. 最小改动建议（按优先级排序，供实现排期）

如果只做一轮短迭代，建议严格按此顺序：

1. **`src-tauri/src/api/cloud.rs`**
   - 严格 `json_ok`、`map_delete_response`、`map_match_response`、`map_pub_v2`、`map_upload_check`；新增对应 fixture 单测。
   - `truncate` 字符安全（`client.rs`）。
   - 不动协议路径，先不猜新接口。
2. **`src-tauri/src/commands/cloud.rs` + `api/cloud.rs`**
   - 新增 `cloud_unmatch`（内部复用 `cloud_match` 但明确允许 target=0，校验/消息区分）；注册 `main.rs`；用真实账号验证后再放 UI。
3. **`src/stores/cloud.ts`**
   - `requestSeq`；hydrate/refresh/loadMore 请求代次；适配新 `cloud_unmatch`；删除/匹配后刷新或正确回滚；替换 `refresh` 100 截断策略；入队错误不吞。
4. **`src/views/Cloud.tsx`**
   - 删除失败不关窗；toast 自动消失；已匹配项区分改绑/取消匹配；容量剩余/警告；文件入队前提示；匹配加载/空结果区分与预填。
5. **`src/lib/demoCloud.ts`**
   - `applyCloudMatch` 不覆盖 `quality_label`（保留 file label，另设 catalog label）；更新 demo/Tauri 双端测试。
6. **测试**
   - 补 Rust：严格错误码/fixture/missing needUpload、取消失败、匹配详情失败仍绑定、truncate 非 ASCII。
   - 补前端：请求代次、删除失败弹窗、toast 清理、取消匹配、标签保留、筛选/排序。
7. **之后再做（不要混进 P0 PR）**：播放来源结构、SQLite 任务持久化、批量 API、全量索引、分片续传。

风险控制：`cloud_unmatch`、云盘 URL、批量删除数组都属于“需真实账号契约确认”的改动；应单独开关/单独 PR 验证，不把未验证的端点猜测混进 UI 主路径。任何写操作都不要在测试不足时做自动重试。

## B5. 验证与联调清单

### B5.1 离线自动化（可先补、无账号依赖）

**Rust（`api/cloud.rs` 单测扩展）：**

- 响应业务码：number/string/缺失/400/301/250/460；data 对象/bool；确保畸形响应不会误报成功。
- 列表：`data/allSongs/cloudSongs/songs`；无 count 但有满页；`hasMore` 布尔/数字/字符串；limit 超过 100 clamp；offset 回显；容量字段缺失。
- 映射：`songId/cloudSongId/simpleSong.id` 优先级按真实 fixture；`matched_song_id` 与 `simple_song_id` 不混；`ipLocation` 不适用这里，但 `artist/album/cover` 缺字段。
- 上传：needUpload 真/假/缺失/字符串；songId 0/缺失；instant 发布；NOS alloc/URL 编码特殊 context；分片返回 HTTP 200 但业务失败；context 缺失；末片 complete；info/v2；pub 成功/失败/字符串 code。
- 状态机：取消在 checking/uploading/publishing 每个 await 后的行为；cancel→retry 竞态（旧 run_task 不得在 retry 后写旧进度/重复发布）；未知 task 的 cancel/retry 结果；队列 FIFO 与 UI 最新在前。
- 会话：已有 client 测试无需重复；云盘批量命令的 uid 缺失/0 拒绝；登出清理。
- 文件：0 字节、不存在、目录、非 ASCII 错误体截断不 panic。

**前端（Vitest）：**

- `stores/cloud`：请求代次丢弃旧响应；refresh/loadMore 交错；删除后服务端刷新一致；`cloud_unmatch` 更新；批量顺序单删部分失败；toast timer；登录/登出/切账号清空。
- `demoCloud`：标签保留（file vs catalog）、筛选/排序纯函数、容量剩余计算（total=0）、格式/路径去重。
- 组件（建议新增，至少核心）：删除失败弹窗不关、toast 自动清、已匹配/未匹配按钮文案、容量警告、匹配成功 track=None 时刷新、候选空结果与错误区分、键盘/焦点/Esc。

### B5.2 真实账号联调（隔离测试数据，不写生产凭证到日志）

1. **读取最小烟雾：** 登录测试账号 → 调当前 `cloud_list(limit=5,offset=0)` → 记录实际 HTTP 路由、`code`、根结构、`count/size/maxSize/hasMore`、`songId/cloudSongId/simpleSong.id/matchedSongId`。若 `/user/cloud` 失败，验证 `/cloud/get` 候选（在分支中试，不直接改主路径）。
2. **上传链路：** 用小 mp3 + 带标签 flac 各一；记录 check 响应（`needUpload`/`songId`）、alloc 响应、NOS http 头/响应/context、info、pub、随后列表与容量变化；再重复同文件验证秒传真实分支；同时确认 `bitrate`/`length` 单位。
3. **匹配：** 未匹配条目→有效官方 id→立即列表/封面/歌词/播放状态；故意用无效 id / 断网模拟 `song_detail` 失败；验证 `adjustSongId=0` 取消匹配；检查同一官方 id 是否可被多条绑定（服务端行为）。
4. **删除：** 删除临时上传项，验证 `data/success/code`；断网/401/风控失败时确认 UI 留窗；检查删除后容量、offset/分页、当前队列。
5. **播放：** 分别播放未匹配/已匹配云盘项，抓 URL 解析日志核对实际 id/source/level/URL；验证云盘文件是否可用 `song/url/v1`、匹配后是否返回官方流；记录错误码/提示；验证音质降级、预加载缓存、登出后；
6. **配额/格式：** 尝试不支持格式、0 字节、超大文件（在测试账号安全额度内）；记录服务端限制；不要为验证配额上传大量真实数据。
7. **风控：** 以低速做批量列表/删除顺序请求，观察 301/460/405/503 等，评估 320ms 是否足够；不要故意高频轰炸或绕过风控。

### B5.3 产品验收

- 任何失败不会显示成功 toast；成功 toast 会消失；错误保留用户可重试上下文。
- 取消/重试/发布状态与服务端最终列表一致；重启应用至少能知道之前任务的成功/失败/中断（P2 后）。
- 云盘列表、搜索、排序、容量统计与“已加载/全量”范围文案准确。
- 匹配/改绑/取消匹配不丢真实文件，不覆盖文件音质标签，不让播放队列指向旧 id。
- 音源徽标与错误文案不误导：用户知道正在听云盘原文件还是官方回退，知道失败是网络/风控/无版权/未匹配哪一类（能区分的范围内）。

## B6. 仍需联调/明确的产品决策

1. 产品是否允许“已匹配云盘曲目播放官方回退”；若允许，默认优先云盘原文件还是官方版本？切换/回退提示如何展示？
2. 云盘删除后是否联动移除正在播放队列/加入回收站；当前没有回收站，需产品确认。
3. 匹配后歌词/历史/红心/歌单 ID 归属采用官方 id 还是云盘 id？这会影响 `Track` 模型和本地下载关联，不应在实现中临时决定。
4. 取消上传的确切承诺：“本地停止后续请求”还是“尽量中断 + 已发布则需删除”？在协议验证前按前者措辞。
5. 本地下载优先于云盘原文件的顺序、下载后是否自动保留云盘文件、重复报告的删除权限边界。
6. 云盘全量索引是否落 SQLite（多账号隔离/迁移）或仅内存；自动加载全量的性能与请求预算。
7. `limit`/页大小、批量删除上限、文件大小/格式/时长限制、配额计算方式、失败重试次数与冷却时间，全部以联调结果为准。

---

## 附录 A. 仓库证据索引（核心）

- 评论完全缺失：`src-tauri/src/commands/mod.rs:1-7`、`src-tauri/src/main.rs:680-772`、`SPEC.md:137-157`、仓库全局检索（本报告 A1）。
- API 会话与限速：`src-tauri/src/api/client.rs:58-87,198-295`；eapi 加密：`src-tauri/src/api/crypto.rs:199-244`。
- 云盘 IPC：`src-tauri/src/commands/cloud.rs:13-89,130-221`；注册：`src-tauri/src/main.rs:407-412,700-707`。
- 云盘协议与上传：`src-tauri/src/api/cloud.rs:24-34,115-317,334-422,438-725,741-1188`；单测：`1195-1591`。
- 云盘模型：`src-tauri/src/api/models.rs:568-651`。
- 播放通用链：`src-tauri/src/commands/player.rs:124-220`、`src-tauri/src/api/music.rs:413-547`、`src-tauri/src/state.rs:157-212`。
- 前端云盘：`src/stores/cloud.ts:27-495`、`src/views/Cloud.tsx:69-775`、`src/lib/demoCloud.ts:201-692`、`src/lib/models.ts:783-853`。
- 双主题/动效/性能红线：`src/styles/tokens.css:38-154,166-255`、`DESIGN.md:27-41,124-137`、`src/App.tsx:674`。
- 现有弹窗/过渡模式：`src/views/Cloud.tsx:532-772`、`src/components/ImmersiveBackdrop.tsx:33-90`（基线）。
- 测试：`src/lib/demoCloud.test.ts`、`src/stores/cloud.test.ts`、`scripts/visual-check.mjs:1323-1542`。
- 文档漂移：`README.md:29-35`、`AGENT_MAP.md:35,53`、`ROADMAP_TODO.md:198-220`。

## 附录 B. 外部公开资料（评论接口/客户端）

> 均为第三方逆向/社区资料，不是网易官方文档；发布日期、版本和可用性可能变化。

- NCM 4.34.1 npm 包：`https://cdn.jsdelivr.net/npm/NeteaseCloudMusicApi@4.34.1/package.json`
- NCM 4.34.1 文档：`https://cdn.jsdelivr.net/npm/NeteaseCloudMusicApi@4.34.1/public/docs/home.md`
- NCM 4.34.1 评论模块：`.../module/comment_music.js`、`comment_album.js`、`comment_playlist.js`、`comment_mv.js`、`comment_new.js`、`comment_hot.js`、`comment_floor.js`、`comment_like.js`、`comment.js`
- NCM 4.34.1 工具：`.../util/config.json`、`util/request.js`、`util/crypto.js`
- 2025 镜像备份（4.25.0）：`https://github.com/nooblong/NeteaseCloudMusicApiBackup`（`module/comment_*.js`、`util/request.js`；2025-01-12 commit `ed28a571...`）
- go-musicfox 评论体系方案（2026）：`https://github.com/go-musicfox/go-musicfox/blob/929cb98c0380a7f49c7c64848444eeb01d27e174/docs/comment-system.md` 与 `internal/structs/comment.go`、`internal/netease/comment.go`
- hana-music-api（2026）：`https://github.com/campanula-music/hana-music-api/blob/main/src/modules/comment_new.ts`、`src/core/upstream-schemas.ts`
- NeriPlayer PR #476 与映射器：`https://github.com/cwuom/NeriPlayer/pull/476`、`https://github.com/cwuom/NeriPlayer/blob/c14970c4310bf3c6651a0e7afac55eb07898822c/modules/platform/src/main/java/moe/ouom/neriplayer/platform/comments/mapper/NeteaseCommentMapper.kt`
- 社区错误记录：Binaryify/NeteaseCloudMusicApi issues #148、#408、#558、#1014、#1214、#1442；ncmm issue #75（`code:250`/CheckToken）
- 云盘取消匹配公开记录：Binaryify/NeteaseCloudMusicApi issue #1212（`adjustSongId=0`）；社区工具 LuckyJie3/NetEaseMusicCloudMatch、Winter-Ignition/NeteaseCloudMatch_Python（均非官方）
- 云盘上传/NOS 参考（第三方）：`mytv-android/myMusic` 的 `docs/local-music-cloud-sync-spec.md`、NCM `cloud_match.js`/`user_cloud.js` 等；这些材料只用于识别待联调项，不代替真实账号测试
