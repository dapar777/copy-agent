import { ChildProcess, spawn } from "child_process";
import * as readline from "readline";
import { Host } from "../host/Host";
import { Action, ActionResult } from "../protocol/schema";
import { describeFlows, FlowDef, loadFlows, saveFlow } from "./library";
import { NEED_INPUT, runFlowSandbox, safeJson } from "./sandbox";
import { FlowScheduler } from "./scheduler";

/**
 * Host akce <flow>: model pošle malý JavaScript, ten běží v sandboxu (v produkci v dětském procesu)
 * a volá nástroje agenta přes tento runner; každé volání jde stejnou cestou jako běžná akce (politika
 * cest a příkazů, schvalování, review zápisů, kontrola kódování). Zpět jde stopa volání, log a
 * návratová hodnota: jedno kolo místo řetězce „přečti → rozhodni → uprav → ověř“.
 */

export interface FlowRunnerOptions {
  /** dětský proces (produkce) nebo přímo v procesu (testy, harness) */
  mode?: "child" | "inproc";
  /** cesta k dist/flow-worker.js */
  workerPath?: string;
  /** nejvýš kolik volání nástrojů smí jedno flow udělat */
  maxSteps?: number;
  /** nejvýš kolik volání nástrojů z jednoho flow běží současně (Promise.all); výchozí 8 */
  maxParallel?: number;
  /** nejvýš kolik znaků má výsledek flow v promptu */
  maxOutputChars?: number;
  workspaceRoot?: string;
  builtinDir?: string;
  log?: (line: string) => void;
}

/** Atributy <flow>, které nejsou parametry pro kód. */
const RESERVED = new Set(["use", "save", "params", "doc", "scope", "timeout", "dryRun", "run"]);

interface Trace {
  n: number;
  text: string;
}

/** Zpráva z dětského procesu. */
type WorkerMsg = { type: "ready" } | { type: "call"; id: number; name: string; args: unknown[] } | { type: "log"; text: string } | { type: "done"; value: unknown } | { type: "error"; message: string };

export class FlowRunner {
  constructor(
    private readonly host: Host,
    /** vykoná jednu akci agenta (write, edit, run…) se vší politikou; bez zápisu do výsledků kola */
    private readonly exec: (a: Action, signal?: AbortSignal) => Promise<ActionResult | undefined>,
    private readonly opts: FlowRunnerOptions = {},
  ) {}

  flows(): FlowDef[] {
    return loadFlows(this.opts.workspaceRoot, this.opts.builtinDir);
  }

  describe(): string[] {
    return describeFlows(this.flows());
  }

  async run(a: Action, signal?: AbortSignal): Promise<ActionResult> {
    const attrs = a.attrs;
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(attrs)) if (!RESERVED.has(k)) params[k] = v;
    let source = a.body ?? "";
    let used: FlowDef | undefined;
    if (attrs.use) {
      used = this.flows().find((f) => f.name === attrs.use.toLowerCase().trim());
      if (!used) {
        const names = this.flows().map((f) => f.name);
        return { tool: "flow", attrs, status: "error", output: `No saved flow named "${attrs.use}". Available: ${names.join(", ") || "(none)"}. Write the flow body yourself, or save one with save="name".` };
      }
      const missing = used.required.filter((p) => !(p in params));
      if (missing.length) return { tool: "flow", attrs, status: "error", output: `Flow "${used.name}" needs parameters ${used.required.join(", ")} (optional: ${used.params.filter((p) => !used!.required.includes(p)).join(", ") || "none"}); missing: ${missing.join(", ")}. Pass them as attributes, e.g. <flow use="${used.name}" ${missing.map((m) => `${m}="…"`).join(" ")}/>.` };
      source = used.source;
    }
    if (!source.trim()) return { tool: "flow", attrs, status: "error", output: "The flow has no code. Put JavaScript in the body, or use=\"name\" for a saved flow." };
    if (/^(false|0|no)$/i.test(attrs.run ?? "")) {
      if (!attrs.save) return { tool: "flow", attrs, status: "error", output: 'run="false" needs save="name" (nothing to do otherwise).' };
      const file = saveFlow(this.opts.workspaceRoot, attrs.save, source, { doc: attrs.doc, params: splitParams(attrs.params), global: attrs.scope === "global" });
      return { tool: "flow", attrs, status: "ok", output: `Flow saved as "${attrs.save}" (${file}) without running it. Use it with <flow use="${attrs.save}" …/>.`, meta: { saved: attrs.save } };
    }

