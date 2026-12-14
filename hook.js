const fs = require("fs");
const path = require("path");

const RULES = path.join(__dirname, "rules.md");
const CODE = path.join(__dirname, "code.md");

const MARKER = /^[ \t]*<!-- handmade:(on|off|feature (\{.*\})) -->[ \t]*$/gm;
const MARKER_PROBE = "<!-- handmade:";

const GIT_OPTIONS = String.raw`(?:\s+(?:-C|-c)\s+\S+|\s+--[\w-]+(?:=\S+)?)*`;
const BRANCH_READ_FLAGS = String.raw`-(?:a|r|l|v|vv|-all|-remotes|-list|-verbose|-show-current|-contains|-merged|-no-merged|-points-at)\b`;
const BLOCKED_GIT = new RegExp(
  String.raw`\bgit` + GIT_OPTIONS +
  String.raw`\s+(?:commit|push|merge|rebase|cherry-pick|revert|am|switch|checkout\s+-[bB]|branch\s+(?!` + BRANCH_READ_FLAGS + String.raw`)\S)`
);

function readInput() {
  try {
    return JSON.parse(fs.readFileSync(0, "utf8") || "{}");
  } catch {
    return {};
  }
}

function loadRows(transcriptPath) {
  let content;
  try {
    content = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return null;
  }
  if (!content.includes(MARKER_PROBE)) return null;
  const rows = [];
  for (const line of content.split("\n")) {
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {}
  }
  return rows;
}

function activeBranch(rows) {
  const byUuid = new Map();
  let leaf = null;
  for (const row of rows) {
    if (!row || !row.uuid || row.isSidechain) continue;
    byUuid.set(row.uuid, row);
    leaf = row;
  }
  const branch = [];
  const seen = new Set();
  for (let row = leaf; row && !seen.has(row.uuid);) {
    seen.add(row.uuid);
    branch.push(row);
    const parent = row.parentUuid || row.logicalParentUuid;
    row = parent ? byUuid.get(parent) : null;
  }
  return branch.reverse();
}

function markerTexts(row) {
  const message = row.message;
  if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content
    .filter(block => block && block.type === "text" && typeof block.text === "string" && block.text.includes(MARKER_PROBE))
    .map(block => block.text);
}

function readState(transcriptPath) {
  const state = { enabled: false, feature: null };
  const rows = transcriptPath ? loadRows(transcriptPath) : null;
  if (!rows) return state;
  for (const row of activeBranch(rows)) {
    for (const text of markerTexts(row)) {
      for (const match of text.matchAll(MARKER)) {
        if (match[1] === "on") {
          state.enabled = true;
          state.feature = null;
        } else if (match[1] === "off") {
          state.enabled = false;
          state.feature = null;
        } else if (state.enabled) {
          try {
            state.feature = JSON.parse(match[2]);
          } catch {}
        }
      }
    }
  }
  return state;
}

function guard(input) {
  const command = input.tool_input && input.tool_input.command;
  if (typeof command !== "string" || !BLOCKED_GIT.test(command)) return;
  if (!readState(input.transcript_path).enabled) return;
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "Режим handmade: коммиты, пуши и ветки делает пользователь. Не повторяй команду и не обходи запрет — предложи пользователю выполнить её самому."
    }
  }));
}

function remind(input) {
  const state = readState(input.transcript_path);
  if (!state.enabled) return;
  const feature = state.feature;
  let featureLine = " Фича или задача не оформлена — продолжай по intake.md: plan — разделы 4–5, start — разделы 1–3.";
  if (feature && feature.name && feature.kind === "task")
    featureLine = ` Задача: ${feature.name} — «Лёгкий режим» rules.md, для бага сначала диагноз.`;
  else if (feature && feature.name)
    featureLine = ` Фича: ${feature.name} — ${feature.iterations || "?"}, UML: ${feature.uml || "?"}.` +
      " Итерация — в своём форке основного чата.";
  process.stdout.write(
    `[handmade: ON] Правила: ${RULES}, ${CODE} — перечитай, если их нет в контексте. ` +
    "Изменения — только через окно AskUserQuestion, одно на шаг, без варианта «Есть правки» — правки пишутся в поле ответа; чтение свободно; коммиты, пуши, ветки — никогда. " +
    "Код — эталоном в чате; ход с эталоном заканчивается вопросом «Как закрываем шаг M?» с кнопками «Сделай» (Claude пишет эталон без окна) и «Сделал» (ревью diff). " +
    "Вопросы на внимательность — только в конце шага, задачи или итерации, необязательные." +
    featureLine + "\n"
  );
}

const input = readInput();
if (process.argv[2] === "guard") guard(input);
else remind(input);
