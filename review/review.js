const fs = require("fs");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const os = require("os");
const { spawn, execFileSync } = require("child_process");
const { CodeIndex } = require("./code-index.js");
const { ChatCopies, chatModel, removeCopies } = require("./chat-copies.js");
const { parseDiff, fileTexts, readDisk, draftDiff, changesBetween, carry } = require("./rounds.js");

const USAGE = `usage:
  node review.js <file.diff> [options]                              open a review and wait for the first event
  node review.js --open <file.diff> [options]                       open a review and exit
  node review.js --wait <file.diff> [seconds]                       wait for the next event, print NO EVENTS after the given time
  node review.js --reply <file.diff> <id> <answer.md> [...]         answer questions that came here, then wait
  node review.js --answer <file.diff> <id> <answer.md> [...]        answer questions that came here and exit
  node review.js --helper <file.diff> <id>                          show that a helper agent works on the question
  node review.js --status <file.diff>                               print the round and the open threads
  node review.js --stop <file.diff>                                 close the page, the history stays
options:
  --draft <folder>    build the diff from a draft: files under the same paths as in the project
  --history           show what is there without starting a new round
  --title <text>, --root <project>
  --dir <folder>      one more folder the copies of the chat may read
  --session <id>      the chat that answers in threads by its copies, this chat by default; "none" sends questions here
  --model <id>        model of the copies, the chat's own by default
  --command <json>    how to start Claude Code, ["claude"] by default`;
const IDLE_LIMIT = 12 * 60 * 60 * 1000;
const POLL_HOLD = 25000;
const FULL_LIMIT = 400000;
const PRINT_LIMIT = 12000;
const UPLOAD_LIMIT = 30 * 1024 * 1024;
const IMAGES = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

function talkLines(messages) {
  return messages.flatMap(m => String(m.text).split("\n").map((l, i) => "  " + (i ? "   " : m.who === "me" ? "U: " : "C: ") + l));
}

function report(round, files, draft, threads, sent) {
  const comments = draft.comments || [];
  const said = c => threads[c.id] || [];
  const fresh = comments.filter(c => !c.resolved && (c.round === round || said(c).slice(sent[c.id] || 0).some(m => m.who === "me")));
  const open = comments.filter(c => !c.resolved && !fresh.includes(c));
  const resolved = comments.filter(c => c.resolved === round);
  const brief = c => "- [" + c.id + "] " + place(c) + "  " + String(c.text).split("\n")[0];
  const order = [...new Set([...files.map(f => f.path), ...comments.map(c => c.path)])];
  const out = ["REVIEW: round " + round + ", " + fresh.length + " comment(s), " + open.length + " still open from earlier rounds, " + resolved.length + " resolved now"];
  const talk = (threads.general || []).slice(sent.general || 0);
  if (draft.general || talk.length) out.push("", "[general]", ...(draft.general ? [draft.general] : []), ...talkLines(talk));
  for (const c of order.flatMap(p => fresh.filter(x => x.path === p))) {
    out.push("", "[" + c.id + "] " + place(c) + (c.round < round ? ", from round " + c.round : "") + (c.was ? ", the code has changed since" : ""), "  " + c.side + " " + String(c.code).trim());
    out.push(...String(c.text).split("\n").map(l => "  > " + l));
    out.push(...talkLines(said(c).slice(sent[c.id] || 0)));
  }
  if (open.length) out.push("", "Still open, nothing new:", ...open.map(brief));
  if (resolved.length) out.push("", "Resolved now:", ...resolved.map(brief));
  return out.join("\n");
}

const earlier = (thread, text) => {
  const before = text ? thread.slice(0, -1) : thread;
  return before.length ? "\nПереписка в ветке до тебя:\n" + talkLines(before).join("\n") : "";
};
const place = c => c.path + ":" + (c.side === "-" ? "old " : "") + c.line;

function question(q, thread) {
  if (q.id === "general") return ["QUESTION general", ...talkLines(thread)].join("\n");
  return ["QUESTION " + q.id, place(q), "  " + q.side + " " + String(q.code).trim(),
    ...String(q.comment).split("\n").map(l => "  > " + l), ...talkLines(thread)].join("\n");
}

const statePath = diff => diff + ".review.json";
const urlPath = diff => diff + ".review.url";
const roundPath = (diff, n) => diff + ".rounds/" + n + ".json";
const resultPath = (diff, n) => diff + ".rounds/" + n + ".txt";
const filesPath = diff => diff + ".files";
const withPaths = (text, diff) => text.replace(/\]\(files\/([\w.-]+)\)/g, (m, name) => "](" + path.join(filesPath(diff), name) + ")");
const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) || fallback;
  } catch {
    return fallback;
  }
};