    const timeoutMs = Math.min(1800, Math.max(5, Number(attrs.timeout) || 300)) * 1000;
    const dryRun = /^(true|1|yes)$/i.test(attrs.dryRun ?? "");
    const maxSteps = this.opts.maxSteps ?? 300;
    const trace: Trace[] = [];
    const logs: string[] = [];
    const planned: string[] = [];
    const changed = new Set<string>();
    let steps = 0;
    const started = Date.now();
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    signal?.addEventListener("abort", onAbort, { once: true });

    // volání puštěná souběžně (Promise.all) běží paralelně, konfliktní (stejný soubor, zápis × příkaz) se seřadí
    const scheduler = new FlowScheduler(this.opts.maxParallel ?? 8);
    const callTool = async (name: string, args: unknown[]): Promise<unknown> => {
      if (abort.signal.aborted) throw new Error("flow aborted");
      if (++steps > maxSteps) {
        abort.abort();
        throw new Error(`step budget exceeded (${maxSteps} tool calls); split the work or narrow the globs`);
      }
      // číslo kroku podle pořadí, v jakém kód volání zavolal (ne podle toho, co doběhne dřív)
      const n = steps;
      return scheduler.run(scheduler.claims(name, args), async () => {
        if (abort.signal.aborted) throw new Error("flow aborted");
        const t0 = Date.now();
        const r = await this.tool(name, args, { dryRun, planned, changed, signal: abort.signal });
        const ms = Date.now() - t0;
        trace.push({ n, text: `${r.trace}${ms > 1500 ? ` (${(ms / 1000).toFixed(1)}s)` : ""}` });
        return r.value;
      });
    };

    let value: unknown;
    let error: string | undefined;
    try {
      value = await this.execute(source, params, callTool, timeoutMs, abort, (t) => logs.push(t));
    } catch (e) {
      error = (e as Error).message;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    const duration = ((Date.now() - started) / 1000).toFixed(1) + "s";
    const meta: Record<string, string | number> = { steps, duration };
    if (scheduler.peak > 1) meta.parallel = scheduler.peak;
    if (used) meta.used = used.name;
    if (changed.size) meta.changed = [...changed].join(",");
    if (dryRun) meta.dryRun = "true";

    // flow skončilo otázkou pro uživatele
    const need = value && typeof value === "object" && (value as Record<string, unknown>)[NEED_INPUT] ? (value as { question: string; options?: string[] }) : undefined;
    if (need) {
      meta.needInput = "true";
      if (need.options?.length) meta.options = need.options.join("|");
    }

    const parts: string[] = [];
    if (logs.length) parts.push("log:\n" + logs.map((l) => "  " + l).join("\n"));
    trace.sort((a, b) => a.n - b.n);
    if (trace.length) parts.push("trace:\n" + trace.map((t) => `  ${t.n}. ${t.text}`).join("\n"));
    if (planned.length) parts.push("planned (dryRun, NOT executed):\n" + planned.map((p) => "  " + p).join("\n"));
    if (error) parts.push(`error: ${error}`);
    else if (need) parts.push(`question for the user: ${need.question}${need.options?.length ? ` [${need.options.join(" | ")}]` : ""}`);
    else parts.push("return: " + (value === undefined ? "(undefined)" : typeof value === "string" ? value : safeJson(value)));
    let output = parts.join("\n");
    const max = this.opts.maxOutputChars ?? 20_000;
    if (output.length > max) output = output.slice(0, max) + `\n… (${output.length - max} more chars cut; return less or log less)`;

    if (!error && attrs.save) {
      try {
        const file = saveFlow(this.opts.workspaceRoot, attrs.save, source, { doc: attrs.doc, params: splitParams(attrs.params) ?? Object.keys(params), global: attrs.scope === "global" });
        meta.saved = attrs.save;
        output += `\nsaved as flow "${attrs.save}" (${file}); next time: <flow use="${attrs.save}" ${(splitParams(attrs.params) ?? Object.keys(params)).map((p) => `${p}="…"`).join(" ")}/>`;
      } catch (e) {
        output += `\n(save failed: ${(e as Error).message})`;
      }
    }
    this.host.log(`flow${used ? ` use=${used.name}` : ""} → ${error ? "error" : "ok"} (${steps} steps, ${duration})`);
    return { tool: "flow", attrs: used ? { ...attrs } : attrs, status: error ? "error" : "ok", output, meta };
  }

