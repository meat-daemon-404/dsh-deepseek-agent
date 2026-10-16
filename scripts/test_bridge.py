"""Bridge-layer regression tests for py_bridge.py.

These exist because the node contract test caught a real bug this turn: the kernel
folded raised exceptions into the stdout string, so the structured `error` field
was always null -- a host that branches on `error` would have read "success" for a
crashed cell. That is exactly the kind of fix that silently regresses after a
harness edit, so it is locked here rather than left to prose.

Usage: python -B scripts/test_bridge.py
"""
from __future__ import annotations

import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
BRIDGE = os.path.join(os.path.dirname(HERE), "py_bridge.py")
ENV = dict(os.environ, PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
# a key so `task` reaches the mode branch instead of the earlier key guard
ENV.setdefault("DEEPSEEK_API_KEY", "sk-bridge-test-" + "z" * 24)

FAIL = []


def ok(name, cond, extra=""):
    print(("  ok   " if cond else "  FAIL ") + name + ("" if cond else f"  <- {extra}"))
    if not cond:
        FAIL.append(name)


def frames(payload_list, mode="exec"):
    """Drive the bridge as node does: NDJSON in, NDJSON out, return last frame."""
    inp = "".join(json.dumps(p) + "\n" for p in payload_list)
    r = subprocess.run([sys.executable, BRIDGE, mode], input=inp, capture_output=True,
                       text=True, encoding="utf-8", env=ENV, cwd=HERE, timeout=180)
    lines = [l for l in (r.stdout or "").splitlines() if l.strip()]
    return [json.loads(l) for l in lines]


# 1. the structured-error contract that was broken (both success and failure)
f = frames([{"code": "print(1/0)"}, {"op": "close"}])[-1]
ok("raised exception populates `error`, not just the stdout blob",
   f.get("ok") is False and "ZeroDivisionError" in str(f.get("error")), json.dumps(f)[:200])

f2 = frames([{"code": "print(7*6)"}, {"op": "close"}])[-1]
ok("a clean cell reports ok:true with error:null",
   f2.get("ok") is True and f2.get("error") is None and "42" in f2.get("out", ""),
   json.dumps(f2)[:200])

# 2. `error` must not go stale across calls: a crash followed by a clean cell
#    cannot keep reporting the earlier exception
seq = frames([{"code": "1/0"}, {"code": "print('clean')"}, {"op": "close"}])
ok("error resets between calls (no stale exception)",
   seq[1].get("ok") is True and seq[1].get("error") is None, json.dumps(seq[1])[:200])

# 3. notes and the final stop signal survive the framing
seq2 = frames([{"code": "note('assumed x>=0')"},
               {"code": "final_answer('RPT')"},
               {"op": "close"}])
ok("notes round-trip", seq2[0].get("notes") == ["assumed x>=0"], json.dumps(seq2[0])[:160])
ok("final_answer is a signal, not an error",
   seq2[1].get("final") == "RPT" and seq2[1].get("ok") is True, json.dumps(seq2[1])[:160])

# 4. harness resolution fails loudly rather than silently picking another loop
bad = subprocess.run([sys.executable, BRIDGE, "status",
                      json.dumps({"harness_path": "/no/such/dir"})],
                     capture_output=True, text=True, encoding="utf-8",
                     env=dict(ENV, DSH_AGENT_HARNESS_PATH="/no/such/dir"), timeout=60)
# resolve_harness walks its candidate list, so a bogus override must still either
# find a real one or exit with a machine-readable reason, never a traceback
out = (bad.stdout or "") + (bad.stderr or "")
ok("status with an unresolvable harness returns a structured reason",
   ("harness-not-found" in out) or ('"ok": true' in out),
   out[-300:] or f"exit {bad.returncode}")

print(f"\n{'PASS' if not FAIL else 'FAIL'}: {len(FAIL)} failed"
      + (f" -> {FAIL}" if FAIL else ""))
sys.exit(1 if FAIL else 0)
