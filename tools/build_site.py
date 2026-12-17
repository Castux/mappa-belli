#!/usr/bin/env python3
"""Build the static web app into ./site (serve it with any static web server).

    python tools/build_site.py                  # Pyodide is loaded from a CDN
    python tools/build_site.py --vendor-pyodide # also copy Pyodide into site/pyodide
                                                # (fully self-contained / offline)
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

PYODIDE = "https://cdn.jsdelivr.net/pyodide/v0.28.3/full/"
PACKAGES = ("numpy", "scipy", "shapely")
CORE = ("pyodide.js", "pyodide.asm.js", "pyodide.asm.wasm", "python_stdlib.zip", "pyodide-lock.json")
EXCLUDE = {"__main__.py"}


def build_zip(out: Path) -> None:
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for f in sorted((ROOT / "dipmap").glob("*.py")):
            if f.name not in EXCLUDE:
                z.write(f, f"dipmap/{f.name}")


def fetch(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    print("  ", url.rsplit("/", 1)[-1])
    with urllib.request.urlopen(url) as r:
        dest.write_bytes(r.read())


def vendor_pyodide(out: Path) -> None:
    """Download the Pyodide core and the wheels this app needs (with dependencies)."""
    print("Vendoring Pyodide…")
    for name in CORE:
        fetch(PYODIDE + name, out / name)
    lock = json.loads((out / "pyodide-lock.json").read_text())["packages"]
    need: set[str] = set()
    stack = list(PACKAGES)
    while stack:
        n = stack.pop()
        if n in need:
            continue
        need.add(n)
        stack.extend(lock[n].get("depends", []))
    for n in sorted(need):
        fetch(PYODIDE + lock[n]["file_name"], out / lock[n]["file_name"])
    # Keep only the packages we ship, so the lock never points at missing files.
    pruned = {n: lock[n] for n in need}
    full = json.loads((out / "pyodide-lock.json").read_text())
    full["packages"] = pruned
    (out / "pyodide-lock.json").write_text(json.dumps(full))


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=str(ROOT / "site"))
    ap.add_argument("--vendor-pyodide", action="store_true", help="bundle Pyodide into the site (~40 MB)")
    args = ap.parse_args()
    out = Path(args.out)
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)

    from dipmap.webapi import defaults_payload

    shutil.copy(ROOT / "webapp" / "index.html", out / "index.html")
    worker = (ROOT / "webapp" / "worker.js").read_text()
    if args.vendor_pyodide:
        assert "LOCAL_PYODIDE = false" in worker
        worker = worker.replace("LOCAL_PYODIDE = false", "LOCAL_PYODIDE = true")
    (out / "worker.js").write_text(worker)
    build_zip(out / "dipmap.zip")
    d = defaults_payload()
    (out / "defaults.json").write_text(json.dumps(d))
    if args.vendor_pyodide:
        vendor_pyodide(out / "pyodide")
    print(f"Built {out}  ({'self-contained' if args.vendor_pyodide else 'Pyodide from CDN'})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
