// @doc Where a symbol is defined and used: definitions, every usage with a line of context, and the files to edit
// @params symbol, glob?
const re = "\\b" + params.symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b";
const hits = await grep(re, { glob: params.glob || "**/*", flags: "", max: 800 });
const defs = hits.filter((h) => /\b(function|class|def|const|let|var|interface|type|enum|procedure|package)\b/.test(h.text) && h.text.includes(params.symbol));
const byFile = {};
for (const h of hits) (byFile[h.path] ||= []).push(`${h.line}: ${h.text.trim().slice(0, 160)}`);
log(`${hits.length} usages in ${Object.keys(byFile).length} files, ${defs.length} definition-like lines`);
return { definitions: defs.map((d) => `${d.path}:${d.line}: ${d.text.trim()}`), files: Object.keys(byFile), usages: byFile };
