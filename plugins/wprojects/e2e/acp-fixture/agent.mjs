// Scripted ACP agent for the isolated any-provider-spawn e2e (tasks 4.3, 4.4). No network, no credentials.
// Newline-delimited JSON-RPC on stdio, the shape of core's fake-acp-agent.mjs. Every request and decision is appended
// to $WPFX_LOG so the harness can see what bb actually applied (model, thought level, permission responses).
//
// Models: fx-effort is current and carries a thought_level select, so bb lists it `known` with efforts; fx-plain has
// no thought_level when selected (`known` empty once bb refines it); fx-later is never probed by a listing, so it stays
// `unknown` until a session selects it, which then offers a thought_level.
// Prompt keywords: WPFX-CASE:<name> labels the logged prompt; WPFX-DO-PERMISSION raises one session/request_permission and waits for the client's answer;
// WPFX-DO-OUTCOME:<tag> calls the session MCP server's wprojects_outcome with {kind:"result", summary:<tag>}; the final message
// starts with <tag>, so the parent can recognise it when it arrives through the last-message fallback. Asked by WProjects'
// reminder for an outcome, it repeats its last result. WPFX-CALL:<tool>:<base64url json> calls any session tool and logs the
// whole answer; tools/list is checked like strict MCP clients (every inputSchema needs root type "object"). Each prompt logs the role named in its session instructions, whether they assign the Project chat
// (wprojects-coordinator skill), and the thread ids the prompt names.
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const MODELS = ["fx-effort", "fx-plain", "fx-later"], LEVELS = ["low", "medium", "high"];
const log = entry => { if (process.env.WPFX_LOG) appendFileSync(process.env.WPFX_LOG, JSON.stringify({ at: Date.now(), pid: process.pid, ...entry }) + "\n"); };
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const pending = new Map(), sessions = new Map();
let next = 1;
const request = (method, params) => new Promise(resolve => { const id = `wpfx-${next++}`; pending.set(id, resolve); send({ id, method, params }); });

const effortOf = s => s.model === "fx-plain" ? null : s.effort;
const configOptions = s => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: s.model, options: MODELS.map(value => ({ value, name: value })) },
  ...(s.model === "fx-plain" ? [] : [{ id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: s.effort, options: LEVELS.map(value => ({ value, name: value })) }]),
];
const say = (sessionId, text) => send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });

/** Spawn the session's MCP server as given, call the tool whose name is or ends with `name`, and return its answer. */
async function callTool(s, name, args) {
  const server = s.mcpServers.find(m => typeof m?.command === "string");
  if (!server) return { error: "no stdio MCP server in session/new" };
  const env = { ...process.env, ...Object.fromEntries((server.env ?? []).map(e => [e.name, e.value])) };
  const child = spawn(server.command, server.args ?? [], { env, stdio: ["pipe", "pipe", "ignore"] });
  const waits = new Map();
  let id = 1;
  createInterface({ input: child.stdout }).on("line", line => { try { const m = JSON.parse(line); if (m.id !== undefined) waits.get(m.id)?.(m); } catch {} });
  const rpc = (method, params, ms = 120_000) => new Promise((resolve, reject) => {
    const n = id++, timer = setTimeout(() => reject(new Error(`${method} timed out`)), ms);
    waits.set(n, m => { clearTimeout(timer); m.error ? reject(new Error(m.error.message)) : resolve(m.result); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
  });
  try {
    await rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "wpfx", version: "1.0.0" } }, 30_000);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
    const { tools } = await rpc("tools/list", {}, 30_000);
    // Like strict MCP clients (Hermes, the Python MCP SDK): one inputSchema without root type "object" fails the whole list.
    const invalid = tools.filter(t => t?.inputSchema?.type !== "object").map(t => t?.name);
    if (invalid.length) return { error: `tools/list rejected: inputSchema without root type object: ${invalid.join(", ")}`, tools: tools.length };
    const tool = tools.find(t => t.name === name || t.name.endsWith(name));
    if (!tool) return { error: `no ${name} tool`, tools: tools.length };
    const result = await rpc("tools/call", { name: tool.name, arguments: args });
    return { tool: tool.name, isError: !!result.isError, text: (result.content ?? []).map(c => c.text ?? "").join(" ") };
  } catch (error) { return { error: String(error) }; }
  finally { child.kill(); }
}

/** wprojects_outcome with {kind:"result", summary:<tag>}; the log keeps the shape any-provider-spawn reads. */
async function callOutcome(s, tag) {
  const r = await callTool(s, "wprojects_outcome", { kind: "result", summary: tag });
  log({ event: "outcome", tag, ...r, ...(r.text === undefined ? {} : { text: r.text.slice(0, 400) }) });
  return r.error ? `outcome error: ${r.error}` : r.isError ? `outcome failed: ${r.text.slice(0, 400)}` : "outcome sent";
}

