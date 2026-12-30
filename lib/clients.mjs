// Client profiles (v1.2.0, widened v1.3.0): the same plugin serves
// DSH Go and Eta. Detection: Eta by its system-prompt anchor
// (「运行载体：Eta」— present in every main-chat profile, including
// pure_chat where no tools are declared) or by declared tool names;
// DSH by declared tool names. The anchor matters because Eta talks
// Responses to the Magpie gateway, which translates to this
// plugin's chat/completions — if that translation drops body.tools,
// tool-name detection silently degrades to "generic" (chat works,
// local bridge off, no error). Anything unknown falls back to
// "generic": pure original-words, no tool bridge (safe degrade).
//
// Keep this file additive and self-contained: upstream sync merges
// (see SYNC.md) should only ever need to keep this file plus the
// profile branches that read it, never rework upstream logic.

// DSH Go bridge whitelist (unchanged from the DSH-only releases).
export const DSH_TOOLS = ["read", "grep", "glob", "edit", "write", "bash", "apply_patch", "present"]

// Eta bridge whitelist. Eta declares ~61 tools, all on by default
// with no per-call approval, so this list (plus etaGate below) is
// the ONLY gate between upstream output and the user's device.
// v1.3.0 widened it past the dev tools after device feedback
// ("读不了本地数据"): read-only personal-data tools and
// ask_user_question (the only native options-card channel in Eta)
// are in, parameter-gated where a consolidated tool mixes read and
// write actions. Still excluded: read_credentials, clipboard
// read/write, device_control, calendar/alarm/note writes,
// memory_write/mind_* writes, browser_use, GUI gestures,
// present_to_user, subagent, plugin_*, launch_app/open_uri.
// Note the honest boundary: terminal is already whitelisted, so
// with root upstream could read files anyway; this gate is about
// capability shaping and keeping the most sensitive sources
// (credentials, clipboard) out of the upstream side chat, whose
// history retains every tool result. Widening further is a
// deliberate, reviewed change — see README.
export const ETA_TOOLS = [
  // dev / files
  "read_file", "write_file", "edit_file", "stat_file", "list_directory",
  "glob_files", "grep_files", "read_image", "terminal", "terminal_job",
  "web_search", "fetch_url",
  "skills_list", "skills_read", "skills_read_resource",
  "update_task_list",
  // options card (upstream widget replacement)
  "ask_user_question",
  // Eta native image generation (only when Eta declares it, i.e.
  // the user enabled AI 生图): drawing then happens on-device and
  // renders in Eta chat. It only generates an image from a prompt,
  // no local-data access, so it joins the whitelist (merge v1.3.9).
  "generate_image",
  // Eta v4.0.4+ native image card: renders a local image file in
  // chat. Display-only (weaker than read_image, already allowed);
  // the plugin's own delivery machine also emits it for cloud
  // images saved to the phone (merge v1.3.21, upstream 1.3.19+).
  "show_image",
  // read-only local data (parameter-gated, see etaGate)
  "get_current_context", "search_apps",
  "personal_search", "read_personal_item", "summarize_bills",
  "personal_activity", "calendar", "alarm", "note", "device_info",
  "memory_get", "mind_read", "observe_screen",
]

// personal_search sources kept out of the upstream side chat:
// clipboard contents and chat-app image indexes are credential /
// private-media adjacent; coloros recording indexes likewise.
const ETA_BLOCKED_SOURCES = new Set([
  "clipboard_history", "qq_chat_images", "wechat_chat_images",
  "coloros_recordings", "recording_summaries",
])

const ETA_READ_ACTIONS = {
  calendar: new Set(["list_calendars", "search", "read"]),
  alarm: new Set(["list_alarms", "list_timers"]),
  note: new Set(["search", "read"]),
}
const ETA_ACTIVITY_KINDS = new Set(["app_usage", "recent_apps", "environment"])
const ETA_DEVICE_TARGETS = new Set([
  "status", "network", "app", "flashlight", "display", "sound",
  "switch", "hotspot", "top_memory", "top_storage",
  // "setting" and "logcat" stay out (sensitive read).
])

