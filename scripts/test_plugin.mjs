// DSH plugin contract test with a mock Cordis ctx (shape taken from the IG5
// plugin's own test_host.mjs: ctx.tools.register captures definitions, ctx.effect
// collects disposers). Usage: node scripts/test_plugin.mjs
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const mod = await import(pathToFileURL(path.join(root, "index.js")).href);

const KEY = "sk-test-" + "a".repeat(30);

const tools = new Map();
const effects = [];
const ctx = {
  tools: { register(def) { tools.set(def.name, def); return () => tools.delete(def.name); } },
  effect(fn) { effects.push(fn); },
  on() {},
  get() { return undefined; },
};

let failed = 0;
// ok() awaits on purpose. A sync-only helper turns every async check into an
// unhandled rejection that never touches `failed` -- a broken plugin would still
// print PASS, which is the exact fake-green this repo hunts.
const ok = async (name, fn) => {
  try { await fn(); console.log("  ok   " + name); }
  catch (e) { failed++; console.log("  FAIL " + name + "  <- " + String(e?.message || e).slice(0, 220)); }
};

const ret = mod.apply(ctx, { apiKey: KEY });

await ok("apply() registers three tools via ctx.tools.register", () => {
  assert.equal(ret.ok, true, JSON.stringify(ret.failures));
  assert.equal(ret.registered, 3);
  assert.deepEqual([...tools.keys()].sort(), ["agent_exec", "agent_status", "agent_task"]);
});

await ok("apply()'s return value masks the key (it can land in logs)", () => {
  assert.ok(!JSON.stringify(ret).includes("sk-test-"), "key material in return value");
  assert.match(ret.config.apiKey, /\[set, \d+ chars\]/);
});

await ok("schemas are objects and descriptions do not overclaim", () => {
  for (const [, def] of tools) {
    assert.equal(def.parameters.type, "object", def.name);
    assert.equal(typeof def.execute, "function", def.name);
    assert.ok(def.description.length > 40, def.name);
    assert.ok(!/\bunlimited\b|无限制/.test(def.description), `${def.name} claims unlimited`);
  }
});

// ---- status ---------------------------------------------------------------
const status = await tools.get("agent_status").execute({});
await ok("agent_status resolves the real harness (reuse, not a copy)", () => {
  assert.equal(status.ok, true, JSON.stringify(status));
  assert.ok(status.harness.endsWith(path.join("harness", "lib")), status.harness);
  assert.deepEqual(status.modes, ["competition", "general"]);
});
await ok("agent_status reports presence only, never the key value", () => {
  assert.equal(status.key.present, true);
  assert.equal(status.key.length, KEY.length);
  assert.ok(!JSON.stringify(status).includes("sk-test-"), "key leaked through status");
});
await ok("agent_status is honest: no container mode is advertised", () => {
  assert.match(status.blast_radius, /host/);
  assert.match(status.blast_radius, /no container mode/i);
});

