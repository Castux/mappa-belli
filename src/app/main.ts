/// Web app UI: controls, tabs, auto-update, downloads, hash sharing, settings save/load.
import { BadRequest, GenerateResult, defaultsPayload, parseSettings, serializeSettings } from "../api";

type Kind = "range" | "seed" | "text" | "check" | "style";
interface Opt { step?: number; hint?: string; auto?: number }
type Item = [string, string, Kind, Opt?];
interface Group { title: string; open: boolean; custom?: boolean; items: Item[]; box?: HTMLElement }
interface Row { input: HTMLInputElement | HTMLSelectElement; out: HTMLElement | null; kind: Kind; opt: Opt }
type State = Record<string, any>;

const GROUPS: Group[] = [
  { title: "Identity", open: true, items: [
    ["seed", "Seed", "seed"],
    ["title", "Title", "text"],
    ["subtitle", "Subtitle", "text"],
  ]},
  { title: "World", open: true, items: [
    ["world_style", "World style", "style"],
    ["compactness", "Province roundness", "range", { step: 0.1, hint: "0 = ragged, higher = rounder provinces" }],
    ["corner_round", "Corner rounding", "range", { step: 0.01, hint: "0 = sharp corners, 0.5 = fully smoothed outlines" }],
  ]},
  { title: "Board", open: true, items: [
    ["land_provinces", "Land provinces", "range", { step: 1 }],
    ["sea_zones", "Sea zones", "range", { step: 1 }],
    ["coastal_target", "Coastal provinces", "range", { step: 1, auto: -1, hint: "auto keeps the standard board's coastal/inland ratio" }],
    ["num_powers", "Powers", "range", { step: 1 }],
    ["home_scs", "Home centres per power", "text", { hint: "comma list, padded with the last value if short" }],
    ["neutral_scs", "Neutral supply centres", "range", { step: 1 }],
    ["num_rivers", "Rivers (decorative)", "range", { step: 1 }],
    ["spacing", "Terrain detail (spacing)", "range", { step: 1, hint: "smaller = finer coastlines, slower" }],
  ]},
  { title: "Land shape (custom style only)", open: false, custom: true, items: [
    ["shape_round", "Blob roundness", "range", { step: 0.01 }],
    ["shape_inflate", "Land amount", "range", { step: 0.01 }],
    ["falloff_power", "Edge boxiness", "range", { step: 0.05 }],
    ["sea_level", "Sea level", "range", { step: 0.01 }],
    ["noise_scale", "Noise frequency", "range", { step: 0.1 }],
    ["noise_octaves", "Noise octaves", "range", { step: 1 }],
    ["noise_contrast", "Noise contrast", "range", { step: 0.05, hint: "higher = more scattered islands" }],
    ["domain_warp", "Coast warp", "range", { step: 0.01 }],
    ["inland_seas", "Inland seas", "range", { step: 1 }],
    ["rifts", "Sea rifts", "range", { step: 1 }],
    ["rift_width", "Rift width", "range", { step: 0.005 }],
    ["rift_depth", "Rift depth", "range", { step: 0.05 }],
    ["rift_wobble", "Rift wobble", "range", { step: 0.01 }],
    ["rift_breaks", "Rift patchiness", "range", { step: 0.01, hint: "0 = clean cut, high = gulfs and isthmuses" }],
  ]},
  { title: "Decoration", open: false, items: [
    ["grain", "Paper grain", "check"],
    ["show_graticule", "Graticule", "check"],
    ["show_rhumb_lines", "Rhumb lines", "check"],
    ["show_compass", "Compass", "check"],
    ["show_sea_monster", "Sea monster", "check"],
  ]},
];
const CUSTOM_GROUP = GROUPS.find(g => g.custom)!;
const CUSTOM_KEYS = CUSTOM_GROUP.items.map(i => i[0]);

const API = defaultsPayload();
let state: State = {};
let last: GenerateResult | null = null;
let notice = "";   // warnings from the last settings load, shown after the next result
let view: "physical" | "political" = "physical";
let reqId = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
const els: Record<string, Row> = {};

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const fmt = (v: number, step: number) => step >= 1 ? String(Math.round(v)) : Number(v).toFixed(step < 0.01 ? 3 : 2);

