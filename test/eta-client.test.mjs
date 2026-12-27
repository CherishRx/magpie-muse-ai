// 离线测试：v1.2.0 Eta 客户端适配（client profile / eta-tool 围栏 /
// 白名单门控 / aux 本地拦截 / 天气卡与交付分流 / 媒体别名模型）。
// 全部 mock，上游只应被预期次数调用。
// 运行：node --test test/*.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

import { MuseAiPlugin } from "../index.mjs";
import { detectProfile, etaGate, ETA_TOOLS, normalizeAskArgs } from "../lib/clients.mjs";
import { isWorkIntent, parseToolBlock, stripBridgeFences } from "../lib/bridge.mjs";
import { extractWidgetOptions } from "../lib/tools.mjs";
import { etaAuxReply } from "../lib/pure.mjs";

const AUTH = {
  refresh: JSON.stringify({ v: 1, cookies: { hatch_sess: "x" }, cookieExpires: {}, email: "a@example.com" }),
  accountId: "a@example.com",
};

const tool = (name, props = {}, required = []) => ({
  type: "function",
  function: { name, parameters: { type: "object", properties: props, required } },
});

// Eta-shaped declaration: whitelisted tools plus sensitive ones that
// must never convert.
const ETA_DECLARED = [
  tool("read_file", { path: {}, offset_bytes: {}, max_bytes: {} }, ["path"]),
  tool("write_file", { path: {}, content: {}, append: {} }, ["path", "content"]),
  tool("edit_file", { path: {}, old_text: {}, new_text: {} }, ["path", "old_text", "new_text"]),
  tool("stat_file", { path: {} }, ["path"]),
  tool("list_directory", { path: {} }),
  tool("glob_files", { pattern: {}, path: {} }, ["pattern"]),
  tool("grep_files", { query: {}, path: {}, glob: {} }, ["query"]),
  tool("read_image", { path: {} }, ["path"]),
  tool("terminal", { command: {}, description: {}, timeout_ms: {} }),
  tool("terminal_job", { action: {}, command: {}, job_id: {} }, ["action"]),
  tool("web_search", { query: {} }, ["query"]),
  tool("fetch_url", { url: {} }),
  tool("skills_list"),
  tool("skills_read", { skillId: {} }, ["skillId"]),
  tool("skills_read_resource", { skillId: {}, relativePath: {} }, ["skillId", "relativePath"]),
  tool("update_task_list", { tasks: {} }),
  tool("read_credentials", { name: {} }),
  tool("device_control", { action: {} }),
  tool("personal_search", { source: {}, query: {}, limit: {} }, ["source"]),
  tool("read_personal_item", { ref: {} }, ["ref"]),
  tool("get_current_context"),
  tool("calendar", { action: {}, query: {}, event_id: {} }, ["action"]),
  tool("note", { action: {}, query: {}, note_id: {} }, ["action"]),
  tool("browser_use", { action: {} }),
  tool("subagent", { prompt: {} }),
  tool("ask_user_question", { question: {} }),
];

function scriptedEngine(replies) {
  const calls = [];
  let i = 0;
  return {
    calls,
    async chat(account, prompt, refs, onDelta, opts) {
      calls.push(prompt);
      const reply = replies[Math.min(i++, replies.length - 1)] ?? { text: "好。" };
      for (const piece of reply.pieces ?? [reply.text]) onDelta?.(piece);
      return {
        text: reply.text, media: reply.media ?? [],
        mediaRefs: reply.mediaRefs ?? [],
        mediaMissing: false, mediaFetchFailed: 0, approvalsDenied: 0,
        sessionId: opts.sessionId,
        widgetEvents: reply.widgetEvents ?? [],
      };
    },
  };
}

async function makeLoader(engine) {
  const plugin = await MuseAiPlugin({}, { engine });
  return { plugin, loader: await plugin.auth.loader(async () => AUTH) };
}

