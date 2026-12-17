// Web Worker: loads Pyodide (CPython in WebAssembly) with numpy, scipy and
// shapely, unpacks the dipmap package, and generates maps off the UI thread.
"use strict";

const CDN = "https://cdn.jsdelivr.net/pyodide/v0.28.3/full/";
let py = null;

function post(type, extra) { self.postMessage({ type, ...extra }); }

// Set to true by tools/build_site.py --vendor-pyodide (Pyodide bundled in ./pyodide).
const LOCAL_PYODIDE = false;

async function boot() {
  const base = LOCAL_PYODIDE ? new URL("pyodide/", self.location.href).href : CDN;
  post("status", { msg: "Loading Python runtime" + (base === CDN ? " from CDN" : "") + "…" });
  importScripts(base + "pyodide.js");
  py = await loadPyodide({ indexURL: base });
  post("status", { msg: "Loading numpy, scipy, shapely…" });
  await py.loadPackage(["numpy", "scipy", "shapely"]);
  post("status", { msg: "Loading generator…" });
  const zip = await (await fetch("dipmap.zip")).arrayBuffer();
  py.unpackArchive(zip, "zip", { extractDir: "/dipmap_pkg" });
  py.runPython(`
import sys
sys.path.insert(0, "/dipmap_pkg")
from dipmap import webapi
`);
  post("ready", {});
}

const ready = boot().catch(e => { post("fatal", { error: String(e && e.message || e) }); throw e; });

self.onmessage = async (ev) => {
  const { id, params } = ev.data;
  try { await ready; } catch (e) { return; }
  try {
    py.globals.set("_req", JSON.stringify(params));
    const out = py.runPython("webapi.handle(_req)");
    post("result", { id, json: out });
  } catch (e) {
    post("result", { id, json: JSON.stringify({ ok: false, error: "worker error: " + e.message }) });
  }
};