function el(tag: string, attrs: Record<string, string | number> = {}, ...kids: (Node | string)[]): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") e.className = String(v); else if (k === "text") e.textContent = String(v); else e.setAttribute(k, String(v));
  }
  kids.forEach(k => e.append(k));
  return e;
}

function defaultState(): State {
  const s = structuredClone(API.defaults) as State;
  s.coastal_target = -1;
  return s;
}

function build() {
  const root = $("controls");
  for (const g of GROUPS) {
    const d = el("details") as HTMLDetailsElement;
    if (g.open) d.open = true;
    d.append(el("summary", { text: g.title }));
    const box = el("div", { class: "group" });
    if (g.custom) {
      box.append(el("div", { class: "hint", text: "These apply only when World style is “custom”. Picking custom copies the current map's values here." }));
    }
    for (const [key, label, kind, opt = {}] of g.items) box.append(makeRow(key, label, kind, opt));
    d.append(box); root.append(d); g.box = box;
  }
}

function makeRow(key: string, label: string, kind: Kind, opt: Opt): HTMLElement {
  const row = el("div", { class: "row" + (kind === "check" ? " check" : "") });
  const lim = API.limits[key];
  let input: HTMLInputElement | HTMLSelectElement;
  let out: HTMLElement | null = null;
  if (kind === "range") {
    out = el("b");
    row.append(el("label", {}, el("span", { text: label }), out));
    const inp = el("input", { type: "range", min: lim[0], max: lim[1], step: opt.step! }) as HTMLInputElement;
    inp.addEventListener("input", () => setVal(key, +inp.value, true));
    input = inp;
  } else if (kind === "seed") {
    row.append(el("label", {}, el("span", { text: label })));
    const inp = el("input", { type: "number", min: 0, max: lim[1], step: 1 }) as HTMLInputElement;
    inp.addEventListener("change", () => setVal(key, Math.max(0, Math.floor(+inp.value || 0)), true));
    input = inp;
  } else if (kind === "text") {
    row.append(el("label", {}, el("span", { text: label })));
    const inp = el("input", { type: "text", maxlength: key === "title" ? 60 : 80 }) as HTMLInputElement;
    inp.addEventListener("input", () => setVal(key, inp.value, true));
    input = inp;
  } else if (kind === "style") {
    row.append(el("label", {}, el("span", { text: label })));
    const sel = el("select") as HTMLSelectElement;
    sel.append(el("option", { value: "random", text: "random (from seed)" }));
    for (const s of Object.keys(API.styles)) sel.append(el("option", { value: s, text: s }));
    sel.append(el("option", { value: "custom", text: "custom (manual shape)" }));
    sel.addEventListener("change", () => onStyleChange(sel.value));
    input = sel;
  } else {
    const inp = el("input", { type: "checkbox", id: "c-" + key }) as HTMLInputElement;
    row.append(inp, el("label", { for: "c-" + key, text: label }));
    inp.addEventListener("change", () => setVal(key, inp.checked, true));
    input = inp;
  }
  if (kind !== "check") row.append(input);
  const hint = el("div", { class: "hint" });
  if (kind === "style") hint.id = "styleHint";
  else if (opt.hint) hint.textContent = opt.hint;
  if (kind === "style" || opt.hint) row.append(hint);
  els[key] = { input, out, kind, opt };
  return row;
}

function paint(key: string) {
  const e = els[key], v = state[key];
  if (!e) return;
  const inp = e.input as HTMLInputElement;
  if (e.kind === "check") inp.checked = !!v;
  else if (e.kind === "range") {
    inp.value = v;
    e.out!.textContent = (e.opt.auto !== undefined && v === e.opt.auto) ? "auto" : fmt(v, e.opt.step!);
  } else if (key === "home_scs") inp.value = Array.isArray(v) ? v.join(",") : v;
  else inp.value = v;
}
function paintAll() {
  (els.coastal_target.input as HTMLInputElement).max = String(state.land_provinces);
  Object.keys(els).forEach(paint);
  updateStyleUI();
}

