#!/usr/bin/env python3
"""Helper for the review-plan skill: data for the VS Code extension "Review změn".

Usage:
  python review_data.py diff  [options]   print every change with exact line numbers
  python review_data.py check [options]   validate .review/agent.json and fill in fingerprints

Options:
  --folder DIR       workspace folder to scan, repeatable (pass every root of a multi-root workspace);
                     default: the folders in the environment variable COPY_AGENT_ROOTS, else the current dir
  --main DIR         main directory (holds .review/, paths are relative to it); default: the only
                     folder, or for several folders the directory of COPY_AGENT_WORKSPACE_FILE when
                     they all lie under it, otherwise their common parent
  --depth N          how deep to look for separately checked-out working copies (default 2)
  --scope MODE       git: auto (staged if anything is staged, else working tree), staged, working
  --changelist NAME  svn: only files of this changelist
  --encoding NAME    encoding of files that are not valid UTF-8 (default cp1250)
  --context N        diff: context lines around changes (default 3)
  --max-lines N      diff: print at most N changed lines per file (default 400, 0 = no limit)
  --path PATH        diff: only this file or directory (as printed in the listing), repeatable
  --out FILE         diff: write the listing to FILE and print only a short summary; for tools that
                     shorten long command output, read the file instead
  --file PATH        check: file to validate (default <main>/.review/agent.json); a file from elsewhere
                     is installed to <main>/.review/agent.json when it passes, and then removed
  --partial          check: the user narrowed the scope, so changes without a piece are only warnings
  --review           check: the user asked for a full review, so "review" and "nalezy" are required
  --no-write         check: only validate, write nothing

Works with Git and SVN working copies, several of them in one workspace. Unversioned folders are
ignored. Python 3.8+, standard library only. The mapping of pieces to changed lines and the
fingerprint are the same as in the extension (src/core/pieces.ts); keep them in sync.
"""
import argparse
import codecs
import datetime
import hashlib
import json
import os
import re
import subprocess
import sys
import unicodedata
import urllib.parse
import zipfile

RISKS = {"nizke", "stredni", "vysoke"}
SEVERITIES = ["vysoka", "stredni", "nizka"]
SEVERITY_CS = {"vysoka": "vysoká", "stredni": "střední", "nizka": "nízká"}
RISK_CS = {"nizke": "nízké", "stredni": "střední", "vysoke": "vysoké"}
HUNK = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")


def _c1(err):  # bytes undefined in cp1250 map to the same code point, as browsers do
    return "".join(chr(b) for b in err.object[err.start:err.end]), err.end


codecs.register_error("review-c1", _c1)


def decode(data, fallback):
    if not data:
        return ""
    if data[:2] == b"\xff\xfe":
        return data[2:].decode("utf-16-le", "replace")
    if data[:2] == b"\xfe\xff":
        return data[2:].decode("utf-16-be", "replace")
    body = data[3:] if data[:3] == b"\xef\xbb\xbf" else data
    try:
        return body.decode("utf-8")
    except UnicodeDecodeError:
        try:
            return body.decode(fallback, "review-c1")
        except LookupError:
            return body.decode("latin-1")


def is_binary(data):
    if not data or data[:2] in (b"\xff\xfe", b"\xfe\xff"):
        return False
    return b"\x00" in data[:8000]


def split_lines(text):
    if text == "":
        return []
    lines = text.split("\n")
    if lines[-1] == "":
        lines.pop()
    return [l[:-1] if l.endswith("\r") else l for l in lines]


