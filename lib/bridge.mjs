// Tool bridge for the two phone clients that reach this plugin
// through Magpie: DSH Go and Eta. Upstream Muse has no native tool
// calling channel back to the client, so the plugin teaches it a
// fenced JSON block, converts that block to a real tool_call, the
// client executes locally, and the result goes back upstream as a
// continuation message in the same side chat.
//
// Anti-crossfire rules (the whole point of the split):
// - The client is detected from the tools THIS request declares
//   (plus system-prompt markers), never assumed. Unknown clients
//   get no injection at all — pure original-words chat only.
// - Each client has its own fence (dsh-tool / eta-tool) and only
//   that fence is parsed in that client's session. A dsh-tool block
//   surfacing in an Eta session (upstream memory, user paste) is
//   stripped, never executed, and vice versa.
// - Only tools declared in this request are injected or executed.
//   DSH keeps its proven 8-tool whitelist. Eta is stricter than
//   upstream's declared-only rule (local policy, lib/clients.mjs):
//   declared AND on the ETA_TOOLS whitelist, then etaGate checks
//   parameters — Eta declares ~61 tools with no per-call approval,
//   so credentials/clipboard/device_control/GUI/browser_use/
//   present_to_user etc. must never convert just for being declared.
//   Sole exception: declared empty + Eta system anchor (gateway
//   dropped body.tools) falls back to the whitelist signatures.
// - Conversation fingerprints are namespaced per client in
//   lib/pure.mjs, so a DSH conversation and an Eta conversation
//   never share an upstream side chat (and its tool instructions).

import { DSH_TOOLS, ETA_FALLBACK_DECLARED, ETA_TOOLS } from "./clients.mjs"

export const BRIDGE_TOOLS = DSH_TOOLS

// Eta-exclusive tool names (Mangi-11/Eta tool catalogues, checked
// 2026-12-27). Generic names Eta also declares (web_search,
// fetch_url) are deliberately not signature material: other
// clients declare those too.
export const ETA_SIGNATURE_TOOLS = [
  "terminal", "terminal_job", "terminal_daemon",
  "read_file", "write_file", "edit_file", "stat_file",
  "list_directory", "glob_files", "grep_files", "read_image",
  "present_to_user", "observe_screen", "get_current_context",
  "search_apps", "launch_app", "release_gui", "app_functions",
  "browser_use", "skills_list", "skills_read", "skills_read_resource",
  "memory_get", "memory_write", "personal_search", "personal_activity",
  "device_info", "device_control", "calendar", "alarm", "note",
  "tap", "tap_element", "swipe", "scroll", "type_text", "press_key",
  "get_clipboard", "set_clipboard", "open_uri", "open_system_panel",
]

function systemText(messages) {
  const parts = []
  for (const m of messages ?? []) {
    const role = String(m?.role || "").trim().toLowerCase()
    if (role !== "system" && role !== "developer") continue
    const c = m.content
    parts.push(typeof c === "string" ? c
      : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("\n") : "")
  }
  return parts.join("\n")
}

// Which client sent this request: "dsh" | "eta" | "unknown".
// Tool-name signatures decide; system markers only break near-ties
// (a user mentioning Eta/DSH in chat never reaches the system role).
// A genuine tie is unknown: injecting either catalogue risks
// teaching upstream tools this client does not have.
export function detectClient(declared, messages, headerHint = "") {
  const names = new Set((declared ?? []).map((t) => t.name))
  const sys = systemText(messages)
  // If the gateway passes client headers through, they decide
  // directly; absent that, tool signatures + system markers do.
  if (/\beta\b|mangi/i.test(headerHint)) return "eta"
  if (/dsh/i.test(headerHint)) return "dsh"
  const etaSys = /phone_context|tool_routing|运行载体：Eta|Mangi-11\/Eta/.test(sys)
  const dshSys = /dsh-ui|dsh-go|\bDSH\b/.test(sys)
  // A turn with no declared tools (gateway stripped them, aux
  // pass) still belongs to its client for fingerprinting: the
  // system marker alone decides, and no injection happens anyway
  // because the allowed list is empty.
  if (!names.size) {
    if (etaSys && !dshSys) return "eta"
    if (dshSys && !etaSys) return "dsh"
    return "unknown"
  }
  // OpenCode declares a DSH-like tool set (read/write/edit/bash/…)
  // but is neither client; its system prompt names itself.
  if (/\bopencode\b/i.test(sys) && !etaSys) return "unknown"
  // A one-sided system marker is decisive: other phones run other
  // client versions whose tool names may drift from the signature
  // lists, but Eta always names its runtime and DSH its own.
  if (etaSys && !dshSys) return "eta"
  if (dshSys && !etaSys) return "dsh"
  let eta = ETA_SIGNATURE_TOOLS.filter((n) => names.has(n)).length
  let dsh = BRIDGE_TOOLS.filter((n) => names.has(n)).length
  if (eta >= 2 && eta > dsh) return "eta"
  if (dsh >= 2 && dsh > eta) return "dsh"
  if (eta >= 1 && dsh === 0) return "eta"
  if (dsh >= 1 && eta === 0) return "dsh"
  return "unknown"
}