// Real subprocess pipes; split inside a multibyte code point on both streams.
await ok("one-shot output preserves UTF-8 characters split across pipe chunks", async () => {
  const folder = await mkdtemp(path.join(tmpdir(), "dsh-utf8-"));
  try {
    for (const name of ["index.js", "package.json"]) {
      await copyFile(path.join(root, name), path.join(folder, name));
    }
    await writeFile(path.join(folder, "py_bridge.py"), [
      "import json, sys, time",
      "text = chr(0x96ea) + chr(0x1f6f0)",
      "for stream, row in ((sys.stdout, {'ok': True, 'report': text}),",
      "                    (sys.stderr, {'progress': 'done', 'text': text})):",
      "    data = (json.dumps(row, ensure_ascii=False) + '\\n').encode('utf-8')",
      "    cut = data.index(text.encode('utf-8')) + 1",
      "    stream.buffer.write(data[:cut])",
      "    stream.flush()",
      "    time.sleep(0.12)",
      "    stream.buffer.write(data[cut:])",
      "    stream.flush()",
    ].join("\n"));
    const live = await import(pathToFileURL(path.join(folder, "index.js")).href);
    const methods = new Map();
    assert.ok(live.apply({ tools: { register(def) { methods.set(def.name, def); return () => {}; } } },
      { apiKey: "offline-fixture", taskTimeoutMs: 10000 }).ok);
    const answer = await methods.get("agent_task").execute({ task: "local pipe test", mode: "general" });
    assert.equal(answer.report, "雪🛰");
    assert.deepEqual(answer.progress, [{ progress: "done", text: "雪🛰" }]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

// ---- exec: the CodeAct contract ------------------------------------------
await ok("agent_exec runs python and returns stdout", async () => {
  const r = await tools.get("agent_exec").execute({ code: "print(6*7)" });
  assert.equal(r.ok, true, r.error);
  assert.match(r.out, /42/);
});
await ok("namespace survives between calls (persistent kernel)", async () => {
  await tools.get("agent_exec").execute({ code: "shared = 121" });
  const r = await tools.get("agent_exec").execute({ code: "print(shared * 2)" });
  assert.match(r.out, /242/, "state was lost between calls");
});
await ok("kernel exceptions surface instead of hanging", async () => {
  const r = await tools.get("agent_exec").execute({ code: "1/0" });
  assert.match(String(r.error), /ZeroDivisionError/);
});
await ok("final_answer reports as a stop signal, not an error", async () => {
  const r = await tools.get("agent_exec").execute({ code: "final_answer('DONE-9')" });
  assert.equal(r.final, "DONE-9", JSON.stringify(r).slice(0, 200));
});
await ok("the shared modelling engine is live inside the kernel", async () => {
  const r = await tools.get("agent_exec").execute({
    code: "print(solve_lp_max([3,4],[[2,1],[1,3],[1,1]],[100,90,60])['max_objective'])",
  });
  assert.match(r.out, /190\.0/, r.out?.slice(0, 200));
});

// ---- no key: refuse at call time, name the fix, bill nothing --------------
await ok("agent_task without a key does not run and says what to set", async () => {
  // env fallback is a feature, so it must be neutralised here or the "no key"
  // case could pick up a REAL key from the machine and actually bill a request
  const saved = process.env.DEEPSEEK_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  try {
    const cap = new Map();
    const m2 = mod.apply(
      { tools: { register(d) { cap.set(d.name, d); return () => {}; } }, effect() {}, on() {}, get() {} },
      { apiKey: "" });
    assert.equal(m2.ok, true, "a missing key must not break loading");
    const r = await cap.get("agent_task").execute({ task: "do a thing" });
    assert.equal(r.ok, false);
    assert.equal(r.why, "no-credentials");
    assert.match(r.hint, /Settings -> Plugins/);
  } finally {
    if (saved !== undefined) process.env.DEEPSEEK_API_KEY = saved;
  }
});

// ---- teardown -------------------------------------------------------------
await ok("disposers unregister every tool", () => {
  for (const f of effects) { const d = f(); if (typeof d === "function") d(); }
  assert.equal(tools.size, 0, [...tools.keys()].join(","));
});

// ---- the bridge as a real subprocess (what node actually spawns) ----------
function bridge(args, input, extraEnv = {}) {
  return new Promise((resolve) => {
    // python explicitly: process.execPath here is node.exe, and spawning the
    // .py file with node would fail in a way that has nothing to do with us
    const c = spawn("python", [path.join(root, "py_bridge.py"), ...args], {
      cwd: root, env: { ...process.env, PYTHONUTF8: "1", ...extraEnv },
    });
    let out = "";
    c.stdout.on("data", (d) => { out += d; });
    c.on("error", () => resolve({ spawnFailed: true }));
    c.on("close", () => {
      const last = out.trim().split("\n").filter(Boolean).pop();
      try { resolve(JSON.parse(last)); } catch { resolve({ unparsed: out.slice(0, 300) }); }
    });
    if (input) c.stdin.end(input);
  });
}

await ok("py_bridge status finds the harness without being told", async () => {
  const st = await bridge(["status", JSON.stringify({ harness_path: "" })]);
  assert.equal(st.ok, true, JSON.stringify(st));
});

await ok("py_bridge exec is line-framed and stateful across frames", async () => {
  const r = await bridge(["exec"],
    JSON.stringify({ code: "x = 7" }) + "\n"
    + JSON.stringify({ code: "print(x * 6)" }) + "\n"
    + JSON.stringify({ op: "close" }) + "\n");
  assert.match(String(r.out || ""), /42/, JSON.stringify(r));
});

// A missing key means do_task bails at no-credentials BEFORE the mode check, so
// this case must carry a key or it silently proves nothing.
await ok("py_bridge rejects an unknown mode by name instead of downgrading", async () => {
  const r = await bridge(["task", JSON.stringify({ task: "t", mode: "nope" })], null,
                         { DEEPSEEK_API_KEY: KEY });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.why, "unknown-mode", JSON.stringify(r));
  assert.ok((r.available || []).includes("competition"));
});

console.log(failed ? `\nFAIL: ${failed} check(s)` : "\nPASS: all checks");
process.exit(failed ? 1 : 0);
