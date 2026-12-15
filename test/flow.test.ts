import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSession } from "../src/engine/SessionData";
import { TurnEngine } from "../src/engine/TurnEngine";
import { loadFlows, parseFlowHeader, saveFlow } from "../src/flow/library";
import { runFlowSandbox } from "../src/flow/sandbox";
import { FlowScheduler } from "../src/flow/scheduler";
import { NodeHost } from "../src/host/NodeHost";
import { DEFAULT_OPTIONS } from "../src/protocol/prompt";

describe("flow sandbox", () => {
  it("runs code with tool calls, helpers and params; has no require/process", async () => {
    const calls: string[] = [];
    const out = await runFlowSandbox(
      'const t = await read("a.txt"); log("got", t.length); return { upper: t.toUpperCase(), p: params.x, u: unique([1,1,2]), hasReq: typeof require, hasProc: typeof process };',
      { x: "42" },
      async (name, args) => {
        calls.push(`${name}:${args[0]}`);
        return "hello";
      },
    );
    expect(out.value).toEqual({ upper: "HELLO", p: "42", u: [1, 2], hasReq: "undefined", hasProc: "undefined" });
    expect(out.logs).toEqual(["got 5"]);
    expect(calls).toEqual(["read:a.txt"]);
  });

  it("reports errors with the flow line number", async () => {
    await expect(runFlowSandbox("const a = 1;\nthrow new Error('boom');", {}, async () => null)).rejects.toThrow(/boom \(flow line 2\)/);
  });

  it("stops a synchronous infinite loop", async () => {
    await expect(runFlowSandbox("while (true) {}", {}, async () => null, { syncTimeoutMs: 300 })).rejects.toThrow(/timed out|Script execution/i);
  });
});

