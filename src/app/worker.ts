/// Web Worker: runs the whole generator off the UI thread.
import { BadRequest, generate } from "../api";

const ctx = self as unknown as { postMessage(m: unknown): void; onmessage: ((ev: MessageEvent) => void) | null };

ctx.onmessage = (ev: MessageEvent) => {
  const { id, params } = ev.data as { id: number; params: unknown };
  try {
    ctx.postMessage({ type: "result", id, ok: true, data: generate(params) });
  } catch (e) {
    const error = e instanceof BadRequest ? e.message : "internal error: " + (e instanceof Error ? e.message : String(e));
    ctx.postMessage({ type: "result", id, ok: false, error });
  }
};
ctx.postMessage({ type: "ready" });
