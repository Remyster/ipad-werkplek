#!/usr/bin/env node
// Hook (PreToolUse op Bash): een push naar main gaat nooit zomaar. Remy's regel: pas live
// als hij "push naar main" zegt. Deze hook laat het hem altijd nog even bevestigen.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

let invoer = {};
try { invoer = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { process.exit(0); }
const cmd = String(invoer.tool_input?.command || "");
if (!/\bgit\b[^\n;&|]*\bpush\b/.test(cmd)) process.exit(0);

let naarMain = /\bpush\b[^\n;&|]*(?:\s|:|\/)(main|master)\b/.test(cmd);
if (!naarMain && !/\bpush\b[^\n;&|]*\s(origin|-u)\s+\S/.test(cmd)) {
  // "git push" zonder tak: dan telt de tak waar je op staat
  try {
    const tak = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: invoer.cwd || process.cwd(), stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    naarMain = tak === "main" || tak === "master";
  } catch { /* geen repo */ }
}
if (!naarMain) process.exit(0);

process.stdout.write(JSON.stringify({
  hookSpecificOutput: {
    hookEventName: "PreToolUse",
    permissionDecision: "ask",
    permissionDecisionReason: "Dit zet het live (push naar main). Heeft Remy daar in dit gesprek \"push naar main\" voor gezegd?"
  }
}));
