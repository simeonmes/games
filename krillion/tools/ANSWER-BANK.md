# Answer bank maintenance

The browser loads `bank-wikidata.js`, `bank-expanded.js` and `bank-words.js` as local assets. Gameplay needs no database connection or API key. Live rooms send the host's merged bank to guests.

`bank-wikidata.js` contains category-specific records from [Wikidata](https://www.wikidata.org/wiki/Wikidata:Data_access), whose structured data is CC0. Source queries, retrieval dates and raw records are retained in `wikidata-cache/`; `wikidata-report.txt` summarizes the import. Wikipedia language coverage estimates rarity; it is not a survey of player responses. Imports never introduce a new Plankton or Krillion tier.

`data/answer-supplement.json` contains reviewed additions for all prompts. Fixed sets such as states and alphabet letters gain alternative names rather than invented members. The compiler reuses an existing answer's tier for aliases. `data/answer-baseline.json` records the previous bank for coverage and score regression checks; `data/answer-coverage.json` reports each prompt's changes. Added spellings include canonical names of new answers as well as aliases.

Regenerate database additions from cached records (download missing records as needed):

```sh
node krillion/tools/wikidata.mjs --rebuild
node krillion/tools/expand-bank.cjs
```

Add `--refresh` to fetch fresh database records. `--only cheese` updates a selected category while retaining the others. `--dry-run` reports changes without writing files. Review database changes before shipping: several broad Wikidata classes contain unrelated objects, so these sources are deliberately excluded until more precise queries are available. Failed sources do not overwrite prior successful results during a partial update.

After editing supplements, run:

```sh
node krillion/tools/expand-bank.cjs
node krillion/tools/verify.js
node krillion/tools/expanded-bank-verify.cjs
node krillion/tools/room-verify.cjs
```

The optional `noillirk-verify.cjs` browser check needs Playwright and Chromium; pass an installed Chromium executable as its first argument if needed.

## Word prompts

`bank-words.js` makes the "Name a word that starts with …" and "Name a word that rhymes with …" prompts accept any real English word that fits, not only the hand-written answers. `words.mjs` builds it from two word lists it installs as development packages: [SCOWL](http://wordlist.aspell.net/) (`wordlist-english`, which sorts words by how common they are) and the [CMU Pronouncing Dictionary](https://github.com/cmusphinx/cmudict). The game itself needs neither.

- Tiers follow SCOWL's size levels: 10–20 Schooler, 35–50 Rare, 55–70 Deep Cut. Words past level 70, names and possessives are left out. It never adds Plankton, Too Clever or One in a Krillion answers, and never changes an answer the bank already has.
- In the "starts with" prompts, a word ending in -ed or -ing takes its base word's tier ("jumped" scores like "jump"), so a common answer can't be made rarer by adding an ending.
- A word rhymes when the sounds from its last vowel to the end match ("money" rhymes with "bee"), the same loose rule as the hand-written answers.
- It skips words the chat's `filter.js` blocks and a list of slurs and adult words at the top of `words.mjs`. Read `words-report.txt` before committing.

Run it last, since it skips whatever the other files already accept:

```sh
npm ci --prefix krillion/tools
node krillion/tools/words.mjs
node krillion/tools/verify.js
```

A prompt added to `js/prompts/` in either form ("Name a word that starts with 'K'", "Name a word that rhymes with 'moon'") is picked up the next time it runs.

## Missed answers

The game sends answers it rejects to the site's server (see `counter/README.md`). `misses.html` lists them with the mod key, most common first, and hides ones the bank has since learned. "Copy shown as JSON" gives `{ "prompt": "answer|answer" }`: choose a tier for each answer and add it to `data/answer-supplement.json`, then run `expand-bank.cjs` and the checks above.

