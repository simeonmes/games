// Builds js/bank-words.js: for the "Name a word that starts with …" and "Name a word that
// rhymes with …" prompts, the bank accepts any real English word that fits the rule, not only
// the hand-written answers.
//
//   npm ci --prefix krillion/tools          once, to get the two word lists below
//   node krillion/tools/words.mjs           writes js/bank-words.js and tools/words-report.txt
//   node krillion/tools/words.mjs --dry-run report only
//
// Words come from SCOWL (wordlist-english), which sorts English into size levels from 10 (the
// most common words) to 70 (the largest list meant for spell checking). The level sets the
// tier, so a common word scores less than an obscure one:
//   10–20 Schooler · 35–50 Rare · 55–70 Deep Cut
// Rhymes come from the CMU Pronouncing Dictionary. A word rhymes when everything from its last
// vowel sound to the end matches the prompt word ("money" rhymes with "bee"), which is the
// same loose rule the hand-written answers already follow.
//
// It never adds Plankton, Too Clever or One in a Krillion answers, never changes an answer the
// bank already has, and skips words the chat's word filter blocks (../../counter/filter.js).
// Run it after wikidata.mjs and expand-bank.cjs, since it skips what those files accept.

import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dictionary as CMU } from "cmu-pronouncing-dictionary";
import { checkWords } from "../../counter/filter.js";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const OUT = path.join(root, "js", "bank-words.js");
const REPORT = path.join(here, "words-report.txt");
const dryRun = process.argv.includes("--dry-run");

// ---- The word list: every lowercase word up to level 70, with the level it first appears at.
const LEVELS = [10, 20, 35, 40, 50, 55, 60, 70];
const level = new Map();
for (const lv of LEVELS) for (const variant of ["english", "american", "british"]) {
  for (const w of require(`wordlist-english/${variant}-words-${lv}.json`)) {
    // Capitalised words are names, and apostrophes are possessives ("jack's").
    if (/^[a-z]{2,}$/.test(w) && !level.has(w)) level.set(w, lv);
  }
}
const tierOfLevel = lv => lv <= 20 ? "s" : lv <= 50 ? "r" : "d";

// ---- The bank as the game sees it, without this file's own output.
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");
const scripts = [...html.matchAll(/src="(js\/[^"?]+\.js)/g)].map(m => m[1])
  .filter(f => !["main", "room", "audio", "scene", "bank-words"].some(n => f === `js/${n}.js`));
const ctx = vm.createContext({ console });
vm.runInContext(scripts.map(f => fs.readFileSync(path.join(root, f), "utf8")).join("\n") + ";this.api = { PROMPTS, Match, tiersFor };", ctx);
const { PROMPTS, Match, tiersFor } = ctx.api;

// Slurs, sexual words and drug words that the chat filter lets through, since it is written
// for chat messages rather than dictionaries. A hand-written answer can still accept one.
const BLOCK = new RegExp("(" + [
  "sex", "sodom", "orgy", "orgies", "nympho", "pimp", "piss", "molest", "transvest", "lynch",
  "jihad", "negro", "bimbo", "druggie", "junkie", "crapp", "frigg", "shagg", "busty", "honky",
  "honkie", "darkie", "darky", "gypsy", "gypsies", "pansy", "pansies", "kinky", "kinki", "booty",
  "virgin", "perver", "queer", "spank", "screwing", "sucking", "lusty", "lusting", "^homo$", "^jap$",
].join("|") + ")");

// ---- Rhymes: the sounds from the last vowel to the end, without stress marks.
const VOWEL = /^(AA|AE|AH|AO|AW|AY|EH|ER|EY|IH|IY|OW|OY|UH|UW)/;
function rhymeTail(pron) {
  const ph = pron.split(" ");
  let i = ph.length - 1;
  while (i > 0 && !VOWEL.test(ph[i])) i--;
  return ph.slice(i).join(" ").replace(/[012]/g, "");
}
// The prompt word counts in every way it can be said; other words only in their main
// pronunciation, since the extra ones include spelled-out letters ("cod" as C-O-D) and rare
// readings ("the" as "thee") that would let odd words through.
function tailsOf(word, all) {
  const out = new Set();
  for (let n = 1; CMU[n === 1 ? word : `${word}(${n})`] && (all || n === 1); n++) out.add(rhymeTail(CMU[n === 1 ? word : `${word}(${n})`]));
  return out;
}