// Tools upstream may call in this client's session: declared in
// this request AND on that client's whitelist (DSH 8 tools; Eta
// ETA_TOOLS from lib/clients.mjs — never declared-only).
export function allowedTools(client, declared) {
  const list = declared ?? []
  if (client === "dsh") return list.filter((t) => BRIDGE_TOOLS.includes(t.name))
  if (client === "eta") return list.filter((t) => ETA_TOOLS.includes(t.name))
  return []
}

export const fenceOf = (client) => (client === "eta" ? "eta-tool" : "dsh-tool")
export const clientLabel = (client) => (client === "eta" ? "Eta" : "DSH")

// Parse one fenced tool block. Two call shapes:
// - parseToolBlock(text, client, allowed): strict per-client fence
//   (dsh-tool in DSH, eta-tool in Eta; the other client's fence is
//   never executed), `allowed` = allowedTools() entries or names.
// - parseToolBlock(text, allowedNames): legacy local shape, any of
//   eta/dsh/magpie-tool fences accepted, whitelist decides.
// Both accept the old ```tool_call fence and {"name","arguments"}
// payloads (arguments object or JSON string) upstream falls back to.
function coerceArgs(v) {
  if (v && typeof v === "object" && !Array.isArray(v)) return v
  if (typeof v === "string") {
    try {
      const parsed = JSON.parse(v)
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed
    } catch { /* fall through */ }
  }
  return {}
}

export function parseToolBlock(text, client = "dsh", allowed = null) {
  const legacy = Array.isArray(client)
  const fences = legacy
    ? ["eta-tool", "dsh-tool", "magpie-tool", "tool_call"]
    : [fenceOf(client), "tool_call"]
  let m = null
  for (const fence of fences) {
    m = String(text ?? "").match(new RegExp("```" + fence + "\\s*\\n?([\\s\\S]*?)```", "i"))
    if (m) break
  }
  if (!m) return null
  const allowedNames = legacy
    ? new Set(client)
    : allowed
      ? new Set(allowed.map((t) => (typeof t === "string" ? t : t.name)))
      : new Set(client === "eta" ? [] : BRIDGE_TOOLS)
  try {
    const o = JSON.parse(m[1].trim())
    const tool = typeof o?.tool === "string" ? o.tool
      : typeof o?.name === "string" ? o.name : ""
    if (!tool || !allowedNames.has(tool)) return null
    return {
      tool,
      args: coerceArgs(o.args ?? o.arguments ?? o.parameters),
      before: String(text).slice(0, m.index).trim(),
    }
  } catch {
    // Upstream sometimes writes broken JSON (device evidence
    // 2026-12-26). Recover the tool name plus flat string/number/
    // boolean args; nested shapes (present files) get one special
    // case. Anything unrecoverable returns null, never a guess-call.
    const raw = m[1]
    const tool = raw.match(/"(?:tool|name)"\s*:\s*"([A-Za-z0-9_.-]+)"/)?.[1]
    if (!tool || !allowedNames.has(tool)) return null
    const args = {}
    for (const [, key, v] of raw.matchAll(/"([A-Za-z0-9_]+)"\s*:\s*"((?:\\.|[^"\\])*)"/g)) {
      if (key === "tool" || key === "name" || key in args) continue
      try { args[key] = JSON.parse(`"${v}"`) } catch { args[key] = v }
    }
    for (const [, key, v] of raw.matchAll(/"([A-Za-z0-9_]+)"\s*:\s*(-?\d+(?:\.\d+)?|true|false)\b/g)) {
      if (!(key in args)) args[key] = v === "true" ? true : v === "false" ? false : Number(v)
    }
    const files = [...raw.matchAll(/"path"\s*:\s*"((?:\\.|[^"\\])*)"/g)].map((x) => ({ path: x[1] }))
    if (tool === "present" && files.length) args.files = files
    return { tool, args, before: String(text).slice(0, m.index).trim() }
  }
}