function serve(args) {
  const saved = readJson(statePath(args.diff), {});
  const round = saved.round;
  const now = readJson(roundPath(args.diff, round), null);
  const past = n => readJson(roundPath(args.diff, n), null);
  const rounds = Array.from({ length: round }, (_, i) => past(i + 1)).map(r => ({ n: r.n, opened: r.opened, submitted: r.submitted }));
  const withFull = r => r.files.map(f => {
    const texts = r.texts[f.path];
    return f.status === "changed" && texts && texts.after.length < FULL_LIMIT ? { ...f, full: texts.after } : f;
  });

  const side = key => new Map(Object.entries(now.texts).filter(([, t]) => t).map(([f, t]) => [f, t[key]]));
  const index = new CodeIndex(args.root, side("after"), side("before"));
  let draft = saved.draft;
  let submitted = saved.submitted || 0;
  let rev = saved.rev || 0;
  let sent = saved.sent || {};
  const threads = saved.threads || {};
  const copies = saved.copies || {};
  const queue = saved.queue || [];
  const pending = Object.fromEntries(queue.filter(e => e.id).map(e => [e.id, "queued"]));
  const prefsPath = path.join(os.tmpdir(), "handmade-review.json");
  let prefs = readJson(prefsPath, {});
  let waiter = null;
  let lastSeen = Date.now();
  let address = args.url;

  const old = args.url ? new URL(args.url) : null;
  const base = old ? old.pathname.replace(/\/$/, "") : "/" + crypto.randomBytes(12).toString("hex");
  const page = fs.readFileSync(path.join(__dirname, "review.html"), "utf8");
  const embed = v => JSON.stringify(v).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
  const store = () => fs.writeFileSync(statePath(args.diff), JSON.stringify({ round, submitted, rev, url: address, title: args.title, draft, threads, sent, queue, copies, asks: chat ? chat.open() : saved.asks || [] }));
  const say = (id, who, text) => (threads[id] = threads[id] || []).push({ who, text, at: Date.now(), round });
  const snapshot = () => fs.writeFileSync(roundPath(args.diff, round), JSON.stringify({ ...now, submitted, comments: draft.comments, threads }));
  const chat = args.session && !submitted && new ChatCopies({
    session: args.session, model: args.model, root: args.root, dirs: [path.dirname(args.diff), ...args.dirs], copies, log: args.diff + ".copies.txt",
    command: args.command && JSON.parse(args.command),
    onChange: () => {
      for (const id of [...chat.running.keys(), ...chat.waiting.map(w => w.id)]) pending[id] = "copy";
    },
    onAnswer: (id, text) => {
      say(id, "claude", text);
      if (chat.busy(id)) pending[id] = "copy";
      else delete pending[id];
      store();
    },
    onFail: (id, items, reason) => {
      pending[id] = "failed";
      queue.push({ type: "question", id, text: items[0].full + "\n\n(chat copy failed: " + reason + ")" });
      store();
      deliver();
    }
  });
  if (chat && saved.asks) chat.ask(...saved.asks);
  const quit = () => {
    if (chat) chat.stop();
    fs.rmSync(urlPath(args.diff), { force: true });
    process.exit(0);
  };

  function pageData(old, since) {
    const data = { title: args.title || path.basename(args.diff), base, rev, prefs, rounds, round, submitted, sent, threads, draft, past: 0, since: 0 };
    if (old > 0 && old < round) {
      const r = past(old);
      return { ...data, past: old, files: withFull(r), threads: r.threads, draft: { comments: r.comments } };
    }
    if (since > 0 && since < round) return { ...data, since, files: changesBetween(past(since), now) };
    return { ...data, files: withFull(now) };
  }

  function deliver() {
    if (!waiter || !queue.length) return;
    const res = waiter;
    waiter = null;
    const events = queue.splice(0);
    for (const e of events) if (e.id && pending[e.id]) pending[e.id] = "read";
    store();
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(events));
  }

  function upload(req, original, done, fail) {
    const parts = [];
    let size = 0;
    req.on("data", c => {
      size += c.length;
      if (size <= UPLOAD_LIMIT) parts.push(c);
    });
    req.on("end", () => {
      if (size > UPLOAD_LIMIT) return fail("too big");
      const extension = (/\.(\w{1,10})$/.exec(original) || ["", "bin"])[1];
      const stem = original.replace(/\.\w+$/, "").replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "file";
      const name = crypto.randomBytes(3).toString("hex") + "-" + stem + "." + extension;
      fs.mkdirSync(filesPath(args.diff), { recursive: true });
      fs.writeFileSync(path.join(filesPath(args.diff), name), Buffer.concat(parts));
      done({ name, image: Boolean(IMAGES[extension.toLowerCase()]) });
    });
  }

  const posts = {
    "/prefs": p => {
      prefs = { width: Number(p.width) || 0, open: p.open !== false, nav: Number(p.nav) || 0, navHeight: Number(p.navHeight) || 0, mode: p.mode === "split" ? "split" : "list" };
      fs.writeFileSync(prefsPath, JSON.stringify(prefs));
    },
    "/draft": p => {
      draft = p;
      rev++;
      store();
    },
    "/submit": p => {
      draft = p;
      rev++;
      submitted = Date.now();
      const text = withPaths(report(round, now.files, draft, threads, sent), args.diff);
      fs.writeFileSync(resultPath(args.diff, round), text + "\n");
      if (draft.general) say("general", "me", draft.general);
      draft.general = "";
      sent = Object.fromEntries(Object.entries(threads).map(([id, list]) => [id, list.length]));
      rounds[round - 1].submitted = submitted;
      snapshot();
      for (const id of Object.keys(pending)) delete pending[id];
      queue.length = 0;
      const shown = text.length > PRINT_LIMIT ? text.slice(0, PRINT_LIMIT) + "\n\n... cut here, read the whole review in the file" : text;
      queue.push({ type: "submit", text: shown + "\n\nSaved to " + resultPath(args.diff, round) });
      if (chat) {
        const used = Object.values(copies);
        for (const id of Object.keys(copies)) delete copies[id];
        chat.stop();
        setTimeout(() => removeCopies(used), 1500);
      }
      store();
    },
    "/ask": p => {
      if (p.text) say(p.id, "me", String(p.text));
      const thread = threads[p.id] || [];
      const full = withPaths(question(p, thread), args.diff);
      if (chat) {
        pending[p.id] = "copy";
        chat.ask({ id: p.id, text: withPaths(String(p.text || ""), args.diff), place: p.id === "general" ? "Общий чат ревью, вопрос про весь дифф " + args.diff
          : "Дифф: " + args.diff + "\nМесто: " + place(p) + "\nСтрока: " + p.side + " " + String(p.code).trim() + "\nЗамечание: " + withPaths(String(p.comment), args.diff) + earlier(thread, p.text), full });
        return store();
      }
      pending[p.id] = "queued";
      queue.push({ type: "question", id: p.id, text: full });
      store();
    },
    "/helper": p => {
      pending[p.id] = "helper";
    },
    "/reply": p => {
      say(p.id, "claude", String(p.text));
      if (!queue.some(e => e.id === p.id)) delete pending[p.id];
      store();
    }
  };

  const server = http.createServer((req, res) => {
    const send = (code, type, body) => {
      res.writeHead(code, { "Content-Type": type + "; charset=utf-8", "Cache-Control": "no-store" });
      res.end(body);
    };
    if (req.headers.host !== "127.0.0.1:" + server.address().port || !req.url.startsWith(base)) return send(404, "text/plain", "not found");
    lastSeen = Date.now();
    const url = new URL(req.url, "http://127.0.0.1");
    const route = url.pathname.slice(base.length);
    const query = key => url.searchParams.get(key) || "";
    const json = value => send(200, "application/json", JSON.stringify(value));
    if (req.method === "GET" && (route === "" || route === "/")) {
      return send(200, "text/html", page.replace("/*DATA*/null", () => embed(pageData(Number(query("round")), Number(query("since"))))));
    }
    if (req.method === "GET" && route === "/threads") return json({ threads, pending, partial: chat ? chat.partial : {}, round, submitted });
    if (req.method === "GET" && /^\/files\/\w[\w.-]*$/.test(route)) {
      const file = path.join(filesPath(args.diff), route.slice(7));
      if (!fs.existsSync(file)) return send(404, "text/plain", "not found");
      const type = IMAGES[path.extname(file).slice(1).toLowerCase()];
      res.writeHead(200, { "Content-Type": type || "application/octet-stream", "X-Content-Type-Options": "nosniff", ...(type ? {} : { "Content-Disposition": "attachment" }) });
      return fs.createReadStream(file).pipe(res);
    }
    if (req.method === "POST" && route === "/upload") return upload(req, query("name"), json, message => send(413, "text/plain", message));
    if (req.method === "GET" && (route === "/symbol" || route === "/same"))
      return index[route.slice(1)](query("file"), Number(query("line")), Number(query("col")), query("name"), Boolean(query("old"))).then(json, e => send(500, "text/plain", e.message));
    if (req.method === "GET" && route === "/file")
      return index.ready.then(() => {
        const parsed = index.files.get(query("file"));
        return parsed ? json({ file: parsed.file, text: parsed.text }) : send(404, "text/plain", "not found");
      });
    if (req.method === "GET" && route === "/wait") {
      if (waiter) waiter.writeHead(409).end();
      waiter = res;
      const timer = setTimeout(() => {
        if (waiter !== res) return;
        waiter = null;
        send(200, "application/json", "[]");
      }, POLL_HOLD);
      res.on("close", () => {
        clearTimeout(timer);
        if (waiter === res) waiter = null;
      });
      return deliver();
    }
    if (req.method === "POST" && route === "/stop") {
      send(200, "text/plain", "ok");
      return setTimeout(quit, 100);
    }
    if (req.method !== "POST" || !posts[route]) return send(404, "text/plain", "not found");
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return send(400, "text/plain", "bad json");
      }
      if (submitted && ["/draft", "/submit", "/ask"].includes(route)) return send(409, "text/plain", "sent");
      if ((route === "/draft" || route === "/submit") && payload.rev !== rev) return send(409, "text/plain", "stale");
      delete payload.rev;
      posts[route](payload);
      send(200, "text/plain", String(rev));
      setImmediate(deliver);
    });
  });

  setInterval(() => Date.now() - lastSeen > IDLE_LIMIT && quit(), 60000).unref();
  server.on("error", e => {
    if (e.code !== "EADDRINUSE") throw e;
    server.listen(0, "127.0.0.1");
  });
  server.listen(old ? Number(old.port) : 0, "127.0.0.1");
  server.on("listening", () => {
    address = "http://127.0.0.1:" + server.address().port + base + "/";
    store();
    fs.writeFileSync(urlPath(args.diff), address);
  });
}