function setVal(key: string, v: any, schedule: boolean) {
  state[key] = key === "home_scs" ? parseHome(v) : v;
  if (key !== "home_scs") paint(key);
  if (key === "land_provinces") {
    (els.coastal_target.input as HTMLInputElement).max = String(v);
    if (state.coastal_target > v) { state.coastal_target = v; paint("coastal_target"); }
  }
  syncHash();
  if (schedule) queue();
}
function parseHome(v: unknown): number[] {
  if (Array.isArray(v)) return v;
  return String(v).split(",").map(s => parseInt(s, 10)).filter(n => Number.isFinite(n));
}

function onStyleChange(style: string) {
  if (style === "custom" && last && state.world_style !== "custom") {
    const p = last.json.parameters ?? {};       // copy the resolved shape of the map on screen
    for (const k of CUSTOM_KEYS) if (p[k] !== undefined) { state[k] = p[k]; paint(k); }
    (CUSTOM_GROUP.box!.parentElement as HTMLDetailsElement).open = true;
  }
  state.world_style = style;
  updateStyleUI();
  syncHash(); queue();
}
function updateStyleUI() {
  const custom = state.world_style === "custom";
  CUSTOM_GROUP.box!.classList.toggle("disabled", !custom);
  (els.world_style.input as HTMLSelectElement).value = state.world_style;
  const h = $("styleHint");
  if (custom) h.textContent = "Manual shape: use the “Land shape” section.";
  else if (state.world_style === "random") h.textContent = last ? "Seed picked: " + last.worldStyle + " — " + API.styles[last.worldStyle] : "Style is drawn from the seed.";
  else h.textContent = API.styles[state.world_style];
}

// ---- URL hash (shareable settings) ------------------------------------------
function syncHash() {
  const p = new URLSearchParams();
  for (const k of Object.keys(API.defaults)) {
    if (JSON.stringify(state[k]) !== JSON.stringify(API.defaults[k]) && !(k === "coastal_target" && state[k] === -1)) {
      p.set(k, Array.isArray(state[k]) ? state[k].join(",") : String(state[k]));
    }
  }
  history.replaceState(null, "", p.toString() ? "#" + p : location.pathname + location.search);
}
function loadHash() {
  const p = new URLSearchParams(location.hash.slice(1));
  p.forEach((v, k) => {
    if (!(k in API.defaults)) return;
    const d = API.defaults[k];
    if (typeof d === "boolean") state[k] = v === "true";
    else if (typeof d === "number") { const n = Number(v); if (Number.isFinite(n)) state[k] = n; }
    else if (Array.isArray(d)) state[k] = parseHome(v);
    else state[k] = v;
  });
}

// ---- Generation (Web Worker running the TypeScript generator) ----------------
const worker = new Worker("worker.js");
let engineReady = false, engineBusy = false;
let pending: { id: number; params: State } | null = null;

worker.onmessage = (ev: MessageEvent) => {
  const m = ev.data;
  if (m.type === "ready") { engineReady = true; flush(); }
  else if (m.type === "result") onResult(m);
};
worker.onerror = (e) => { setStatus("Worker error: " + e.message, true); $("stage").classList.remove("busy"); };

function queue() {
  if (!($("auto") as HTMLInputElement).checked) { setStatus("Settings changed — press Generate.", false); return; }
  clearTimeout(timer); timer = setTimeout(generate, 600);
}
function setStatus(msg: string, err: boolean) { const s = $("status"); s.textContent = msg; s.className = err ? "err" : ""; }

function generate() {
  clearTimeout(timer);
  const body = { ...state };
  if (!body.home_scs || !body.home_scs.length) delete body.home_scs;
  pending = { id: ++reqId, params: body };   // only the latest request matters
  $("stage").classList.add("busy");
  flush();
}
function flush() {
  if (!engineReady || engineBusy || !pending) return;
  engineBusy = true;
  setStatus("Generating…", false);
  worker.postMessage(pending); pending = null;
}
function onResult(m: { id: number; ok: boolean; data?: GenerateResult; error?: string }) {
  engineBusy = false;
  if (m.id === reqId) {                        // otherwise a newer request superseded this one
    if (!m.ok) setStatus(m.error || "Generation failed", true);
    else {
      const data = last = m.data!;
      showMap();
      const sp = data.stats.spaces;
      setStatus(`${data.worldStyle} · ${sp.land} land (${sp.coastal} coastal / ${sp.inland} inland) · ${sp.sea} sea · ` +
                `${data.stats.supply_centers.total} supply centres · ${data.seconds}s` + notice, notice.includes("warnings"));
      notice = "";
      updateStyleUI();
      ["dl-svg", "dl-png", "dl-json"].forEach(i => ($(i) as HTMLButtonElement).disabled = false);
    }
    $("stage").classList.remove("busy");
  }
  flush();
}