describe("flow library", () => {
  it("parses headers and saves with a generated header", () => {
    expect(parseFlowHeader("// @doc Renames\n// @params from, to?\nreturn 1;")).toEqual({ doc: "Renames", params: ["from", "to"], required: ["from"] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "copy-agent-flows-"));
    try {
      const file = saveFlow(dir, "My Flow", "return params.a;", { doc: "test flow", params: ["a"] });
      expect(file).toBe(path.join(dir, ".copy-agent", "flows", "my-flow.js"));
      const flows = loadFlows(dir, path.resolve("flows"));
      const mine = flows.find((f) => f.name === "my-flow");
      expect(mine?.doc).toBe("test flow");
      expect(mine?.params).toEqual(["a"]);
      expect(mine?.scope).toBe("project");
      expect(flows.some((f) => f.name === "symbol-usages" && f.scope === "built-in" && f.params.includes("symbol"))).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("<flow> action through the engine", () => {
  let dir: string;
  let engine: TurnEngine;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "copy-agent-flow-"));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "src", "a.ts"), "export function isValidEmail(v: string) { return v.includes('@'); }\n");
    fs.writeFileSync(path.join(dir, "src", "b.ts"), "import { isValidEmail } from './a';\nexport const ok = isValidEmail('x@y');\n");
    fs.writeFileSync(path.join(dir, "README.md"), "# Demo\n\nisValidEmail is used.\n");
    engine = new TurnEngine(new NodeHost(dir, { autoConfirm: true, log: () => undefined }), { ...DEFAULT_OPTIONS, treeMaxEntries: 50, flowMode: "inproc", workspaceRoot: dir, builtinFlowsDir: path.resolve("flows") });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("reads, decides and edits in one turn and returns a trace plus value", async () => {
    const session = createSession("rename");
    const body = [
      'const hits = await grep("\\\\bisValidEmail\\\\b", { glob: "src/**/*.ts" });',
      "const files = unique(hits.map(h => h.path));",
      'for (const f of files) await write(f, (await read(f)).replace(/\\bisValidEmail\\b/g, "validateEmail"));',
      'log("renamed in", files.length, "files");',
      "return { files };",
    ].join("\n");
    const step = await engine.execute(session, engine.parse(`<copy turn="1">\n<flow>\n${body}\n</flow>\n</copy>`), 100);
    expect(step.kind).toBe("next");
    expect(fs.readFileSync(path.join(dir, "src", "a.ts"), "utf8")).toContain("validateEmail");
    expect(fs.readFileSync(path.join(dir, "src", "b.ts"), "utf8")).toContain("validateEmail");
    expect(fs.readFileSync(path.join(dir, "README.md"), "utf8")).toContain("isValidEmail");
    if (step.kind === "next") {
      expect(step.prompt).toContain('<result of="flow" status="ok" steps="5"');
      expect(step.prompt).toContain("1. grep /\\bisValidEmail\\b/ glob src/**/*.ts → 3 hits in 2 files");
      expect(step.prompt).toContain("renamed in 2 files");
      expect(step.prompt).toContain('"files"');
      expect(step.prompt).toContain('changed="src/a.ts,src/b.ts"');
    }
  });

  it("turns return needInput(...) into an <ask>", async () => {
    const session = createSession("decide");
    const step = await engine.execute(session, engine.parse('<copy turn="1">\n<flow>\nconst n = (await glob("src/**")).length;\nreturn needInput(`Found ${n} files, continue?`, ["Yes", "No"]);\n</flow>\n</copy>'), 100);
    expect(step.kind).toBe("ask");
    if (step.kind === "ask") {
      expect(step.question).toBe("Found 2 files, continue?");
      expect(step.options).toEqual(["Yes", "No"]);
    }
  });

  it("enforces the step budget and reports errors with the trace", async () => {
    const small = new TurnEngine(new NodeHost(dir, { autoConfirm: true, log: () => undefined }), { ...DEFAULT_OPTIONS, treeMaxEntries: 50, flowMode: "inproc", workspaceRoot: dir });
    (small as unknown as { runner: { flowOptions: { maxSteps: number } } }).runner.flowOptions.maxSteps = 3;
    const step = await small.execute(createSession("loop"), small.parse('<copy turn="1">\n<flow>\nfor (let i = 0; i < 10; i++) await exists("src/a.ts");\nreturn "never";\n</flow>\n</copy>'), 100);
    expect(step.kind).toBe("next");
    if (step.kind === "next") {
      expect(step.prompt).toContain('<result of="flow" status="error"');
      expect(step.prompt).toContain("step budget exceeded");
    }
  });

  it("refuses placeholder writes inside flows too and runs commands through the policy", async () => {
    const step = await engine.execute(createSession("x"), engine.parse('<copy turn="1">\n<flow>\ntry { await write("src/a.ts", "// viz výše"); return "written"; } catch (e) { return "refused: " + e.message.slice(0, 40); }\n</flow>\n</copy>'), 100);
    expect(fs.readFileSync(path.join(dir, "src", "a.ts"), "utf8")).toContain("isValidEmail");
    if (step.kind === "next") expect(step.prompt).toContain("refused: write src/a.ts: REFUSED");
  });

  it("dryRun lists writes and commands without executing them", async () => {
    const step = await engine.execute(createSession("x"), engine.parse('<copy turn="1">\n<flow dryRun="true">\nawait write("src/new.ts", "export const x = 1;");\nconst r = await run("echo hi");\nreturn r;\n</flow>\n</copy>'), 100);
    expect(fs.existsSync(path.join(dir, "src", "new.ts"))).toBe(false);
    if (step.kind === "next") {
      expect(step.prompt).toContain("planned (dryRun, NOT executed):");
      expect(step.prompt).toContain("write src/new.ts");
      expect(step.prompt).toContain("run echo hi");
    }
  });

  it("saves a successful flow and runs it again by name with params", async () => {
    const s1 = await engine.execute(createSession("x"), engine.parse('<copy turn="1">\n<flow save="count" params="glob" doc="Count files" glob="**">\nreturn (await glob(params.glob)).length;\n</flow>\n</copy>'), 100);
    if (s1.kind === "next") {
      expect(s1.prompt).toContain("return: 3");
      expect(s1.prompt).toContain('saved as flow "count"');
    }
    expect(fs.existsSync(path.join(dir, ".copy-agent", "flows", "count.js"))).toBe(true);
    expect(engine.describeFlows().some((l) => l.startsWith("- count (glob) [project]: Count files"))).toBe(true);
    const s2 = await engine.execute(createSession("y"), engine.parse('<copy turn="1">\n<flow use="count" glob="src/**"/>\n</copy>'), 100);
    if (s2.kind === "next") {
      expect(s2.prompt).toContain('used="count"');
      expect(s2.prompt).toContain("return: 2");
    }
    const missing = await engine.execute(createSession("z"), engine.parse('<copy turn="1">\n<flow use="count"/>\n</copy>'), 100);
    if (missing.kind === "next") expect(missing.prompt).toContain("missing: glob");
    const direct = await engine.runFlowDirect("symbol-usages", { symbol: "isValidEmail" }, 1);
    expect(direct.result.output ?? "").not.toMatch(/\nerror: /);
    expect(direct.result.status).toBe("ok");
    expect(direct.result.output).toContain("src/a.ts:1:");
  });

  it("runs Promise.all calls in parallel, edits every file and keeps the trace in call order", async () => {
    const body = [
      'const files = await glob("src/**/*.ts");',
      'const texts = await Promise.all(files.map(f => read(f)));',
      'await Promise.all(files.map((f, i) => write(f, texts[i].replace(/\\bisValidEmail\\b/g, "validateEmail"))));',
      "return files.length;",
    ].join("\n");
    const step = await engine.execute(createSession("par"), engine.parse(`<copy turn="1">\n<flow>\n${body}\n</flow>\n</copy>`), 100);
    expect(step.kind).toBe("next");
    for (const f of ["a.ts", "b.ts"]) expect(fs.readFileSync(path.join(dir, "src", f), "utf8")).toContain("validateEmail");
    if (step.kind === "next") {
      expect(step.prompt).toContain("return: 2");
      const nums = [...step.prompt.matchAll(/^ {2}(\d+)\. /gm)].map((m) => Number(m[1]));
      expect(nums).toEqual([...nums].sort((a, b) => a - b));
      expect(step.prompt).toMatch(/parallel="?[2-9]/);
    }
  });
});

describe("flow scheduler (parallel calls)", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it("runs independent calls of any kind in parallel and joins the results", async () => {
    const s = new FlowScheduler(8);
    let running = 0;
    let max = 0;
    const op = (name: string, args: unknown[]) =>
      s.run(s.claims(name, args), async () => {
        max = Math.max(max, ++running);
        await sleep(30);
        running--;
        return `${name}:${String(args[0])}`;
      });
    const out = await Promise.all([op("read", ["a.ts"]), op("grep", ["x"]), op("edit", ["b.ts"]), op("write", ["c.ts"]), op("read", ["d.ts"])]);
    expect(out).toEqual(["read:a.ts", "grep:x", "edit:b.ts", "write:c.ts", "read:d.ts"]);
    expect(max).toBe(5);
    expect(s.peak).toBe(5);
  });

  it("queues clashing calls in call order: same file, writes vs commands", async () => {
    const s = new FlowScheduler(8);
    const log: string[] = [];
    const op = (name: string, args: unknown[], ms = 20) =>
      s.run(s.claims(name, args), async () => {
        log.push(`start ${name} ${String(args[0])}`);
        await sleep(ms);
        log.push(`end ${name} ${String(args[0])}`);
      });
    await Promise.all([op("write", ["a.ts"]), op("edit", ["./A.ts"]), op("read", ["a.ts"])]);
    expect(log).toEqual(["start write a.ts", "end write a.ts", "start edit ./A.ts", "end edit ./A.ts", "start read a.ts", "end read a.ts"]);

    log.length = 0;
    await Promise.all([op("run", ["npm test"]), op("run", ["npm run lint"]), op("write", ["b.ts"])]);
    // příkazy spolu souběžně, zápis až po nich
    expect(log.slice(0, 2).sort()).toEqual(["start run npm run lint", "start run npm test"]);
    expect(log.indexOf("start write b.ts")).toBeGreaterThan(log.indexOf("end run npm test"));
    expect(log.indexOf("start write b.ts")).toBeGreaterThan(log.indexOf("end run npm run lint"));
  });

  it("respects the parallel limit", async () => {
    const s = new FlowScheduler(3);
    let running = 0;
    let max = 0;
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        s.run(s.claims("read", [`f${i}.ts`]), async () => {
          max = Math.max(max, ++running);
          await sleep(10);
          running--;
        }),
      ),
    );
    expect(max).toBe(3);
  });
});
