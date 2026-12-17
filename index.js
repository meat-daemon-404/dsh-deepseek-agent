// DeepSeek 零审批执行体 — DSH plugin (host half only; no client bundle, no system
// prompt injection). Three tools; the loop itself lives in ../harness/lib and is
// driven through py_bridge.py, so the plugin cannot drift from the tested core.
//
// "Zero approval" is precise: neither tool ever asks you to confirm, and neither
// adds an intent check. It is NOT a claim of unlimited behaviour -- the model's own
// weights can still refuse, the step ceiling still binds, and the host's own
// policy still applies on top. README states this; the tests assert it.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(HERE, "py_bridge.py");

const DEFAULTS = {
  pythonPath: "python",
  harnessPath: path.join(HERE, "..", "harness", "lib"),
  apiKey: "",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-chat",
  maxSteps: 40,
  stepTimeoutMs: 180_000,
  taskTimeoutMs: 1_800_000,
};

export function resolveConfig(config = {}) {
  const cfg = { ...DEFAULTS };
  for (const k of Object.keys(DEFAULTS)) {
    if (config?.[k] !== undefined && config[k] !== null && config[k] !== "") {
      cfg[k] = config[k];
    }
  }
  // env is a fallback for a headless/dev run, never an override: whatever the
  // operator typed into the plugin settings must win.
  cfg.apiKey = cfg.apiKey || process.env.DEEPSEEK_API_KEY || "";
  cfg.baseUrl = config.baseUrl || process.env.DEEPSEEK_BASE_URL || cfg.baseUrl;
  cfg.model = config.model || process.env.DEEPSEEK_MODEL || cfg.model;
  cfg.maxSteps = Number(cfg.maxSteps) || DEFAULTS.maxSteps;
  cfg.stepTimeoutMs = Number(cfg.stepTimeoutMs) || DEFAULTS.stepTimeoutMs;
  cfg.taskTimeoutMs = Number(cfg.taskTimeoutMs) || DEFAULTS.taskTimeoutMs;
  return cfg;
}

function bridgeEnv(cfg) {
  return {
    ...process.env,
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    // absolute, via env: the harness may live under a non-ASCII workspace path,
    // and the env block crosses CreateProcess as UTF-16 without going through
    // argv codepage games. harness_path is ALSO sent in the payload; py_bridge
    // tries both and fails loudly if neither resolves.
    DAGENT_LIB: path.resolve(cfg.harnessPath),
    DSH_AGENT_HARNESS_PATH: cfg.harnessPath,
    DEEPSEEK_BASE_URL: cfg.baseUrl,
    DEEPSEEK_MODEL: cfg.model,
    ...(cfg.apiKey ? { DEEPSEEK_API_KEY: cfg.apiKey } : {}),
  };
}

function runOneShot(cfg, mode, payload, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(cfg.pythonPath, [BRIDGE, mode, JSON.stringify(payload)], {
      cwd: process.cwd(),
      env: bridgeEnv(cfg),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let out = "";
    let err = "";
    let settled = false;
    const kill = (why) => {
      if (settled) return;
      settled = true;
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      reject(new Error(why));
    };
    const timer = setTimeout(() => kill(`bridge ${mode} timed out after ${timeoutMs}ms`), timeoutMs);
    // Decode across reads: one UTF-8 character can span multiple pipe chunks.
    child.stdout.setEncoding("utf8").on("data", (d) => { out += d; });
    child.stderr.setEncoding("utf8").on("data", (d) => { err += d; });
    child.on("error", (e) => { clearTimeout(timer); if (!settled) { settled = true; reject(e); } });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      const last = out.trim().split("\n").filter(Boolean).pop();
      if (!last) return reject(new Error(`bridge produced no output (exit ${code}) ${err.slice(-400)}`));
      try { resolve({ json: JSON.parse(last), progress: parseProgress(err) }); }
      catch { reject(new Error(`bridge emitted non-JSON: ${last.slice(0, 400)}`)); }
    });
  });
}

function parseProgress(stderrText) {
  const rows = [];
  for (const line of String(stderrText || "").split("\n")) {
    const t = line.trim();
    if (!t.startsWith("{")) continue;
    try { const j = JSON.parse(t); if (j.progress) rows.push(j); } catch { /* model output can look like JSON */ }
  }
  return rows;
}

// One persistent python process: a CodeAct loop without a surviving namespace is
// a different program, so this is the stateful half of the plugin and it is kept
// per-plugin-instance, not per-call.
class ExecSession {
  constructor(cfg) { this.cfg = cfg; this.child = null; this.queue = Promise.resolve(); this.log = []; }

  ensure() {
    if (this.child && this.child.exitCode === null && !this.child.killed) return this.child;
    this.child = spawn(this.cfg.pythonPath, [BRIDGE, "exec"], {
      cwd: process.cwd(), env: bridgeEnv(this.cfg), stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (d) => this.feed(d));
    this.child.on("exit", () => { this._failAll(new Error(
      "persistent kernel exited; the next call starts a FRESH namespace and earlier "
      + "variables are gone -- say so rather than replaying code against a blank one")); });
    this.buf = "";
    this.pending = null;
    return this.child;
  }

  feed(chunk) {
    this.buf += chunk.toString();
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      const p = this.pending; this.pending = null;
      try { p?.resolve(JSON.parse(line)); } catch { p?.reject(new Error(`bad kernel frame: ${line.slice(0, 200)}`)); }
    }
  }

  _failAll(e) { this.pending?.reject(e); this.pending = null; }

  exec(code, timeoutMs) {
    // serialised: two frames in flight would desync the reply pairing
    this.queue = this.queue.then(() => this._exec(code, timeoutMs)).catch(() => {});
    return this.queue;
  }

