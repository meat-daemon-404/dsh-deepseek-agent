// Load index.js and drive its three tools exactly the way a Cordis host would:
// ctx.tools.register captures the definitions, ctx.effect collects disposers,
// then we invoke the handlers for real -- including spawning the persistent
// python kernel through the genuine node->python channel.
//
// Purpose: prove the plugin works from an arbitrary install location with a
// configured ABSOLUTE harnessPath that contains non-ASCII characters (this
// workspace's own layout already has them; set DAGENT_STAGED to point it at a
// copy staged under the host's plugins dir instead). PowerShell is deliberately
// not used to pass that path as argv -- its OEM codepage can mangle CJK, which
// would test the shell, not the plugin. Node hands argv/env to CreateProcess as
// UTF-16, which is what the host process does.
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");

const STAGED = process.env.DAGENT_STAGED || root;
const HARNESS = process.env.DAGENT_HARNESS
  || path.resolve(root, "..", "harness", "lib");

const mod = await import(pathToFileURL(path.join(STAGED, "index.js")).href);
const cap = new Map();
const disposers = [];
const ctx = {
  tools: { register(d) { cap.set(d.name, d); return () => {}; } },
  // MUST invoke the effect callback and keep its disposer: apply() uses it to
  // close the persistent kernel, and a mock that skips it leaves a live child
  // holding node's event loop -- that fake "hang" cost one debug round here.
  effect(fn) { const d = fn(); if (typeof d === "function") disposers.push(d); },
  on() {},
  get() {},
};

let failed = 0;
const step = async (name, fn) => {
  try { await fn(); console.log("  ok   " + name); }
  catch (e) { failed++; console.log("  FAIL " + name + "  <- " + String(e?.message || e).slice(0, 240)); }
};

await step(`plugin loads from ${STAGED}`, async () => {
  const ret = mod.apply(ctx, { apiKey: "sk-staged-" + "q".repeat(24),
                               harnessPath: HARNESS });
  assert.equal(ret.ok, true, JSON.stringify(ret.failures));
  assert.equal(ret.registered, 3);
});

const st = await cap.get("agent_status").execute({});
await step("configured non-ASCII harnessPath resolves via env, not argv luck", async () => {
  assert.equal(st.ok, true, JSON.stringify(st));
  assert.equal(st.harness, HARNESS, `python resolved ${st.harness}`);
  assert.deepEqual(st.modes, ["competition", "general"]);
});

await step("persistent kernel + shared engine live from this location", async () => {
  const r = await cap.get("agent_exec").execute({
    code: "print(solve_lp_max([3,4],[[2,1],[1,3],[1,1]],[100,90,60])['max_objective'])" });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
  assert.match(r.out, /190\.0/, r.out);
});

for (const d of disposers) d();          // close the kernel child explicitly
console.log(failed ? `\nFAIL: ${failed} step(s)` : "\nPASS: staged-path contract");
process.exit(failed ? 1 : 0);
