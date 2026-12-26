// Client profiles (v1.2.0): the same plugin serves DSH Go and Eta.
// Detection is by the tool names the client declares in body.tools —
// the only client signal that reaches the plugin. Anything unknown
// falls back to "generic": pure original-words, no tool bridge, no
// client-specific cards or delivery state machines (safe degrade).
//
// Keep this file additive and self-contained: upstream sync merges
// (see SYNC.md) should only ever need to keep this file plus the
// profile branches that read it, never rework upstream logic.

// DSH Go bridge whitelist (unchanged from the DSH-only releases).
export const DSH_TOOLS = ["read", "grep", "glob", "edit", "write", "bash", "apply_patch", "present"]

// Eta bridge whitelist. Eta declares ~61 tools, all on by default
// with no per-call approval, so this list is the ONLY gate between
// upstream output and the user's device. Deliberately excluded:
// device_info/device_control, calendar/alarm/note, personal_*,
// read_credentials, GUI gesture tools, present_to_user, browser_use,
// subagent, ask_user_question, plugin_*, memory_*, mind_*.
// Widening this list is a deliberate, reviewed change — see README.
export const ETA_TOOLS = [
  "read_file", "write_file", "edit_file", "stat_file", "list_directory",
  "glob_files", "grep_files", "read_image", "terminal", "terminal_job",
  "web_search", "fetch_url",
  "skills_list", "skills_read", "skills_read_resource",
  "update_task_list",
]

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

// declared: declaredTools() entries ({name, params}) or bare names.
export function detectProfile(declared) {
  const names = new Set((declared ?? []).map((t) =>
    typeof t === "string" ? t : t?.name).filter(Boolean))
  if (names.has("read_file") && (names.has("terminal") || names.has("edit_file"))) {
    return PROFILES.eta
  }
  if (names.has("read") && (names.has("bash") || names.has("present"))) {
    return PROFILES.dsh
  }
  return PROFILES.generic
}
