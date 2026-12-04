# Server: view counter + chat

One free Cloudflare Worker runs two things for simeonmes.github.io/games:

- **View counter.** Counts views (including visitors with ad blockers) and how many people
  have the site open right now. Results: https://simeonmes.github.io/games/views/
- **Chat.** Discord-style servers (joined with a 6-character code), text and voice channels and DMs on
  https://simeonmes.github.io/games/chat/
- **Krillion rooms.** Live multiplayer rooms for Krillion: every player's browser connects to
  one Durable Object per room code, which passes messages between the host and the guests.
- **Krillion misses.** Answers Krillion players typed that its answer bank didn't accept, so the
  bank can grow where people actually look. Read them on
  https://simeonmes.github.io/games/krillion/misses.html with the mod key (see below).

Files:

- `worker.js`: the Worker. Handles the view counter and passes `/chat/…` to `chat.js`.
- `chat.js`: the chat server. `ChatHub` keeps the server list, site-wide bans, reports and the
  on/off switches. Each `ChatServer` holds one server: channels, messages, reactions, members,
  roles and server bans. Each `ChatUser` holds one person: profile, server list, DMs, blocks.
- `filter.js`: the word and link filter. It runs on the server, so it can't be skipped.
- `package.json`: the Anthropic SDK, for Chatbot's Claude answers. The deploy Action installs it.
- `../site.js`: on every page; counts the view and holds a connection open while the page is open.
- **Feedback box** (in `../site.js`): on the main page (in `<section id="site-feedback">`) and as a
  "💬 Feedback" tab on every game page. People pick a question (what games to add, what to add to
  this game, a bug…), write up to 500 characters, and on game pages can rate it 1–5 stars. It's
  anonymous: no names, and the network is kept only as a daily-changing hash for the limits (one
  message every 30 s, 20 a day per network). Read and delete it in chat's **Mod tools → Feedback**.
- `../views/`: shows the view numbers. `../chat/`: the chat page.

## Setup (once)

1. Make a free account at https://dash.cloudflare.com and open **Workers & Pages** once, so
   Cloudflare gives your account a `<something>.workers.dev` subdomain. Note the
   **Account ID** shown on that page.
2. In Cloudflare, go to **My Profile → API Tokens → Create Token**, use the
   **Edit Cloudflare Workers** template, and copy the token.
3. In this GitHub repo, go to **Settings → Secrets and variables → Actions** and add:
   - `CLOUDFLARE_API_TOKEN`: the token
   - `CLOUDFLARE_ACCOUNT_ID`: the Account ID
   - `CHAT_ADMIN_KEY`: a long password you make up. It unlocks **Mod tools** on the chat page.
     Use something nobody could guess (20+ characters).
   - `CHAT_SPOKES_KEY`: a different long password, for a **Spokesperson** (see below). The
     deploy stops if it's missing.
   - `TURN_KEY_ID` and `TURN_KEY_API_TOKEN` (optional): turn on voice and video calls. See
     "Voice and video calls" below.
4. Go to **Actions → Deploy server (views + chat) → Run workflow**. When it finishes, the log
   shows the address, like `https://games-live.<something>.workers.dev`.
5. In `site.js`, `views/index.html` and `chat/js/chat.js`, replace `YOUR-SUBDOMAIN` with `<something>`.

The Action redeploys by itself whenever `counter/` changes on `main`.

## Running the chat

**How it works for players**

- On their first visit, people pick a nickname, a picture (emoji) and a colour, and can add an
  "about me" line and a status (online, away, do not disturb). Their browser keeps a secret
  **recovery code** (Profile → Recovery code). That code *is* their account: it moves their
  profile, servers, friends and DMs to another device. There are no passwords or emails.
- Anyone can **create a server** (up to 3 each) and share its **6-character code**. Joining is
  just typing the code. A server holds up to 100 members, and a person can be in 10 servers.
- Servers have **text channels** (up to 15), optionally grouped into **categories**. Channels
  can be announcements-only, have slow mode, or be **private** to certain roles.
- Messages support replies, reactions, editing, deleting your own, @mentions, stickers, images,
  and formatting: `**bold**`, `*italic*`, `~~strike~~`, `` `code` `` and `||spoilers||`.
  Staff can **pin** messages (📌 in the header lists them), and 🔍 **searches** a server.
- **Polls** (📊 button or `/poll Question | A | B`) and **slash commands**: `/roll 2d6`,
  `/flip`, `/8ball question`, and `/trivia`, where a bot asks a question and the first right
  answer in chat gets a point. Questions are in `trivia.js`; add more there.