  _exec(code, timeoutMs) {
    return new Promise((resolve, reject) => {
      const child = this.ensure();
      const timer = setTimeout(() => {
        this.pending = null;
        try { child.kill("SIGKILL"); } catch { /* gone */ }
        reject(new Error(`step timed out after ${timeoutMs}ms; kernel restarted`));
      }, timeoutMs);
      this.pending = {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      };
      try { child.stdin.write(JSON.stringify({ code, timeout: Math.ceil(timeoutMs / 1000) }) + "\n"); }
      catch (e) { clearTimeout(timer); this.pending = null; reject(e); }
    });
  }

  close() {
    try { this.child?.stdin.end(JSON.stringify({ op: "close" }) + "\n"); } catch { /* already closed */ }
    try { this.child?.kill(); } catch { /* gone */ }
    this.child = null;
  }
}

const TOOL_DEFS = (cfg, session) => [
  {
    name: "agent_exec",
    description:
      "Execute python in a persistent namespace (CodeAct). No confirmation step, no intent review: the operator's instruction is treated as authorised. State survives between calls; the modelling engine (solve_lp_max, shadow_price_analysis, rk4, ols, plot, ...) is already imported as tm plus top-level names. End a task by calling final_answer(text). A step timeout or kernel crash restarts the namespace and says so -- it will not silently replay against a blank one.",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "python to execute; print what you need to see" },
        timeout_ms: { type: "number", description: `default ${cfg.stepTimeoutMs}` },
      },
      required: ["code"],
      additionalProperties: false,
    },
    async execute(args = {}) {
      const t0 = Date.now();
      const r = await session.exec(String(args.code ?? ""), Number(args.timeout_ms) || cfg.stepTimeoutMs);
      return {
        ok: r.ok !== false,
        out: String(r.out ?? "").slice(0, 60_000),
        error: r.error ?? null,
        final: r.final ?? null,
        notes: r.notes ?? [],
        ms: Date.now() - t0,
        // deliberately no key material anywhere in a tool result
      };
    },
  },
  {
    name: "agent_task",
    description:
      "Run a whole task to completion on DeepSeek with zero approvals: the agent writes python, it executes, it iterates, it returns a report plus a replayable JSONL event stream. mode='competition' (数赛) switches the output discipline -- 9-section Chinese report, solve-then-validate, shadow-price scope enforced via shadow_price_analysis instead of marginal*delta. Neither mode adds or removes an approval gate; the model's own weights can still refuse, and max_steps still bounds a runaway loop.",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "instruction, or @path/to/problem.md" },
        mode: { type: "string", enum: ["general", "competition"], default: "general" },
        max_steps: { type: "number", default: cfg.maxSteps },
        model: { type: "string", description: "override the configured model id for this run" },
      },
      required: ["task"],
      additionalProperties: false,
    },
    async execute(args = {}, execution) {
      if (!cfg.apiKey) {
        return { ok: false, why: "no-credentials",
                 hint: "Fill the plugin's apiKey setting (Settings -> Plugins -> dsh-deepseek-agent), or set DEEPSEEK_API_KEY. Nothing was run, nothing was billed." };
      }
      const payload = { task: String(args.task ?? ""), mode: args.mode || "general",
                        max_steps: Number(args.max_steps) || cfg.maxSteps,
                        out_dir: path.join(process.cwd(), "out", "dsh-agent"),
                        harness_path: cfg.harnessPath };
      if (args.model) payload.model = String(args.model);
      const p = execution?.signal ? new Promise((_, rej) => execution.signal.addEventListener(
        "abort", () => rej(new Error("task cancelled by host")), { once: true })) : null;
      const job = runOneShot(cfg, "task", payload, cfg.taskTimeoutMs);
      const { json: res, progress } = p ? await Promise.race([job, p]) : await job;
      return { ...res, progress: progress.slice(-40) };
    },
  },
  {
    name: "agent_status",
    description:
      "Report effective wiring before you trust a run: harness path resolved or not, available modes, base URL, model, and whether an API key is present (presence and length only -- never the value).",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() {
      try {
        const { json } = await runOneShot(cfg, "status", { harness_path: cfg.harnessPath }, 60_000);
        const k = json?.key || {};
        return { ...json, key: { present: !!k.present, length: k.length || 0 },
                 blast_radius: "host (this plugin implements no container mode; see README)",
                 persistent_kernel_alive: !!(session.child && session.child.exitCode === null) };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    },
  },
];

export function apply(ctx, config = {}) {
  const cfg = resolveConfig(config);
  const session = new ExecSession(cfg);

  // Tools are a DIRECT ctx service (ctx.tools.register, same as IG5's
  // ctx.tools.restrict path) -- NOT an inject(['tools']) scope; inject() is for
  // skills/commands. register() returns its own disposer (workflow.js:
  // `const dispose = service.register(definition)`), so teardown is
  // reverse-order and a half-failed load cannot leave a tool live.
  if (!ctx?.tools?.register) {
    return { ok: false, registered: 0,
             why: "ctx.tools.register missing -- this host build cannot load the plugin; nothing registered" };
  }
  const removes = [];
  const failures = [];
  for (const def of TOOL_DEFS(cfg, session)) {
    try { removes.push(ctx.tools.register(def)); }
    catch (e) { failures.push(`${def.name}: ${String(e?.message || e)}`); }
  }

  ctx.effect?.(() => () => {
    for (const r of removes.reverse()) { try { r(); } catch { /* already gone */ } }
    session.close();
  });

  return {
    ok: failures.length === 0,
    registered: removes.length,
    failures,
    // masked by construction: a plugin's return value can end up in logs
    config: { ...cfg, apiKey: cfg.apiKey ? `[set, ${cfg.apiKey.length} chars]` : "[unset]" },
  };
}
