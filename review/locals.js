const NOT_TYPES = new Set("return await new in is throw else case as yield goto out ref using typeof not and or when where do select".split(" "));
const OPEN = "({[";
const CLOSE = ")}]";

function closingAny(code, open, limit) {
  let depth = 0;
  for (let i = open; i < limit; i++)
    if (OPEN.includes(code[i])) depth++;
    else if (CLOSE.includes(code[i]) && !--depth) return i;
  return limit;
}

function expressionEnd(code, from, limit) {
  let depth = 0;
  for (let i = from; i < limit; i++)
    if (OPEN.includes(code[i])) depth++;
    else if (CLOSE.includes(code[i]) && --depth < 0) return i;
    else if (!depth && (code[i] === ";" || code[i] === ",")) return i;
  return limit;
}

const skipSpace = (code, i) => i + /^\s*/.exec(code.slice(i, i + 2000))[0].length;

function memberEnd(code, at, limit) {
  let value = false;
  for (let i = at; i < limit; i++) {
    if (code[i] === ";") return i;
    if (code[i] === "=") value = true;
    if (!OPEN.includes(code[i])) continue;
    const body = code[i] === "{" && !value;
    i = closingAny(code, i, limit);
    if (body && code[skipSpace(code, i + 1)] !== "=") return i;
  }
  return limit;
}

function memberAt(parsed, offset, owner) {
  const member = parsed.members.filter(m => m.owner === owner && m.at <= offset).sort((a, b) => b.at - a.at)[0];
  if (!member) return null;
  const end = memberEnd(parsed.code, member.at, owner.end);
  return offset <= end ? { member, start: member.at, end } : null;
}

function declarations(code, name, start, end) {
  const text = code.slice(start, end);
  const found = new Set();
  const typed = new RegExp("(?<![\\w.])([A-Za-z_][\\w.]*)(?:<[^;(){}=]*>)?(?:\\[[,\\s]*\\])*\\??\\s+" + name + "\\s*(?=[;,)=:{}?&|\\]]|in\\b|when\\b)", "g");
  for (const m of text.matchAll(typed)) if (!NOT_TYPES.has(m[1])) found.add(start + m.index + m[0].search(new RegExp(name + "\\s*$")));
  const word = new RegExp("(?<![\\w.@])" + name + "(?!\\w)", "g");
  for (const list of [/\bvar\s*\(([^()]*)\)/g, /\(([\w\s,]*)\)\s*=>/g])
    for (const m of text.matchAll(list)) for (const w of m[1].matchAll(word)) found.add(start + m.index + m[0].indexOf("(") + 1 + w.index);
  for (const m of text.matchAll(new RegExp("(?:[(,=:?]|\\basync)\\s*(" + name + ")\\s*=>", "g"))) found.add(start + m.index + m[0].lastIndexOf(name, m[0].length - 3));
  return [...found];
}

function scopeOf(code, at, start, end) {
  const stack = [];
  for (let i = start; i < at; i++)
    if (OPEN.includes(code[i])) stack.push(i);
    else if (CLOSE.includes(code[i])) stack.pop();
  const bodyEnd = i => code[i] === "{" ? closingAny(code, i, end) : expressionEnd(code, i, end);
  const lambda = /^\w+\s*=>\s*/.exec(code.slice(at, at + 500));
  if (lambda) return { start: at, end: bodyEnd(at + lambda[0].length) };
  while (stack.length) {
    const open = stack.pop();
    if (code[open] === "{") return { start: open, end: closingAny(code, open, end) };
    if (code[open] !== "(") continue;
    const after = skipSpace(code, closingAny(code, open, end) + 1);
    if (code.startsWith("=>", after)) return { start: open, end: bodyEnd(skipSpace(code, after + 2)) };
    const before = /(\w+)\s*(?:<[^<>()]*>)?\s*$/.exec(code.slice(Math.max(start, open - 200), open));
    const control = before && /^(for|foreach|using|catch|fixed|if|while|switch|lock|when)$/.exec(before[1]);
    if (control && /^(for|foreach|using|catch|fixed)$/.test(control[1])) {
      const close = bodyEnd(after);
      return { start: open, end: code[close] === "," ? code.indexOf(";", close) : close };
    }
    if (!control && code[after] === "{") return { start: open, end: closingAny(code, after, end) };
  }
  return { start, end };
}

function words(code, name, start, end) {
  const found = [];
  for (const m of code.slice(start, end).matchAll(new RegExp("(?<![\\w@])" + name + "(?!\\w)", "g"))) {
    const at = start + m.index;
    if (/\.\s*$/.test(code.slice(Math.max(0, at - 60), at)) && !/\.\.\s*$/.test(code.slice(Math.max(0, at - 60), at))) continue;
    if (/^\s*:(?!:)/.test(code.slice(at + name.length, at + name.length + 40)) && /[(,]\s*$/.test(code.slice(Math.max(0, at - 60), at))) continue;
    found.push(at);
  }
  return found;
}

function findLocal(parsed, offset, name, owner) {
  const place = owner && memberAt(parsed, offset, owner);
  if (!place || place.start === offset) return null;
  const { code } = parsed;
  const all = declarations(code, name, place.start + 1, place.end).map(at => ({ at, ...scopeOf(code, at, place.start, place.end) }));
  const [own] = all.filter(d => d.start <= offset && offset <= d.end).sort((a, b) => a.end - a.start - (b.end - b.start));
  if (!own || !words(code, name, own.start, own.end).includes(offset)) return null;
  const parameter = own.start === place.start || code[own.start] === "(" && /^\s*(=>|\{)/.test(code.slice(closingAny(code, own.start, place.end) + 1, place.end).slice(0, 200));
  return { member: place.member, order: all.indexOf(own), at: own.at, kind: parameter ? "parameter" : "local", offsets: words(code, name, own.start, own.end) };
}

function sameLocal(parsed, local, name) {
  const named = parsed.members.filter(m => m.name === local.member.name && m.owner.name === local.member.owner.name);
  const member = named.sort((a, b) => Math.abs(a.line - local.member.line) - Math.abs(b.line - local.member.line))[0];
  if (!member) return [];
  const end = memberEnd(parsed.code, member.at, member.owner.end);
  const all = declarations(parsed.code, name, member.at + 1, end);
  if (!all.length) return [];
  const scope = scopeOf(parsed.code, all[Math.min(local.order, all.length - 1)], member.at, end);
  return words(parsed.code, name, scope.start, scope.end);
}

module.exports = { findLocal, sameLocal };
