import * as vm from "vm";

/**
 * Sandbox pro <flow>: JavaScript od modelu běží v čerstvém kontextu `vm` bez require, process, sítě
 * a souborového systému; jediná cesta ke světu jsou nástroje agenta přes `callTool`. Stejný kód běží
 * v odděleném procesu (worker.ts, produkce) i přímo v procesu (testy, harness).
 *
 * `vm` není tvrdá bezpečnostní hranice; proto produkce flow spouští v dětském procesu (a kde to Node
 * umí, s omezením oprávnění), takže únik ze sandboxu nedosáhne na rozšíření ani na schvalování příkazů.
 */

export type ToolCall = (name: string, args: unknown[]) => Promise<unknown>;

export interface SandboxOptions {
  /** limit pro synchronní části kódu (nekonečná smyčka bez await) */
  syncTimeoutMs?: number;
  log?: (text: string) => void;
}

export interface SandboxOutcome {
  value: unknown;
  logs: string[];
}

/** Značka pro `return needInput(...)`: flow končí otázkou pro uživatele. */
export const NEED_INPUT = "__copyAgentNeedInput";

export const TOOL_NAMES = ["read", "exists", "ls", "glob", "grep", "write", "edit", "move", "remove", "run", "diagnostics", "bundle"] as const;

/** Pomocné funkce dostupné ve flow (čistý JS, vyhodnocuje se uvnitř sandboxu, takže patří do jeho světa). */
const PRELUDE = `
const unique = (arr) => [...new Set(arr)];
const lines = (text) => String(text ?? "").replace(/\\r\\n/g, "\\n").split("\\n");
const head = (text, n = 40) => lines(text).slice(0, n).join("\\n");
const tail = (text, n = 40) => { const l = lines(text); return l.slice(Math.max(0, l.length - n)).join("\\n"); };
const parseJSON = (text, fallback) => { try { return JSON.parse(text); } catch { return fallback; } };
const needInput = (question, options) => ({ [${JSON.stringify(NEED_INPUT)}]: true, question: String(question), options: Array.isArray(options) ? options.map(String) : undefined });
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.min(Number(ms) || 0, 30000)));
`;

/**
 * Spustí zdroják flow. `callTool` dostává název nástroje a argumenty a vrací výsledek (host rozhoduje
 * o politice, limitech a stopě). Výjimka ve flow se vrací jako odmítnutý promise s číslem řádku.
 */
export async function runFlowSandbox(source: string, params: Record<string, string>, callTool: ToolCall, opts: SandboxOptions = {}): Promise<SandboxOutcome> {
  const logs: string[] = [];
  const log = (...args: unknown[]) => {
    const text = args.map((a) => (typeof a === "string" ? a : safeJson(a))).join(" ");
    logs.push(text);
    opts.log?.(text);
  };
  const sandbox: Record<string, unknown> = {
    params: Object.freeze({ ...params }),
    log,
    console: Object.freeze({ log, info: log, warn: log, error: log }),
    setTimeout,
    clearTimeout,
  };
  for (const name of TOOL_NAMES) sandbox[name] = (...args: unknown[]) => callTool(name, args);
  const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
  // prelude v sandboxu, pak tělo flow jako async funkce; `return` na nejvyšší úrovni je tak platný
  const wrapped = `${PRELUDE}\n(async () => {\n${source}\n})()`;
  // číslo řádku v chybě má odpovídat řádku ve zdrojáku flow, ne v obalu
  const offsetLines = wrapped.slice(0, wrapped.indexOf(source)).split("\n").length - 1;
  let promise: unknown;
  try {
    const script = new vm.Script(wrapped, { filename: "flow.js", lineOffset: -offsetLines });
    promise = script.runInContext(context, { timeout: opts.syncTimeoutMs ?? 10_000 });
  } catch (e) {
    throw describeError(e);
  }
  try {
    const value = await (promise as Promise<unknown>);
    return { value, logs };
  } catch (e) {
    throw describeError(e);
  }
}

function describeError(e: unknown): Error {
  if (e instanceof Error) {
    const m = /flow\.js:(\d+)/.exec(e.stack ?? "");
    const err = new Error(`${e.name}: ${e.message}${m ? ` (flow line ${m[1]})` : ""}`);
    return err;
  }
  // chyby z jiného kontextu vm nemusí být instanceof Error
  const any = e as { name?: string; message?: string; stack?: string } | string;
  if (typeof any === "object" && any && any.message) {
    const m = /flow\.js:(\d+)/.exec(any.stack ?? "");
    return new Error(`${any.name ?? "Error"}: ${any.message}${m ? ` (flow line ${m[1]})` : ""}`);
  }
  return new Error(String(e));
}

export function safeJson(value: unknown, max = 200_000): string {
  let text: string;
  try {
    text = JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? String(v) : v), 2) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > max ? text.slice(0, max) + `\n… (${text.length - max} more chars)` : text;
}