// Remove tool/skill fences from text shown to the client. Used for
// blocks that were not executed (wrong client, undeclared or
// non-whitelisted tool) so raw bridge protocol never leaks into
// either client's chat.
export function stripToolFences(text) {
  let s = String(text ?? "")
  for (;;) {
    const m = /```(?:dsh-tool|eta-tool|magpie-tool|dsh-skill|eta-skill|tool_call)\s*\n?([\s\S]*?)```/i.exec(s)
    if (!m) break
    let parses = true
    try { JSON.parse(m[1].trim()) } catch { parses = false }
    // Tool payload with nested ``` (code inside a bash command)
    // does not parse at the first closing fence; dropping only that
    // much leaves the JSON tail on screen (device 2026-12-28).
    if (!parses && /```(?:dsh-tool|eta-tool)/i.test(m[0])) {
      s = s.slice(0, m.index)
      break
    }
    s = s.replace(m[0], "")
  }
  s = s.replace(/```(?:dsh-tool|eta-tool|magpie-tool|dsh-skill|eta-skill|tool_call)[\s\S]*$/i, "")
  return s.replace(/\n{3,}/g, "\n\n").trim()
}
export const stripBridgeFences = stripToolFences

function paramSig(t) {
  return (t.params ?? []).map((p) => {
    let s = p.name + (p.required ? "*" : "")
    if (p.enum?.length) s += `=${p.enum.slice(0, 10).join("|")}`
    return s
  }).join(",")
}

function dshInstructions(declared) {
  const allowed = allowedTools("dsh", declared)
  const sig = allowed.map((t) => `- ${t.name}(${paramSig(t)})`).join("\n")
  // Example must name a declared tool: a phone whose DSH subset
  // has no read must not be taught to call it.
  const exampleTool = allowed.find((t) => t.name === "read") ?? allowed[0]
  const exampleArgs = exampleTool?.name === "read"
    ? '{"file_path":"相对或绝对路径"}' : "{}"
  return [
    "[DSH 工具桥说明，只发一次]",
    "你可以通过插件远程调用用户 DSH 工作区的本地工具（在用户设备上真执行）。可用工具：",
    sig || allowed.map((t) => t.name).join(", "),
    "需要调用时，只输出一个围栏块，格式：",
    "```dsh-tool",
    `{"tool":"${exampleTool?.name ?? ""}","args":${exampleArgs}}`,
    "```",
    "一次只调一个工具。输出围栏块后立即停止，插件会把工具结果发回本对话，你再继续。每轮往返都很慢：能一条命令或一次调用做完的（列目录+解压+读文件拼一条 bash）不要拆成多轮。",
    "交付文件时：回复里每一步写【过程】同步，最后 present 时把生成文件和过程/思考文件一起交付，不要等用户提醒。生成图片用 jpg 或 png，不要 webp，客户端打不开。交付文件不要贴 sandbox:// 死链接，也不要上传生成公开链接，插件会取回文件交付。指定用 DSH 工具做的事只在 DSH 做，做不了如实报，不许改走云端。",
    "bash 只用于编译、测试、git 提交推送等用户任务明确需要的命令；不要执行删除、格式化等破坏性命令。",
    "在 DSH 里编译就用 DSH 本地环境：先 uname -m 和 java -version 确认架构与 JDK，优先用项目脚本自带的工具选择逻辑，不要手动覆盖 AAPT2/ZIPALIGN 等工具路径；SDK 自带工具可能是 x86 版，手机 arm 跑不了，仓库里有 aarch64 版就用仓库的。",
    "分工：涉及用户 DSH 工作区本地文件的读写、本地编译测试，必须用上面的 DSH 工具，不要在你自己的云电脑里重复做同一件事；查公开仓库、网页、生成媒体等云端能干的，用你自己的工具，不要调 DSH 工具。同一任务只在一头做，不要两头重复。",
    "用户消息里出现的本地路径和附件（.dsh 目录、/root/、/storage/ 等）在用户设备上，不在你的云电脑里，不要去云端工作区找、不要让用户改用别的方式上传。用 DSH 工具按原路径读；压缩包（tgz/zip/tar.gz）先用 bash 列目录并解压到工作区再读源码，不要用 read 直接读二进制包。",
    ROUTING_JUDGMENT,
    "需要用户做选择时，不要用你自己的选项组件/卡片/按钮，也不要输出 [[hatch_widget:...]]——DSH 渲染不了，选项会丢失。用纯文字编号列表列出选项让用户回复序号。",
    "不需要工具时正常回复，不要输出围栏块。",
  ].join("\n")
}

// Eta declares dozens of phone tools; upstream needs names, params,
// enum values and a one-line purpose for each, but the catalogue is
// injected once per conversation and quota is real — descriptions
// shrink before any tool is dropped, and no tool is ever dropped.
const ETA_CATALOG_BUDGET = 12000
function etaCatalog(allowed) {
  for (const descCap of [80, 48, 24, 0]) {
    const lines = allowed.map((t) => {
      const desc = descCap && t.description
        ? " " + t.description.replace(/\s+/g, " ").trim().slice(0, descCap)
        : ""
      return `- ${t.name}(${paramSig(t)})${desc}`
    })
    const text = lines.join("\n")
    if (text.length <= ETA_CATALOG_BUDGET || descCap === 0) return text
  }
}

function etaInstructions(declared) {
  // Gateway translation may drop body.tools; with nothing declared
  // fall back to the hardcoded whitelist signatures so upstream
  // still knows the parameter names (declared schema wins whenever
  // it actually arrives). Declared-but-none-whitelisted gets an
  // empty catalogue, never the fallback: those tools were not
  // offered by this session.
  const allowed = declared.length
    ? allowedTools("eta", declared)
    : ETA_FALLBACK_DECLARED
  const names = new Set(allowed.map((t) => t.name))
  const example = names.has("read_file")
    ? '{"tool":"read_file","args":{"path":"相对或绝对路径"}}'
    : names.has("get_current_context")
      ? '{"tool":"get_current_context","args":{}}'
      : `{"tool":"${allowed[0]?.name ?? ""}","args":{}}`
  const lines = [
    "[Eta 工具桥说明，只发一次]",
    "你现在通过插件在用户的 Eta（手机系统级助手）里工作。你可以通过插件远程调用 Eta 的手机本地工具（在用户设备上真执行，权限由 Eta 把关）。可用工具（*为必填，=后为可选值）：",
    etaCatalog(allowed),
    "需要调用时，只输出一个围栏块，格式：",
    "```eta-tool",
    example,
    "```",
    "一次只调一个工具。输出围栏块后立即停止，插件会把工具结果发回本对话，你再继续。每轮往返都很慢：能一条命令或一次调用做完的（列目录+解压+读文件拼一条 terminal）不要拆成多轮。参数名和可选值必须与上面清单完全一致，不要自创参数。",
    "只能用上面清单里的工具。DSH 的 read/write/edit/bash/present 等工具在 Eta 里不存在，不要输出 dsh-tool 围栏块。",
    "分工：涉及手机本机状态与操作（日历、闹钟、通知、应用、屏幕、文件、终端命令等）必须用上面的 Eta 工具，不要说你看不到手机；查公开仓库、网页、生成媒体等云端能干的，用你自己的工具，不要调 Eta 工具。同一任务只在一头做，不要两头重复。",
    "用户消息里出现的本地路径和附件在用户手机上，不在你的云电脑里，不要去云端工作区找、不要让用户改用别的方式上传。用 Eta 工具按原路径读；压缩包（tgz/zip/tar.gz）先用 terminal 列目录并解压再读源码，不要直接读二进制包。",
    "终端命令走 terminal，读文件走 read_file，改文件走 edit_file/write_file；不要说「我读不到你本地文件/没有你的插件文件」——本地文件、下载目录、工作区都在 Eta 工具可达范围，先用 list_directory/glob_files 找，再 read_file 读。",
    "路径与环境：Android 侧路径如 /sdcard/Download/...、应用工作区相对路径；Eta 的 Linux 环境文件要带 environment:\"linux\"，不带默认按 Android 路径解析。不要用你云电脑的 /home/...、~/workspace 路径猜用户设备文件。path 不要带 :// 协议头。",
    "注意：grep_files 是字面字符串搜索，不是正则；找文件用 glob_files，看目录用 list_directory，读图片用 read_image。read_file 单次有大小上限，截断了带 offset 续读。",
    "terminal 用 command 跑命令（description 写清用途，timeout_ms 按需给足）；长任务用 terminal_job 起后台任务再查状态。terminal 只用于编译、测试、git 提交推送等用户任务明确需要的命令，不要执行删除、格式化等破坏性命令。在 Eta 终端里编译就用设备本地环境：先 uname -m 和 java -version 确认架构（arm64）与 JDK，优先用项目脚本自带的工具选择逻辑，不要手动覆盖工具路径。",
    "本地数据（只读）：personal_search 用 source 选源（notification_history/active_notifications/messages/contacts/call_history/media/audio/recordings/files/downloads/system_memories/saved_places/personal_orders/bills/todos/calendar_todos/memory_collections/daily_events/flights/hotels/trains），query 给关键词、limit 控制条数；结果带 ref 时用 read_personal_item 读详情；账单汇总用 summarize_bills。calendar 只用 action=list_calendars/search/read，alarm 只用 list_alarms/list_timers，note 只用 search/read，personal_activity 只用 kind=app_usage/recent_apps/environment，device_info 只用 target=status/network/app/flashlight/display/sound/switch/hotspot/top_memory/top_storage，observe_screen 只用 include_screenshot=false。剪贴板、凭据、健康、定位、setting、logcat 不在放行范围，被插件拦截时不要换花样重试，直接说明。本地数据只在用户要求或任务确实需要时读，不要主动翻。",
    "技能：用 skills_list 看 Eta 已装技能、skills_read 读技能正文、skills_read_resource 读技能附带文件，不要凭记忆编技能内容。",
    "需要用户做选择时，不要用你自己的选项组件/卡片/按钮，也不要输出 [[hatch_widget:...]]——Eta 渲染不了，选项会丢失。改用 ask_user_question 工具弹窗：```eta-tool {\"tool\":\"ask_user_question\",\"args\":{\"title\":\"选择方案\",\"questions\":[{\"question\":\"用哪种方式继续？\",\"options\":[{\"label\":\"方案一\",\"recommended\":true},{\"label\":\"方案二\"}]}]}}```，每题 options 2-6 项、每项 label，不要自写「其他」项（Eta 会自动加）。用户选择会以新消息「我选择：A：<label>」发回。只在确实需要用户拍板时用，普通确认用纯文字问。",
    "交付产物走正文 Markdown（Eta 没有文件呈现工具）：图片单独一行 ![说明](https链接或本地绝对路径)；视频用围栏块 ```eta-video 里面写 JSON {\"url\":\"...\",\"title\":\"...\"}；文件报本地绝对路径，并附 https 链接（本地路径链接在 Eta 里点不了）。不要输出 sandbox:// 链接或 <message_break/>，Eta 显示不了。",
  ]
  if (names.has("generate_image")) {
    lines.push("用户要画图/生图时必须调用 generate_image 工具，图片会直接显示在 Eta 聊天界面；不要自己在云端画完再贴图片链接，Eta 聊天不渲染 Markdown 图片，只会显示替代文字。")
  }
  lines.push(ROUTING_JUDGMENT)
  lines.push("不需要工具时正常回复，不要输出围栏块。任务没做完不要只说承诺，要么调工具，要么给最终结果。")
  return lines.join("\n")
}

export const ROUTING_JUDGMENT = "每轮先理解用户这句话到底要什么、在哪一头做，再决定走哪条路，不要机械套用上一轮的模式：纯聊天直接回答，不调任何工具；涉及用户设备本地状态和操作，用客户端工具；云端能做的（查资料、写代码、生成媒体、用你的原生能力在云电脑工作）用你自己的工具，不要调客户端工具。用户明确指定用哪一头时以用户指定为准。同一任务只在一头做，不要两头重复。"

export function bridgeInstructions(declared, client = "dsh") {
  return client === "eta" ? etaInstructions(declared) : dshInstructions(declared)
}

// Short per-turn reminder after the one-time catalogue. Client
// wording stays inside its own session.
export function bridgeReminder(client) {
  return client === "eta"
    ? `[提醒：你正在 Eta 工具桥模式。${ROUTING_JUDGMENT}本地文件/本地数据用 eta-tool 围栏块调用 read_file/personal_search 等工具，不要用 DSH 工具名，不要说读不到本地；需要用户选择用 ask_user_question 弹窗，不要用选项组件。]`
    : `[提醒：你正在 DSH 工具桥模式。${ROUTING_JUDGMENT}本地文件用 dsh-tool 围栏块，不要说读不到本地路径。]`
}

export const SKILL_CATALOG = [
  ["companion-adapt", "Live2D 模型适配表生成"],
  ["dsh-go-guide", "dsh-go App 使用说明"],
  ["dsh-go-plugin", "给 dsh-go 写本地原生插件"],
  ["dsh-go-support", "dsh-go 排障与反馈"],
  ["dsh-go-ui", "dsh-go 原生界面配置 ui.json"],
  ["dsh-go-visual", "dsh-ui 可视化回复手册"],
]
export const WORK_WORDS = [
  "改代码", "读文件", "编译", "提仓", "推仓", "发版", "补丁", "工作区",
  "用工具", "生成失败", "失败了", "报错", "提交", "修复", "重构",
  // Natural phrasing other users actually type (2026-12-27 audit:
  // 修一下这个bug / 看看这个项目 / 写个脚本 all missed before).
  // A false positive costs one catalogue injection per
  // conversation; upstream is told to call tools only when needed.
  "项目", "代码", "文件", "脚本", "仓库", "目录", "函数", "接口",
  "测试", "运行", "修一下", "改一下", "写个", "做个", "检查一下",
  "排查", "部署", "日志", "配置", "安装包", "源码", "程序",
  // Device evidence 2026-12-27 (another user's DSH Go): 优化这个插件
  // + a .tgz attachment missed every trigger, upstream searched its
  // own cloud workspace for the local path and gave up.
  "优化", "插件", "附件", "压缩包", "解压", "打包", "这个包",
  "GIT", "COMMIT", "PUSH", "MUSE", "BUG",
  "EDIT CODE", "READ FILE", "COMPILE", "BUILD", "RELEASE", "PATCH",
  "WORKSPACE", "USE TOOL", "GENERATION FAILED", "FAILED", "ERROR", "FIX", "REFACTOR",
]
// Eta phone-action words. Plain chat/media on Eta （画一只喜鹊，
// device 2026-12-28) must stay pure original-words like DSH chat:
// injecting the whole catalogue into a drawing request wastes
// quota and pollutes the side chat. The catalogue goes in on
// the first phone-action turn of the conversation instead.
export const ETA_WORK_WORDS = [
  "打开", "启动", "关闭", "闹钟", "日历", "提醒", "通知", "短信",
  "电话", "联系人", "应用", "屏幕", "截图", "点击", "滑动", "输入",
  "手电筒", "亮度", "音量", "定位", "位置", "起床", "安排", "日程",
  "备忘", "笔记", "记忆", "技能", "设置", "终端", "命令", "手机",
  "几点", "附近", "导航", "付款",
  // Local-data / local-file asks (device evidence: 「看看我通知」
  // 「把邮箱注册链路打通」carried no dev trigger words). Bare time
  // words （今天/明天/现在） are deliberately absent: 「今天心情不错」
  // is chat, and dated phone asks carry an action word anyway.
  "本地", "手机里", "通话记录", "便签", "下载目录", "插件文件",
  "打通", "读取", "读一下", "打开这个文件", "看看我", "查一下我",
  "我的文件", "账单", "待办", "行程", "航班", "酒店", "火车票",
  "扫码", "二维码", "相册", "照片", "录音", "蓝牙", "wifi", "WIFI",
  "流量", "电量", "充电", "飞行模式", "勿扰", "壁纸", "铃声",
]
export function isWorkIntent(words, client = "dsh") {
  const w = String(words || "")
  // Weather/info questions are answered cloud-side; "今天" in
  // them must not inject the phone catalogue (device 2026-12-28).
  if (/天气|气温|下雨|下雪|温度|预报/.test(w) &&
      !/打开|启动|设置|闹钟|提醒|通知|日历/.test(w)) return false
  if (/\/\.dsh\/|\[File[\s:]|# Files mentioned by the user:/.test(w)) return true
  // Attachment markers in whatever shape a client writes them:
  // the file may live in Download, on sdcard, behind a content
  // URI, at a relative path, or be named with no path at all.
  if (/\[文件[：\]]|\[附件|附件[：:]|content:\/\//.test(w)) return true
  // A local path or code/archive filename in the words is work,
  // whatever verb the user chose.
  if (/(?:\/storage\/|\/sdcard\/|\/data\/|\/home\/|\/root\/|\/Download\/|[A-Za-z]:\\)[^\s]*/.test(w)) return true
  if (/(?:^|\s)(?:attachments?|workspace|Download|Documents)\/[^\s]+/.test(w)) return true
  if (/\b[\w.-]+\.(?:java|kt|kts|js|mjs|ts|tsx|py|json|xml|gradle|sh|md|html|css|c|cpp|h|go|rs|tgz|zip|tar|gz|apk|jar|dex|so|db|sqlite|log)\b/i.test(w)) return true
  const upper = w.toUpperCase()
  if (WORK_WORDS.some((x) => upper.includes(x.toUpperCase()))) return true
  if (client === "eta") {
    return ETA_WORK_WORDS.some((x) => upper.includes(x.toUpperCase()))
  }
  return false
}
export function parseSkillRequest(text) {
  const m = String(text ?? "").match(/```dsh-skill\s*\n([a-z0-9-]+)\s*```/)
  return m && SKILL_CATALOG.some(([n]) => n === m[1]) ? m[1] : null
}
export function skillCatalogText() {
  return "[DSH 自带技能目录]\n" + SKILL_CATALOG.map(([n, d]) => `- ${n}: ${d}`).join("\n")
    + "\n需要某技能全文时只输出围栏块 ```dsh-skill\n技能名\n``` 后停止，插件会把全文发回。"
}
export function skillCatalogExcerpt(messages, cap = 6000) {
  const texts = []
  for (const m of messages ?? []) {
    if (m?.role !== "system" && m?.role !== "developer") continue
    const c = m.content
    texts.push(typeof c === "string" ? c
      : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("\n") : "")
  }
  const all = texts.join("\n")
  const lines = all.split("\n").filter((l) => /skill/i.test(l) && l.trim().length > 3)
  if (!lines.length) return ""
  return "[DSH 技能目录摘录]\n" + lines.join("\n").slice(0, cap)
}

export function toolResultPrompt(tool, resultText, cap = 30000, client = "dsh") {
  const body = String(resultText ?? "")
  const clipped = body.length > cap
    ? body.slice(0, cap) + `\n…（结果过长已截断，原长 ${body.length} 字符）`
    : body
  const sandboxHint = /sandbox|landlock|bubblewrap/i.test(body)
    ? "；沙箱不可用时同一工具改带 sandbox_permissions=danger-full-access 重试，不要原样重发"
    : ""
  return `[${clientLabel(client)} 工具结果：${tool}]\n${clipped}\n[结果结束，继续任务${sandboxHint}；需要再调工具仍输出 ${fenceOf(client)} 围栏块，完成后正常回复]`
}

// User explicitly asks for upstream native/cloud capability:
// no source-side tool flow this turn, even in a mixed conversation
// that already injected the client catalogue.
export const CLOUD_INTENT_RE = /原生能力|云电脑|云端(工作|执行|处理|做)|你的电脑|你自己的(工具|能力|电脑)|用你(自己)?的工具|不要(用|走|调)(Eta|DSH|eta|dsh|本地|来源侧|客户端)?(的)?工具|别(用|走|调)(Eta|DSH|eta|dsh|本地|来源侧|客户端)?(的)?工具|不用(本地|Eta|DSH|eta|dsh)工具/
export function isCloudIntent(text) {
  return CLOUD_INTENT_RE.test(String(text || ""))
}