- **AI Chatbot:** `/ask question` posts the question, and Chatbot answers it as a reply. To ask
  about a picture, type `/ask …` first, then add an image (🖼️, paste or drag): it waits above the
  box until you press Enter (see "Chatbot (/ask)" below).
- **Leaderboards** (🏆): trivia points, plus best scores from Krillion, Skyward, Idle Miner
  and the Celeste game. The chat page reads them from the games' own saves in the
  same browser, so they're as trustworthy as a save file: fine for friends, easy to fake.
- **Playing status:** `site.js` on each game page holds a small connection open for people with
  a chat profile, so their servers see "🎮 Playing Krillion". It can be turned off in Profile.
- **Game invites:** Squint and Krillion rooms have a **Share to chat** button. It opens chat in a
  new tab and posts an invite card (with a Join button) wherever the player picks.
- **Voice channels** (🔊): click one to join its call. People talk, and can turn on their
  camera or share their screen. Up to 6 people per call. New servers come with a voice channel
  called `lounge`; staff make more from ＋ (pick "Voice"). See "Voice and video calls" below.
- **Friends:** send requests from someone's name (you must share a server). Friends can DM you
  even without a shared server, and can be added to **group DMs** (up to 10 people, text,
  stickers and polls; no images).
- **DMs** work between friends and between people who share a server, and anyone can block
  someone (Profile → Blocked people). DMs are text, stickers and game invites; no images.
- **Notifications:** a sound and (if allowed) a browser notification for DMs, group messages
  and @mentions. "Do not disturb" silences them; any server can be muted from its menu.
- Servers and group DMs nobody uses for 30 days are deleted.

**Roles inside a server**

- **Owner** (whoever made it): can do everything, including renaming it, changing its icon and
  deleting the server.
