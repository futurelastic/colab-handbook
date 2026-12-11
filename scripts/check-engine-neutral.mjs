#!/usr/bin/env node
// check-engine-neutral — no skill body assumes one coding agent (#531).
//
//   node scripts/check-engine-neutral.mjs [dir]      (default: skills/, guides/ and CONVENTIONS.md)
//   node scripts/check-engine-neutral.mjs --normative <file>   (one normative file, normative rules only)
//
// WHY. The skills install into any engine (#530): each engine has its own file under engines/
// saying how a skill is invoked, whether helper agents exist, and so on. A skill body that writes
// one engine's slash command, calls one engine's tool by name, or names a vendor's model reads as
// broken everywhere else — and the coupling creeps back one helpful example at a time. So this
// scans every .md under skills/ and fails on any of the shapes below. engines/ and the READMEs'
// engine table are where engine-specific text belongs; they are not scanned. The role guides
// (guides/, #642) are what the skills alias to, so they are held to the same rules by default.
//
// What fails, one rule each (a rule id is printed with every finding):
//   slash-invoke   `/<skill-name>` used as a command — name the skill instead ("run code-start").
//                  A path segment (`skills/code-start/`, `../code-start/SKILL.md`) is not a hit.
//   tool-call      one engine's helper/tool syntax: `Agent(`, `subagent_type`, `TodoWrite`,
//                  `SendMessage`, `$ARGUMENTS`, "the <X> tool" for an engine's built-in tool.
//   engine-name    a product or vendor host: Claude Code, claude.ai, Codex, Cursor, Copilot, Gemini, opencode.
//   model-name     a model family: Opus, Sonnet, Haiku, GPT-n.
//
// CONVENTIONS.md is scanned too (#779), with a rule set fit for normative text: it states what a
// rule means in the glossary's words, and how GitHub carries a word is in bindings/github.md. The
// Glossary section is exempt — its last column ("On GitHub today") is where the carrier is shown
// as an example — and the preamble's statement of why enforcement is weak names no command.
//   engine-command  a `gh` command: the issue engine's CLI.
//   engine-api      the issue engine's API surface: GraphQL, a sub-issue mutation, a REST path.
//   carrier-name    `blocked_by`, GitHub's name for what the glossary calls *depends on*; and
//                   `sub-issue` / `native parent`, its names for the glossary's *parent / child*.
//
// Exit 0 clean · 1 findings · 2 nothing to scan.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function rules(skillNames) {
  const names = skillNames.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return [
    names && { id: "slash-invoke", re: new RegExp(`(^|[^\\w./~-])/(${names})(?![\\w/-])`) },
    { id: "tool-call", re: /\bAgent\(|subagent_type|\bTodoWrite\b|\bSendMessage\b|\$ARGUMENTS\b|\b(Skill|Bash|Read|Edit|Write|Grep|Glob|Agent|Task) tool\b/ },
    { id: "engine-name", re: /Claude Code|claude\.ai|\bCodex\b|\bCursor\b|\bCopilot\b|\bGemini\b|\bopencode\b/i },
    { id: "model-name", re: /\b(Opus|Sonnet|Haiku)\b|\bGPT-?\d/i },
  ].filter(Boolean);
}

/** Rules for normative text (CONVENTIONS.md): the issue engine's commands, API and carrier names. */
export const NORMATIVE_RULES = [
  { id: "engine-command", re: /\bgh\b/ },
  { id: "engine-api", re: /\bgraphql\b|\baddSubIssue\b|\bsubIssuesSummary\b|\bsub_issues\b|\/dependencies\/|\bissues\/<[^>]*>\// },
  { id: "carrier-name", re: /\bblocked_by\b|\bsub-issues?\b|\bnative parent\b/ },
];

/** Scan one normative file, skipping the `## Glossary` section; returns `[{file, line, rule, text}]`. */
export function scanNormative(file) {
  const findings = [];
  let inGlossary = false;
  fs.readFileSync(file, "utf8").split("\n").forEach((text, i) => {
    if (/^## /.test(text)) inGlossary = /^## Glossary\b/.test(text);
    if (inGlossary) return;
    for (const r of NORMATIVE_RULES) if (r.re.test(text)) findings.push({ file, line: i + 1, rule: r.id, text: text.trim() });
  });
  return findings;
}

function mdFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...mdFiles(p));
    else if (e.isFile() && e.name.endsWith(".md")) out.push(p);
  }
  return out.sort();
}

/** Scan `dir` (a skills folder, or a folder of guides naming `skillNames`); returns `[{file, line, rule, text}]`. */
export function scan(dir, skillNames = fs.readdirSync(dir, { withFileTypes: true })
  .filter((e) => e.isDirectory()).map((e) => e.name)) {
  const rs = rules(skillNames);
  const findings = [];
  for (const f of mdFiles(dir)) {
    const lines = fs.readFileSync(f, "utf8").split("\n");
    lines.forEach((text, i) => {
      for (const r of rs) if (r.re.test(text)) findings.push({ file: f, line: i + 1, rule: r.id, text: text.trim() });
    });
  }
  return findings;
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const args = process.argv.slice(2);
  const ni = args.indexOf("--normative");
  // `--normative <file>` scans only that file with the normative rules (CI's planted copy, #779);
  // `[dir]` scans one skills folder; no argument scans everything below.
  const found = [];
  if (ni >= 0) {
    const file = path.resolve(args[ni + 1] || "");
    if (!fs.existsSync(file)) { console.error(`check-engine-neutral: no such file ${file}`); process.exit(2); }
    found.push(...scanNormative(file));
  } else {
    const dir = path.resolve(args[0] || path.join(root, "skills"));
    if (!fs.existsSync(dir)) { console.error(`check-engine-neutral: no such directory ${dir}`); process.exit(2); }
    found.push(...scan(dir));
    if (!args[0]) {
      // With no argument, the role guides the skills alias to (#642) are held to the same rules,
      // with the skills' names as the slash-command list; CONVENTIONS.md is held to the normative ones (#779).
      const guides = path.join(root, "guides");
      if (fs.existsSync(guides)) {
        const names = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
        found.push(...scan(guides, names));
      }
      found.push(...scanNormative(path.join(root, "CONVENTIONS.md")));
    }
  }
  for (const f of found) {
    console.error(`${path.relative(root, f.file)}:${f.line}: [${f.rule}] ${f.text.slice(0, 160)}`);
  }
  if (found.length) {
    console.error(`check-engine-neutral: ${found.length} engine-specific line(s) in skill, guide or normative bodies — name the skill, ` +
      `describe the capability, and leave the engine's syntax to engines/<id>.conf or bindings/github.md (#531, #779).`);
    process.exit(1);
  }
  console.log("check-engine-neutral: ok — no skill or guide body names an engine's tool, invocation or model, and CONVENTIONS.md names no engine command");
}
