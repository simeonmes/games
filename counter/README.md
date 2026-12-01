# Server: view counter + chat

One free Cloudflare Worker runs two things for simeonmes.github.io/games:

- **View counter.** Counts views (including visitors with ad blockers) and how many people
  have the site open right now. Results: https://simeonmes.github.io/games/views/
- **Chat.** The public chat room and private rooms on https://simeonmes.github.io/games/chat/

Files:

- `worker.js`: the Worker. Handles the view counter and passes `/chat/…` to `chat.js`.
- `chat.js`: the chat server. `ChatHub` keeps the room list, bans and the on/off switch;
  each `ChatRoom` keeps one room's last 100 messages and its live connections.
- `filter.js`: the word and link filter. It runs on the server, so it can't be skipped.
- `../site.js`: on every page; counts the view and holds a connection open while the page is open.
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
4. Go to **Actions → Deploy server (views + chat) → Run workflow**. When it finishes, the log
   shows the address, like `https://games-live.<something>.workers.dev`.
5. In `site.js`, `views/index.html` and `chat/js/chat.js`, replace `YOUR-SUBDOMAIN` with `<something>`.

The Action redeploys by itself whenever `counter/` changes on `main`.

## Running the chat

- **Mod tools:** on the chat page, click **Mod tools** (bottom left) and enter `CHAT_ADMIN_KEY`.
  The key is kept only until you close the tab. With it you can:
  - turn the whole chat off and on,
  - see every private room, open it, clear it or delete it,
  - in any room: delete messages, mute, kick, and ban (click a name or a message's ⋯ button),
  - unban people.
- **Ban this device** bans one browser. **Ban whole network** bans everyone on that Wi-Fi,
  which for a school means the whole school, so use it only if a device ban didn't stop someone.
- **Room owners** (whoever made a private room) can delete messages, mute, kick, lock the room,
  turn on slow mode, clear it or delete it. They can't ban.
- **Automatic rules:** the filter blocks swearing, slurs and links; one message every 1.5 s;
  300 characters max; sending the same thing 3 times in a row is blocked; more than 8 messages
  in 15 s mutes you for 2 minutes. Empty private rooms delete themselves after 24 hours.
- **Stickers** are in `chat/js/stickers.js`. The server only accepts ids listed in `STICKERS`
  in `chat.js`, so add new ones to both.
- Changing `CHAT_ADMIN_KEY` is fine; just enter the new one in Mod tools.

## Testing locally

```
npx wrangler dev --port 8787 --var "ALLOWED_ORIGINS:http://127.0.0.1:8080" --var CHAT_ADMIN_KEY:test-admin-key-123
python3 -m http.server 8080          # from the games folder
```

Then open http://127.0.0.1:8080/chat/?server=127.0.0.1:8787 (the `server` setting only works
on localhost). `chat/tools/` has automated tests for both the server and the page.

## Limits

The free Cloudflare plan allows 100,000 requests a day, shared by the counter and the chat.
Each page view is about 2 requests. Chat messages count much less than page views, because
messages over an open connection are billed at a fraction of a request. Days are in UTC.
