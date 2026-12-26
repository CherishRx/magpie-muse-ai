// Tool bridge (DSH Go + Eta, v1.2.0 client profiles in
// lib/clients.mjs). Upstream Muse emits a fenced tool JSON block
// (```dsh-tool in DSH, ```eta-tool in Eta; the parser accepts
// eta-tool/dsh-tool/magpie-tool in either client); the plugin
// converts it to a real tool_call, the client executes locally, and
// the result goes back upstream as a continuation message in the
// same side chat. Conversion is gated twice: the tool must be both
// declared by the client and on that client's profile whitelist.
import { DSH_TOOLS, ETA_TOOLS } from "./clients.mjs"

export const BRIDGE_TOOLS = DSH_TOOLS

// Remove tool/skill fence blocks from display text (a fence that did
// not convert — sensitive tool, undeclared tool, malformed JSON —
// is protocol, not content, and must not be shown verbatim).
export function stripBridgeFences(text) {
  return String(text ?? "")
    .replace(/```(?:eta|dsh|magpie)-(?:tool|skill)\b[^\n]*\n?[\s\S]*?(?:```|$)/gi, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

const FALLBACK_KEYS = [
  // DSH argument names
  "description", "command", "file_path", "pattern", "path",
  "old_string", "new_string", "content",
  // Eta argument names (zero-mapping passthrough, native names)
  "old_text", "new_text", "query", "url", "skillId", "relativePath",
  "cwd", "environment", "identity", "glob", "action", "job_id",
]

export function parseToolBlock(text, allowed = [...DSH_TOOLS, ...ETA_TOOLS]) {
  const m = String(text ?? "").match(/```(?:eta|dsh|magpie)-tool\s*\n?([\s\S]*?)```/i)
  if (!m) return null
  try {
    const o = JSON.parse(m[1].trim())
    if (!o || typeof o.tool !== "string" || !allowed.includes(o.tool)) return null
    return {
      tool: o.tool,
      args: o.args && typeof o.args === "object" ? o.args : {},
      before: String(text).slice(0, m.index).trim(),
    }
  } catch {
    const raw = m[1]
    const tool = raw.match(/"tool"\s*:\s*"([a-z0-9_]+)"/)?.[1]
    if (!tool || !allowed.includes(tool)) return null
    const args = {}
    for (const key of FALLBACK_KEYS) {
      const v = raw.match(new RegExp(`"${key}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`))?.[1]
      if (v !== undefined) { try { args[key] = JSON.parse(`"${v}"`) } catch { args[key] = v } }
    }
    const files = [...raw.matchAll(/"path"\s*:\s*"((?:\\.|[^"\\])*)"/g)].map((x) => ({ path: x[1] }))
    if (tool === "present" && files.length) args.files = files
    if (!Object.keys(args).length) return null
    return { tool, args, before: String(text).slice(0, m.index).trim() }
  }
}

function signatureLines(declared, allowed) {
  return declared
    .filter((t) => allowed.includes(t.name))
    .map((t) => `- ${t.name}(${(t.params ?? []).map((p) => p.name + (p.required ? "*" : "")).join(",")})`)
    .join("\n")
}

export function bridgeInstructions(declared, profile = "dsh") {
  if (profile === "eta") return etaBridgeInstructions(declared)
  const names = declared.map((t) => t.name).filter((n) => BRIDGE_TOOLS.includes(n))
  const sig = signatureLines(declared, BRIDGE_TOOLS)
  return [
    "[DSH 工具桥说明，只发一次]",
    "你可以通过插件远程调用用户 DSH 工作区的本地工具（在用户设备上真执行）。可用工具：",
    sig || names.join(", "),
    "需要调用时，只输出一个围栏块，格式：",
    "```dsh-tool",
    '{"tool":"read","args":{"file_path":"相对或绝对路径"}}',
    "```",
    "一次只调一个工具。输出围栏块后立即停止，插件会把工具结果发回本对话，你再继续。",
    "交付文件时：回复里每一步写【过程】同步，最后 present 时把生成文件和过程/思考文件一起交付，不要等用户提醒。",
    "bash 只用于编译、测试、git 提交推送等用户任务明确需要的命令；不要执行删除、格式化等破坏性命令。",
    "在 DSH 里编译就用 DSH 本地环境：先 uname -m 和 java -version 确认架构与 JDK，优先用项目脚本自带的工具选择逻辑，不要手动覆盖 AAPT2/ZIPALIGN 等工具路径；SDK 自带工具可能是 x86 版，手机 arm 跑不了，仓库里有 aarch64 版就用仓库的。",
    "分工：涉及用户 DSH 工作区本地文件的读写、本地编译测试，必须用上面的 DSH 工具，不要在你自己的云电脑里重复做同一件事；查公开仓库、网页、生成媒体等云端能干的，用你自己的工具，不要调 DSH 工具。同一任务只在一头做，不要两头重复。",
    "不需要工具时正常回复，不要输出围栏块。",
  ].join("\n")
}