const readUrl = diff => {
  try {
    return fs.readFileSync(urlPath(diff), "utf8");
  } catch {
    return "";
  }
};
const post = async (diff, route, body) => {
  const r = await fetch(readUrl(diff).replace(/\/$/, "") + route, { method: "POST", body: JSON.stringify(body) });
  if (!r.ok) throw new Error(route + " " + r.status);
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

function startRound(args, text) {
  const state = readJson(statePath(args.diff), {});
  const last = state.round ? readJson(roundPath(args.diff, state.round), null) : null;
  if (last && (args.history || last.text === text && !state.submitted)) return { ...last, title: state.title };
  const files = parseDiff(text);
  if (!files.length) throw new Error("No changes to review in " + (args.draft || args.diff));
  const texts = Object.fromEntries(files.map(f => [f.path, fileTexts(f, readDisk(args.root, f.path))]));
  const next = { n: last ? last.n + 1 : 1, opened: Date.now(), text, files, texts };
  const draft = { comments: [], general: "", viewed: [], ...state.draft };
  if (last) {
    if (!state.submitted) fs.writeFileSync(roundPath(args.diff, last.n), JSON.stringify({ ...last, comments: draft.comments, threads: state.threads }));
    const changed = new Set(files.filter(f => {
      const [a, b] = [last.texts[f.path], texts[f.path]];
      return !a || !b || a.after !== b.after;
    }).map(f => f.path));
    for (const f of files) f.fresh = changed.has(f.path);
    draft.comments = carry(draft.comments, last, next);
    for (const key of ["viewed", "closed"]) draft[key] = (draft[key] || []).filter(p => !changed.has(p));
  } else draft.comments = draft.comments.map(c => ({ round: 1, ...c }));
  removeCopies(Object.values(state.copies || {}));
  fs.mkdirSync(path.dirname(roundPath(args.diff, 1)), { recursive: true });
  fs.writeFileSync(roundPath(args.diff, next.n), JSON.stringify(next));
  fs.writeFileSync(statePath(args.diff), JSON.stringify({ ...state, round: next.n, submitted: 0, rev: (state.rev || 0) + 1, draft, copies: {} }));
  return next;
}

async function open(args) {
  fs.mkdirSync(path.dirname(args.diff), { recursive: true });
  const text = args.history ? "" : args.draft ? draftDiff(args.draft, args.root) : fs.readFileSync(args.diff, "utf8");
  if (args.draft) args.dirs.push(args.draft);
  if (args.session === "none") args.session = "";
  if (args.session && !args.model) args.model = chatModel(args.session);
  const running = readUrl(args.diff);
  if (running) await post(args.diff, "/stop", {}).then(() => sleep(300), () => {});
  const { n, files } = startRound(args, text);
  if (args.draft && !args.history) fs.writeFileSync(args.diff, text);
  const state = readJson(statePath(args.diff), {});
  args.url = running || state.url || "";
  args.title = args.title || state.title || "";
  fs.writeFileSync(statePath(args.diff), JSON.stringify({ ...state, title: args.title }));
  fs.rmSync(urlPath(args.diff), { force: true });
  spawn(process.execPath, [__filename, "--serve", JSON.stringify(args)], { detached: true, stdio: "ignore", windowsHide: true }).unref();
  for (let i = 0; i < 50 && !readUrl(args.diff); i++) await sleep(100);
  if (!readUrl(args.diff)) throw new Error("Review server did not start");
  const sum = key => files.reduce((s, f) => s + f[key], 0);
  console.log(readUrl(args.diff) + "\n" + "round " + n + ", " + files.length + " files, +" + sum("added") + " -" + sum("removed"));
  status(args.diff, true);
}

function status(diff, quiet) {
  const state = readJson(statePath(diff), null);
  if (!state || !state.round) throw new Error("No review in " + diff);
  const open = state.draft.comments.filter(c => !c.resolved);
  if (!quiet) console.log("round " + state.round + (state.submitted ? ", submitted" : ", in review"));
  if (open.length || !quiet) console.log("open threads: " + open.length);
  for (const c of open) console.log("- [" + c.id + "] " + place(c) + (c.was ? " (outdated)" : "") + "  " + String(c.text).split("\n")[0]);
}

async function wait(diff, seconds) {
  const deadline = seconds ? Date.now() + seconds * 1000 : Infinity;
  let failures = 0;
  while (true) {
    try {
      const response = await fetch(readUrl(diff).replace(/\/$/, "") + "/wait");
      if (response.status === 409) return console.log("Replaced by a newer wait");
      const events = await response.json();
      failures = 0;
      if (events.length) return console.log("\n" + events.map(e => e.text).join("\n\n"));
      if (Date.now() + POLL_HOLD > deadline) return console.log("NO EVENTS");
    } catch {
      if (++failures > 3) throw new Error("Review is closed: " + diff);
      await sleep(500);
    }
  }
}

function parseArgs(argv) {
  const args = { diff: null, history: false, draft: "", title: "", root: "", session: process.env.CLAUDE_CODE_SESSION_ID || "", model: "", dirs: [], command: "" };
  for (let i = 0; i < argv.length; i++)
    if (argv[i] === "--history") args.history = true;
    else if (argv[i] === "--draft") args.draft = path.resolve(argv[++i]);
    else if (argv[i] === "--title") args.title = argv[++i];
    else if (argv[i] === "--session") args.session = argv[++i];
    else if (argv[i] === "--model") args.model = argv[++i];
    else if (argv[i] === "--dir") args.dirs.push(path.resolve(argv[++i]));
    else if (argv[i] === "--command") args.command = argv[++i];
    else if (argv[i] === "--root") args.root = path.resolve(argv[++i]);
    else args.diff = path.resolve(argv[i]);
  if (!args.root) args.root = projectRoot();
  return args;
}

function projectRoot() {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return process.cwd();
  }
}

