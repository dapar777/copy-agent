/**
 * Dětský proces pro <flow>: dostane zdroják a parametry, spustí ho v sandboxu a volání nástrojů
 * posílá rodiči po řádcích JSON na stdout; odpovědi čte ze stdin. Sám nic nečte ani nezapisuje
 * (kde Node umí --permission, nemá na to ani oprávnění).
 *
 *   → {type:"run", source, params, syncTimeoutMs}
 *   ← {type:"ready"} | {type:"call", id, name, args} | {type:"log", text} | {type:"done", value} | {type:"error", message}
 *   → {type:"result", id, ok, value | error}
 */
import * as readline from "readline";
import { runFlowSandbox } from "./sandbox";

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void };
const pending = new Map<number, Pending>();
let seq = 0;

function post(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function callTool(name: string, args: unknown[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    post({ type: "call", id, name, args });
  });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  let msg: { type: string; id?: number; ok?: boolean; value?: unknown; error?: string; source?: string; params?: Record<string, string>; syncTimeoutMs?: number };
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "result" && msg.id !== undefined) {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.value);
    else p.reject(new Error(msg.error ?? "tool call failed"));
    return;
  }
  if (msg.type === "run") {
    runFlowSandbox(msg.source ?? "", msg.params ?? {}, callTool, { syncTimeoutMs: msg.syncTimeoutMs, log: (text) => post({ type: "log", text }) }).then(
      (out) => {
        post({ type: "done", value: out.value });
        setTimeout(() => process.exit(0), 20);
      },
      (e: Error) => {
        post({ type: "error", message: e.message });
        setTimeout(() => process.exit(1), 20);
      },
    );
  }
});
rl.on("close", () => process.exit(0));
post({ type: "ready" });
