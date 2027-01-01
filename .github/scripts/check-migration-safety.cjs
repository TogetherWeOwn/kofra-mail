#!/usr/bin/env node
"use strict";

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");

function quotedEnd(text, start) {
  const quote = text[start];
  if (quote === "[") {
    const end = text.indexOf("]", start + 1);
    return end === -1 ? text.length : end + 1;
  }
  if (quote !== "'" && quote !== '"' && quote !== "`") return undefined;
  let end = start + 1;
  while (end < text.length && !(text[end] === quote && text[end + 1] !== quote)) {
    end += text[end] === quote ? 2 : 1;
  }
  return Math.min(end + 1, text.length);
}

function parseStatements(sql) {
  const statements = [];
  let text = "";
  let marked = false;
  let i = 0;
  const finish = () => {
    const normalized = text.replace(/\s+/g, " ").trim();
    if (normalized) statements.push({ text: normalized, marked });
    text = "";
    marked = false;
  };
  while (i < sql.length) {
    const two = sql.slice(i, i + 2);
    const endQuote = quotedEnd(sql, i);
    if (two === "--") {
      const end = sql.indexOf("\n", i);
      const comment = sql.slice(i + 2, end === -1 ? sql.length : end);
      if (/^\s*rollback-safe:\s*\S/i.test(comment)) marked = true;
      i = end === -1 ? sql.length : end;
    } else if (two === "/*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      text += " ";
    } else if (endQuote !== undefined) {
      text += sql.slice(i, endQuote);
      i = endQuote;
    } else if (sql[i] === ";") {
      finish();
      i += 1;
    } else {
      text += sql[i];
      i += 1;
    }
  }
  finish();
  return statements;
}

const IDENT = String.raw`("[^"]+"|` + "`[^`]+`" + String.raw`|\[[^\]]+\]|[\w$.]+)`;