// Normalize ask_user_question args to Eta's schema
// (questions[1-4], options[2-6] with label, Eta appends its own
// 「其他」— a synthetic one from upstream is dropped, A/B/C
// prefixes stripped, ids made unique). Returns null when no
// question has >=2 usable options.
export function normalizeAskArgs(args) {
  const rawQuestions = Array.isArray(args?.questions) ? args.questions : []
  const questions = []
  for (const q of rawQuestions.slice(0, 4)) {
    if (!q || typeof q !== "object") continue
    const question = String(q.question ?? q.title ?? q.prompt ?? "").trim()
    if (!question) continue
    const options = []
    const seen = new Set()
    for (const o of (Array.isArray(q.options) ? q.options : []).slice(0, 8)) {
      const rawLabel = typeof o === "string" ? o : o?.label ?? o?.text ?? o?.title ?? ""
      const label = String(rawLabel).replace(/^[A-Za-z][.、)]\s*/, "").trim().slice(0, 120)
      if (!label || seen.has(label)) continue
      if (/^其他/.test(label) || /^other\b/i.test(label)) continue
      seen.add(label)
      const opt = { label }
      const desc = typeof o === "object" ? String(o?.description ?? "").trim() : ""
      if (desc) opt.description = desc.slice(0, 200)
      if (typeof o === "object" && o?.recommended === true) opt.recommended = true
      options.push(opt)
      if (options.length >= 6) break
    }
    if (options.length < 2) continue
    questions.push({
      id: `q_${questions.length + 1}`,
      question: question.slice(0, 300),
      multi_select: q.multi_select === true,
      options,
    })
  }
  if (!questions.length) return null
  const out = { questions }
  const title = String(args?.title ?? "").trim()
  if (title) out.title = title.slice(0, 80)
  return out
}

// Parameter-level gate for consolidated Eta tools. Returns
// {ok:true, args} (args possibly normalized) or
// {ok:false, reason} — the caller feeds the reason back upstream
// once so it can retry inside the allowed subset instead of the
// task stalling on a stripped fence.
export function etaGate(tool, args) {
  const a = args && typeof args === "object" ? args : {}
  const deny = (reason) => ({ ok: false, reason })
  switch (tool) {
    case "personal_search": {
      const source = String(a.source ?? "")
      if (!source) return deny("personal_search 缺少必填参数 source")
      if (ETA_BLOCKED_SOURCES.has(source)) {
        return deny(`personal_search source=${source} 不在插件放行范围（剪贴板/聊天图片/录音索引不上云），换其他 source 或直接说明读不到`)
      }
      return { ok: true, args: a }
    }
    case "calendar":
    case "alarm":
    case "note": {
      const action = String(a.action ?? "")
      if (!ETA_READ_ACTIONS[tool].has(action)) {
        return deny(`${tool} 只放行只读 action（${[...ETA_READ_ACTIONS[tool]].join("/")}），action=${action || "(空)"} 被插件拦截，不要重试写删操作`)
      }
      return { ok: true, args: a }
    }
    case "personal_activity": {
      const kind = String(a.kind ?? "")
      if (!ETA_ACTIVITY_KINDS.has(kind)) {
        return deny(`personal_activity 只放行 kind=${[...ETA_ACTIVITY_KINDS].join("/")}，kind=${kind || "(空)"}（健康/定位）不在放行范围`)
      }
      return { ok: true, args: a }
    }
    case "device_info": {
      const target = String(a.target ?? "")
      if (!ETA_DEVICE_TARGETS.has(target)) {
        return deny(`device_info 只放行 target=${[...ETA_DEVICE_TARGETS].join("/")}，target=${target || "(空)"}（setting/logcat）不在放行范围`)
      }
      return { ok: true, args: a }
    }
    case "observe_screen": {
      if (a.include_screenshot === true) {
        return deny("observe_screen 截图不在放行范围，只用 include_screenshot=false 的 UI 节点观察")
      }
      return { ok: true, args: { ...a, include_screenshot: false } }
    }
    case "ask_user_question": {
      const normalized = normalizeAskArgs(a)
      if (!normalized) {
        return deny("ask_user_question 参数不合规：需要 questions[1-4]，每题 question + options[2-6]（每项 label），不要自写「其他」项")
      }
      return { ok: true, args: normalized }
    }
    default:
      return { ok: true, args: a }
  }
}