/** WPFX-CALL:<tool>:<base64url json>: any session tool with any arguments; the full answer is logged for the harness. */
async function callNamed(s, scenario, name, encoded) {
  let args;
  try { args = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")); } catch (error) { log({ event: "call", scenario, name, error: `bad arguments: ${error}` }); return `${name}: bad arguments`; }
  const r = await callTool(s, name, args);
  let result = null;
  try { result = r.text === undefined ? null : JSON.parse(r.text); } catch {}
  log({ event: "call", sessionId: s.id, scenario, name, ...r, result });
  return `${name}: ${r.error ?? (r.isError ? "failed" : "done")}`;
}

async function prompt(id, params) {
  const s = sessions.get(params.sessionId);
  if (!s) return send({ id, error: { code: -32602, message: "unknown session" } });
  const text = (params.prompt ?? []).filter(b => b.type === "text").map(b => b.text).join("\n");
  // bb sends session instructions as a leading <system_instructions> block (provider-bridge-acp bridge.ts:1825-1830).
  const instructions = /<system_instructions>\n?([\s\S]*?)<\/system_instructions>/.exec(text)?.[1] ?? null;
  const role = instructions ? /Assigned task role \(data\): "([^"]*)"/.exec(instructions)?.[1] ?? null : null;
  const reminder = text.includes("ended without an outcome");
  const tag = /WPFX-DO-OUTCOME:([\w-]+)/.exec(text)?.[1], call = /WPFX-CALL:([\w-]+):([\w-]+)/.exec(text);
  // What the prompt itself names (instructions excluded): a delivery turn names the thread it delivers from.
  const body = text.replace(/<system_instructions>[\s\S]*?<\/system_instructions>/, ""), threads = [...new Set(body.match(/thr_[a-z0-9]+/g) ?? [])];
  const permission = text.includes("WPFX-DO-PERMISSION"), scenario = /WPFX-CASE:([\w-]+)/.exec(text)?.[1] ?? null;
  log({ method: "session/prompt", sessionId: s.id, scenario, model: s.model, effort: effortOf(s), permission, tag: tag ?? null, reminder,
    role, coordinator: !!instructions && instructions.includes("wprojects-coordinator skill"), threads, call: call?.[1] ?? null, instructionsHead: instructions?.slice(0, 400) ?? null });
  s.cancel = () => send({ id, result: { stopReason: "cancelled" } });
  if (permission) {
    const toolCallId = `wpfx-call-${next++}`, rawInput = { command: "touch wpfx-permission-probe" };
    send({ method: "session/update", params: { sessionId: s.id, update: { sessionUpdate: "tool_call", toolCallId, title: "Run fixture command", kind: "execute", status: "pending", rawInput } } });
    const answer = await request("session/request_permission", { sessionId: s.id, toolCall: { toolCallId, title: "Run fixture command", kind: "execute", rawInput },
      options: [{ optionId: "yes", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Deny", kind: "reject_once" }] });
    log({ event: "permission-response", sessionId: s.id, scenario, answer });
    if (!s.cancel) return;
    say(s.id, "permission answered");
  } else {
    // Asked again for an outcome it cannot file, the agent repeats its result as its final message (wprojects-thread
    // § Profiles: an ACP child's result reaches the parent through its final message).
    const reply = call ? await callNamed(s, scenario, call[1], call[2]) : tag ? `${tag}: ${await callOutcome(s, tag)}` : reminder && s.last ? s.last : "ok";
    if (!reminder) s.last = reply;
    say(s.id, reply);
  }
  if (!s.cancel) return;
  s.cancel = undefined;
  send({ id, result: { stopReason: "end_turn" } });
}

function handle(m) {
  if (m.method === undefined) { pending.get(m.id)?.(m.result ?? { error: m.error }); pending.delete(m.id); return; }
  const p = m.params ?? {};
  // Every config request is logged as received, before validation: the harness sees each reasoning level bb sent.
  if (m.method !== "session/prompt") log({ method: m.method, ...(m.method === "session/set_config_option" ? { sessionId: p.sessionId, configId: p.configId, value: p.value } : {}),
    ...(m.method === "session/new" ? { mcpServers: (p.mcpServers ?? []).map(s => s.name) } : {}) });
  switch (m.method) {
    case "initialize":
      return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false, promptCapabilities: { image: false } }, authMethods: [] } });
    case "session/new": {
      const s = { id: `wpfx-session-${process.pid}-${next++}`, model: "fx-effort", effort: "medium", mcpServers: p.mcpServers ?? [] };
      sessions.set(s.id, s);
      return send({ id: m.id, result: { sessionId: s.id, configOptions: configOptions(s) } });
    }
    case "session/set_config_option": {
      const s = sessions.get(p.sessionId);
      const valid = s && (p.configId === "model" ? MODELS.includes(p.value) : p.configId === "effort" && s.model !== "fx-plain" && LEVELS.includes(p.value));
      if (!valid) return send({ id: m.id, error: { code: -32602, message: `invalid config ${p.configId}=${p.value}` } });
      if (p.configId === "model") s.model = p.value; else s.effort = p.value;
      log({ event: "config", sessionId: s.id, model: s.model, effort: effortOf(s) });
      return send({ id: m.id, result: { configOptions: configOptions(s) } });
    }
    case "session/prompt": return void prompt(m.id, p);
    case "session/cancel": { const s = sessions.get(p.sessionId), cancel = s?.cancel; if (s) s.cancel = undefined; cancel?.(); return; }
    default: if (m.id !== undefined) send({ id: m.id, error: { code: -32601, message: `Method not found: ${m.method}` } });
  }
}

createInterface({ input: process.stdin }).on("line", line => { if (!line.trim()) return; try { handle(JSON.parse(line)); } catch (error) { log({ event: "parse-error", error: String(error) }); } });