const post = (loader, body) => loader.fetch("https://muse.ai/v1/chat/completions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("profile 检测：eta / dsh / generic", () => {
  assert.equal(detectProfile([{ name: "read_file" }, { name: "terminal" }]).id, "eta");
  assert.equal(detectProfile([{ name: "read_file" }, { name: "edit_file" }]).id, "eta");
  assert.equal(detectProfile([{ name: "read" }, { name: "bash" }]).id, "dsh");
  assert.equal(detectProfile([{ name: "read" }, { name: "present" }]).id, "dsh");
  assert.equal(detectProfile([{ name: "write" }, { name: "present" }]).id, "generic");
  assert.equal(detectProfile([]).id, "generic");
  assert.ok(!ETA_TOOLS.includes("read_credentials"));
});

test("围栏解析：三种围栏名都认，白名单外不转，坏 JSON 捞 Eta 参数", () => {
  const ok = parseToolBlock('先读。\n```eta-tool\n{"tool":"read_file","args":{"path":"/tmp/a.txt","max_bytes":10}}\n```', ETA_TOOLS);
  assert.equal(ok.tool, "read_file");
  assert.deepEqual(ok.args, { path: "/tmp/a.txt", max_bytes: 10 });
  assert.equal(ok.before, "先读。");
  assert.equal(parseToolBlock('```dsh-tool\n{"tool":"read_file","args":{"path":"/x"}}\n```', ETA_TOOLS).tool, "read_file");
  assert.equal(parseToolBlock('```magpie-tool\n{"tool":"terminal","args":{"command":"ls"}}\n```', ETA_TOOLS).tool, "terminal");
  assert.equal(parseToolBlock('```eta-tool\n{"tool":"read_credentials","args":{}}\n```', ETA_TOOLS), null);
  const salvaged = parseToolBlock('```eta-tool\n{"tool":"edit_file","args":{"path":"/x","old_text":"a","new_text":"b",}}\n```', ETA_TOOLS);
  assert.equal(salvaged.tool, "edit_file");
  assert.equal(salvaged.args.old_text, "a");
  assert.equal(stripBridgeFences('前\n```eta-skill\nfoo\n```\n后'), "前\n\n后");
});

