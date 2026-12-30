# 上游同步规则（SYNC）

本仓库是双客户端 fork：本地 v1.2.0/v1.3.0 先加了 Eta 适配，上游自 db6425f（其 1.3.0）起也自带 DSH/Eta 双客户端兼容，两套 Eta 实现架构重叠。同步的目标是持续吃上游更新，同时不丢本地更严的安全边界与独有功能。2026-12-28 合并上游至 18ed09a（上游 1.3.8）为本地 1.3.9，2026-12-29 合并上游至 de88e95（上游 1.3.9：不再要求公开链接交付、dsh-go 多图 HTML table 网格内联）为本地 1.3.10，2026-12-30 合并上游至 136e406（上游 1.3.20：Operit2 工具桥、Eta/DSH 纯聊断轮修复、Eta show_image 图片卡片与统一产物目录、lib/prompt.mjs 上游恢复）为本地 1.3.21，合并策略：通用/DSH/媒体逻辑以上游为准，本地政策覆盖处见下「本地保留」与「已知政策冲突」。

- 上游（upstream）：`weisyr/magpie-muse-ai`，分支 `main`
- 本地 fork：`CherishRx/magpie-muse-ai`，分支 `main`
- 本地工作区：`~/workspace/magpie-muse-ai-work/magpie-muse-ai`
- 推送方式：GitHub connector snapshot（整仓快照推送）。注意 snapshot **不传播删除**：上游删掉的文件不会自动从 fork 消失，合并时需人工核对上游删除清单，确认后手动删（本轮上游删除 `lib/prompt.mjs`，已随合并删除，推送时需确认 fork 侧手动删）。

## 节奏与汇报

- 每 **6 小时**检查一次 `upstream/main` 是否有新提交。
- **每次检查都汇报**，包括无更新：报 upstream 头、fork 头、结论（无更新 / 已合并推送 / 卡住）。
- 有更新才合并；无更新不做任何改动。

## 合并原则

- **通用逻辑以上游为准**：登录（`lib/login.mjs`、`lib/password.mjs`、`lib/session.mjs`）、引擎与协议（`lib/engine.mjs`、`lib/hatch.mjs`、`lib/noise.mjs`、`lib/nacl.mjs`、`lib/wire.mjs`）、媒体生成与回传（含图片内嵌 3MB、Eta 图片结构化附件与存手机打开、交付守卫、心跳、cloud intent 路由）、客户端检测与围栏骨架（`lib/bridge.mjs` 的 `detectClient`/`bridgeInstructions` 目录预算/`isWorkIntent`/`bridgeReminder`）、纯原话模式与指纹隔离（`lib/pure.mjs` 通用部分、`extractPureTurn` 客户端命名空间）、额度显示（`lib/usage.mjs`）。上游改了这些，本地跟随。
- **本地保留（安全边界与独有功能）**，合并时不许被上游覆盖掉：
  - `lib/clients.mjs` 整文件：`ETA_TOOLS` 白名单（v1.3.9 起含 `generate_image`，仅 Eta 声明时可用）、`etaGate` 参数门控（personal_search 敏感 source 拦截、calendar/alarm/note 只读 action、personal_activity/device_info 子集、observe_screen 禁截图、ask_user_question 归一化）、Eta 签名兜底 `ETA_FALLBACK_DECLARED`、profile 定义。**Eta 工具必须「声明 ∩ 白名单 + etaGate」**，上游「声明即放行（除 DSH 名）」不许恢复；credentials/clipboard/device_control/GUI/browser_use/present_to_user 等不得放行。
  - `lib/bridge.mjs` 的本地覆盖：`allowedTools("eta")` 白名单交集、Eta 注入文本的本地段（本地数据只读清单/ask 弹窗/禁 widget/grep 字面/路径环境/eta-video 交付）、声明为空时的签名兜底目录、`parseToolBlock` 旧形状（tool_call 围栏、`{"name","arguments"}`、数组参数旧签名）、Eta 本地数据触发词。DSH 注入与目录跟上游（本地只加禁 widget 编号列表一句）。
  - `lib/tools.mjs` 的 `extractWidgetOptions` 与 `lib/engine.mjs` 的 `widgetEvents` 带出（上游选项恢复）；其余旧工具桥函数已随上游删除，不要带回。
  - `lib/pure.mjs` 的 `etaAuxReply` 及 Eta aux 判据（标题/转写/改写/压缩/Mind）。与上游 `localAuxReply` 并存：index 先调 `etaAuxReply` 再调 `localAuxReply`，只拦截一次。
  - `index.mjs` 的本地覆盖：Eta 首轮注入（纯媒体意图例外，见下）、`resolveBridge` 门控拦截回喂重试、ask 合成弹窗与 widget 编号重列兜底、工具结果尾巴历史反查与工具不可用熔断句、Eta 不出 dsh-ui 天气卡、eta-video 围栏（视频不走存手机路径）、`muse-spark` 的 `tool_call: true`、别名模型 `muse-draw` / `muse-motion`、usage 回填（aux/step/流式收尾）。
  - `test/eta-client.test.mjs`（尽量不改）、`SYNC.md`、README 的「Eta 客户端」节与双客户端表述。