def run(cmd, cwd):
    try:
        p = subprocess.run(cmd, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except FileNotFoundError:
        sys.exit("error: command not found: %s" % cmd[0])
    return p.returncode, p.stdout, p.stderr.decode("utf-8", "replace")


def slash(p):
    return p.replace("\\", "/")


# ---------------------------------------------------------------- working copies
def marker(d):
    if os.path.exists(os.path.join(d, ".svn")):
        return "svn"
    if os.path.exists(os.path.join(d, ".git")):
        return "git"
    return None


def detect_up(d):
    cur = os.path.abspath(d)
    for _ in range(40):
        m = marker(cur)
        if m:
            return m
        up = os.path.dirname(cur)
        if up == cur:
            return None
        cur = up
    return None


def find_roots(folders, main, depth):
    found = []
    for folder in folders:
        own = marker(folder)
        if own:
            found.append((folder, own))
            continue
        inside, level = [], [folder]
        for _ in range(depth):
            nxt = []
            for d in level:
                try:
                    names = sorted(n for n in os.listdir(d) if os.path.isdir(os.path.join(d, n)))
                except OSError:
                    names = []
                for n in names:
                    if n.startswith(".") or n == "node_modules":
                        continue
                    sub = os.path.join(d, n)
                    v = marker(sub)
                    if v:
                        inside.append((sub, v))
                    else:
                        nxt.append(sub)
            level = nxt
        found.extend(inside if inside else [(folder, detect_up(folder))])
    roots, seen = [], set()
    for d, vcs in found:
        d = os.path.abspath(d)
        if d in seen or not vcs:
            continue
        seen.add(d)
        prefix = slash(os.path.relpath(d, main))
        if prefix == ".":
            prefix = ""
        if prefix.startswith(".."):
            prefix = os.path.basename(d)
        roots.append({"name": prefix or os.path.basename(d), "dir": d, "prefix": prefix, "vcs": vcs})
    return sorted(roots, key=lambda r: r["name"])


class Git:
    def __init__(self, d, scope):
        self.dir, self.scope, self.staged, self.untracked = d, scope, False, set()

    def git(self, *args):
        return run(["git", "-c", "core.quotepath=off", *args], self.dir)

    @staticmethod
    def _names(out):
        parts, res, i = out.decode("utf-8", "replace").split("\0"), [], 0
        while i < len(parts) - 1:
            code = parts[i]
            i += 1
            if not code:
                continue
            if code[0] in "RC":
                res.append({"path": slash(parts[i + 1]), "status": "renamed" if code[0] == "R" else "copied", "orig": slash(parts[i])})
                i += 2
            else:
                res.append({"path": slash(parts[i]), "status": {"A": "added", "D": "deleted"}.get(code[0], "modified")})
                i += 1
        return res

    def changes(self):
        lst = []
        if self.scope != "working":
            lst = self._names(self.git("diff", "--cached", "--name-status", "-z", "-M", "--relative")[1])
        self.staged = self.scope == "staged" or (self.scope == "auto" and bool(lst))
        if not self.staged:
            has_head = self.git("rev-parse", "--verify", "-q", "HEAD")[0] == 0
            args = ("diff", "HEAD", "--name-status", "-z", "-M", "--relative") if has_head else ("diff", "--cached", "--name-status", "-z", "--relative")
            lst = self._names(self.git(*args)[1])
            known = {c["path"] for c in lst}
            for p in self.git("ls-files", "--others", "--exclude-standard", "-z")[1].decode("utf-8", "replace").split("\0"):
                if p and slash(p) not in known:
                    self.untracked.add(slash(p))
                    lst.append({"path": slash(p), "status": "added"})
        return lst

    def new(self, c):
        if c["status"] == "deleted":
            return None
        if self.staged:
            code, out, _ = self.git("show", ":./" + c["path"])
            if code == 0:
                return out
        try:
            with open(os.path.join(self.dir, c["path"]), "rb") as f:
                return f.read()
        except OSError:
            return None

    def old(self, c):
        if c["status"] == "added":
            return None
        code, out, _ = self.git("show", "HEAD:./" + c.get("orig", c["path"]))
        return out if code == 0 else None

    def diff(self, c, context):
        if c["path"] in self.untracked:
            return None
        paths = [c["orig"], c["path"]] if c.get("orig") else [c["path"]]
        base = ["-U%d" % context, "--no-color", "--no-ext-diff", "--no-textconv", "-M", "--relative", "--", *paths]
        code, out, _ = self.git("diff", "--cached", *base) if self.staged else self.git("diff", "HEAD", *base)
        return out if code == 0 else None


class Svn:
    def __init__(self, d, changelist):
        self.dir, self.changelist = d, changelist

    def svn(self, *args):
        return run(["svn", "--non-interactive", *args], self.dir)

    def changes(self):
        code, out, err = self.svn("status", "--xml")
        if code != 0:
            sys.exit("error: svn status failed in %s: %s" % (self.dir, err.strip()))
        xml = out.decode("utf-8", "replace")
        if self.changelist:
            m = re.search(r'<changelist\s+name="%s">([\s\S]*?)</changelist>' % re.escape(self.changelist), xml)
            xml = m.group(1) if m else ""
        res = []
        for m in re.finditer(r'<entry\s+path="([^"]*)"\s*>([\s\S]*?)</entry>', xml):
            st = re.search(r"<wc-status\b([^>]*)>", m.group(2))
            st = st.group(1) if st else ""
            item = re.search(r'\bitem="([^"]*)"', st)
            item = item.group(1) if item else ""
            path = slash(m.group(1).replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"').replace("&apos;", "'").replace("&amp;", "&"))
            if item in ("modified", "conflicted", "replaced"):
                status = "modified"
            elif item == "added":
                status = "copied" if 'copied="true"' in st else "added"
            elif item == "deleted":
                # a deleted directory is one status entry; `svn info -R` lists its files
                info = self.svn("info", "--xml", "-R", path)[1].decode("utf-8", "replace")
                found = [re.search(r'\bpath="([^"]*)"', t) for t in re.findall(r"<entry\b([^>]*)>", info) if 'kind="file"' in t]
                for f in ([slash(m.group(1)) for m in found if m] or ([] if info else [path])):
                    res.append({"path": f, "status": "deleted"})
                continue
            else:
                continue
            full = os.path.join(self.dir, path)
            if status != "deleted" and (not os.path.exists(full) or os.path.isdir(full)):
                continue
            res.append({"path": path, "status": status})
        return res

    def new(self, c):
        if c["status"] == "deleted":
            return None
        try:
            with open(os.path.join(self.dir, c["path"]), "rb") as f:
                return f.read()
        except OSError:
            return None

    def old(self, c):
        if c["status"] == "added":
            return None
        code, out, _ = self.svn("cat", "-r", "BASE", c["path"])
        return out if code == 0 else None

    def diff(self, c, context):
        # Plain `svn diff` (what the extension runs) has 3 lines of context. Another size needs
        # `-x -U<N>`, which Subversion older than 1.9 rejects; then the default is good enough.
        if context != 3:
            code, out, _ = self.svn("diff", "--internal-diff", "-x", "-U%d" % context, c["path"])
            if code == 0 and out:
                return out
        code, out, _ = self.svn("diff", "--internal-diff", c["path"])
        return out if code == 0 and out else None


# ---------------------------------------------------------------- changed lines
def parse_diff(text):
    """Changed lines of one file in diff order: dicts with t (+/-), s, o, n, block, before, after;
    plus the hunks with numbered lines for printing. Returns (entries, hunks) or None when there is no hunk."""
    lines = text.split("\n")
    entries, hunks = [], []
    o = n = 1
    block = 0
    fresh = True  # the next changed line starts a new block
    i = 0
    seen = False
    while i < len(lines):
        m = HUNK.match(lines[i])
        i += 1
        if not m:
            continue
        seen = True
        o_start, o_len = int(m.group(1)), 1 if m.group(2) is None else int(m.group(2))
        n_start, n_len = int(m.group(3)), 1 if m.group(4) is None else int(m.group(4))
        first_o = o_start + 1 if o_len == 0 else o_start
        first_n = n_start + 1 if n_len == 0 else n_start
        if first_n > n and first_o > o:  # context lies between this hunk and the previous one
            fresh = True
        o, n = max(o, first_o), max(n, first_n)
        hunk = []
        rem_o, rem_n = o_len, n_len
        while i < len(lines) and (rem_o > 0 or rem_n > 0):
            l = lines[i]
            if l.endswith("\r"):
                l = l[:-1]
            t = l[:1]
            if t == "\\":
                i += 1
                continue
            if t == "+" and rem_n > 0:
                if fresh:
                    block, fresh = block + 1, False
                entries.append({"t": "+", "s": l[1:], "o": None, "n": n, "block": block})
                hunk.append(("+", None, n, l[1:]))
                n += 1
                rem_n -= 1
            elif t == "-" and rem_o > 0:
                if fresh:
                    block, fresh = block + 1, False
                entries.append({"t": "-", "s": l[1:], "o": o, "n": None, "block": block, "before": n - 1, "after": n})
                hunk.append(("-", o, None, l[1:]))
                o += 1
                rem_o -= 1
            elif (t == " " or l == "") and rem_o > 0 and rem_n > 0:
                hunk.append((" ", o, n, l[1:]))
                fresh = True
                o += 1
                n += 1
                rem_o -= 1
                rem_n -= 1
            else:
                break
            i += 1
        hunks.append(hunk)
    return (entries, hunks) if seen else None


def fits(entries, old_count, new_count):
    return old_count + sum(1 if e["t"] == "+" else -1 for e in entries) == new_count


def whole_file(lines, t):
    """Entries for a file that is all added or all deleted (no usable VCS diff)."""
    es = []
    for k, s in enumerate(lines, 1):
        e = {"t": t, "s": s, "o": k if t == "-" else None, "n": k if t == "+" else None, "block": 1}
        if t == "-":
            e.update(before=0, after=1)
        es.append(e)
    return es, [[(t, e["o"], e["n"], e["s"]) for e in es]]


def own_diff(old_lines, new_lines, context):
    """Entries and hunks computed from the content, for a file whose VCS diff is missing or does not fit."""
    import difflib
    entries, hunks, block = [], [], 0
    for group in difflib.SequenceMatcher(None, old_lines, new_lines, autojunk=False).get_grouped_opcodes(max(context, 0)):
        hunk = []
        for tag, i1, i2, j1, j2 in group:
            if tag == "equal":
                hunk.extend((" ", i1 + k + 1, j1 + k + 1, new_lines[j1 + k]) for k in range(i2 - i1))
                continue
            block += 1
            for k in range(i1, i2):
                entries.append({"t": "-", "s": old_lines[k], "o": k + 1, "n": None, "block": block, "before": j1, "after": j1 + 1})
                hunk.append(("-", k + 1, None, old_lines[k]))
            for k in range(j1, j2):
                entries.append({"t": "+", "s": new_lines[k], "o": None, "n": k + 1, "block": block})
                hunk.append(("+", None, k + 1, new_lines[k]))
        hunks.append(hunk)
    return entries, hunks


def in_range(v, r):
    return v is not None and bool(r) and r.get("od") is not None and r["od"] <= v <= r.get("do", r["od"])


def map_pieces(entries, pieces):
    """The same assignment as mapPieces() in the extension. Returns owner index (into leaves) per entry and the leaves."""
    parents = {p.get("rodic") for p in pieces if p.get("rodic")}
    leaves = [p for p in pieces if p["id"] not in parents]
    owner = [-1] * len(entries)
    for k, p in enumerate(leaves):
        old = p.get("radky") if p.get("strana") == "stara" else p.get("stare")
        new = None if p.get("strana") == "stara" else p.get("radky")
        for i, e in enumerate(entries):
            if owner[i] >= 0:
                continue
            if (e["t"] == "+" and in_range(e["n"], new)) or (e["t"] == "-" and in_range(e["o"], old)):
                owner[i] = k
    for i, e in enumerate(entries):
        if e["t"] != "-" or owner[i] >= 0:
            continue
        for k, p in enumerate(leaves):
            r = p.get("radky")
            if p.get("strana") != "stara" and r and r.get("od") is not None and r["od"] <= e["before"] and e["after"] <= r.get("do", r["od"]):
                owner[i] = k
                break
    for i, e in enumerate(entries):
        if e["t"] != "-" or owner[i] >= 0:
            continue
        found = -1
        j = i + 1
        while j < len(entries) and entries[j]["block"] == e["block"] and found < 0:
            if owner[j] >= 0:
                found = owner[j]
            j += 1
        j = i - 1
        while j >= 0 and entries[j]["block"] == e["block"] and found < 0:
            if owner[j] >= 0:
                found = owner[j]
            j -= 1
        if found >= 0:
            owner[i] = found
    return owner, leaves


def fingerprint(entries):
    return hashlib.sha256("\n".join(e["t"] + e["s"] for e in entries).encode("utf-8")).hexdigest()


# ---------------------------------------------------------------- xlsx (values and formulas only)
def read_xlsx(data):
    import io
    sheets = {}
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
        names = z.namelist()
        text = lambda n: z.read(n).decode("utf-8", "replace") if n in names else ""
        unx = lambda s: s.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"').replace("&apos;", "'").replace("&amp;", "&")
        shared = ["".join(unx(t) for t in re.findall(r"<t\b[^>]*>([\s\S]*?)</t>", si)) for si in re.findall(r"<si\b[^>]*>([\s\S]*?)</si>", text("xl/sharedStrings.xml"))]
        rels = {}
        for tag in re.findall(r"<Relationship\b[^>]*>", text("xl/_rels/workbook.xml.rels")):
            rid, target = re.search(r'\bId="([^"]*)"', tag), re.search(r'\bTarget="([^"]*)"', tag)
            if rid and target:
                rels[rid.group(1)] = target.group(1).lstrip("/") if target.group(1).startswith("/") else "xl/" + target.group(1)
        for tag in re.findall(r"<sheet\b[^>]*>", text("xl/workbook.xml")):
            name, rid = re.search(r'\bname="([^"]*)"', tag), re.search(r'\br:id="([^"]*)"', tag)
            cells = {}
            for attrs, inner in re.findall(r"<c\b([^>]*?)(?:/>|>([\s\S]*?)</c>)", text(rels.get(rid.group(1), "") if rid else "")):
                ref, typ = re.search(r'\br="([^"]*)"', attrs), re.search(r'\bt="([^"]*)"', attrs)
                v, f = re.search(r"<v\b[^>]*>([\s\S]*?)</v>", inner), re.search(r"<f\b[^>]*?(?:/>|>([\s\S]*?)</f>)", inner)
                val = v.group(1) if v else ""
                if typ and typ.group(1) == "s" and val.isdigit() and int(val) < len(shared):
                    val = shared[int(val)]
                elif typ and typ.group(1) == "inlineStr":
                    val = "".join(re.findall(r"<t\b[^>]*>([\s\S]*?)</t>", inner))
                val = unx(val)
                if f and f.group(1):
                    val = "=%s (%s)" % (unx(f.group(1)), val)
                if ref and val != "":
                    cells[ref.group(1)] = val
            sheets[unx(name.group(1)) if name else "?"] = cells
    except Exception as e:  # noqa: BLE001 - any broken workbook is reported the same way
        return None, str(e)
    return sheets, None


def xlsx_changes(old, new):
    a, err_a = read_xlsx(old) if old else ({}, None)
    b, err_b = read_xlsx(new) if new else ({}, None)
    if a is None or b is None:
        return None, err_a or err_b
    out = []
    for name in list(b) + [n for n in a if n not in b]:
        if name not in a:
            out.append((name, "new sheet", []))
        elif name not in b:
            out.append((name, "removed sheet", []))
        else:
            ca, cb = a[name], b[name]
            key = lambda r: (int(re.sub(r"\D", "", r) or 0), re.sub(r"\d", "", r))
            diff = [(r, ca.get(r, ""), cb.get(r, "")) for r in sorted(set(ca) | set(cb), key=key) if ca.get(r, "") != cb.get(r, "")]
            if diff:
                out.append((name, "changed", diff))
    return out, None


# ---------------------------------------------------------------- collecting
def main_dir(args):
    """The same rule as the extension: one folder is the main directory itself; several folders share the
    directory of the .code-workspace file when they all lie under it, otherwise their common parent."""
    folders = [os.path.abspath(f) for f in (args.folder or [])]
    if not folders and os.environ.get("COPY_AGENT_ROOTS"):
        folders = [os.path.abspath(f) for f in os.environ["COPY_AGENT_ROOTS"].split(os.pathsep) if f]
    if args.main:
        main = os.path.abspath(args.main)
    elif len(folders) > 1:
        main = None
        ws_file = os.environ.get("COPY_AGENT_WORKSPACE_FILE")
        try:
            if ws_file:
                d = os.path.dirname(os.path.abspath(ws_file))
                if all(not os.path.relpath(f, d).startswith("..") for f in folders):
                    main = d
            if main is None:
                main = os.path.commonpath(folders)
                if os.path.dirname(main) == main:  # only the drive root in common
                    main = folders[0]
        except ValueError:  # folders on different drives
            main = folders[0]
    else:
        main = folders[0] if folders else os.getcwd()
    return main, folders or [main]


def git_exclude(main):
    """Keep .review/ out of `git status` through the local .git/info/exclude (never committed)."""
    try:
        p = subprocess.run(["git", "rev-parse", "--git-path", "info/exclude"], cwd=main, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        if p.returncode != 0:
            return
        path = os.path.join(main, p.stdout.decode("utf-8", "replace").strip())
        cur = ""
        if os.path.exists(path):
            with open(path, encoding="utf-8", errors="replace") as fh:
                cur = fh.read()
        if any(l.strip().strip("/") == ".review" for l in cur.splitlines()):
            return
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "a", encoding="utf-8", newline="\n") as fh:
            fh.write(("" if not cur or cur.endswith("\n") else "\n") + "# Review změn: data review se necommitují\n.review/\n")
    except OSError:
        pass


def collect(args):
    main, folders = main_dir(args)
    files = []
    roots = find_roots(folders, main, args.depth)
    for root in roots:
        prov = Git(root["dir"], args.scope) if root["vcs"] == "git" else Svn(root["dir"], args.changelist)
        for c in sorted(prov.changes(), key=lambda c: c["path"]):
            path = (root["prefix"] + "/" if root["prefix"] else "") + c["path"]
            if path == ".review" or path.startswith(".review/") or "/.review/" in path:
                continue
            f = {"path": path, "rel": c["path"], "root": root["name"], "vcs": root["vcs"], "status": c["status"], "kind": "text", "entries": [], "hunks": []}
            if c.get("orig"):
                f["orig"] = (root["prefix"] + "/" if root["prefix"] else "") + c["orig"]
            old, new = prov.old(c), prov.new(c)
            if re.search(r"\.(xlsx|xlsm)$", path, re.I):
                f["kind"] = "xlsx"
                f["sheets"], f["error"] = xlsx_changes(old, new)
                if f["sheets"] is None:
                    f["kind"] = "binary"
            elif is_binary(old) or is_binary(new) or max(len(old or b""), len(new or b"")) > 4 * 1024 * 1024:
                f["kind"] = "binary"
            else:
                old_lines, new_lines = split_lines(decode(old, args.encoding)), split_lines(decode(new, args.encoding))
                raw = prov.diff(c, args.context)
                parsed = parse_diff(decode(raw, args.encoding)) if raw else None
                if parsed and fits(parsed[0], len(old_lines), len(new_lines)):
                    f["entries"], f["hunks"] = parsed
                elif not old_lines:
                    f["entries"], f["hunks"] = whole_file(new_lines, "+")
                elif not new_lines:
                    f["entries"], f["hunks"] = whole_file(old_lines, "-")
                else:
                    # The extension falls back to its own diff as well. The two may split a change
                    # differently, so pieces still map by line numbers but get no fingerprint.
                    f["entries"], f["hunks"] = own_diff(old_lines, new_lines, args.context)
                    f["approx"] = True
            files.append(f)
    return main, roots, files


def in_paths(f, paths):
    return not paths or any(f["path"] == p or f["path"].startswith(p + "/") for p in paths)


def listing(main, roots, files, args):
    """The numbered listing of every change, as lines of text."""
    plus = lambda f: sum(1 for e in f["entries"] if e["t"] == "+")
    minus = lambda f: sum(1 for e in f["entries"] if e["t"] == "-")
    out = ["# Changes for review. Main directory: %s" % slash(main),
           "# Working copies: %s" % (", ".join("%s (%s)" % (r["name"], r["vcs"]) for r in roots) or "none found")]
    if args.path:
        out.append("# Only: %s" % ", ".join(args.path))
    if not files:
        return out + ["", "No changes."]
    out += ["# %d files, +%d -%d changed lines. Every changed line has to end up in a piece." % (len(files), sum(map(plus, files)), sum(map(minus, files))),
            "# A changed line starts with '+N' (added, N = its NEW line number in the file) or '-N' (removed, N = its OLD",
            "# line number); ' O/N' is unchanged context. Any other numbering is added by the tool that shows you this text.",
            "# Files:"]
    for f in files:
        blocks = len({e["block"] for e in f["entries"]})
        what = "binary" if f["kind"] == "binary" else "workbook" if f["kind"] == "xlsx" else "+%d -%d in %d %s" % (plus(f), minus(f), blocks, "block" if blocks == 1 else "blocks")
        out.append("#   %s [%s] %s" % (f["path"], f["status"], what))
    for f in files:
        out.append("")
        out.append("=== %s [%s, %s%s] +%d -%d" % (f["path"], f["status"], f["vcs"], ", from " + f["orig"] if f.get("orig") else "", plus(f), minus(f)))
        if f["kind"] == "binary":
            out.append("(binary or too large: do not create a piece for it, the extension shows it on its own)")
            continue
        if f["kind"] == "xlsx":
            for name, state, cells in f["sheets"] or []:
                out.append('sheet "%s": %s%s' % (name, state, " (%d cells)" % len(cells) if cells else ""))
                for ref, a, b in cells[:40]:
                    out.append("  %s: %s -> %s" % (ref, a or "(empty)", b or "(empty)"))
                if len(cells) > 40:
                    out.append("  ... %d more cells" % (len(cells) - 40))
            if not f["sheets"]:
                out.append("(no cell values or formulas changed; formatting only)")
            continue
        if f.get("approx"):
            out.append("(%s gave no usable diff of this file; the changes below are computed from its content)" % f["vcs"])
        shown, total = 0, len(f["entries"])
        full = lambda: bool(args.max_lines) and shown >= args.max_lines and shown < total
        for hunk in f["hunks"]:
            if full():
                break
            out.append("@@")
            for t, o, n, text in hunk:
                if full():
                    break
                if t == " ":
                    out.append(" %5d/%-5d %s" % (o, n, text))
                else:
                    out.append("%s%-11d %s" % (t, n if t == "+" else o, text))
                    shown += 1
        if full():
            out.append("... %d more changed lines of this file are not shown (--max-lines %d); print them with: diff --path %s --max-lines 0%s"
                       % (total - shown, args.max_lines, f["path"], ", or read the file, its line numbers are the same" if f["status"] == "added" else ""))
    return out


def cmd_diff(args):
    main, roots, files = collect(args)
    args.path = [slash(p).strip("/") for p in args.path or []]
    target = os.path.abspath(args.out) if args.out else None
    # the listing file itself is not a change to review
    files = [f for f in files if in_paths(f, args.path) and not (target and os.path.normcase(os.path.join(main, f["path"])) == os.path.normcase(target))]
    lines = listing(main, roots, files, args)
    if not target:
        print("\n".join(lines))
        return 0
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, "w", encoding="utf-8", newline="\n") as fh:
        fh.write("\n".join(lines) + "\n")
    print("Listing of %d changed files written to %s: %d lines, %d characters." % (len(files), slash(args.out), len(lines), sum(len(l) + 1 for l in lines)))
    print("Read ALL %d lines of it before you write any piece (in line ranges when your tool limits the size)." % len(lines))
    return 0


def plain(v):
    return "".join(ch for ch in unicodedata.normalize("NFD", str(v or "").strip().lower()) if not unicodedata.combining(ch))


def severity(v):
    s = plain(v)
    if s.startswith("vys") or s in ("high", "critical", "kriticka", "blocker"):
        return "vysoka"
    if s.startswith("str") or s in ("medium", "moderate"):
        return "stredni"
    if s.startswith("niz") or s in ("low", "minor", "info"):
        return "nizka"
    return None


def piece_at(lines_of, ids, line):
    """The leaf piece (one of ids) a line number points into: its added line, else its span of lines."""
    for pid in ids:
        if any(e["t"] == "+" and e["n"] == line for e in lines_of.get(pid, [])):
            return pid
    for pid in ids:
        new = [e["n"] for e in lines_of.get(pid, []) if e["n"] is not None]
        old = [e["o"] for e in lines_of.get(pid, []) if e["o"] is not None]
        span = new or old
        if span and min(span) <= line <= max(span):
            return pid
    return None


def check_findings(data, args, files, by_path, pieces, parents, lines_of, file_of, main, roots, errors, warnings):
    """Validates "review" and "nalezy" (the findings of a full review) and normalizes them in place."""
    review, findings = data.get("review"), data.get("nalezy")
    if args.review:
        if not isinstance(review, dict) or not str(review.get("zaver", "")).strip():
            errors.append('--review: "review": {"zaver": "<the verdict in one to three sentences>"} is missing')
        if not isinstance(findings, list):
            errors.append('--review: "nalezy" is missing; it is [] when you found no problem')
    if findings is None:
        return
    if not isinstance(findings, list):
        errors.append('"nalezy" must be a list')
        return
    leaves = [p["id"] for p in pieces if p.get("id") and p["id"] not in parents]
    used = {str(n.get("id")).strip() for n in findings if isinstance(n, dict) and n.get("id")}
    seen, auto = set(), 0
    for n in findings:
        if not isinstance(n, dict):
            errors.append("nalezy: every finding is an object")
            continue
        nid = re.sub(r"\s+", "-", str(n.get("id") or "").strip())
        while not nid:
            auto += 1
            nid = "N%d" % auto if "N%d" % auto not in used else ""
        if nid in seen:
            errors.append("finding %s: duplicate id" % nid)
        seen.add(nid)
        n["id"] = nid
        level = severity(n.get("zavaznost"))
        if not level:
            errors.append("finding %s: zavaznost must be vysoka, stredni or nizka" % nid)
        else:
            n["zavaznost"] = level
        for key, what in (("titulek", "the problem in a few words"), ("popis", "what is wrong and why it matters")):
            if not str(n.get(key, "")).strip():
                errors.append("finding %s: missing %s (%s)" % (nid, key, what))
        line = n.get("radek")
        if line is not None:
            try:
                line = int(line)
            except (TypeError, ValueError):
                line = 0
            if line < 1:
                errors.append("finding %s: radek must be a line number" % nid)
                line = None
            n["radek"] = line
        kus = n.get("kus")
        if kus:
            kus = n["kus"] = str(kus)
            if kus in parents:
                errors.append("finding %s: kus %s is a parent piece; name the leaf piece the finding is about" % (nid, kus))
            elif kus not in leaves:
                errors.append("finding %s: unknown piece %s" % (nid, kus))
            elif not n.get("soubor") and kus in file_of:
                n["soubor"] = file_of[kus]["path"]
        if n.get("soubor"):
            n["soubor"] = slash(str(n["soubor"]))
            if n["soubor"] not in by_path and not os.path.isfile(on_disk(main, roots, n["soubor"])):
                hint = [f["path"] for f in files if f["path"].endswith("/" + n["soubor"]) or f["rel"] == n["soubor"]]
                errors.append("finding %s: file %s does not exist%s" % (nid, n["soubor"], " (did you mean %s?)" % hint[0] if hint else ""))
            elif not kus and line:
                # a finding given only by file and line belongs to the piece that changes that line
                hit = piece_at(lines_of, [pid for pid in leaves if pid in file_of and file_of[pid]["path"] == n["soubor"]], line)
                if hit:
                    n["kus"] = hit
        elif line and not kus:
            warnings.append("finding %s: radek without kus or soubor says nothing; it is reported for the whole change" % nid)


def excerpt(f, own, line, around=3):
    """A few lines of the diff a finding points at, as (t, number, text): around its line, else the start of its piece."""
    if line:
        for removed in (False, True):  # a NEW line number first, then the OLD number of a removed line
            for hunk in f["hunks"]:
                for j, (t, o, n, _text) in enumerate(hunk):
                    if (t == "-" and o == line) if removed else (t != "-" and n == line):
                        return [(t2, o2 if t2 == "-" else n2, s2) for t2, o2, n2, s2 in hunk[max(0, j - around):j + around + 1]]
    return [(e["t"], e["o"] if e["t"] == "-" else e["n"], e["s"]) for e in own[:2 * around + 1]]


def render_review(data, files, pieces, parents, lines_of, file_of, main, roots):
    """The review as a readable Markdown report: verdict, table of findings, every finding with its code, the plan."""
    md_dir = os.path.join(main, ".review")
    by_id = {p["id"]: p for p in pieces if p.get("id")}
    parent_of = {p["id"]: p.get("rodic") for p in pieces if p.get("id")}
    step_of = {}
    for i, st in enumerate(data.get("plan") or [], 1):
        for pid in st.get("kusy", []):
            step_of.setdefault(pid, (i, str(st.get("nazev") or "").strip()))

    def step(pid):
        for _ in range(10):
            if pid in step_of:
                return step_of[pid]
            pid = parent_of.get(pid)
            if not pid:
                break
        return None

    def link(path, line):
        text = "`%s%s`" % (path, ":%d" % line if line else "")
        full = on_disk(main, roots, path)
        if not os.path.isfile(full):  # a file this change deletes
            return text
        return "[%s](%s%s)" % (text, urllib.parse.quote(slash(os.path.relpath(full, md_dir))), "#L%d" % line if line else "")

    def span(pid):
        own = lines_of.get(pid) or []
        new = [e["n"] for e in own if e["n"] is not None]
        nums = new or [e["o"] for e in own if e["o"] is not None]
        if not nums:
            return ""
        return (" ř. " if new else " původní ř. ") + (str(min(nums)) if min(nums) == max(nums) else "%d–%d" % (min(nums), max(nums)))

    cell = lambda v: re.sub(r"\s+", " ", str(v or "")).replace("|", "\\|").strip()
    findings = sorted(data.get("nalezy") or [], key=lambda n: SEVERITIES.index(n["zavaznost"]))
    of_piece = {}
    for n in findings:
        of_piece.setdefault(n.get("kus"), []).append(n["id"])
    leaves = [p for p in pieces if p.get("id") and p["id"] not in parents]
    title = str((data.get("souhrn") or {}).get("titulek") or "").strip() or "necommitnuté změny"
    out = ["# Review změn: %s" % title, "",
           "%s · souborů: %d · kusů: %d · kroků plánu: %d" % (str(data.get("vytvoreno", ""))[:16].replace("T", " "), len(files), len(leaves), len(data.get("plan") or [])), ""]
    verdict = str((data.get("review") or {}).get("zaver") or "").strip()
    if verdict:
        out += ["**Závěr:** %s" % verdict, ""]
    if not findings:
        out += ["**Nálezy:** žádné.", ""]
    else:
        count = lambda level: sum(1 for n in findings if n["zavaznost"] == level)
        out += ["**Nálezy: %d** (%s)" % (len(findings), ", ".join("%s %d" % (SEVERITY_CS[l], count(l)) for l in SEVERITIES)), "",
                "| # | Závažnost | Nález | Kde |", "| --- | --- | --- | --- |"]
        for n in findings:
            where = link(n["soubor"], n.get("radek")) if n.get("soubor") else "celá změna"
            out.append("| %s | %s | %s | %s |" % (n["id"], SEVERITY_CS[n["zavaznost"]], cell(n.get("titulek")), where))
        out += ["", "## Nálezy", ""]
        for n in findings:
            out += ["### %s · %s · %s" % (n["id"], SEVERITY_CS[n["zavaznost"]], cell(n.get("titulek"))), ""]
            where = [link(n["soubor"], n.get("radek"))] if n.get("soubor") else ["celá změna"]
            kus = by_id.get(n.get("kus"))
            if kus:
                where.append("kus „%s“" % cell(kus.get("titulek") or kus["id"]))
                st = step(kus["id"])
                if st:
                    where.append("krok %d %s" % st)
            out += ["**Kde:** %s" % " · ".join(where), "", str(n.get("popis") or "").strip(), ""]
            if str(n.get("navrh") or "").strip():
                out += ["**Návrh:** %s" % str(n["navrh"]).strip(), ""]
            f = file_of.get(n.get("kus"))
            rows = excerpt(f, lines_of.get(n.get("kus")) or [], n["radek"]) if f and f["path"] == n.get("soubor") and n.get("radek") else []
            if rows:
                fence = "~~~" if any("```" in r[2] for r in rows) else "```"
                out += [fence + "diff"] + ["%s%5s  %s" % (t, num if num is not None else "", text[:200]) for t, num, text in rows] + [fence, ""]
    out += ["## Plán revize", ""]
    shown = set()

    def piece_line(p):
        shown.add(p["id"])
        bits = [cell(p.get("titulek") or p["id"]), "`%s`%s" % (p.get("soubor", ""), span(p["id"]))]
        risk = (p.get("riziko") or {}).get("uroven")
        if risk in ("stredni", "vysoke"):
            bits.append("riziko %s" % RISK_CS[risk])
        if of_piece.get(p["id"]):
            bits.append("nálezy: %s" % ", ".join(of_piece[p["id"]]))
        return "   - " + " · ".join(bits)

    def expand(pid, depth=0):
        if pid not in parents:
            return [by_id[pid]] if pid in by_id else []
        return [] if depth > 8 else [q for c in pieces if c.get("rodic") == pid and c.get("id") for q in expand(c["id"], depth + 1)]

    for i, st in enumerate(data.get("plan") or [], 1):
        why = str(st.get("proc") or "").strip()
        out.append("%d. **%s**%s" % (i, cell(st.get("nazev") or "Krok %d" % i), ": " + why if why else ""))
        out += [piece_line(p) for pid in st.get("kusy", []) for p in expand(pid) if p["id"] not in shown]
    rest = [p for p in leaves if p["id"] not in shown]
    if rest:
        out.append("%d. **%s**" % (len(data.get("plan") or []) + 1, "Formátování a kusy mimo plán"))
        out += [piece_line(p) for p in rest]
    return out


def on_disk(main, roots, path):
    """Absolute path of a file given relative to the main directory (a working copy outside it has its name as prefix)."""
    best = None
    for r in roots:
        if r["prefix"] and path.startswith(r["prefix"] + "/") and (best is None or len(r["prefix"]) > len(best["prefix"])):
            best = r
    return os.path.join(best["dir"], path[len(best["prefix"]) + 1:]) if best else os.path.join(main, path)


def cmd_check(args):
    main, roots, files = collect(args)
    target = os.path.join(main, ".review", "agent.json")
    path = os.path.abspath(args.file) if args.file else target
    try:
        with open(path, encoding="utf-8-sig") as fh:
            data = json.load(fh)
    except OSError as e:
        print("ERROR: cannot read %s: %s" % (path, e))
        return 1
    except ValueError as e:
        print("ERROR: %s is not valid JSON: %s" % (path, e))
        return 1
    # the validated file itself is not a change to review
    files = [f for f in files if os.path.normcase(os.path.join(main, f["path"])) != os.path.normcase(path)]
    errors, warnings = [], []
    # A change nobody described ends up in the extension as "outside the agent's plan". That is an
    # error unless the user narrowed the scope of the review (--partial).
    gap = warnings if args.partial else errors
    pieces = data.get("kusy")
    if not isinstance(pieces, list) or not pieces:
        print('ERROR: "kusy" must be a non-empty list')
        return 1
    by_path = {f["path"]: f for f in files}
    ids = set()
    for p in pieces:
        pid = p.get("id")
        if not pid or not p.get("soubor"):
            errors.append("piece without id or soubor: %s" % json.dumps(p, ensure_ascii=False)[:120])
            continue
        if pid in ids:
            errors.append("duplicate id %s" % pid)
        ids.add(pid)
        p["soubor"] = slash(p["soubor"])
        if p["soubor"] not in by_path:
            hint = [f["path"] for f in files if f["path"].endswith("/" + p["soubor"]) or f["rel"] == p["soubor"]]
            errors.append("%s: file %s is not among the changes%s" % (pid, p["soubor"], " (did you mean %s?)" % hint[0] if hint else ""))
        if p.get("rodic") and p["rodic"] not in {q.get("id") for q in pieces if q.get("soubor") == p.get("soubor")}:
            errors.append("%s: rodic %s is not a piece of the same file" % (pid, p["rodic"]))
        risk = p.get("riziko")
        if risk:
            level = "".join(ch for ch in unicodedata.normalize("NFD", str(risk.get("uroven", "")).lower()) if not unicodedata.combining(ch))
            level = {"high": "vysoke", "medium": "stredni", "low": "nizke"}.get(level, level)
            if level not in RISKS:
                errors.append("%s: riziko.uroven must be nizke, stredni or vysoke" % pid)
            else:
                risk["uroven"] = level
                if level != "nizke" and not str(risk.get("duvod", "")).strip():
                    warnings.append("%s: riziko %s without duvod" % (pid, level))
        if not str(p.get("titulek", "")).strip():
            warnings.append("%s: missing titulek" % pid)
    covered_total = changed_total = 0
    lines_of, file_of = {}, {}  # leaf piece id -> its changed lines, its file
    for f in files:
        mine = [p for p in pieces if p.get("soubor") == f["path"] and p.get("id")]
        for p in mine:
            file_of[p["id"]] = f
        if f["kind"] == "binary":
            for p in mine:
                warnings.append("%s: %s is binary or too large; the extension shows it on its own and ignores this piece" % (p["id"], f["path"]))
            continue
        if f["kind"] == "xlsx":
            sheet_names = [name for name, _s, _c in f["sheets"] or []]
            for p in mine:
                if p.get("list") not in sheet_names:
                    errors.append('%s: a piece of a workbook needs "list" with the name of a changed sheet (%s)' % (p["id"], ", ".join(sheet_names) or "no sheet changed"))
            for name, _state, _cells in f["sheets"] or []:
                if not any(p.get("list") == name for p in mine):
                    gap.append('%s: sheet "%s" has changes but no piece with "list": "%s"' % (f["path"], name, name))
            continue
        if f["kind"] != "text" or not f["entries"]:
            continue
        owner, leaves = map_pieces(f["entries"], mine)
        changed_total += len(owner)
        for k, p in enumerate(leaves):
            own = lines_of[p["id"]] = [e for i, e in enumerate(f["entries"]) if owner[i] == k]
            if not own:
                errors.append("%s: covers no changed line of %s (radky = NEW line numbers of '+' lines, stare = OLD numbers of '-' lines)" % (p["id"], f["path"]))
            elif f.get("approx"):
                p.pop("otisk", None)  # no diff from the VCS to take the fingerprint from
            else:
                p["otisk"] = fingerprint(own)
        # Uncovered lines of a block that differ only in whitespace are no gap: the extension makes
        # a formatting piece of them by itself, the same way as for "sum": true.
        blocks = {}
        for i, e in enumerate(f["entries"]):
            if owner[i] < 0:
                blocks.setdefault(e["block"], []).append(e)
        squash = lambda es, t: "".join(re.sub(r"\s+", "", e["s"]) for e in es if e["t"] == t)
        loose = [e for es in blocks.values() if squash(es, "+") != squash(es, "-") for e in es]
        covered_total += len(owner) - len(loose)
        if loose and not mine:
            gap.append("%s: changed file without any piece (%d changed lines); see: diff --path %s" % (f["path"], len(loose), f["path"]))
        elif loose:
            spans = sorted({("+%d" % e["n"]) if e["t"] == "+" else ("-%d" % e["o"]) for e in loose}, key=lambda s: (int(s[1:]), s[0] != "-"))
            gap.append("%s: %d changed lines belong to no piece (%s%s); add pieces for them, one piece may span several hunks" % (f["path"], len(loose), ", ".join(spans[:12]), ", ..." if len(spans) > 12 else ""))
    for src in data.get("soubory") or []:
        cesta, zdroj = slash(str(src.get("cesta") or "")), slash(str(src.get("zdroj") or ""))
        if not zdroj:
            continue
        if cesta not in by_path:
            warnings.append("soubory: %s is not among the changes" % cesta)
        # a source deleted by this very change is fine: the extension reads it from the VCS
        if zdroj not in by_path and not os.path.isfile(on_disk(main, roots, zdroj)):
            warnings.append("soubory: source %s of %s does not exist; the extension cannot compare against it" % (zdroj, cesta))
    plan = data.get("plan") or []
    planned = set()
    for s in plan:
        for pid in s.get("kusy", []):
            if pid not in ids:
                errors.append("plan step %s refers to unknown piece %s" % (s.get("krok", "?"), pid))
            planned.add(pid)
        if not str(s.get("nazev", "")).strip():
            warnings.append("plan step %s has no nazev" % s.get("krok", "?"))
    if not plan:
        warnings.append('no "plan": the extension will order pieces by file')
    else:
        parent_of = {p["id"]: p.get("rodic") for p in pieces if p.get("id")}
        parents = set(filter(None, parent_of.values()))

        def is_planned(pid):
            for _ in range(10):
                if pid in planned:
                    return True
                pid = parent_of.get(pid)
                if not pid:
                    return False
            return False
        formatting = {p["id"] for p in pieces if p.get("id") and p.get("sum") is True}
        missing = [pid for pid in parent_of if pid not in parents and pid not in formatting and not is_planned(pid)]
        if missing:
            errors.append("pieces not in any plan step: %s%s" % (", ".join(missing[:15]), ", ..." if len(missing) > 15 else ""))
    all_parents = {p.get("rodic") for p in pieces if p.get("rodic")}
    check_findings(data, args, files, by_path, pieces, all_parents, lines_of, file_of, main, roots, errors, warnings)
    reviewed = isinstance(data.get("review"), dict) or isinstance(data.get("nalezy"), list)
    data["verze"] = 2
    data.setdefault("vytvoreno", datetime.datetime.now().astimezone().isoformat(timespec="seconds"))
    for w in warnings:
        print("warning: " + w)
    for e in errors:
        print("ERROR: " + e)
    report = os.path.join(main, ".review", "review.md")
    if not errors and not args.no_write:
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "w", encoding="utf-8", newline="\n") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
        if os.path.normcase(path) != os.path.normcase(target):
            os.remove(path)
        # the report always matches the data: written with a review, removed without one
        if reviewed:
            with open(report, "w", encoding="utf-8", newline="\n") as fh:
                fh.write("\n".join(render_review(data, files, pieces, all_parents, lines_of, file_of, main, roots)).rstrip() + "\n")
        elif os.path.exists(report):
            os.remove(report)
        git_exclude(main)
    print("%s: %d pieces, %d plan steps, %d of %d changed lines covered, %d warnings, %d errors%s%s" % (
        "FAILED" if errors else "OK", len(pieces), len(plan), covered_total, changed_total, len(warnings), len(errors),
        "" if errors or args.no_write else "; written with fingerprints to " + slash(target),
        "" if errors or args.no_write or not reviewed else "; review with %d findings written to %s" % (len(data.get("nalezy") or []), slash(report))))
    return 1 if errors else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0], formatter_class=argparse.RawDescriptionHelpFormatter, epilog=__doc__.split("\n\n", 1)[1])
    ap.add_argument("command", choices=["diff", "check"])
    ap.add_argument("--main")
    ap.add_argument("--folder", action="append")
    ap.add_argument("--depth", type=int, default=2)
    ap.add_argument("--scope", choices=["auto", "staged", "working"], default="auto")
    ap.add_argument("--changelist", default="")
    ap.add_argument("--encoding", default="cp1250")
    ap.add_argument("--context", type=int, default=3)
    ap.add_argument("--max-lines", type=int, default=400)
    ap.add_argument("--path", action="append")
    ap.add_argument("--out")
    ap.add_argument("--file")
    ap.add_argument("--partial", action="store_true")
    ap.add_argument("--review", action="store_true")
    ap.add_argument("--no-write", action="store_true")
    args = ap.parse_args()
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    return cmd_diff(args) if args.command == "diff" else cmd_check(args)


if __name__ == "__main__":
    sys.exit(main())