function etaBridgeInstructions(declared) {
  const names = declared.map((t) => t.name).filter((n) => ETA_TOOLS.includes(n))
  const sig = signatureLines(declared, ETA_TOOLS)
  return [
    "[Eta 工具桥说明，只发一次]",
    "你可以通过插件远程调用用户 Eta 客户端的本地工具（在用户设备上真执行）。可用工具（*为必填参数，参数名原样使用，不要改名）：",
    sig || names.join(", "),
    "需要调用时，只输出一个围栏块，格式：",
    "```eta-tool",
    '{"tool":"read_file","args":{"path":"绝对或相对路径"}}',
    "```",
    "一次只调一个工具。输出围栏块后立即停止，插件会把工具结果发回本对话，你再继续。",
    "注意：grep_files 是字面字符串搜索，不是正则；找文件用 glob_files，看目录用 list_directory，读图片用 read_image。",
    "terminal 用 command 跑命令（description 写清用途，timeout_ms 按需给足）；长任务用 terminal_job 起后台任务再查状态。terminal 只用于编译、测试、git 提交推送等用户任务明确需要的命令，不要执行删除、格式化等破坏性命令。",
    "在 Eta 终端里编译就用设备本地环境：先 uname -m 和 java -version 确认架构（arm64）与 JDK，优先用项目脚本自带的工具选择逻辑，不要手动覆盖工具路径。",
    "技能：用 skills_list 看 Eta 已装技能、skills_read 读技能正文、skills_read_resource 读技能附带文件，不要凭记忆编技能内容。",
    "交付产物走正文 Markdown（Eta 没有文件呈现工具）：图片单独一行 ![说明](https链接或本地绝对路径)；视频用围栏块 ```eta-video 里面写 JSON {\"url\":\"...\",\"title\":\"...\"}；文件报本地绝对路径，并附 https 链接（本地路径链接在 Eta 里点不了）。",
    "分工：涉及用户设备本地文件的读写、本地编译测试，必须用上面的 Eta 工具，不要在你自己的云电脑里重复做同一件事；查公开仓库、网页、生成媒体等云端能干的，用你自己的工具，不要调 Eta 工具。同一任务只在一头做，不要两头重复。",
    "不需要工具时正常回复，不要输出围栏块。",
  ].join("\n")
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
  "GIT", "COMMIT", "PUSH", "MUSE",
  "EDIT CODE", "READ FILE", "COMPILE", "BUILD", "RELEASE", "PATCH",
  "WORKSPACE", "USE TOOL", "GENERATION FAILED", "FAILED", "ERROR", "FIX", "REFACTOR",
]
export function isWorkIntent(words, profile = "dsh") {
  const text = String(words || "")
  // Eta splices file attachments into the user text as a
  // "# Files mentioned by the user:" block — a work signal there.
  if (profile === "eta" && text.includes("# Files mentioned by the user:")) return true
  if (/\/\.dsh\/attachments\/|\[File\s/.test(text)) return true
  const upper = text.toUpperCase()
  return WORK_WORDS.some((w) => upper.includes(w.toUpperCase()))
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

export function toolResultPrompt(tool, resultText, cap = 30000, profile = "dsh") {
  const body = String(resultText ?? "")
  const clipped = body.length > cap
    ? body.slice(0, cap) + `\n…（结果过长已截断，原长 ${body.length} 字符）`
    : body
  if (profile === "eta") {
    return `[Eta 工具结果：${tool}]\n${clipped}\n[结果结束，继续任务；需要再调工具仍输出 eta-tool 围栏块，完成后正常回复]`
  }
  return `[DSH 工具结果：${tool}]\n${clipped}\n[结果结束，继续任务；需要再调工具仍输出 dsh-tool 围栏块，完成后正常回复]`
}
