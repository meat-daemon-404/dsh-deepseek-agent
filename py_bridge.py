"""Bridge between the DSH plugin (node) and the verified harness loop (python).

Two modes, deliberately separate processes:

  exec   -- one long-lived python process with a persistent namespace, driven by
            NDJSON on stdin. State survives between tool calls, which is the
            whole point of a CodeAct loop.
  task   -- one-shot: run the zero-approval agent loop to completion, print a
            single JSON result. Its inner kernel is private to that run.

Why a subprocess at all instead of reimplementing the loop in JS: harness/lib
carries 18+14 passing assertions (dual-solver agreement, event replay, failover).
A second implementation would drift one quiet fix at a time -- the exact failure
this repo keeps catching. Reuse, bridged.

No key is ever read here from a credential store: the plugin passes
DEEPSEEK_API_KEY through the child's environment and nothing else. This file
never prints it, and status reports presence/length only.
"""
from __future__ import annotations

import json
import os
import sys
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))


def resolve_harness(explicit=""):
    """Find the directory holding agent.py. Loudly.

    A silently-chosen fallback would run a different, less-tested loop than the
    operator configured: invisible in the output, visible in the results.
    DAGENT_LIB is what index.js sets -- an absolute path through the environment,
    so a harness living at a non-ASCII workspace path never has to survive
    relative-path luck or argv codepage games.
    """
    cands = []
    for raw in (explicit, os.environ.get("DAGENT_LIB"),
                os.environ.get("DSH_AGENT_HARNESS_PATH")):
        raw = (raw or "").strip()
        if raw:
            cands.append(os.path.abspath(os.path.expanduser(raw)))
            cands.append(os.path.abspath(os.path.join(HERE, raw)))
    cands += [
        os.path.abspath(os.path.join(HERE, os.pardir, "harness", "lib")),
        os.path.abspath(os.path.join(HERE, "lib")),
    ]
    for c in cands:
        if os.path.isfile(os.path.join(c, "agent.py")):
            return c
    raise SystemExit(json.dumps({"ok": False, "why": "harness-not-found",
                                 "tried": cands}))


def _boot(explicit=""):
    h = resolve_harness(explicit)
    if h not in sys.path:
        sys.path.insert(0, h)
    return h


def do_exec():
    """NDJSON loop: {"code": str} -> {"stdout","error","notes"} per line."""
    _boot()
    from kernel import Kernel
    from tools import BOOTSTRAP
    k = Kernel(workspace=os.getcwd(), bootstrap=BOOTSTRAP)
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            job = json.loads(raw)
        except json.JSONDecodeError as e:
            sys.stdout.write(json.dumps({"ok": False, "error": f"bad frame: {e}"}) + "\n")
            sys.stdout.flush()
            continue
        if job.get("op") == "close":
            k.close()
            break
        try:
            out = k.run(str(job.get("code", "")), timeout=int(job.get("timeout", 180)))
            # last_error is structured by the kernel on BOTH paths (framed pipe,
            # and exit-code-derived one-shot fallback), so the host can branch on
            # it instead of pattern-matching prose out of stdout.
            sys.stdout.write(json.dumps({
                "ok": k.last_error is None, "out": out, "final": k.last_final,
                "error": k.last_error,
                "notes": list(k.last_notes or [])}) + "\n")
        except BaseException:
            # a dead kernel must report itself, not hang the host waiting for a
            # line that will never come
            sys.stdout.write(json.dumps({"ok": False,
                                         "error": traceback.format_exc(limit=6)}) + "\n")
        sys.stdout.flush()
    k.close()


def do_task(payload):
    _boot()
    from agent import Agent, MODES
    from providers import Route, Router, load_routes
    from tools import BOOTSTRAP
    from kernel import Kernel

    key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    routes = []
    if key:
        routes.append(Route(name="deepseek",
                            base_url=os.environ.get("DEEPSEEK_BASE_URL") or "https://api.deepseek.com",
                            api_key=key,
                            model=payload.get("model") or os.environ.get("DEEPSEEK_MODEL") or "deepseek-chat",
                            kind="openai", weight=0, note="plugin config"))
    routes += load_routes()
    if not routes:
        print(json.dumps({"ok": False, "why": "no-credentials",
                          "hint": "fill the plugin's apiKey config (Settings -> Plugins)"},
                         ensure_ascii=False))
        return 0

    mode = payload.get("mode") or "general"
    if mode not in MODES:
        print(json.dumps({"ok": False, "why": "unknown-mode", "available": sorted(MODES)}))
        return 0

    out_dir = payload.get("out_dir") or os.path.join(os.getcwd(), "out", "dsh-agent")
    os.makedirs(out_dir, exist_ok=True)
    import time
    ev_path = os.path.join(out_dir, f"run-{int(time.time())}.jsonl")
    router = Router(routes, ledger_path=os.path.join(out_dir, "usage.json"))
    agent = Agent(router, workspace=os.getcwd(),
                  max_steps=int(payload.get("max_steps") or 40),
                  out=ev_path, mode=mode)
    # the loop wants its own kernel; keep it off the shared one
    agent.kernel = Kernel(workspace=os.getcwd(), bootstrap=BOOTSTRAP)

    def on_event(kind, step, text):
        # progress lines the host streams into the session; one JSON per event so
        # node can parse them without a second protocol
        sys.stderr.write(json.dumps({"progress": kind, "step": step,
                                     "text": str(text)[:400]}, ensure_ascii=False) + "\n")
        sys.stderr.flush()

    agent.on_event = on_event
    try:
        report = agent.run(payload.get("task", ""))
        res = {"ok": True, "report": report, "events": agent.events.path,
               "summary": agent.events.summary(), "usage": router.summary()}
    except BaseException:
        res = {"ok": False, "error": traceback.format_exc(limit=8)}
    print(json.dumps(res, ensure_ascii=False, default=str))
    return 0


def do_status(payload):
    try:
        h = resolve_harness(payload.get("harness_path", ""))
    except SystemExit:
        h = None
    from agent import MODES                      # only reachable if harness resolved
    key = os.environ.get("DEEPSEEK_API_KEY", "").strip()
    return {"ok": bool(h), "harness": h, "modes": sorted(MODES),
            "base_url": os.environ.get("DEEPSEEK_BASE_URL") or "https://api.deepseek.com",
            "model": os.environ.get("DEEPSEEK_MODEL") or "deepseek-chat",
            "key": {"present": bool(key), "length": len(key),
                    "prefix": key[:3] if key else ""}}


if __name__ == "__main__":
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    payload = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
    if mode == "exec":
        do_exec()
    elif mode == "task":
        sys.exit(do_task(payload))
    elif mode == "status":
        _boot(payload.get("harness_path", ""))
        print(json.dumps(do_status(payload), ensure_ascii=False))
    else:
        print(json.dumps({"ok": False, "why": f"unknown mode {mode!r}",
                          "expected": ["exec", "task", "status"]}))
        sys.exit(2)