let blobUrl: string | null = null;
function svgBlob(which: "physical" | "political") { return new Blob([last!.svg[which]], { type: "image/svg+xml" }); }
function showMap() {
  if (!last) return;
  if (blobUrl) URL.revokeObjectURL(blobUrl);
  blobUrl = URL.createObjectURL(svgBlob(view));
  const img = $("map") as HTMLImageElement; img.src = blobUrl; img.hidden = false;
}

// ---- Downloads ----------------------------------------------------------------
function save(blob: Blob, name: string) {
  const a = el("a", { href: URL.createObjectURL(blob), download: name }) as HTMLAnchorElement;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
const fname = (ext: string) => `${last!.slug}${view === "political" ? "-political" : ""}.${ext}`;
$("dl-svg").onclick = () => save(svgBlob(view), fname("svg"));
$("dl-json").onclick = () => save(new Blob([JSON.stringify(last!.json, null, 2)], { type: "application/json" }), `${last!.slug}.json`);
$("dl-png").onclick = () => {
  const img = new Image(), u = URL.createObjectURL(svgBlob(view));
  img.onload = () => {
    const c = el("canvas") as HTMLCanvasElement;
    c.width = 2000; c.height = Math.round(2000 * img.naturalHeight / img.naturalWidth);
    c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
    c.toBlob(b => save(b!, fname("png")), "image/png"); URL.revokeObjectURL(u);
  };
  img.onerror = () => setStatus("PNG export failed in this browser — use SVG.", true);
  img.src = u;
};

// ---- Settings save / load -------------------------------------------------------
$("save-settings").onclick = () => {
  const p = { ...state };
  const name = (last ? last.slug : "mappa-belli") + "-settings.json";
  save(new Blob([serializeSettings(p)], { type: "application/json" }), name);
};
async function loadSettingsFile(file: File) {
  try {
    const { params, warnings } = parseSettings(await file.text());
    state = { ...defaultState(), ...params };
    if (!Array.isArray(state.home_scs)) state.home_scs = defaultState().home_scs;
    notice = ` · loaded ${file.name}` + (warnings.length ? " — warnings: " + warnings.join("; ") : "");
    paintAll(); syncHash(); generate();
  } catch (e) {
    setStatus(e instanceof BadRequest ? e.message : "Could not load settings: " + (e as Error).message, true);
  }
}
const fileInput = $("settings-file") as HTMLInputElement;
$("load-settings").onclick = () => fileInput.click();
fileInput.onchange = () => { const f = fileInput.files?.[0]; if (f) loadSettingsFile(f); fileInput.value = ""; };
let dragDepth = 0;
const hasFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
window.addEventListener("dragenter", e => { if (hasFiles(e)) { dragDepth++; document.body.classList.add("drag"); } });
window.addEventListener("dragleave", e => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; document.body.classList.remove("drag"); } });
window.addEventListener("dragover", e => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener("drop", e => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dragDepth = 0; document.body.classList.remove("drag");
  const f = e.dataTransfer!.files[0]; if (f) loadSettingsFile(f);
});

// ---- Wiring -----------------------------------------------------------------------
$("gen").onclick = generate;
$("dice").onclick = () => { setVal("seed", Math.floor(Math.random() * 1e6), false); generate(); };
$("reset").onclick = () => { state = defaultState(); paintAll(); syncHash(); generate(); };
$("auto").onchange = () => { if (($("auto") as HTMLInputElement).checked) queue(); };
for (const v of ["physical", "political"] as const) $("t-" + v).onclick = () => {
  view = v; $("t-physical").classList.toggle("on", v === "physical"); $("t-political").classList.toggle("on", v === "political"); showMap();
};
$("map").onclick = () => $("stage").classList.toggle("full");

state = defaultState();
build(); loadHash(); paintAll();
generate();