// Fallback signatures for the bridge instructions when the gateway
// translation dropped body.tools (declared empty but the system
// anchor says Eta). Parameter names mirror Eta's catalog; the
// declared schema wins whenever it actually arrives.
export const ETA_FALLBACK_DECLARED = [
  ["read_file", ["path*", "environment", "identity"]],
  ["write_file", ["path*", "content*", "environment", "identity"]],
  ["edit_file", ["path*", "old_text*", "new_text*", "environment", "identity"]],
  ["stat_file", ["path*", "environment", "identity"]],
  ["list_directory", ["path", "environment", "identity"]],
  ["glob_files", ["pattern*", "path", "environment", "identity"]],
  ["grep_files", ["query*", "path", "environment", "identity"]],
  ["read_image", ["path*", "environment", "identity"]],
  ["terminal", ["command*", "description", "timeout_ms", "cwd", "environment", "identity"]],
  ["terminal_job", ["action*", "command", "job_id", "environment", "identity"]],
  ["web_search", ["query*"]],
  ["fetch_url", ["url*"]],
  ["skills_list", []],
  ["skills_read", ["skillId*"]],
  ["skills_read_resource", ["skillId*", "relativePath*"]],
  ["update_task_list", ["tasks*"]],
  ["ask_user_question", ["title", "questions*"]],
  ["get_current_context", []],
  ["search_apps", ["query*"]],
  ["personal_search", ["source*", "query", "limit"]],
  ["read_personal_item", ["ref*"]],
  ["summarize_bills", ["query", "start_time", "end_time"]],
  ["personal_activity", ["kind*"]],
  ["calendar", ["action*", "query", "event_id"]],
  ["alarm", ["action*"]],
  ["note", ["action*", "query", "note_id"]],
  ["device_info", ["target*"]],
  ["memory_get", ["query"]],
  ["mind_read", []],
  ["observe_screen", ["include_screenshot", "include_ui_tree"]],
].map(([name, params]) => ({
  name,
  params: params.map((p) => ({ name: p.replace(/\*$/, ""), required: p.endsWith("*") })),
}))

export const PROFILES = {
  eta: {
    id: "eta",
    tools: ETA_TOOLS,
    fence: "eta-tool",
    // Eta reads skills through its own skills_* tools; the plugin
    // must not inject the DSH skill catalogue or teach dsh-skill.
    injectSkillCatalog: false,
    weatherCard: false, // no dsh-ui in Eta
    toolDeliver: false, // no write+present in Eta; markdown delivery
  },
  dsh: {
    id: "dsh",
    tools: DSH_TOOLS,
    fence: "dsh-tool",
    injectSkillCatalog: true,
    weatherCard: true,
    toolDeliver: true,
  },
  generic: {
    id: "generic",
    tools: [],
    fence: "magpie-tool",
    injectSkillCatalog: false,
    weatherCard: false,
    // write+present delivery stays available to unknown clients that
    // declare both tools (pre-profile behaviour); Eta never declares
    // them, and its profile switches delivery off explicitly above.
    toolDeliver: true,
  },
}

function systemTextOf(messages) {
  const parts = []
  for (const m of messages ?? []) {
    const role = String(m?.role || "").trim().toLowerCase()
    if (role !== "system" && role !== "developer") continue
    const c = m?.content
    parts.push(typeof c === "string" ? c
      : Array.isArray(c) ? c.map((p) => p?.text ?? "").join("\n") : "")
  }
  return parts.join("\n")
}

// Eta's identity anchor is a compile-time constant in its system
// prompt, present in every main-chat profile. Search the whole
// system text (a user-custom system prompt may precede it); only
// system/developer roles, so quoted history cannot fake it.
export function isEtaSystem(messages) {
  return systemTextOf(messages).includes("运行载体：Eta")
}

// declared: declaredTools() entries ({name, params}) or bare names.
// messages: optional, enables the Eta system-anchor detection.
export function detectProfile(declared, messages) {
  const names = new Set((declared ?? []).map((t) =>
    typeof t === "string" ? t : t?.name).filter(Boolean))
  if (names.has("read_file") && (names.has("terminal") || names.has("edit_file"))) {
    return PROFILES.eta
  }
  if (messages && isEtaSystem(messages)) return PROFILES.eta
  if (names.has("read") && (names.has("bash") || names.has("present"))) {
    return PROFILES.dsh
  }
  return PROFILES.generic
}