- **冲突时两边 profile 都保**：同一处代码上游改了 DSH 行为、本地有 Eta 分支，合并结果必须同时保留 DSH 新行为与 Eta 分支，不许为了消冲突把一边删掉。DSH 路径行为以上游为准，Eta 路径行为以本地政策为准。
- 上游新增功能默认跟上游进对应 profile；是否给另一端做对应适配，单独评估，不在同步合并里顺手扩。

## 已知政策冲突（合并时按此折中，改上游测试需在汇报列明）

1. **tool_call 声明**：本地定版 `true`（Eta 靠它决定带不带工具声明），上游 632af2e 改 `false`。保 `true`，旧保存配置也强制覆盖（其它保存字段保留）。
2. **Eta 放行范围**：上游声明即放行 vs 本地白名单+参数门控。保本地；上游测试夹具的 alarm/calendar 写删 action 改为 Eta 真实只读 action。
3. **Eta 首轮注入**：本地首轮无条件注入 vs 上游常规聊天纯原话（画图不注入）。折中：首轮注入，但纯生图/生视频意图且未声明 `generate_image` 时不注入，目录在之后第一个工作轮注入；声明 `generate_image` 时画图走工具桥注入。
4. **Eta 压缩 aux**：上游发回绑定旁聊（tool_choice=none 不注入不执行、指纹隔离）vs 本地抽取式摘要拦截。保本地拦截（不上游）；指纹隔离仍保留。
5. **generate_image**：加入白名单（只生图、无本地数据访问，且仅 Eta 声明时存在）。上游 1.3.19 起改云端画图 + show_image 显示，generate_image 只在用户明确指定用 Eta 生图时调用（无 show_image 的旧 Eta 画图仍走 generate_image 工具桥）；跟上游。
6. **show_image**（v1.3.21 起）：加入白名单（仅 Eta v4.0.4+ 声明时存在，只展示本地图片卡片，比已放行的 read_image 更弱）；插件交付机器合成调用不受白名单影响（按声明判定）。
7. **Eta 原话守卫**：上游 1.3.19 给危险/个人数据工具加「用户原话须含对应词」守卫（etaGuardAllows），本地不采用——白名单 + etaGate 是唯一门控，personal_search 等只读工具不因原话没带触发词被拦；Operit 的 delete_file/switch_core/package_proxy 守卫保留。scheduled_tasks 等非白名单工具原话再明确也不执行。
8. **Eta 视频交付**：上游 1.3.19 改存 Movies/Magpie 打开，本地保 eta-video 围栏（视频不走存手机路径），etaImages 不含视频；上游 eta-show/eta-show2 视频断言按此改。

## 合并后门槛

1. 跑全部测试：`node --test test/*.test.mjs`，**全绿才推 fork**。改上游测试仅限本地政策覆盖处，每处在汇报列明文件+原因；不要为了过测试删功能或放宽安全门控。
2. 版本号取 `max(上游版本, 本地版本)` 后 bump patch（`package.json` 与 README 同步）。
3. 推 fork 后汇报：upstream 头、fork 新头、合并了哪些上游提交、测试总数与结果、新版本号。

## 卡住时

- 测试红、或冲突解不开：**不推 fork**，保持 fork 现状，汇报卡点（哪个文件冲突 / 哪个测试红、报错摘要、需要谁拍板什么）。
- 上游删文件：snapshot 不传播删除，人工核对后手动删并在汇报里点名删了什么。
- 上游改了插件接口形状（loader 路径、模型声明字段等）导致 Eta 适配失效：先保 DSH 路径跟上游走，Eta 适配单独开一轮修，汇报里明确标注 Eta 暂时受影响的范围。

## 推送状态（2026-12-30）

Cherish 已在 GitHub 授权 Meta Muse AI App 访问本仓库。v1.3.0 已推送到 fork（2026-12-27，12add5f）。2026-12-28 合并上游至 18ed09a（上游 1.3.8）为本地 1.3.9 并已推送 fork（ef97a32，含手动删 lib/prompt.mjs）。2026-12-29 合并上游 4a28aaf+de88e95（上游 1.3.9）为本地 1.3.10，测试 119/119 全绿后推送 fork 并打包 zip（fork 新头以推送汇报为准，此处不写死）。多图网格仅 DSH（dshGrid 门控），Eta 远程视频 eta-video 围栏与图片结构化附件路径保留。2026-12-30 合并上游 a2159a2+9ff0538+ba26274+136e406（上游 1.3.19/1.3.20）为本地 1.3.21，测试 102/102 全绿后推送 fork 并打包 zip（fork 新头以推送汇报为准）。注：上游 136e406 自带 4 个过期红测试（media-inline/file-return 旧体积上限、tool-delivery 首轮注入、pure-mode settle 静默规则），已按上游新行为/本地既有修正改断言。定时同步每 6 小时检查上游、合并、测试全绿后推送 fork 并打包 zip 交付，每次检查都汇报。
