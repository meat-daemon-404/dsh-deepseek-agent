# dsh-deepseek-agent

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![JavaScript / Python](https://img.shields.io/badge/Stack-Node.js_%2B_Python_Bridge-F7DF1E?logo=javascript&logoColor=black)](https://github.com/meat-daemon-404/dsh-deepseek-agent)
[![Tests](https://img.shields.io/badge/Verification-25%2F25_Checks_Passing-2ea44f)](https://github.com/meat-daemon-404/dsh-deepseek-agent/tree/main/scripts)

> **Zero-Approval Stateful CodeAct Execution Plugin for DeepSeek Harness (DSH)** — Bridges DSH's Cordis plugin runtime (`index.js`) directly to the `harness-agent` persistent Python kernel (`py_bridge.py`) with CJK-safe UTF-16 path encoding (`DAGENT_LIB`).

## Overview & Registered Tools

`dsh-deepseek-agent` registers three direct execution tools inside DeepSeek Harness (DSH), enabling autonomous multi-step Python scientific computing, file manipulation, and session state inspection without per-command popup fatigue:

| Tool Name | Handler | Description |
| :--- | :--- | :--- |
| `agent_exec` | `py_bridge.py exec` | Execute stateful Python code in the persistent kernel and return stdout, stderr, generated artifacts, and structured `last_error` diagnostics |
| `agent_task` | `py_bridge.py task` | Dispatch a multi-step autonomous CodeAct task (`general` or `competition` mode) with append-only `events.jsonl` logging |
| `agent_status` | `py_bridge.py status` | Inspect active kernel state, workspace artifact manifest, and cumulative token/cost ledger (`usage.json`) |

## Engineering Highlights

- **CJK / Non-ASCII Path Hardening (`DAGENT_LIB`)**: Passes the resolved `../harness/lib` path from Node.js to Python via UTF-16LE hex environment variable encoding so Windows workspaces containing Chinese characters or spaces never fail import resolution.
- **Zero-Config DSH Patch (`cordis.patch.yml`)**: Drops cleanly into any DSH workspace configuration to activate the three tools immediately.

## Quick Start & Verification

```bash
git clone https://github.com/meat-daemon-404/dsh-deepseek-agent.git
cd dsh-deepseek-agent

# 1. Run Node plugin contract & tool schema tests (16 checks)
node scripts/test_plugin.mjs

# 2. Run Python kernel bridge tests (6 checks)
python scripts/test_bridge.py

# 3. Run CJK / non-ASCII staged directory tests (3 checks)
node scripts/test_staged.mjs
```

## Repository Structure

```text
dsh-deepseek-agent/
├── index.js                 # DSH Cordis plugin registering agent_exec, agent_task, agent_status
├── py_bridge.py             # Stateless/stateful JSON bridge to harness-agent Python kernel
├── cordis.patch.yml         # Ready-to-merge DSH configuration snippet
├── package.json             # Package manifest & test scripts
└── scripts/
    ├── test_plugin.mjs      # 16 plugin lifecycle & tool invocation checks
    ├── test_bridge.py       # 6 Python bridge & kernel state checks
    └── test_staged.mjs      # 3 CJK path & staged execution checks
```

## License

Released under the [MIT License](LICENSE).
