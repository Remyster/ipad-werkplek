#!/usr/bin/env node
// Hoogt het versienummer in de cachenaam van sw.js op (bv. werkhub-v53 → werkhub-v54).
import { readFileSync, writeFileSync } from "node:fs";
const pad = process.argv[2] || "sw.js";
const t = readFileSync(pad, "utf8");
const re = /(const\s+CACHE\w*\s*=\s*["'][^"']*?-v)(\d+)(["'])/;
const m = t.match(re);
if (!m) { console.error(`Geen cachenaam met -vNN gevonden in ${pad}`); process.exit(1); }
const nieuw = Number(m[2]) + 1;
writeFileSync(pad, t.replace(re, `$1${nieuw}$3`));
console.log(`${pad}: v${m[2]} → v${nieuw}`);
