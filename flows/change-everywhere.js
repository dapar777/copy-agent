// @doc Replace a regex pattern in every matching file (whole-word by default), then run an optional verification command
// @params pattern, replacement, glob?, verify?, flags?, word?
const flags = params.flags || "g";
const source = params.word === "false" ? params.pattern : "\\b" + params.pattern + "\\b";
const re = new RegExp(source, flags);
const files = unique((await grep(source, { glob: params.glob || "**/*", flags: flags.replace("g", "") })).map((h) => h.path));
const changed = [];
for (const f of files) {
  const before = await read(f);
  const after = before.replace(re, params.replacement);
  if (after !== before) {
    await write(f, after);
    changed.push(f);
  }
}
let verify = null;
if (params.verify) {
  const r = await run(params.verify, { timeout: 600 });
  verify = r.exit === 0 ? "ok" : tail(r.output, 60);
}
log(`${changed.length} files changed`);
return { changed, verify };