  /** Spuštění zdrojáku: dětský proces s IPC, nebo přímo v procesu. */
  private execute(source: string, params: Record<string, string>, callTool: (n: string, a: unknown[]) => Promise<unknown>, timeoutMs: number, abort: AbortController, log: (t: string) => void): Promise<unknown> {
    const mode = this.opts.mode ?? (this.opts.workerPath ? "child" : "inproc");
    if (mode === "inproc" || !this.opts.workerPath) {
      return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => {
          abort.abort();
          reject(new Error(`flow timed out after ${timeoutMs / 1000}s`));
        }, timeoutMs);
        runFlowSandbox(source, params, callTool, { log }).then(
          (out) => {
            clearTimeout(timer);
            resolve(out.value);
          },
          (e) => {
            clearTimeout(timer);
            reject(e);
          },
        );
      });
    }
    return this.executeInChild(source, params, callTool, timeoutMs, abort, log);
  }

  private executeInChild(source: string, params: Record<string, string>, callTool: (n: string, a: unknown[]) => Promise<unknown>, timeoutMs: number, abort: AbortController, log: (t: string) => void): Promise<unknown> {
    const workerPath = this.opts.workerPath!;
    return new Promise<unknown>((resolve, reject) => {
      let child: ChildProcess | undefined;
      let settled = false;
      let ready = false;
      let stderr = "";
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child?.kill();
        } catch {
          /* už neběží */
        }
        fn();
      };
      const timer = setTimeout(() => {
        abort.abort();
        finish(() => reject(new Error(`flow timed out after ${timeoutMs / 1000}s (the sandbox process was killed)`)));
      }, timeoutMs);
      abort.signal.addEventListener("abort", () => finish(() => reject(new Error("flow aborted"))), { once: true });

      const start = (withPermission: boolean) => {
        // Node 22: --permission zakáže dětskému procesu souborový systém i spouštění procesů; zůstane mu jen stdio
        const args = withPermission ? ["--permission", `--allow-fs-read=${workerPath}`, workerPath] : [workerPath];
        const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: "" };
        ready = false;
        stderr = "";
        child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        const proc = child;
        proc.on("error", (e) => finish(() => reject(new Error(`cannot start the flow sandbox: ${e.message}`))));
        proc.stderr?.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
        proc.on("exit", (code) => {
          if (settled) return;
          if (!ready && withPermission && /bad option|not allowed|permission/i.test(stderr)) {
            // starší Node bez modelu oprávnění: spustit bez něj (izolace procesu zůstává)
            this.opts.log?.("flow sandbox: --permission is not supported here, running the sandbox process without it");
            start(false);
            return;
          }
          finish(() => reject(new Error(`the flow sandbox exited unexpectedly (code ${code})${stderr.trim() ? `: ${stderr.trim().split("\n")[0]}` : ""}`)));
        });
        const send = (msg: unknown) => {
          try {
            proc.stdin?.write(JSON.stringify(msg) + "\n");
          } catch {
            /* proces skončil */
          }
        };
        readline.createInterface({ input: proc.stdout! }).on("line", (line) => {
          let msg: WorkerMsg;
          try {
            msg = JSON.parse(line) as WorkerMsg;
          } catch {
            return;
          }
          switch (msg.type) {
            case "ready":
              ready = true;
              send({ type: "run", source, params, syncTimeoutMs: 10_000 });
              break;
            case "log":
              log(msg.text);
              break;
            case "call":
              callTool(msg.name, msg.args).then(
                (value) => send({ type: "result", id: msg.id, ok: true, value }),
                (e: Error) => send({ type: "result", id: msg.id, ok: false, error: e.message }),
              );
              break;
            case "done":
              finish(() => resolve(msg.value));
              break;
            case "error":
              finish(() => reject(new Error(msg.message)));
              break;
          }
        });
      };
      start(true);
    });
  }

  /** Jedno volání nástroje z flow: převod na akci agenta a výsledku na hodnotu pro JavaScript. */
  private async tool(name: string, args: unknown[], ctx: { dryRun: boolean; planned: string[]; changed: Set<string>; signal: AbortSignal }): Promise<{ value: unknown; trace: string }> {
    const str = (v: unknown, what: string): string => {
      if (typeof v !== "string" || !v.trim()) throw new Error(`${name}: ${what} must be a non-empty string`);
      return v;
    };
    const opt = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});
    const mutate = async (a: Action, label: string): Promise<ActionResult> => {
      if (ctx.dryRun) {
        ctx.planned.push(label);
        return { tool: a.tool, attrs: a.attrs, status: "ok", output: "(dry run)", meta: { dryRun: "true" } };
      }
      const r = await this.exec(a, ctx.signal);
      if (!r) throw new Error(`${a.tool}: no result`);
      if (r.status !== "ok") throw new Error(`${a.tool} ${a.attrs.path ?? a.attrs.to ?? ""}: ${r.output ?? r.status}`);
      if (a.attrs.path) ctx.changed.add(a.attrs.path);
      if (a.attrs.to) ctx.changed.add(a.attrs.to);
      return r;
    };
    switch (name) {
      case "read": {
        const path = str(args[0], "path");
        if (!(await this.host.exists(path))) throw new Error(`read: file not found: ${path}`);
        const text = await this.host.readFile(path);
        const o = opt(args[1]);
        const all = text.split("\n");
        const m = typeof o.lines === "string" ? /^(\d+)\s*-\s*(\d+)$/.exec(o.lines) : null;
        const slice = m ? all.slice(Math.max(0, Number(m[1]) - 1), Number(m[2])) : all;
        return { value: slice.join("\n"), trace: `read ${path}${m ? ` lines ${o.lines}` : ""} → ${all.length} lines` };
      }
      case "exists": {
        const path = str(args[0], "path");
        const v = await this.host.exists(path);
        return { value: v, trace: `exists ${path} → ${v}` };
      }
      case "ls": {
        const path = typeof args[0] === "string" && args[0] ? args[0] : "";
        const depth = Math.min(4, Math.max(1, Number(opt(args[1]).depth ?? args[1]) || 1));
        const files = await this.host.listFiles(path ? `${path.replace(/\/+$/, "")}/**/*` : "**/*", 5000);
        const prefix = path ? path.replace(/\/+$/, "").length + 1 : 0;
        const set = new Set<string>();
        for (const f of files) {
          const parts = f.slice(prefix).split("/");
          for (let d = 1; d <= Math.min(depth, parts.length); d++) set.add(parts.slice(0, d).join("/") + (d < parts.length ? "/" : ""));
        }
        const list = [...set].sort();
        return { value: list, trace: `ls ${path || "."} → ${list.length} entries` };
      }
      case "glob": {
        const pattern = str(args[0], "pattern");
        const files = await this.host.listFiles(pattern, 2000);
        return { value: files, trace: `glob ${pattern} → ${files.length} files` };
      }
      case "grep": {
        const pattern = str(args[0], "pattern");
        const o = opt(args[1]);
        let re: RegExp;
        try {
          re = new RegExp(pattern, typeof o.flags === "string" ? o.flags : "i");
        } catch (e) {
          throw new Error(`grep: invalid regex: ${(e as Error).message}`);
        }
        const files = await this.host.listFiles(typeof o.glob === "string" && o.glob ? o.glob : "**/*", 5000);
        const hits: { path: string; line: number; text: string }[] = [];
        const max = Math.min(2000, Math.max(1, Number(o.max) || 500));
        for (const f of files) {
          if (hits.length >= max) break;
          let text: string;
          try {
            text = await this.host.readFile(f);
          } catch {
            continue;
          }
          if (text.length > 512 * 1024 || text.includes("\u0000")) continue;
          const lines = text.split("\n");
          for (let i = 0; i < lines.length && hits.length < max; i++) if (re.test(lines[i])) hits.push({ path: f, line: i + 1, text: lines[i].slice(0, 400) });
        }
        return { value: hits, trace: `grep /${pattern}/${o.glob ? ` glob ${o.glob}` : ""} → ${hits.length} hits in ${new Set(hits.map((h) => h.path)).size} files` };
      }
      case "write": {
        const path = str(args[0], "path");
        const content = typeof args[1] === "string" ? args[1] : safeJson(args[1]);
        const o = opt(args[2]);
        const r = await mutate({ tool: "write", attrs: { path, ...(o.force ? { force: "true" } : {}) }, body: content, index: 0 }, `write ${path} (${content.split("\n").length} lines)`);
        return { value: r.meta ?? {}, trace: `write ${path} → ${Object.entries(r.meta ?? {}).map(([k, v]) => `${k}=${v}`).join(" ") || "ok"}` };
      }
      case "edit": {
        const path = str(args[0], "path");
        const body = hunksToBody(args[1]);
        const r = await mutate({ tool: "edit", attrs: { path }, body, index: 0 }, `edit ${path} (${(body.match(/<<<<<<< SEARCH/g) ?? []).length} hunks)`);
        return { value: r.meta ?? {}, trace: `edit ${path} → ${r.meta?.hunks ?? "ok"}${r.output && r.status === "ok" && /FAILED/.test(r.output) ? " (some hunks failed)" : ""}` };
      }
      case "move": {
        const from = str(args[0], "from");
        const to = str(args[1], "to");
        await mutate({ tool: "move", attrs: { from, to }, index: 0 }, `move ${from} → ${to}`);
        return { value: true, trace: `move ${from} → ${to}` };
      }
      case "remove": {
        const path = str(args[0], "path");
        await mutate({ tool: "delete", attrs: { path }, index: 0 }, `delete ${path}`);
        return { value: true, trace: `delete ${path}` };
      }
      case "run": {
        const cmd = str(args[0], "command");
        const o = opt(args[1]);
        const attrs: Record<string, string> = {};
        if (typeof o.cwd === "string") attrs.cwd = o.cwd;
        if (o.timeout) attrs.timeout = String(o.timeout);
        if (ctx.dryRun) {
          ctx.planned.push(`run ${cmd}`);
          return { value: { exit: 0, output: "(dry run)", timedOut: false }, trace: `run ${cmd} → dry run` };
        }
        const r = await this.exec({ tool: "run", attrs, body: cmd, index: 0 }, ctx.signal);
        if (!r) throw new Error("run: no result");
        if (r.status === "denied") throw new Error(`run ${cmd}: ${r.output}`);
        const exit = r.meta?.exit;
        return { value: { exit: typeof exit === "number" ? exit : exit === "running" ? 0 : -1, output: r.output ?? "", timedOut: /timed out/.test(r.output ?? ""), status: String(exit) }, trace: `run ${cmd.split("\n")[0].slice(0, 80)} → exit ${exit}` };
      }
      case "diagnostics": {
        const path = typeof args[0] === "string" ? args[0] : undefined;
        const text = await this.host.diagnostics(path);
        return { value: text, trace: `diagnostics${path ? " " + path : ""} → ${text ? text.split("\n").length + " lines" : "clean"}` };
      }
      case "bundle": {
        const paths = Array.isArray(args[0]) ? (args[0] as unknown[]).map(String).join(", ") : str(args[0], "paths");
        const r = await this.exec({ tool: "bundle", attrs: { paths }, index: 0 }, ctx.signal);
        if (!r || r.status !== "ok") throw new Error(`bundle: ${r?.output ?? "failed"}`);
        return { value: r.output ?? "", trace: `bundle ${paths} → ${r.meta?.files ?? "?"} files` };
      }
      default:
        throw new Error(`unknown tool "${name}"; available: read, exists, ls, glob, grep, write, edit, move, remove, run, diagnostics, bundle`);
    }
  }
}

function splitParams(v: string | undefined): string[] | undefined {
  if (!v) return undefined;
  const list = v
    .split(/[,\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  return list.length ? list : undefined;
}

/** Hunky z flow: text ve formátu SEARCH/REPLACE, nebo pole {search, replace}. */
function hunksToBody(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    return v
      .map((h) => {
        const o = h as { search?: unknown; replace?: unknown };
        if (typeof o?.search !== "string" || typeof o?.replace !== "string") throw new Error("edit: hunks must be {search, replace} objects or a SEARCH/REPLACE text");
        return `<<<<<<< SEARCH\n${o.search}\n=======\n${o.replace}\n>>>>>>> REPLACE`;
      })
      .join("\n");
  }
  if (v && typeof v === "object") return hunksToBody([v]);
  throw new Error("edit: hunks must be {search, replace} objects or a SEARCH/REPLACE text");
}