- **Custom roles** (Server settings → Roles): each has a name, a colour, and any of these
  permissions: manage channels and categories; manage messages (delete others', pin); manage
  members (mute, kick, ban, unban); manage roles; lock the server. Roles are ranked: people can
  only act on people and roles below their own highest role, and can't hand out permissions they
  don't have. Roles set to "show separately" get their own group in the member list. Give or
  remove a role by clicking someone's name.
- Servers made before custom roles had a fixed "Mod" role; it becomes a custom role called
  "Mod" automatically.

**Site mod tools** (you)

- On the chat page, click **Mod tools** (bottom left) and enter `CHAT_ADMIN_KEY`.
  The key is kept only until you close the tab. With it you can:
  - turn the whole chat off and on, and turn images, Chatbot or voice and video calls off for everyone,
  - see every server, open it without joining (you show up as SITE MOD), clear it or delete it,
  - in any server, do everything an owner can, plus ban people from all of chat,
  - handle reports: delete the message, ban the sender, or dismiss it. Reported DMs show only
    the reported message; DMs can't be opened otherwise.
  - unban people.
- **Ban this device** bans one browser. **Ban whole network** bans everyone on that Wi-Fi,
  which for a school means the whole school, so use it only if a device ban didn't stop someone.
- **Automatic rules:** the filter blocks swearing, slurs and links (in names, server names,
  channel names, messages, edits and DMs); one message every 1.2 s; 400 characters max;
  sending the same thing 3 times in a row is blocked; more than 8 messages in 15 s mutes you
  for 2 minutes. Messages reported by 3 different people are removed automatically.
- **Images:** JPG, PNG, GIF or WebP in server channels. Photos are shrunk to 1280px in the
  browser first; GIFs must be under 1 MB. One image every 15 s per person, and each server
  keeps its last 60 images.
- **If you ever see an image of a child being sexually abused:** don't just delete it. Report
  it to the NCMEC CyberTipline (https://report.cybertip.org/), which US law expects from anyone
  hosting user uploads, and then delete it. Don't download or forward it.
- **Stickers** are in `chat/js/stickers.js`. The server only accepts ids listed in `STICKERS`
  in `chat.js`, so add new ones to both. The same goes for `EMOJI` (pictures and server icons).
- Changing `CHAT_ADMIN_KEY` is fine; just enter the new one in Mod tools.

**Spokesperson** (someone you trust to make announcements)

- Give them `CHAT_SPOKES_KEY`. On the chat page they click **Spokesperson** (bottom left, next
  to Mod tools) and enter it. It only works there, and the admin key doesn't work there.
- Their panel is just a list of every server. They can open any of them without joining or an
  invite, even locked ones, and send messages there. Their messages carry a SPOKESPERSON badge.
- That's all. They can't moderate, react, vote, see private channels, open group DMs or open
  Mod tools. Server bans, kicks, mutes, slow mode, read-only channels, the filter
  and site bans all still apply to them, and server owners and mods can kick or mute them.
- To take it away, change `CHAT_SPOKES_KEY` and redeploy.

## Chatbot (/ask)

Chatbot answers with **Claude Haiku** (Anthropic's API) when the `ANTHROPIC_API_KEY` secret is
set, and with **Cloudflare Workers AI** (the `[ai]` binding in `wrangler.toml`) if it isn't, or
whenever a Claude call fails. So if the key stops working or runs out of credit, Chatbot keeps
answering with the free model.

**Turning Claude on**

1. In https://console.anthropic.com, set a monthly **spending limit** (Settings → Limits), e.g. $5.
2. In this GitHub repo, go to **Settings → Secrets and variables → Actions** and add
   `ANTHROPIC_API_KEY` with your key. Never put the key in a file or a chat message.
3. Run **Actions → Deploy server (views + chat) → Run workflow** (or push a change to `counter/`).
   To go back to Workers AI only, delete the secret here and also from the Worker in Cloudflare
   (Workers & Pages → games-live → Settings → Variables and Secrets).

**Settings** (top of `chat.js`)

- `ASK_CLAUDE` is the Claude model, `ASK_MODEL` the Workers AI backup (the list is in the
  Cloudflare dashboard under **AI → Workers AI → Models**).
- `ASK_SYSTEM` is the instruction the model gets before every question (short answers, no links,
  suitable for teens, say when unsure). Each question is answered on its own, with no memory.
- Limits: one question every 20 s per person, 20 per person per day, and 150 a day for the whole
  site (`ASK_PER_DAY`). Failed answers don't count.

**Images:** an image added while the message starts with `/ask` is sent with the question. It's
posted like any image (so the image rules and the images switch apply), the question replies to
it, and Claude answers about it. `/ask` alone asks "What's in this image?". Only Claude can see
images, so without the key, or if Claude fails, Chatbot says it can't look at images right now.
The instructions tell it never to guess who a real person in a photo is.

**Cost:** Claude Haiku is about $0.0001 per answer (about $0.0003 with an image), so 150 answers a day is roughly $0.45 a month.
`ASK_PER_DAY` caps it; the spending limit in the Anthropic Console is the backstop. Workers AI is
free up to a daily allowance (reset at midnight UTC).

**Safety:** questions and answers both go through `filter.js`. Answers that fail it, and questions
Claude declines, get "Sorry, I can't answer that one here", and links are taken out. Every answer
is labelled "AI answer · it can be wrong". Only the question text is sent to the AI: no names or
ids. Staff can delete Chatbot's messages, and Mod tools has a switch to turn Chatbot off and shows
how many answers were used today. Anthropic's usage policy has rules for products used by minors;
read it before turning Claude on for a site kids use.

**If answers stop:** the Worker's logs (Cloudflare dashboard → Workers & Pages → games-live → Logs)
show `claude failed 401` for a wrong key, `429` for too many requests, or a Workers AI error.

## Voice and video calls

Voice channels in servers hold calls: sound, cameras and screen shares, up to 6 people.

**How it works.** The calls use WebRTC, which browsers have built in. Each person's browser
connects to every other person's in the call (a "mesh"), so the sound and video don't go
through this Worker at all. The Worker only does two small jobs: it keeps track of who's in
which voice channel, and it passes on the short setup messages ("signaling") the browsers swap
to find each other. That code is in `chat.js` under "voice channels"; the browser side is
`../chat/js/voice.js`. Because everyone sends their camera to everyone, a call stays small
(`VC_SIZE`).

**Turning calls on (once).** Calls go through a **TURN relay**, Cloudflare Realtime TURN. With
a relay, people's browsers only ever see the relay's address, never each other's IP address
(the chat promises never to share those). It also makes calls work on school and office
networks that block direct connections. Until the relay is set up, calls refuse to start and
Mod tools says "Not set up".

1. In the Cloudflare dashboard, open **Realtime → TURN Server** (it may be under "Calls" in
   older dashboards) and create a TURN key. It shows a **Turn Token ID** and an **API Token**.
2. Add them as GitHub repository secrets `TURN_KEY_ID` and `TURN_KEY_API_TOKEN`.
3. Run the deploy Action again (Actions → Deploy server → Run workflow). Mod tools should then
   show voice as ready.

**Cost.** Check Cloudflare's current TURN pricing in its dashboard. When this was written there
was a monthly free allowance of relay traffic, then a charge per GB. Voice is tiny (about 20 MB an
hour per person). Cameras use the most: each camera is capped at about 450 kbit/s for each
other person watching it, so a 4-person call with every camera on relays roughly 2 to 3 GB an
hour. Screen shares are capped at about 1.2 Mbit/s for each viewer.

**Safety.**
- Only members of a server can join its calls. Private voice channels work like private text
  channels, and anyone who loses access is taken out of the call.
- Muting someone (from their name) also silences them in calls and hides their camera and
  screen. Server staff with "Manage members" can **Disconnect from voice**.
- People can **Mute for me** anyone in their call, and people they've blocked are silenced and
  hidden.
- Calls aren't recorded and can't be reported like messages, so Mod tools has a switch that
  turns all calls off at once (it ends every call).

**Testing locally.** Start `wrangler dev` with `--var VOICE_DIRECT:1`. That skips the relay and
lets the browsers connect directly (fine on your own computer, but they'd see each other's IP
address, so never set it on the real Worker). `chat/tools/voice-test.cjs` runs a real call
between headless browsers with a fake microphone and camera.

## Krillion rooms

`krillion-room.js` holds one `KrillionRoom` object per six-digit room code. The host's browser
still runs the game (prompts, scoring, results, in `krillion/js/room.js`); the object only passes
messages along, stamps each guest's messages with that guest's id so nobody can pose as someone
else, and tells the host when guests join or leave. It doesn't store the game.

- A host whose connection drops has 30 seconds to come back (its browser retries with a secret
  token the room gave it). After that the guests are told the room closed and the code is free.
- Only pages on `ALLOWED_ORIGINS` can open rooms. Guest messages are capped at 4 KB, the host's
  at 1 MB (a prompt carries its whole answer list), and a room holds at most 12 guests.
- Sockets hibernate between messages, so idle rooms cost nothing. Each message counts as 1/20 of
  a request against the free plan's daily 100,000.

`krillion/tools/browser-verify.cjs` plays a two-player room in Chromium against `wrangler dev`
(see Testing locally). Squint still connects players through the public PeerJS server.

## Krillion misses

`krillion/js/misses.js` sends each answer the game rejects, with its prompt, when the round
ends: `POST /krillion/miss`. The `Counter` object keeps one row per prompt and answer, counting
**player-days** (a browser that types the same thing twice on one day counts once). Browser ids
are kept for the current day only, to spot those repeats. No names, IPs or chat ids are stored.

- Answers go through `filter.js`; ones it blocks aren't stored.
- Limits: 20 misses per request, 300 per browser per day, 20,000 new rows per day for the site.
  Requests from other sites and from bots are ignored.
- `krillion/misses.html` lists them (`POST /krillion/misses`). It asks for `CHAT_ADMIN_KEY`, the
  mod key, with the same lockout after wrong tries as Mod tools. It can remove junk rows, hide
  answers the bank has since learned, and copy the rest as JSON for
  `krillion/tools/data/answer-supplement.json`.

## Testing locally

```
npx wrangler dev --port 8787 --persist-to /tmp/chat-test --var "ALLOWED_ORIGINS:http://127.0.0.1:8080" --var CHAT_ADMIN_KEY:test-admin-key-123 --var CHAT_SPOKES_KEY:test-spokes-key-456
python3 -m http.server 8080          # from the games folder
```

`wrangler dev` sends `/ask` questions to the real Workers AI, so it asks you to log in to
Cloudflare and uses your real daily allowance. Add `--var ANTHROPIC_API_KEY:your-key` to test
with Claude (that uses real credit). Run `npm install` in `counter/` once first.

For Krillion rooms, open http://127.0.0.1:8080/krillion/?server=127.0.0.1:8787 in two windows,
or run `node krillion/tools/browser-verify.cjs`.

Then open http://127.0.0.1:8080/chat/?server=127.0.0.1:8787 (the `server` setting only works
on localhost). `chat/tools/` has automated tests: `server-test.mjs` (needs the `ws` package)
and `browser-test.cjs` (needs Playwright; it serves the page itself, so no http.server needed).
`voice-test.cjs` tests calls (start wrangler with `--var VOICE_DIRECT:1` for it).

## Limits

The free Cloudflare plan allows 100,000 requests a day, shared by the counter and the chat.
Each page view is about 2 requests, and each image someone loads is 1 (browsers cache them
after that). Opening the chat page costs a few requests for each server you're in, because the
page keeps one connection to your profile and one to each of your servers (that's how unread
badges and online dots stay live). Chat messages count much less than page views, because
messages over an open connection are billed at a fraction of a request. Days are in UTC.
