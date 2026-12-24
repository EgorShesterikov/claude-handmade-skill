const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");
const { findLocal, sameLocal } = require("./locals.js");

const TYPE_KINDS = new Set(["class", "struct", "interface", "enum", "record"]);
const NOT_NAMES = new Set(("abstract as async await base bool break byte case catch char checked class const continue decimal default delegate do double else enum event " +
  "explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override " +
  "params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong " +
  "unchecked unsafe ushort using virtual void volatile while when where yield var get set partial nameof init").split(" "));
const MAX_USAGES = 600;
const MASK = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|\$?@\$?"(?:[^"]|"")*"|\$?"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])+'|^[ \t]*#[^\n]*/gm;

const blank = text => text.replace(/[^\n]/g, " ");
const inString = text => text.split(/(\{\{|\{[^{}"]*\})/).map(part => /^\{[^{]/.test(part) ? "(" + part.slice(1, -1).replace(/(^[^?]*):[^:]*$/, (m, value) => value + blank(m.slice(value.length))) + ")" : blank(part)).join("");
const mask = text => text.replace(MASK, m => /^(\$@?|@\$)"/.test(m) ? inString(m) : blank(m));
const clean = text => text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
const simple = type => (type || "").replace(/<.*$/s, "").replace(/[?\[\]\s]/g, "").split(".").pop();

function lineStarts(text) {
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  return starts;
}

function lineAt(starts, offset) {
  let low = 0;
  let high = starts.length - 1;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (starts[mid] <= offset) low = mid;
    else high = mid - 1;
  }
  return low + 1;
}

function splitTop(text) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "<" || ch === "(" || ch === "[") depth++;
    else if (ch === ">" || ch === ")" || ch === "]") depth--;
    else if (ch === "," && !depth) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts.map(p => p.trim()).filter(Boolean);
}

function closing(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++)
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && !--depth) return i;
  return text.length;
}

function parseFile(file, text) {
  const code = mask(text);
  const starts = lineStarts(text);
  const types = [];
  const members = [];
  const head = /\b(class|struct|interface|enum|record)\s+([A-Za-z_]\w*)\s*(<[^>{;]*>)?\s*(?::([^{;]*?))?\s*(?:\bwhere\b[^{;]*)?\{/g;
  for (const m of code.matchAll(head)) {
    const open = m.index + m[0].length - 1;
    const bases = m[1] === "enum" ? [] : splitTop((m[4] || "").replace(/\bwhere\b.*$/s, "")).map(simple);
    types.push({ kind: m[1], name: m[2], generic: m[3] || "", file, at: m.index + m[0].indexOf(m[2], m[1].length), start: open, end: closing(code, open), bases, line: 0 });
  }
  for (const t of types) {
    t.line = lineAt(starts, t.at);
    t.outer = types.filter(o => o !== t && o.start < t.at && o.end > t.end).pop() || null;
    scanBody(code, t, (name, at, kind, type, isStatic) => members.push({ name, file, at, line: lineAt(starts, at), kind, type, owner: t, isStatic }));
  }
  return { file, text, code, starts, types, members };
}

function scanBody(code, type, add) {
  if (type.kind === "enum") {
    for (const m of code.slice(type.start + 1, type.end).matchAll(/(?:^|,)\s*(?:\[[^\]]*\]\s*)*([A-Za-z_]\w*)/g))
      add(m[1], type.start + 1 + m.index + m[0].lastIndexOf(m[1]), "enum value", type.name, true);
    return;
  }
  let from = type.start + 1;
  let round = 0;
  for (let i = from; i < type.end; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "[") round++;
    else if (ch === ")" || ch === "]") round--;
    if (round > 0) continue;
    if (ch !== "{" && ch !== ";" && ch !== "=") continue;
    if (ch === "=" && /operator\s*[=!<>]*$/.test(code.slice(from, i))) continue;
    member(code.slice(from, i), from, code.startsWith("=>", i) ? "=>" : ch, type, add);
    if (ch === "{") i = closing(code, i);
    else if (ch === "=") {
      let depth = 0;
      for (; i < type.end; i++) {
        if ("({[".includes(code[i])) depth++;
        else if (")}]".includes(code[i])) depth--;
        else if (code[i] === ";" && !depth) break;
      }
    }
    from = i + 1;
  }
}

function member(head, offset, stop, type, add) {
  if (/\b(class|struct|interface|enum|record|operator)\s/.test(head)) return;
  const bare = head.replace(/^(\s*\[(?:[^\[\]]|\[[^\]]*\])*\])+/, m => " ".repeat(m.length)).replace(/\bwhere\b[\s\S]*$/, m => " ".repeat(m.length));
  const isStatic = /\b(static|const)\b/.test(bare);
  let m = /([\w.<>,?\[\]() \t\n]*?)\b([A-Za-z_]\w*)\s*(?:<[^()]*>)?\s*\(([\s\S]*)\)\s*(?::\s*(?:base|this)\s*\([\s\S]*\)\s*)?$/.exec(bare);
  const words = text => text.replace(/\b(public|private|protected|internal|static|readonly|const|virtual|override|abstract|sealed|async|new|partial|extern|unsafe|volatile|event|required|ref)\b/g, " ").trim();
  if (m && stop !== "=") {
    const result = words(m[1]);
    if (NOT_NAMES.has(m[2]) || (!result && m[2] !== type.name)) return;
    add(m[2], offset + m.index + m[1].length, m[2] === type.name && !result ? "constructor" : "method", result, isStatic);
    return;
  }
  m = /^([\s\S]*?)\b([A-Za-z_]\w*)\s*$/.exec(bare);
  if (!m || NOT_NAMES.has(m[2])) return;
  const result = words(m[1]);
  if (!result || /[;(){}]/.test(result.replace(/\([^)]*\)/g, ""))) return;
  const kind = /\bevent\b/.test(m[1]) ? "event" : stop === "{" || stop === "=>" ? "property" : "field";
  add(m[2], offset + m[1].length, kind, result, isStatic);
}

function listFiles(root) {
  const out = execFileSync("git", ["-C", root, "-c", "core.quotepath=off", "ls-files", "-co", "--exclude-standard", "-z", "--", "*.cs"], { maxBuffer: 1 << 28 });
  return [...new Set(out.toString("utf8").split("\0").filter(Boolean)), ...packageFiles(root)];
}

function packageFiles(root) {
  const cache = path.join(root, "Library", "PackageCache");
  if (!fs.existsSync(cache)) return [];
  const names = fs.readdirSync(cache).filter(n => !n.startsWith("com.unity."));
  return names.flatMap(n => fs.readdirSync(path.join(cache, n), { recursive: true })
    .filter(f => f.endsWith(".cs")).map(f => "Library/PackageCache/" + n + "/" + f.replace(/\\/g, "/")));
}

class CodeIndex {
  constructor(root, overlay, before = new Map()) {
    this.root = root;
    this.before = before;
    this.parsedBefore = new Map();
    this.overlay = overlay;
    this.files = new Map();
    this.typesByName = new Map();
    this.membersByName = new Map();
    this.childrenByName = new Map();
    this.ready = this.build();
  }

  async build() {
    let names = [];
    try {
      names = listFiles(this.root);
    } catch {}
    const all = new Set([...names, ...[...this.overlay.keys()].filter(f => f.endsWith(".cs"))]);
    let count = 0;
    for (const file of all) {
      const text = this.source(file);
      if (text === null) continue;
      this.add(parseFile(file, text));
      if (++count % 60 === 0) await new Promise(r => setImmediate(r));
    }
  }

  source(file) {
    if (this.overlay.has(file)) return this.overlay.get(file);
    try {
      return clean(fs.readFileSync(path.join(this.root, file), "utf8"));
    } catch {
      return null;
    }
  }

  add(parsed) {
    this.files.set(parsed.file, parsed);
    const push = (map, key, value) => map.has(key) ? map.get(key).push(value) : map.set(key, [value]);
    for (const t of parsed.types) {
      push(this.typesByName, t.name, t);
      for (const b of t.bases) push(this.childrenByName, b, t);
    }
    for (const m of parsed.members) push(this.membersByName, m.name, m);
  }

  types(name) {
    return this.typesByName.has(name) ? this.typesByName.get(name) : [];
  }

  parents(name, seen = new Set()) {
    for (const t of this.types(name))
      for (const b of t.bases)
        if (!seen.has(b)) {
          seen.add(b);
          this.parents(b, seen);
        }
    return seen;
  }

  children(name, seen = new Set()) {
    for (const t of this.childrenByName.get(name) || [])
      if (!seen.has(t.name)) {
        seen.add(t.name);
        this.children(t.name, seen);
      }
    return seen;
  }

  ownerAt(parsed, offset) {
    let found = null;
    for (const t of parsed.types) if (t.start < offset && t.end > offset && (!found || t.start > found.start)) found = t;
    return found;
  }

  findMember(typeName, name) {
    const family = new Set([typeName, ...this.parents(typeName)]);
    return (this.membersByName.get(name) || []).find(m => family.has(m.owner.name));
  }

  typeOfName(parsed, offset, name) {
    const before = parsed.code.slice(0, offset);
    const declared = new RegExp("(?:^|[\\s(,<])([A-Za-z_][\\w.]*(?:<[^;(){}=]*>)?(?:\\[\\])?\\??)\\s+" + name + "\\s*(?=[;,)=]|\\bin\\b|=>|\\{)", "g");
    let local = null;
    const owner = this.ownerAt(parsed, offset);
    for (const m of before.slice(owner ? owner.start : 0).matchAll(declared)) if (!NOT_NAMES.has(m[1])) local = m[1];
    if (local) return local;
    for (let t = owner; t; t = t.outer) {
      const m = this.findMember(t.name, name);
      if (m) return m.type;
    }
    return this.types(name).length ? name : null;
  }

  receiverType(parsed, offset) {
    const line = parsed.code.slice(Math.max(0, offset - 400), offset);
    if (!/\.\s*$/.test(line)) return undefined;
    let rest = line.replace(/\??\s*\.\s*$/, "");
    let call = false;
    if (rest.endsWith(")")) {
      let depth = 0;
      let i = rest.length - 1;
      for (; i >= 0; i--)
        if (rest[i] === ")") depth++;
        else if (rest[i] === "(" && !--depth) break;
      rest = rest.slice(0, Math.max(i, 0)).trimEnd();
      call = true;
    }
    const generic = call && /<\s*([\w.]+)\s*>$/.exec(rest);
    if (generic) return simple(generic[1]);
    const m = /([A-Za-z_]\w*)(\[[^\[\]]*\])?$/.exec(rest);
    if (!m) return null;
    const at = Math.max(0, offset - 400) + m.index;
    if (m[1] === "this" || m[1] === "base") return this.ownerAt(parsed, offset)?.name || null;
    const outer = this.receiverType(parsed, at);
    let type;
    if (outer === undefined) type = this.typeOfName(parsed, at, m[1]);
    else if (outer) type = this.findMember(outer, m[1])?.type || (this.types(m[1]).length ? m[1] : null);
    const isName = /^[A-Z]/.test(m[1]) && !call && !m[2];
    if (!type && isName && (outer === undefined || outer && !this.types(outer).length)) type = m[1];
    if (type && m[2]) type = type.replace(/\[\]$/, "").replace(/^[\w.]+<(?:.*,)?\s*([\w.]+)>$/, "$1");
    return type ? simple(type) : null;
  }

  isTypePosition(parsed, offset, name) {
    if (!this.types(name).length) return false;
    const before = parsed.code.slice(Math.max(0, offset - 60), offset);
    const after = parsed.code.slice(offset + name.length, offset + name.length + 40);
    if (/\b(class|struct|interface|enum|record|new|as|is|typeof\s*\()\s*$/.test(before)) return true;
    return !/\.\s*$/.test(before) && (/^\s*(<|\[\]|>|\?|\.)/.test(after) || /^\s+[A-Za-z_]/.test(after) || /[<,:(]\s*$/.test(before) && !(this.membersByName.get(name) || []).length);
  }

  resolve(parsed, offset, name) {
    if (this.isTypePosition(parsed, offset, name)) return { type: name };
    const own = parsed.members.find(m => m.at === offset);
    if (own) return { owner: own.owner.name };
    const receiver = this.receiverType(parsed, offset);
    if (receiver) return this.types(receiver).length ? { owner: receiver } : { foreign: receiver };
    if (receiver === null) return {};
    const named = /[(,]\s*$/.test(parsed.code.slice(Math.max(0, offset - 60), offset)) && /^\s*:(?!:)/.test(parsed.code.slice(offset + name.length, offset + name.length + 40));
    if (named || findLocal(parsed, offset, name, this.ownerAt(parsed, offset))) return { local: true };
    for (let t = this.ownerAt(parsed, offset); t; t = t.outer) if (this.findMember(t.name, name)) return { owner: t.name };
    return this.types(name).length ? { type: name } : {};
  }

  parsed(file, old) {
    if (!old) return this.files.get(file);
    if (!this.parsedBefore.has(file) && this.before.get(file)) this.parsedBefore.set(file, parseFile(file, this.before.get(file)));
    return this.parsedBefore.get(file);
  }

  async same(file, line, column, name, old) {
    await this.ready;
    const parsed = this.parsed(file, old);
    const offset = parsed && /^[A-Za-z_]\w*$/.test(name) ? parsed.starts[line - 1] + column : -1;
    if (!(offset >= 0) || parsed.code.substr(offset, name.length) !== name || NOT_NAMES.has(name)) return null;
    const other = this.parsed(file, !old);
    const local = findLocal(parsed, offset, name, this.ownerAt(parsed, offset));
    const place = (p, at) => {
      const at1 = lineAt(p.starts, at);
      return [at1, at - p.starts[at1 - 1]];
    };
    const target = local ? null : this.resolve(parsed, offset, name);
    const verdict = target && this.judge(name, target);
    const all = p => [...p.code.matchAll(new RegExp("(?<![\\w@])" + name + "(?!\\w)", "g"))].map(m => m.index).filter(at => {
      const found = verdict(p, at);
      return found === "yes" || found === "maybe" && !target.owner;
    });
    const here = (local ? local.offsets : all(parsed)).map(at => place(parsed, at));
    const there = other ? (local ? sameLocal(other, local, name) : all(other)).map(at => place(other, at)) : [];
    return { name, local: Boolean(local), declared: local ? place(parsed, local.at) : null, now: old ? there : here, old: old ? here : there };
  }

  judge(name, target) {
    if (target.type) return (p, at) => {
      const r = this.resolve(p, at, name);
      return r.type || !r.owner && !r.foreign && !r.local ? "yes" : "no";
    };
    const family = target.owner ? this.family(name, target.owner) : null;
    return (p, at) => {
      const r = this.resolve(p, at, name);
      if (r.type || r.local) return "no";
      if (target.foreign) return r.foreign === target.foreign ? "yes" : "no";
      if (!family) return "maybe";
      return r.owner ? family.has(r.owner) ? "yes" : "no" : r.foreign ? "no" : "maybe";
    };
  }

  family(name, owner) {
    const all = this.membersByName.get(name) || [];
    const up = [owner, ...this.parents(owner)];
    const roots = up.filter(t => all.some(m => m.owner.name === t));
    const family = new Set(up);
    for (const root of roots.length ? roots : [owner]) for (const child of this.children(root)) family.add(child);
    return family;
  }

  localInfo(parsed, local, name, old) {
    const lines = [...new Set(local.offsets.filter(at => at !== local.at).map(at => lineAt(parsed.starts, at)))];
    const row = line => ({ file: parsed.file, local: true, old: Boolean(old), line, text: this.lineText(parsed, line) });
    return { name, title: name, kind: local.kind, local: true, exact: true, defs: [{ name, kind: local.kind, rank: 0, ...row(lineAt(parsed.starts, local.at)) }],
      parents: [], children: [], usages: lines.map(row), maybe: [], total: local.offsets.length - 1 };
  }

  async symbol(file, line, column, name, old) {
    await this.ready;
    const parsed = this.parsed(file, old);
    if (NOT_NAMES.has(name) || !/^[A-Za-z_]\w*$/.test(name)) return null;
    const offset = parsed && line ? (parsed.starts[line - 1] || 0) + column : -1;
    if (offset < 0 || parsed.text.substr(offset, name.length) !== name)
      return this.types(name).length ? this.typeInfo(name) : this.memberInfo(name, {});
    if (parsed.code.substr(offset, name.length) !== name) return null;
    const local = findLocal(parsed, offset, name, this.ownerAt(parsed, offset));
    if (local) return this.localInfo(parsed, local, name, old);
    const target = this.resolve(parsed, offset, name);
    return target.type ? this.typeInfo(name) : this.memberInfo(name, target);
  }

  place(item) {
    const parsed = this.files.get(item.file);
    return { file: item.file, line: item.line, text: this.lineText(parsed, item.line) };
  }

  lineText(parsed, line) {
    const end = parsed.starts[line] === undefined ? parsed.text.length : parsed.starts[line] - 1;
    return parsed.text.slice(parsed.starts[line - 1], end).trim().slice(0, 220);
  }

  typeNode(t) {
    return { name: t.name, label: t.name + t.generic, kind: t.kind, ...this.place(t) };
  }

  typeInfo(name) {
    const walk = (next, from) => {
      const rows = [];
      const seen = new Set([from]);
      const step = (key, depth) => {
        for (const item of next(key)) {
          if (seen.has(item.name)) continue;
          seen.add(item.name);
          rows.push({ ...item, depth });
          step(item.name, depth + 1);
        }
      };
      step(from, 0);
      return rows;
    };
    const parents = walk(key => [...new Set(this.types(key).flatMap(t => t.bases))].map(b => this.types(b).length ? this.typeNode(this.types(b)[0]) : { name: b, kind: "library" }), name);
    const children = walk(key => (this.childrenByName.get(key) || []).map(t => this.typeNode(t)), name);
    const usages = this.usages(name, this.judge(name, { type: name }));
    return { name, title: name, kind: this.types(name)[0].kind, defs: this.types(name).map(t => this.typeNode(t)), parents, children, ...usages };
  }

  memberInfo(name, target) {
    const all = this.membersByName.get(name) || [];
    let defs = all;
    let family = null;
    let rank = () => 0;
    if (target.owner) {
      const up = [target.owner, ...this.parents(target.owner)];
      family = this.family(name, target.owner);
      defs = all.filter(m => family.has(m.owner.name));
      rank = m => m.owner.name === target.owner ? 0 : up.includes(m.owner.name) ? 1 : 2;
      defs.sort((a, b) => rank(a) - rank(b));
    } else if (target.foreign) defs = [];
    const usages = this.usages(name, this.judge(name, target));
    const main = defs[0];
    if (!main && !usages.usages.length) return null;
    return {
      name, title: main && family ? main.owner.name + "." + name : name, kind: main ? main.kind : "", exact: Boolean(family), foreign: target.foreign || null,
      defs: defs.slice(0, 80).map(m => ({ name: m.owner.name + "." + name, kind: m.kind, rank: rank(m), ...this.place(m) })), parents: [], children: [], ...usages
    };
  }

  usages(name, judge) {
    const word = new RegExp("(?<![\\w@])" + name + "(?!\\w)", "g");
    const usages = [];
    const maybe = [];
    let total = 0;
    for (const parsed of this.files.values()) {
      if (!parsed.code.includes(name)) continue;
      const declared = new Set([...parsed.types, ...parsed.members].filter(d => d.name === name).map(d => d.at));
      for (const m of parsed.code.matchAll(word)) {
        if (declared.has(m.index)) continue;
        const verdict = judge(parsed, m.index);
        if (verdict === "no") continue;
        if (verdict === "yes") total++;
        const list = verdict === "yes" ? usages : maybe;
        if (list.length >= MAX_USAGES) continue;
        const line = lineAt(parsed.starts, m.index);
        const last = list[list.length - 1];
        if (!last || last.file !== parsed.file || last.line !== line) list.push({ file: parsed.file, line, text: this.lineText(parsed, line) });
      }
    }
    return { usages, maybe, total };
  }
}

module.exports = { CodeIndex, clean, TYPE_KINDS };
