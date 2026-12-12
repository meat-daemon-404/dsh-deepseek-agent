"""Offline source check. Do not import the plugin, bridge or integration tests."""
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]


def main():
    for name in ("index.js", "scripts/test_plugin.mjs", "scripts/test_staged.mjs"):
        subprocess.run(["node", "--check", name], cwd=ROOT, check=True)

    for name in ("py_bridge.py", "scripts/test_bridge.py"):
        # compile() checks syntax without running the source or writing .pyc files.
        compile((ROOT / name).read_bytes(), name, "exec", dont_inherit=True)

    if not (ROOT / "cordis.patch.yml").read_bytes().strip():
        raise SystemExit("cordis.patch.yml is empty")
    print("Source syntax and Cordis bundle file checked. Integration tests not run.")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as exc:
        sys.exit(exc.returncode)
    except (OSError, SyntaxError) as exc:
        sys.exit(str(exc))
