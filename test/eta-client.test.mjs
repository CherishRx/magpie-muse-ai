// 离线测试：v1.2.0 Eta 客户端适配（client profile / eta-tool 围栏 /
// 白名单门控 / aux 本地拦截 / 天气卡与交付分流 / 媒体别名模型）。
// 全部 mock，上游只应被预期次数调用。
// 运行：node --test test/*.test.mjs

import { test } from "node:test";
import assert from "node:assert/strict";

import { MuseAiPlugin } from "../index.mjs";
import { detectProfile, ETA_TOOLS } from "../lib/clients.mjs";
import { parseToolBlock, stripBridgeFences } from "../lib/bridge.mjs";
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
  tool("personal_search", { query: {} }),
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