function bare(identifier) {
  const unquoted = identifier.replace(/^["`[]|["`\]]$/g, "");
  return unquoted.split(".").pop().replace(/^["`[]|["`\]]$/g, "");
}

function inspect(sql) {
  const statements = parseStatements(sql);
  const createdAt = new Map();
  statements.forEach(({ text }, index) => {
    const match = new RegExp(`^create\\s+(?:temp\\w*\\s+)?table\\s+(?:if\\s+not\\s+exists\\s+)?${IDENT}`, "i").exec(text);
    const name = match && bare(match[1]).toLowerCase();
    if (name && !createdAt.has(name)) createdAt.set(name, index);
  });
  const findings = [];
  for (const [index, { text, marked }] of statements.entries()) {
    if (marked) continue;
    const before = findings.length;
    let match;
    if ((match = new RegExp(`^drop\\s+table\\s+(?:if\\s+exists\\s+)?${IDENT}`, "i").exec(text))) {
      findings.push({ kind: "reference", name: bare(match[1]), message: `drops table ${bare(match[1])}` });
    } else if ((match = new RegExp(`^alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?${IDENT}\\s+(.*)$`, "i").exec(text))) {
      const table = bare(match[1]);
      const action = match[2];
      let m;
      if ((m = new RegExp(`^rename\\s+to\\s+${IDENT}`, "i").exec(action))) {
        findings.push({ kind: "reference", name: table, message: `renames table ${table} to ${bare(m[1])}` });
      } else if ((m = new RegExp(`^rename\\s+(?:column\\s+)?${IDENT}\\s+to\\s+${IDENT}`, "i").exec(action))) {
        findings.push({ kind: "reference", name: bare(m[1]), message: `renames column ${table}.${bare(m[1])}` });
      }
      for (const part of splitTopLevel(action)) {
        if ((m = new RegExp(`^drop\\s+(?:column\\s+)?(?:if\\s+exists\\s+)?${IDENT}`, "i").exec(part)) &&
          !/^(constraint|primary|foreign|unique|check|index|default)$/i.test(bare(m[1]))) {
          findings.push({ kind: "reference", name: bare(m[1]), message: `drops column ${table}.${bare(m[1])}` });
        } else if (/^add\s+(?:column\s+)?(?!constraint\b|primary\b|foreign\b|unique\b|check\b)/i.test(part) &&
          addsNotNullWithoutValue(part)) {
          findings.push({ kind: "not-null", name: table, message: `adds a NOT NULL column to ${table} without a DEFAULT or virtual generated expression known to be rollback-safe` });
        } else if (/^alter\s+(?:column\s+)?\S+\s+set\s+not\s+null\b/i.test(part)) {
          findings.push({ kind: "not-null", name: table, message: `sets a column of ${table} NOT NULL` });
        }
      }
    }
    for (const finding of findings.splice(before)) {
      const created = createdAt.get(finding.name.toLowerCase());
      if (!(finding.kind === "reference" && created !== undefined && created < index)) findings.push(finding);
    }
  }
  return findings;
}

const NUMBER = String.raw`[+-]?\s*(?:0x[0-9a-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)`;
// Keep this to literals. Even bare TRUE and FALSE can resolve to columns in generated expressions.
const NON_NULL_GROUP = new RegExp(String.raw`^\s*(?:\(\s*)*(?:${NUMBER}|'(?:[^']|'')*'|x'(?:[0-9a-f]{2})*')(?:\s*\))*\s*$`, "i");
const NON_NULL_DEFAULT = new RegExp(String.raw`^(?:${NUMBER}|\( Q \)|(?!(?:null|current_date|current_time|current_timestamp)(?![\w$]))[a-z_][\w$]*)(?=\s|$)`, "i");

function addsNotNullWithoutValue(part) {
  const clauses = columnClauses(part).replace(/^add\s+(?:column\s+)?\S+\s*/i, "");
  if (!/(?:^|\s)not\s+null(?=\s|$)/i.test(clauses)) return false;

  const generated = /(?:^|\s)as\s*(\([^)]*\))(?:\s+(stored)(?=\s|$))?/i.exec(clauses);
  if (generated) return generated[1] !== "( Q )" || generated[2] !== undefined;

  // SQLite uses the last DEFAULT clause when a column has more than one.
  const defaults = clauses.replace(/(?:^|\s)on\s+(?:delete|update)\s+set\s+default(?=\s|$)/gi, " ");
  const value = /^(?:.*\s)?default(?=\s|[(+.-])\s*(.*)/i.exec(defaults)?.[1];
  return value === undefined || !NON_NULL_DEFAULT.test(value);
}

function columnClauses(part) {
  // Q marks quoted top-level tokens and the contents of recognized literal groups.
  let out = "";
  let depth = 0;
  let groupStart;
  for (let i = 0; i < part.length; i += 1) {
    const ch = part[i];
    const endQuote = quotedEnd(part, i);
    if (endQuote !== undefined) {
      if (depth === 0) out += " Q ";
      i = endQuote - 1;
    } else if (ch === "(") {
      if (depth === 0) {
        groupStart = i + 1;
        out += " ( ";
      }
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) {
        if (NON_NULL_GROUP.test(part.slice(groupStart, i))) out += "Q";
        out += " ) ";
      }
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const endQuote = quotedEnd(text, i);
    if (endQuote !== undefined) {
      i = endQuote - 1;
    } else if (text[i] === "(") depth += 1;
    else if (text[i] === ")") depth -= 1;
    else if (text[i] === "," && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

const EXCLUDED = [
  ":(exclude,glob)**/migrations*/**",
  ":(exclude,glob)**/*.md",
  ":(exclude,glob)**/*.lock",
  ":(exclude,glob)**/package-lock.json",
  ":(exclude,glob)**/pnpm-lock.yaml",
];

function referencedAt(rev, name) {
  try {
    execFileSync("git", ["grep", "-q", "-I", "-i", "-w", "-F", "-e", name, rev, "--", ".", ...EXCLUDED], { stdio: "ignore" });
    return true;
  } catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function run(base, dirs) {
  const changed = execFileSync("git", ["diff", "--name-only", "--diff-filter=AMR", `${base}...HEAD`, "--", ...dirs], {
    encoding: "utf8",
  })
    .split("\n")
    .filter((file) => file.endsWith(".sql"));
  const applied = execFileSync("git", ["diff", "--name-status", "--diff-filter=MRD", `${base}...HEAD`, "--", ...dirs], {
    encoding: "utf8",
  })
    .split("\n")
    .map((line) => line.split("\t")[1])
    .filter((file) => file?.endsWith(".sql"));
  let failed = applied.length > 0;
  for (const file of applied) {
    console.log(`::error file=${file}::${file} is on main, so it already ran in production. Revert this edit, rename or delete, and add a new migration instead.`);
  }
  return scan(changed, [base], (file) => fs.readFileSync(file, "utf8"), failed);
}

function scan(changed, bases, read, failed = false) {
  for (const file of changed) {
    for (const finding of inspect(read(file))) {
      let reason = "";
      if (finding.kind === "not-null") {
        reason = "the previous release keeps writing rows without it";
      } else {
        const base = bases.find((rev) => referencedAt(rev, finding.name));
        if (base) {
          reason = `the live release (${base.slice(0, 12)}) still uses "${finding.name}"; stop using it in one release and drop it in the next`;
        } else if (referencedAt("HEAD", finding.name)) {
          reason = `this change still uses "${finding.name}"`;
        }
      }
      if (reason) {
        failed = true;
        console.log(`::error file=${file}::${file} ${finding.message}, which is not rollback-safe: ${reason}. Add a DEFAULT, or split it into expand then contract releases. A reviewed exception takes a "-- rollback-safe: <reason>" comment on the statement.`);
      }
    }
  }
  console.log(failed ? "Not rollback-safe." : `Checked ${changed.length} migration file(s): rollback-safe.`);
  return failed ? 1 : 0;
}

module.exports = { parseStatements, inspect };

if (require.main === module) {
  const [base, ...dirs] = process.argv.slice(2);
  if (dirs[1] === "--live-pending") {
    const [dir, , ...files] = dirs;
    const bases = (base || "").split(",");
    if (dir !== "workers/mail-backend/migrations/" || bases.some((rev) => !/^[0-9a-f]{40}$/.test(rev)) ||
        files.some((file) => !file.startsWith(dir) || !/^\d{4}_[a-z0-9_-]+\.sql$/.test(file.slice(dir.length)))) {
      console.error("Invalid live migration scanner input");
      process.exit(2);
    }
    process.exit(scan(files, bases, (file) => execFileSync("git", ["show", `HEAD:${file}`], { encoding: "utf8" })));
  }
  if (!/^[0-9a-f]{7,40}$/.test(base || "")) {
    console.error("usage: check-migration-safety.cjs <base-sha> [migration-dir ...]");
    process.exit(2);
  }
  process.exit(run(base, dirs.length ? dirs : ["migrations/"]));
}
