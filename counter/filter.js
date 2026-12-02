// Chat filter. Runs on the server, so people can't get around it by editing the page.
// checkText() returns null when a message is fine, 'link' for links, 'filter' for bad words;
// checkWords() is the same without the link check.
//
// It catches the usual dodges: capitals, l33t (sh1t, a$$), accents, look-alike Cyrillic
// letters, stretched letters (fuuuck), spaced or dotted letters (f u c k, f.u.c.k) and
// invisible characters. It can't catch everything; mods can delete and mute the rest.

// Blocked anywhere inside a word.
const PARTS = [
  'fuck', 'fck', 'fuq', 'motherf', 'shit', 'bitch', 'biatch', 'cunt', 'nigger', 'nigga', 'niggah',
  'faggot', 'retard', 'whore', 'slut', 'pussy', 'porn', 'penis', 'vagina', 'dildo', 'asshole',
  'dumbass', 'jackass', 'bastard', 'tranny', 'wetback', 'jizz', 'blowjob', 'handjob', 'horny',
  'hentai', 'testicle', 'masturbat', 'orgasm', 'erection'
];

// Blocked only as a whole word (they're also inside innocent words: class, cocktail, grape).
const WORDS = new Set([
  'ass', 'arse', 'cock', 'cocks', 'dick', 'dicks', 'cum', 'tit', 'tits', 'titty', 'titties', 'boob',
  'boobs', 'twat', 'wank', 'wanker', 'prick', 'sex', 'sexy', 'nude', 'nudes', 'rape', 'raped',
  'rapist', 'raping', 'chink', 'spic', 'kike', 'dyke', 'coon', 'gook', 'beaner', 'fag', 'fags',
  'nig', 'nigs', 'niger', 'kys', 'hoe', 'hoes', 'thot', 'porno', 'milf', 'cumming', 'semen'
]);

const PHRASES = ['kill yourself', 'kill urself', 'kill ur self', 'kill your self', 'neck yourself', 'kill yo self'];

// l33t and look-alike letters. Cyrillic а е о р с у х і ј ѕ look the same as Latin.
const SWAP = {
  '0': 'o', '1': 'i', '3': 'e', '4': 'a', '5': 's', '7': 't', '8': 'b', '9': 'g', '@': 'a', '$': 's',
  '!': 'i', '|': 'i', '€': 'e', '£': 'l', 'а': 'a', 'е': 'e', 'о': 'o', 'р': 'p', 'с': 'c', 'у': 'y',
  'х': 'x', 'і': 'i', 'ј': 'j', 'ѕ': 's', 'к': 'k', 'м': 'm', 'т': 't', 'в': 'b', 'н': 'h'
};

const collapse = w => w.replace(/(.)\1+/g, '$1');        // fuuuck -> fuck
const squeeze = w => w.replace(/(.)\1{2,}/g, '$1$1');    // asssss -> ass, boooobs -> boobs
// Collapsed copies of PARTS, for stretched spellings. 'niger' is left out so "Nigeria" is OK.
const PARTS_C = PARTS.map(collapse).filter(w => w.length >= 4 && w !== 'niger');

// Links, including "site . com" and "site (dot) com". Discord invites too.
const LINK = /(https?:|www\.|discord\.(gg|com)|\b[a-z0-9-]{2,}\s*(\.|\(dot\)|\[dot\]|\sdot\s)\s*(com|net|org|io|gg|co|me|tv|xyz|ly|app|dev|link|site|info|ru|us|uk|ca|be|to|sh|cc|gl|it|fun|online|live|lol|store|shop|club|top|vip|cn|tk|ml|gq)\b)/i;

const INVISIBLE = /[­​-‏⁠-⁤﻿]/g;

function tokens(raw) {
  let s = String(raw).replace(INVISIBLE, '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
  s = Array.from(s, ch => SWAP[ch] || ch).join('');
  return s.split(/[^a-z]+/).filter(Boolean);
}

function stems(w) {
  const out = [w];
  for (const end of ['ing', 'ers', 'er', 'es', 'ed', 's', 'y']) {
    if (w.length > end.length + 2 && w.endsWith(end)) out.push(w.slice(0, -end.length));
  }
  return out;
}

function badWord(t) {
  const sq = squeeze(t), c = collapse(t);
  for (const p of PARTS) if (t.includes(p) || sq.includes(p)) return true;
  for (const p of PARTS_C) if (c.includes(p)) return true;
  for (const w of [t, sq]) for (const s of stems(w)) if (WORDS.has(s)) return true;
  return false;
}

export function checkText(raw) {
  if (LINK.test(String(raw))) return 'link';
  return checkWords(raw);
}

// Only the word checks, without the link check. Used for Chatbot's AI answers: ordinary
// sentences like "do it. It works" can look like a link ("it.it") to the LINK pattern.
export function checkWords(raw) {
  const list = tokens(raw);
  for (const t of list) if (badWord(t)) return 'filter';
  // Letters typed one at a time: "f u c k", "f.u.c.k", "s-h-i-t"
  let run = '';
  for (const t of list.concat([''])) {
    if (t.length === 1) { run += t; continue; }
    if (run.length >= 3 && badWord(run)) return 'filter';
    run = '';
  }
  const joined = ' ' + list.join(' ') + ' ';
  for (const p of PHRASES) if (joined.includes(' ' + p + ' ')) return 'filter';
  return null;
}

// Tidies a message: no control characters, no right-to-left tricks, no stacked "zalgo" marks,
// and whitespace squashed to single spaces. Keeps emoji (including ones joined with ‍).
export function cleanText(raw) {
  return String(raw == null ? '' : raw)
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f-\u009f­​‌‎‏‪-‮⁠-⁩﻿]/g, ' ')
    .replace(/(\p{M}{2})\p{M}+/gu, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}
