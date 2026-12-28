// Upstream text cleanup + stream hold-back for the pure original-words
// path. The old prompt-protocol tool calling helpers are gone: v1.x
// never forwards OpenAI tool schemas upstream (the bridge in bridge.mjs
// teaches the upstream model a fenced JSON block instead).

// Upstream muse.ai replies are written for the Muse app surface: they can
// carry [[hatch_widget:...]] option tokens, <message_break/> bubble splits
// and sandbox:// file links. None of those render in an OpenAI-shaped
// client (DSH/Magpie): strip them before the reply reaches the client.
const WIDGET_RE = /\[\[hatch_widget:[^\]]*\]\]/g
const SANDBOX_MD_RE = /!?\[[^\]]*\]\(sandbox:\/\/[^)\s]+\)/g
const MARKERS = ["```tool_call", "<tool_call>", "[[hatch_widget:", "<message_break"]

export function hasUpstreamWidget(text) {
  return /\[\[hatch_widget:/.test(typeof text === "string" ? text : "")
}

export function cleanUpstreamText(text) {
  let value = typeof text === "string" ? text : text == null ? "" : String(text)
  value = value.replace(WIDGET_RE, "")
  value = value.replace(/<message_break\s*\/?>/gi, "\n\n")
  value = value.replace(SANDBOX_MD_RE, "")
  value = value.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n")
  return value.trim()
}

// Recover upstream option-widget choices from history events
// (v1.3.0). The assistant text carries only the [[hatch_widget:…]]
// token — the option labels live in the widget/presentation event
// payload, which the engine used to discard, so clients got a
// "选项按钮点不了" note with no options to reply with. The exact
// payload shape is not documented; walk widget-ish events
// recursively for an options/choices array of strings or
// {label|text|title} objects (JSON-string payloads included).
// Returns {question, options:[{label, description?}]} or null.
export function extractWidgetOptions(events) {
  const labelOf = (o) => {
    const raw = typeof o === "string" ? o
      : o && typeof o === "object" ? o.label ?? o.text ?? o.title ?? o.name ?? "" : ""
    return String(raw).replace(/^[A-Za-z][.、)]\s*/, "").trim().slice(0, 120)
  }
  const optionsOf = (arr) => {
    if (!Array.isArray(arr) || arr.length < 2 || arr.length > 12) return null
    const options = []
    const seen = new Set()
    for (const item of arr) {
      const label = labelOf(item)
      if (!label || seen.has(label)) continue
      seen.add(label)
      const opt = { label }
      const desc = item && typeof item === "object"
        ? String(item.description ?? item.detail ?? "").trim() : ""
      if (desc) opt.description = desc.slice(0, 200)
      options.push(opt)
    }
    return options.length >= 2 ? options : null
  }
  const walk = (v, depth) => {
    if (!v || depth > 6) return null
    if (typeof v === "string") {
      const t = v.trim()
      if ((t.startsWith("{") || t.startsWith("[")) && t.includes("option")) {
        try { return walk(JSON.parse(t), depth + 1) } catch { return null }
      }
      return null
    }
    if (Array.isArray(v)) {
      for (const item of v) {
        const hit = walk(item, depth + 1)
        if (hit) return hit
      }
      return null
    }
    if (typeof v === "object") {
      for (const key of ["options", "choices"]) {
        const options = optionsOf(v[key])
        if (options) {
          const question = String(v.question ?? v.title ?? v.prompt ?? "").trim().slice(0, 300)
          return { question, options }
        }
      }
      for (const item of Object.values(v)) {
        const hit = walk(item, depth + 1)
        if (hit) return hit
      }
    }
    return null
  }
  for (const ev of events ?? []) {
    const name = String(ev?.event_name ?? ev?.event ?? ev?.name ?? ev?.type ?? "")
    const payload = ev?.payload && typeof ev.payload === "object" ? ev.payload : ev
    const widgetish = /widget|presentation|options|choice|question/i.test(name)
      || JSON.stringify(payload ?? "").includes('"options"')
    if (!widgetish) continue
    const hit = walk(payload, 0)
    if (hit) return hit
  }
  return null
}

// Streaming hold-back point: the index from which text must not be streamed
// yet, because a tool_call/widget marker starts there or the tail is a
// prefix of one that the next delta may complete. -1 when safe.
export function holdFrom(text) {
  if (typeof text !== "string" || !text) return -1
  const complete = /```tool_call|<tool_call>|\[\[hatch_widget:|<message_break|!?\[[^\]]*\]\(sandbox:/i.exec(text)
  if (complete) return complete.index
  let best = -1
  for (const marker of MARKERS) {
    const max = Math.min(marker.length - 1, text.length)
    for (let k = max; k >= 1; k--) {
      if (text.slice(-k).toLowerCase() === marker.slice(0, k)) {
        const at = text.length - k
        if (best < 0 || at < best) best = at
        break
      }
    }
  }
  return best
}
