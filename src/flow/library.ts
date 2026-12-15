import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { STATE_DIR } from "../protocol/roots";

/**
 * Pojmenované flow: JavaScript s hlavičkou v komentáři.
 *   // @doc Přejmenuje symbol v src a spustí testy
 *   // @params from, to
 * Uloženo v .copy-agent/flows/<název>.js (projekt), ~/.copy-agent/flows/ (globální) nebo flows/
 * v rozšíření (vestavěné). Při shodě jména vyhrává projekt, pak uživatel, pak vestavěné.
 */
export interface FlowDef {
  name: string;
  doc: string;
  /** všechny parametry; volitelné jsou v hlavičce označené otazníkem (`glob?`) */
  params: string[];
  required: string[];
  source: string;
  scope: "built-in" | "global" | "project";
  file: string;
}

export function parseFlowHeader(source: string): { doc: string; params: string[]; required: string[] } {
  const doc = /^\s*\/\/\s*@doc\s+(.+)$/m.exec(source)?.[1]?.trim() ?? "";
  const raw = (/^\s*\/\/\s*@params\s+(.+)$/m.exec(source)?.[1] ?? "")
    .split(/[,\s]+/)
    .map((p) => p.trim())
    .filter(Boolean);
  return { doc, params: raw.map((p) => p.replace(/\?$/, "")), required: raw.filter((p) => !p.endsWith("?")).map((p) => p) };
}

export function flowName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\.js$/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function loadFlows(workspaceRoot: string | undefined, builtinDir?: string): FlowDef[] {
  const sources: { dir: string; scope: FlowDef["scope"] }[] = [];
  if (workspaceRoot) sources.push({ dir: path.join(workspaceRoot, STATE_DIR, "flows"), scope: "project" });
  sources.push({ dir: path.join(os.homedir(), ".copy-agent", "flows"), scope: "global" });
  if (builtinDir) sources.push({ dir: builtinDir, scope: "built-in" });
  const seen = new Set<string>();
  const out: FlowDef[] = [];
  for (const src of sources) {
    let names: string[];
    try {
      names = fs.readdirSync(src.dir).filter((n) => n.endsWith(".js"));
    } catch {
      continue;
    }
    for (const n of names.sort()) {
      const name = flowName(n);
      if (!name || seen.has(name)) continue;
      try {
        const file = path.join(src.dir, n);
        const source = fs.readFileSync(file, "utf8");
        const { doc, params, required } = parseFlowHeader(source);
        seen.add(name);
        out.push({ name, doc, params, required, source, scope: src.scope, file });
      } catch {
        /* nečitelné flow přeskočit */
      }
    }
  }
  return out;
}

/** Uloží flow (s doplněnou hlavičkou) do projektu nebo globálně; vrací cestu souboru. */
export function saveFlow(workspaceRoot: string | undefined, name: string, source: string, opts: { doc?: string; params?: string[]; global?: boolean } = {}): string {
  const slug = flowName(name);
  if (!slug) throw new Error(`invalid flow name "${name}"`);
  const dir = opts.global || !workspaceRoot ? path.join(os.homedir(), ".copy-agent", "flows") : path.join(workspaceRoot, STATE_DIR, "flows");
  fs.mkdirSync(dir, { recursive: true });
  const header = parseFlowHeader(source);
  const lines: string[] = [];
  if (!header.doc && opts.doc) lines.push(`// @doc ${opts.doc.replace(/\s+/g, " ").trim()}`);
  if (!header.params.length && opts.params?.length) lines.push(`// @params ${opts.params.join(", ")}`);
  const file = path.join(dir, `${slug}.js`);
  fs.writeFileSync(file, (lines.length ? lines.join("\n") + "\n" : "") + source.replace(/\r\n/g, "\n").trimEnd() + "\n", "utf8");
  return file;
}

/** Popis flow pro prompt a panel. */
export function describeFlows(flows: FlowDef[]): string[] {
  return flows.map((f) => `- ${f.name}${f.params.length ? ` (${f.params.map((p) => (f.required.includes(p) ? p : p + "?")).join(", ")})` : ""} [${f.scope}]: ${f.doc || "(no description)"}`);
}