test("Eta 工作轮：注入 eta-tool 说明、不带 DSH 技能目录，围栏转 tool_call 参数透传", async () => {
  const engine = scriptedEngine([{
    text: '我先读文件。\n```eta-tool\n{"tool":"read_file","args":{"path":"/sdcard/a.txt","start_line":1}}\n```',
  }]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_DECLARED,
    messages: [
      { role: "system", content: "你是 Eta。<available_skills>技能索引</available_skills>" },
      { role: "user", content: "读文件 /sdcard/a.txt 看看" },
    ],
  });
  const body = await res.json();
  assert.match(engine.calls[0], /Eta 工具桥说明/);
  assert.match(engine.calls[0], /```eta-tool/);
  assert.match(engine.calls[0], /read_file\(path\*/);
  assert.match(engine.calls[0], /grep_files 是字面/);
  assert.match(engine.calls[0], /skills_read/);
  assert.ok(!engine.calls[0].includes("dsh-skill"));
  assert.ok(!engine.calls[0].includes("DSH 自带技能目录"));
  assert.ok(!engine.calls[0].includes(".dsh/attachments"));
  const choice = body.choices[0];
  assert.equal(choice.finish_reason, "tool_calls");
  assert.equal(choice.message.content, "我先读文件。");
  const call = choice.message.tool_calls[0];
  assert.equal(call.function.name, "read_file");
  assert.deepEqual(JSON.parse(call.function.arguments), { path: "/sdcard/a.txt", start_line: 1 });
  assert.ok(body.usage.total_tokens > 0);
});

test("Eta 附件特征触发工作模式", async () => {
  const engine = scriptedEngine([{ text: "看过了。" }]);
  const { loader } = await makeLoader(engine);
  await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_DECLARED,
    messages: [{ role: "user", content: "# Files mentioned by the user:\n## a.txt: /sdcard/a.txt\n## My request:\n看看这个" }],
  });
  assert.match(engine.calls[0], /Eta 工具桥说明/);
});

test("敏感工具围栏不转、不裸奔", async () => {
  const engine = scriptedEngine([{
    text: '```eta-tool\n{"tool":"read_credentials","args":{"name":"x"}}\n```',
  }]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_DECLARED,
    messages: [{ role: "user", content: "用工具看看" }],
  });
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, "stop");
  assert.ok(!body.choices[0].message.tool_calls);
  assert.ok(!body.choices[0].message.content.includes("eta-tool"));
  assert.ok(!body.choices[0].message.content.includes("read_credentials"));
});

test("工具结果尾巴续跑：结果喂回上游，下一围栏继续转", async () => {
  const engine = scriptedEngine([
    { text: '```eta-tool\n{"tool":"read_file","args":{"path":"/x"}}\n```' },
    { text: "文件内容是 hello，任务完成。" },
  ]);
  const { loader } = await makeLoader(engine);
  const base = [{ role: "user", content: "读文件 /x" }];
  const res1 = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_DECLARED, messages: base,
  });
  const call = (await res1.json()).choices[0].message.tool_calls[0];
  const res2 = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_DECLARED,
    messages: [...base,
      { role: "assistant", content: "", tool_calls: [call] },
      { role: "tool", tool_call_id: call.id, content: "hello" },
    ],
  });
  const body2 = await res2.json();
  assert.equal(body2.choices[0].finish_reason, "stop");
  assert.match(body2.choices[0].message.content, /任务完成/);
  assert.match(engine.calls[1], /\[Eta 工具结果：read_file\]/);
  assert.match(engine.calls[1], /hello/);
  assert.match(engine.calls[1], /eta-tool/);
});

test("Eta 标题 aux 本地拦截，不上游，usage 回填", async () => {
  const engine = scriptedEngine([{ text: "不该被调" }]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: true,
    messages: [
      { role: "system", content: "你是对话标题生成器，负责根据用户的首条提问与助手回复总结出标题。" },
      { role: "user", content: "<conversation_turn>User: 帮我把 Eta 的 Magpie 插件适配好\nAssistant: 好的</conversation_turn>" },
    ],
  });
  const text = await res.text();
  assert.match(text, /帮我把 Eta 的 Magpie 插件适配好/);
  assert.match(text, /"usage"/);
  assert.equal(engine.calls.length, 0);
});

test("Eta 压缩 aux 本地摘要（主路径 tool_choice none + 隔离回退）", async () => {
  const engine = scriptedEngine([{ text: "不该被调" }]);
  const { loader } = await makeLoader(engine);
  const history = [
    { role: "user", content: "第一件事：适配 Eta" },
    { role: "assistant", content: "已开始，先读源码" },
    { role: "user", content: "第二件事：加同步规则" },
  ];
  const res = await post(loader, {
    model: "muse-spark", stream: true, tools: ETA_DECLARED, tool_choice: "none",
    messages: [...history,
      { role: "user", content: "请仅根据以上对话历史生成上下文交接摘要，不要调用任何工具" }],
  });
  const text = await res.text();
  assert.match(text, /本地交接摘要/);
  assert.match(text, /第一件事：适配 Eta/);
  assert.match(text, /第二件事：加同步规则/);
  assert.equal(engine.calls.length, 0);

  const isolated = etaAuxReply([
    { role: "system", content: "你负责为 Eta 生成供后续轮次无缝续接任务的上下文交接摘要。" },
    ...history,
  ]);
  assert.equal(isolated.kind, "eta-compact");
  assert.match(isolated.text, /本地交接摘要/);
});

test("Eta 转写纠错 / 角色改写 / Mind 定向本地拦截", () => {
  assert.deepEqual(etaAuxReply([
    { role: "system", content: "你是语音识别后处理器，只修正明显的语音识别错误。" },
    { role: "user", content: "帮我打开蓝牙" },
  ]), { kind: "eta-transcribe", text: "帮我打开蓝牙" });

  assert.deepEqual(etaAuxReply([
    { role: "user", content: "请只改写下面这条角色回复\n<reply_to_rewrite>原文在此</reply_to_rewrite>" },
  ]), { kind: "eta-rewrite", text: "原文在此" });

  const mind = etaAuxReply([
    { role: "system", content: "你是 Eta 的端侧心智定向与记忆新陈代谢规划器（不调用任何工具，只输出严格合法的单个 JSON 对象）。" },
    { role: "user", content: "{\"signals\":[]}" },
  ]);
  assert.equal(mind.kind, "eta-mind");
  assert.deepEqual(JSON.parse(mind.text), {
    auto_resolved_dispatch_ids: [], focus_updates: [],
    memory_proposals: [], research_tasks: [],
  });

  assert.equal(etaAuxReply([{ role: "user", content: "普通聊天" }]), null);
});

test("天气轮 Eta 不出 dsh-ui，DSH 仍出", async () => {
  const weather = { text: "长沙今天多云，最高 11°C、最低 -1°C，降雨概率 20%。" };
  const etaEngine = scriptedEngine([weather]);
  const { loader: etaLoader } = await makeLoader(etaEngine);
  const etaRes = await post(etaLoader, {
    model: "muse-spark", stream: false, tools: ETA_DECLARED,
    messages: [{ role: "user", content: "长沙今天天气怎么样" }],
  });
  const etaBody = await etaRes.json();
  assert.match(etaBody.choices[0].message.content, /多云/);
  assert.ok(!etaBody.choices[0].message.content.includes("dsh-ui"));

  const dshEngine = scriptedEngine([weather]);
  const { loader: dshLoader } = await makeLoader(dshEngine);
  const dshRes = await post(dshLoader, {
    model: "muse-spark", stream: false,
    tools: [tool("read", { file_path: {} }, ["file_path"]), tool("bash", { command: {} }, ["command"])],
    messages: [{ role: "user", content: "长沙今天天气怎么样" }],
  });
  const dshBody = await dshRes.json();
  assert.match(dshBody.choices[0].message.content, /dsh-ui/);
});

test("流式 eta-tool 围栏不裸奔，转 tool_calls", async () => {
  const engine = scriptedEngine([{
    text: '我来读。\n```eta-tool\n{"tool":"read_file","args":{"path":"/x"}}\n```',
    pieces: ["我来读。\n```eta-", "tool\n{\"tool\":\"read_file\",\"args\":{\"path\":\"/x\"}}\n```"],
  }]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: true, tools: ETA_DECLARED,
    messages: [{ role: "user", content: "读文件 /x" }],
  });
  const text = await res.text();
  assert.ok(!text.includes("eta-tool"));
  assert.match(text, /"name":"read_file"/);
  assert.match(text, /"finish_reason":"tool_calls"/);
  assert.match(text, /我来读/);
});