// "jumped" and "jumping" come from "jump": they get jump's tier, so adding -ed or -ing to a
// common answer can't make it score more.
function basesOf(w) {
  const out = [];
  const stem = (end) => {
    const s = w.slice(0, -end.length);
    out.push(s, s + "e");
    if (/([b-df-hj-np-tv-z])\1$/.test(s)) out.push(s.slice(0, -1));
  };
  if (w.endsWith("ied")) out.push(w.slice(0, -3) + "y");
  else if (w.endsWith("ed")) stem("ed");
  if (w.endsWith("ing")) stem("ing");
  return out.filter(b => b.length >= 3);
}

const out = {}, report = [];
for (const [pi, [q]] of PROMPTS.entries()) {
  const starts = q.match(/^Name a word that starts with '([A-Z])'$/);
  const rhymes = q.match(/^Name a word that rhymes with '([a-z]+)'$/);
  if (!starts && !rhymes) continue;

  const bank = Match.build(tiersFor(pi));
  let fits, rule;
  if (starts) {
    const letter = starts[1].toLowerCase();
    fits = w => w.startsWith(letter);
    rule = `starts with ${letter}`;
  } else {
    const target = rhymes[1];
    const want = tailsOf(target, true);
    if (!want.size) { report.push(`!! ${q}: "${target}" is not in the pronouncing dictionary. Skipped.`); continue; }
    fits = w => w !== target && [...tailsOf(w)].some(t => want.has(t));
    rule = `rhymes with ${target} (${[...want].join(", ")})`;
  }

  // Shorter and more common words first, so a word's base is placed before the word.
  const words = [...level.keys()].filter(fits)
    .sort((a, b) => level.get(a) - level.get(b) || a.length - b.length || a.localeCompare(b));
  const added = new Map(); // key -> tier, for words this run adds
  const add = { s: [], r: [], d: [] };
  let blocked = 0;
  for (const w of words) {
    const k = Match.key(w);
    if (!k || bank.index.has(k) || added.has(k)) continue;
    if (checkWords(w) || BLOCK.test(w)) { blocked++; continue; }
    let tier = tierOfLevel(level.get(w));
    if (starts) {
      for (const b of basesOf(w)) {
        const bk = Match.key(b);
        const t = bank.index.get(bk)?.tier || added.get(bk);
        if (t) { tier = t; break; }
      }
    }
    // A base that was "too clever" or the krillion answer doesn't pass that on to its -ed form.
    if (!add[tier]) tier = tierOfLevel(level.get(w));
    add[tier].push(w);
    added.set(k, tier);
  }

  out[q] = Object.fromEntries(Object.entries(add).filter(([, v]) => v.length).map(([t, v]) => [t, v.join("|")]));
  const n = added.size;
  console.log(`${q}: ${bank.entries.length} answers before, ${n} words added`);
  report.push(`${q}  [${rule}]`);
  report.push(`    ${bank.entries.length} answers before, ${n} added (s ${add.s.length} · r ${add.r.length} · d ${add.d.length}), ${blocked} blocked by the word filter`);
  for (const t of ["s", "r", "d"]) if (add[t].length) report.push(`    ${t}: ${add[t].slice(0, 25).join(", ")}${add[t].length > 25 ? ", …" : ""}`);
}

const js = `"use strict";
// Generated by tools/words.mjs from SCOWL (wordlist-english) and the CMU Pronouncing
// Dictionary. Real words that fit the "starts with" and "rhymes with" prompts, tiered by how
// common the word is. Re-run the script to regenerate; don't edit by hand.

BANK_SOURCES.push(${JSON.stringify(out, null, 2)});
`;
if (!dryRun) {
  fs.writeFileSync(OUT, js);
  fs.writeFileSync(REPORT, report.join("\n") + "\n");
  if (!html.includes("bank-words.js")) {
    fs.writeFileSync(path.join(root, "index.html"),
      html.replace(/(<script src="js\/bank-expanded\.js[^"]*"><\/script>)/, `$1\n<script src="js/bank-words.js?v=1"></script>`));
  }
}
console.log(dryRun ? "\n(dry run: nothing written)" : `\nwrote ${path.relative(process.cwd(), OUT)} (${(js.length / 1024).toFixed(0)} KB) and ${path.relative(process.cwd(), REPORT)}`);
