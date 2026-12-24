const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { clean } = require("./code-index.js");

function parseDiff(text) {
  const files = [];
  let file = null;
  let oldPath = null;
  let oldLeft = 0;
  let newLeft = 0;
  let oldNo = 0;
  let newNo = 0;
  const strip = p => p.replace(/\t.*$/, "").replace(/^"|"$/g, "").replace(/^[ab]\//, "");
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\r$/, "").replace(/^([-+ ])\uFEFF/, "$1");
    if (file && (oldLeft > 0 || newLeft > 0)) {
      const sign = line[0];
      const body = line.slice(1);
      const rows = file.hunks[file.hunks.length - 1].rows;
      if (sign === "+") {
        rows.push({ t: "+", n: newNo++, s: body });
        newLeft--;
        file.added++;
      } else if (sign === "-") {
        rows.push({ t: "-", o: oldNo++, s: body });
        oldLeft--;
        file.removed++;
      } else if (sign !== "\\") {
        rows.push({ t: " ", o: oldNo++, n: newNo++, s: body });
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    let m;
    if (line.startsWith("--- ")) oldPath = strip(line.slice(4));
    else if (line.startsWith("+++ ") && oldPath !== null) {
      const newPath = strip(line.slice(4));
      const status = oldPath === "/dev/null" ? "new" : newPath === "/dev/null" ? "deleted" : "changed";
      file = { path: status === "deleted" ? oldPath : newPath, status, added: 0, removed: 0, hunks: [] };
      files.push(file);
      oldPath = null;
    } else if (file && (m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line))) {
      oldNo = Number(m[1]);
      oldLeft = m[2] === undefined ? 1 : Number(m[2]);
      newNo = Number(m[3]);
      newLeft = m[4] === undefined ? 1 : Number(m[4]);
      file.hunks.push({ head: m[5].trim(), o: oldNo + (oldLeft ? 0 : 1), n: newNo + (newLeft ? 0 : 1), oc: oldLeft, nc: newLeft, rows: [] });
    }
  }
  return files;
}

function rebuild(file, text, from) {
  const back = from === "n";
  const lines = text.split("\n");
  const out = [];
  let at = 0;
  for (const h of file.hunks) {
    out.push(...lines.slice(at, h[from] - 1), ...h.rows.filter(r => r.t !== (back ? "+" : "-")).map(r => r.s));
    at = h[from] - 1 + h[from + "c"];
  }
  return out.concat(lines.slice(at)).join("\n");
}

function fileTexts(file, disk) {
  const rows = () => file.hunks.flatMap(h => h.rows.map(r => r.s)).join("\n") + "\n";
  if (file.status === "new") return { before: null, after: rows() };
  if (file.status === "deleted") return { before: rows(), after: null };
  if (disk === null) return null;
  const lines = disk.split("\n");
  const fits = (key, skip) => file.hunks.every(h => h.rows.every(r => r.t === skip || lines[r[key] - 1] === r.s));
  if (file.added && fits("n", "-")) return { before: rebuild(file, disk, "n"), after: disk };
  if (fits("o", "+")) return { before: disk, after: rebuild(file, disk, "o") };
  return fits("n", "-") ? { before: rebuild(file, disk, "n"), after: disk } : null;
}

function readDisk(root, file) {
  try {
    return clean(fs.readFileSync(path.join(root, file), "utf8"));
  } catch {
    return null;
  }
}

function textDiff(file, before, after) {
  if (before === after) return "";
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "handmade-review-"));
  const [a, b] = [path.join(temp, "a"), path.join(temp, "b")];
  try {
    fs.writeFileSync(a, before || "");
    fs.writeFileSync(b, after || "");
    const result = spawnSync("git", ["diff", "--no-index", "--no-color", "--no-ext-diff", "-U3", a, b], { encoding: "utf8", maxBuffer: 1 << 28, windowsHide: true });
    if (result.error) throw result.error;
    const start = result.stdout.indexOf("\n@@");
    if (start < 0) return "";
    return "--- " + (before === null ? "/dev/null" : "a/" + file) + "\n+++ " + (after === null ? "/dev/null" : "b/" + file) + result.stdout.slice(start);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

function draftDiff(draft, root) {
  return fs.readdirSync(draft, { recursive: true }).filter(f => fs.statSync(path.join(draft, f)).isFile()).sort()
    .map(f => f.replace(/\\/g, "/")).map(f => textDiff(f, readDisk(root, f), readDisk(draft, f))).join("");
}

function changesBetween(from, to) {
  const files = [];
  for (const file of new Set([...Object.keys(to.texts), ...Object.keys(from.texts)])) {
    const old = from.texts[file];
    const now = to.texts[file];
    if (old === null || now === null) {
      files.push(...to.files.filter(f => f.path === file));
      continue;
    }
    const before = old ? old.after : now.before;
    const after = now ? now.after : old.before;
    for (const f of parseDiff(textDiff(file, before, after))) files.push(f.status === "changed" ? { ...f, full: after } : f);
  }
  return files;
}

function follow(hunks, line) {
  let shift = 0;
  for (const h of hunks) {
    if (line < h.o) break;
    if (line < h.o + h.oc) {
      const at = h.rows.findIndex(r => r.o === line);
      if (h.rows[at].t === " ") return { line: h.rows[at].n, same: true };
      const near = h.rows.slice(at).find(r => r.n) || h.rows.slice(0, at).reverse().find(r => r.n);
      return { line: near ? near.n : Math.max(1, h.n - 1), same: false };
    }
    shift = h.n + h.nc - h.o - h.oc;
  }
  return { line: line + shift, same: true };
}

function carry(comments, from, to) {
  const moves = new Map();
  const outdated = (c, line) => {
    const texts = from.texts[c.path];
    const lines = (texts && (c.side === "-" ? texts.before : texts.after) || "").split("\n");
    const was = c.was || { round: from.n, line: c.line, side: c.side, code: lines.slice(Math.max(0, c.line - 3), c.line + 2).join("\n") || c.code };
    return { ...c, side: " ", line, was };
  };
  return comments.map(c => {
    const old = from.texts[c.path];
    const now = to.texts[c.path];
    if (!old || !now || now.after === null) return c.side === "-" && now && now.after === null ? c : outdated(c, c.line);
    if (c.side === "-") {
      const file = to.files.find(f => f.path === c.path);
      const row = file.hunks.flatMap(h => h.rows).filter(r => r.t === "-" && r.s === c.code).sort((a, b) => Math.abs(a.o - c.line) - Math.abs(b.o - c.line))[0];
      return row ? { ...c, line: row.o } : outdated(c, Math.min(c.line, now.after.split("\n").length));
    }
    if (old.after === null) return outdated(c, c.line);
    if (!moves.has(c.path)) moves.set(c.path, (parseDiff(textDiff(c.path, old.after, now.after))[0] || { hunks: [] }).hunks);
    const { line, same } = follow(moves.get(c.path), c.line);
    return same ? { ...c, line } : outdated(c, line);
  });
}

module.exports = { parseDiff, fileTexts, readDisk, draftDiff, changesBetween, carry };