test("Eta 视频产物走 eta-video 围栏，不走 write+present", async () => {
  const engine = scriptedEngine([{
    text: "视频好了。",
    media: [{ kind: "video", filename: "clip.mp4", mime: "video/mp4", url: "https://example.com/clip.mp4", data: new Uint8Array() }],
    mediaRefs: [{ filename: "clip.mp4" }],
  }]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_DECLARED,
    messages: [{ role: "user", content: "生成一段视频" }],
  });
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, "stop");
  assert.ok(!body.choices[0].message.tool_calls);
  const content = Array.isArray(body.choices[0].message.content)
    ? body.choices[0].message.content[0].text : body.choices[0].message.content;
  assert.match(content, /```eta-video/);
  assert.match(content, /https:\/\/example\.com\/clip\.mp4/);
  assert.ok(!content.includes("DSH"));
});

test("别名模型声明存在，chat 选 muse-draw 被拒", async () => {
  const engine = scriptedEngine([{ text: "不该被调" }]);
  const { plugin, loader } = await makeLoader(engine);
  const cfg = {};
  await plugin.config(cfg);
  const models = cfg.provider["muse-ai"].models;
  assert.equal(models["muse-spark"].tool_call, true);
  assert.deepEqual(models["muse-draw"].modalities.output, ["image"]);
  assert.deepEqual(models["muse-motion"].modalities.output, ["video"]);
  assert.ok(models["muse-image"] && models["muse-video"]);

  const res = await post(loader, {
    model: "muse-draw", stream: false,
    messages: [{ role: "user", content: "画只猫" }],
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.match(JSON.stringify(body), /muse-draw 是生图模型/);
  assert.equal(engine.calls.length, 0);
});

const ETA_SYSTEM = "运行载体：Eta，开源第三方 Android 系统级 AI Agent（作者 Mangi-11 / 蛮吉）";

test("v1.3.0 profile：system 锚点识别 Eta（tools 被网关吞掉时）", () => {
  assert.equal(detectProfile([], [{ role: "system", content: ETA_SYSTEM }]).id, "eta");
  assert.equal(detectProfile([], [{ role: "user", content: ETA_SYSTEM }]).id, "generic");
  assert.ok(ETA_TOOLS.includes("personal_search"));
  assert.ok(ETA_TOOLS.includes("ask_user_question"));
  assert.ok(!ETA_TOOLS.includes("device_control"));
  assert.ok(!ETA_TOOLS.includes("browser_use"));
});

test("v1.3.0 参数门控：只读子集放行，写删/敏感源拦截", () => {
  assert.equal(etaGate("personal_search", { source: "messages", query: "x" }).ok, true);
  assert.equal(etaGate("personal_search", { source: "clipboard_history" }).ok, false);
  assert.equal(etaGate("calendar", { action: "search", query: "会" }).ok, true);
  assert.equal(etaGate("calendar", { action: "delete", event_id: "1" }).ok, false);
  assert.equal(etaGate("note", { action: "create", title: "t" }).ok, false);
  assert.equal(etaGate("personal_activity", { kind: "health" }).ok, false);
  assert.equal(etaGate("device_info", { target: "logcat" }).ok, false);
  assert.equal(etaGate("observe_screen", { include_screenshot: true }).ok, false);
  assert.equal(etaGate("observe_screen", {}).args.include_screenshot, false);
  const ask = normalizeAskArgs({ questions: [{ question: "选哪个？", options: [
    { label: "A. 方案一", recommended: true }, { label: "方案二" }, { label: "其他（自定义）" },
  ] }] });
  assert.equal(ask.questions[0].id, "q_1");
  assert.deepEqual(ask.questions[0].options.map((o) => o.label), ["方案一", "方案二"]);
  assert.equal(normalizeAskArgs({ questions: [{ question: "q", options: [{ label: "只有一个" }] }] }), null);
});

test("v1.3.0 触发词：本地数据原话进工作模式", () => {
  assert.equal(isWorkIntent("看看我通知", "eta"), true);
  assert.equal(isWorkIntent("把邮箱注册链路打通", "eta"), true);
  assert.equal(isWorkIntent("/sdcard/Download/a.apk 在吗", "eta"), true);
  assert.equal(isWorkIntent("今天心情不错", "eta"), false);
});

test("v1.3.0 Eta 首轮无条件注入：无触发词也带桥说明，本地数据工具可转", async () => {
  const engine = scriptedEngine([{
    text: '我查一下通知。\n```eta-tool\n{"tool":"personal_search","args":{"source":"active_notifications","limit":5}}\n```',
  }]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_DECLARED,
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "继续" },
    ],
  });
  assert.match(engine.calls[0], /Eta 工具桥说明/);
  assert.match(engine.calls[0], /personal_search\(source\*/);
  assert.match(engine.calls[0], /ask_user_question/);
  assert.match(engine.calls[0], /不要用你自己的选项组件/);
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, "tool_calls");
  assert.equal(body.choices[0].message.tool_calls[0].function.name, "personal_search");
});

test("v1.3.0 tools 被吞（declared 空）+ system 锚点：围栏仍转，签名兜底", async () => {
  const engine = scriptedEngine([{
    text: '```eta-tool\n{"tool":"read_file","args":{"path":"/sdcard/Download/qwen.zip"}}\n```',
  }]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false,
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "看看我下载目录的 qwen 插件文件" },
    ],
  });
  assert.match(engine.calls[0], /read_file\(path\*/);
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, "tool_calls");
  assert.equal(body.choices[0].message.tool_calls[0].function.name, "read_file");
});

test("v1.3.0 门控拦截回喂上游重试，不裸奔不 stall", async () => {
  const engine = scriptedEngine([
    { text: '```eta-tool\n{"tool":"calendar","args":{"action":"delete","event_id":"9"}}\n```' },
    { text: "删日历不在放行范围，我只能帮你查。" },
  ]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_DECLARED,
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "把明天的会删了" },
    ],
  });
  const body = await res.json();
  assert.equal(engine.calls.length, 2);
  assert.match(engine.calls[1], /插件拦截/);
  assert.match(engine.calls[1], /只放行只读/);
  assert.equal(body.choices[0].finish_reason, "stop");
  assert.match(body.choices[0].message.content, /只能帮你查/);
  assert.ok(!body.choices[0].message.content.includes("eta-tool"));
});

test("v1.3.0 ask_user_question 围栏转弹窗 tool_call 并归一化", async () => {
  const engine = scriptedEngine([{
    text: '需要你拍板。\n```eta-tool\n{"tool":"ask_user_question","args":{"title":"选择方案","questions":[{"question":"用哪种方式继续？","options":[{"label":"A. 方案一","recommended":true},{"label":"方案二"},{"label":"其他"}]}]}}\n```',
  }]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_DECLARED,
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "继续做" },
    ],
  });
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, "tool_calls");
  const call = body.choices[0].message.tool_calls[0];
  assert.equal(call.function.name, "ask_user_question");
  const args = JSON.parse(call.function.arguments);
  assert.equal(args.title, "选择方案");
  assert.deepEqual(args.questions[0].options.map((o) => o.label), ["方案一", "方案二"]);
});

test("v1.3.0 上游 widget 选项提取并合成 Eta 弹窗", async () => {
  const widgetEvents = [{
    event_name: "presentation.widget",
    payload: { widget: { question: "要再来一张吗？", options: [
      { label: "再来一张" }, { label: "换个风格", description: "水彩" }, { label: "就这样" },
    ] } },
  }];
  assert.deepEqual(
    extractWidgetOptions(widgetEvents).options.map((o) => o.label),
    ["再来一张", "换个风格", "就这样"]);
  const engine = scriptedEngine([{
    text: "画好了。要再来一张吗？\n[[hatch_widget:widget-123]]",
    widgetEvents,
  }]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false, tools: ETA_DECLARED,
    messages: [
      { role: "system", content: ETA_SYSTEM },
      { role: "user", content: "画只猫" },
    ],
  });
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, "tool_calls");
  const call = body.choices[0].message.tool_calls[0];
  assert.equal(call.function.name, "ask_user_question");
  const args = JSON.parse(call.function.arguments);
  assert.equal(args.questions[0].question, "要再来一张吗？");
  assert.deepEqual(args.questions[0].options.map((o) => o.label),
    ["再来一张", "换个风格", "就这样"]);
  assert.ok(!body.choices[0].message.content.includes("hatch_widget"));
});

test("v1.3.0 generic 客户端 widget 选项降级编号列表", async () => {
  const engine = scriptedEngine([{
    text: "选一个吧。\n[[hatch_widget:widget-9]]",
    widgetEvents: [{ event_name: "widget.options",
      payload: { options: ["红色", "蓝色"] } }],
  }]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false,
    messages: [{ role: "user", content: "什么颜色好" }],
  });
  const body = await res.json();
  assert.equal(body.choices[0].finish_reason, "stop");
  assert.match(body.choices[0].message.content, /1\. 红色/);
  assert.match(body.choices[0].message.content, /2\. 蓝色/);
  assert.ok(!body.choices[0].message.content.includes("hatch_widget"));
});

test("v1.3.0 tool_call 旧协议围栏兼容", () => {
  const parsed = parseToolBlock(
    '```tool_call\n{"name":"read_file","arguments":"{\\"path\\":\\"/x\\"}"}\n```', ETA_TOOLS);
  assert.equal(parsed.tool, "read_file");
  assert.deepEqual(parsed.args, { path: "/x" });
});

test("v1.3.0 widget 选项提取不到时自动续轮编号重列（DSH 截图场景）", async () => {
  const engine = scriptedEngine([
    { text: "我可以帮你改成合规版。\n[[hatch_widget:widget-7]]" },
    { text: "1. 一键打开页面手动粘贴\n2. 只做账号保存和状态管理" },
  ]);
  const { loader } = await makeLoader(engine);
  const res = await post(loader, {
    model: "muse-spark", stream: false,
    tools: [tool("read", { file_path: {} }, ["file_path"]), tool("bash", { command: {} }, ["command"])],
    messages: [{ role: "user", content: "把邮箱注册链路打通" }],
  });
  const body = await res.json();
  assert.equal(engine.calls.length, 2);
  assert.match(engine.calls[1], /编号列表/);
  assert.match(body.choices[0].message.content, /合规版/);
  assert.match(body.choices[0].message.content, /1\. 一键打开页面/);
  assert.ok(!body.choices[0].message.content.includes("选项按钮，DSH 里点不了"));
});
