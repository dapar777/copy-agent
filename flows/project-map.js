// @doc Compact map of the project: for each source file its exports/declarations (one line each), so the model can target edits without reading whole files
// @params glob?
const pattern = params.glob || "**/*.{ts,tsx,js,jsx,py,cs,java,go,rs,sql,pks,pkb,bdy,spc}";
const files = (await glob(pattern)).filter((f) => !/(^|\/)(node_modules|dist|out|build|\.copy-agent)\//.test(f));
const decl = /^\s*(?:export\s+(?:default\s+)?)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|var|def|public|private|protected|static|procedure|function|package|create\s+or\s+replace)\b[^;{(=]*/i;
const map = {};
let lines = 0;
for (const f of files.slice(0, 400)) {
  const text = await read(f);
  const items = [];
  for (const l of lines_(text)) {
    if (items.length >= 40) break;
    if (decl.test(l) && !/^\s*(if|for|while|return|else)\b/.test(l)) items.push(l.trim().slice(0, 100));
  }
  lines += text.split("\n").length;
  map[f] = items;
}
function lines_(t) { return String(t).split("\n"); }
log(`${files.length} files, ${lines} lines scanned`);
return map;