async function main([mode, ...rest]) {
  if (mode === "--serve") return serve(JSON.parse(rest[0]));
  if (mode === "--status" && rest[0]) return status(path.resolve(rest[0]));
  if (mode === "--stop" && rest[0]) return post(path.resolve(rest[0]), "/stop", {});
  if (mode === "--wait" && rest[0]) return wait(path.resolve(rest[0]), Number(rest[1]) || 0);
  if (mode === "--open" && rest[0]) return open(parseArgs(rest));
  if (mode === "--helper" && rest[1]) return post(path.resolve(rest[0]), "/helper", { id: rest[1] });
  if ((mode === "--reply" || mode === "--answer") && rest.length >= 3) {
    const diff = path.resolve(rest[0]);
    for (let i = 1; i + 1 < rest.length; i += 2) await post(diff, "/reply", { id: rest[i], text: fs.readFileSync(rest[i + 1], "utf8").trim() });
    return mode === "--reply" ? wait(diff) : undefined;
  }
  if (!mode || mode.startsWith("--") && mode !== "--draft") throw new Error(USAGE);
  const args = parseArgs([mode, ...rest]);
  await open(args);
  return wait(args.diff);
}

main(process.argv.slice(2)).catch(e => {
  console.error(e.message);
  process.exitCode = 1;
});
