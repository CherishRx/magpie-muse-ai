# 上游同步规则（SYNC）

本仓库是双客户端 fork：上游只适配 DSH Go，本地加了 Eta 客户端适配。同步的目标是持续吃上游更新，同时不丢 Eta 适配。

- 上游（upstream）：`weisyr/magpie-muse-ai`，分支 `main`
- 本地 fork：`CherishRx/magpie-muse-ai`，分支 `main`
- 本地工作区：`~/workspace/magpie-muse-ai-work/magpie-muse-ai`
- 推送方式：GitHub connector snapshot（整仓快照推送）。注意 snapshot **不传播删除**：上游删掉的文件不会自动从 fork 消失，合并时需人工核对上游删除清单，确认后手动删。

## 节奏与汇报

- 每 **6 小时**检查一次 `upstream/main` 是否有新提交。
- **每次检查都汇报**，包括无更新：报 upstream 头、fork 头、结论（无更新 / 已合并推送 / 卡住）。
- 有更新才合并；无更新不做任何改动。

## 合并原则

- **通用逻辑以上游为准**：登录（`lib/login.mjs`、`lib/password.mjs`、`lib/session.mjs`）、引擎与协议（`lib/engine.mjs`、`lib/hatch.mjs`、`lib/noise.mjs`、`lib/nacl.mjs`、`lib/wire.mjs`）、媒体生成与回传、纯原话模式（`lib/pure.mjs` 的通用部分）、额度显示（`lib/usage.mjs`）。上游改了这些，本地跟随。
- **本地保留（Eta 适配层）**，合并时不许被上游覆盖掉：
  - `lib/clients.mjs`（client profile 检测含 Eta system 锚点、Eta/DSH 白名单、`etaGate` 参数门控、ask 归一化、Eta 签名兜底）整文件；
  - `lib/bridge.mjs` 的 Eta 注入文本（本地数据/ask 弹窗/禁 widget）、围栏解析（含 tool_call 旧形状）、Eta 参数兜底、围栏剥除、Eta 触发词；
  - `lib/tools.mjs` 的 `extractWidgetOptions` 与 `lib/engine.mjs` 的 `widgetEvents` 带出（上游选项恢复）；
  - `lib/pure.mjs` 的 `etaAuxReply` 及 Eta aux 判据（标题/转写/改写/压缩/Mind）；
  - `index.mjs` 的 profile 分流（Eta 首轮注入、天气卡、交付通路、aux、提醒句）、`bridgeStep`/`resolveBridge` 门控与 ask 合成、widget 编号重列兜底、工具结果尾巴历史反查、`muse-spark` 的 `tool_call: true` 声明、别名模型 `muse-draw` / `muse-motion`、usage 回填；
  - `test/eta-client.test.mjs`、`SYNC.md`、README 的「Eta 客户端」节与双客户端表述。
- **冲突时两边 profile 都保**：同一处代码上游改了 DSH 行为、本地有 Eta 分支，合并结果必须同时保留 DSH 新行为与 Eta 分支，不许为了消冲突把一边删掉。DSH 路径行为以上游为准，Eta 路径行为以本地为准。
- 上游新增的 DSH 专属功能默认只进 DSH profile；是否给 Eta 做对应适配，单独评估，不在同步合并里顺手扩。

## 合并后门槛

1. 跑全部测试：`node --test test/*.test.mjs`，**全绿才推 fork**。
2. 版本号取 `max(上游版本, 本地版本)` 后 bump patch（`package.json` 与 README 同步）。
3. 推 fork 后汇报：upstream 头、fork 新头、合并了哪些上游提交、测试总数与结果、新版本号。

## 卡住时

- 测试红、或冲突解不开：**不推 fork**，保持 fork 现状，汇报卡点（哪个文件冲突 / 哪个测试红、报错摘要、需要谁拍板什么）。
- 上游删文件：snapshot 不传播删除，人工核对后手动删并在汇报里点名删了什么。
- 上游改了插件接口形状（loader 路径、模型声明字段等）导致 Eta 适配失效：先保 DSH 路径跟上游走，Eta 适配单独开一轮修，汇报里明确标注 Eta 暂时受影响的范围。

## 推送状态（2026-12-27）

Cherish 已在 GitHub 授权 Meta Muse AI App 访问本仓库，v1.2.0 Eta 适配已推送到 fork（2026-12-27）；v1.3.0（本地数据只读放行、ask 弹窗、widget 选项恢复、system 锚点识别、Eta 首轮注入）同日跟进。定时同步每 6 小时检查上游、合并、测试全绿后推送 fork 并打包 zip 交付，每次检查都汇报。
