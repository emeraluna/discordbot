# Discord Keyword Watcher (Chrome / Edge extension)

Watches the Discord servers your logged-in account has joined for keywords (job posts, help requests,
anything) and keeps a clickable list of links to the matching messages.

## Install
1. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked** and select this folder.
3. Open https://discord.com/app in a tab and log in. Keep that tab open (it can stay in the background).

## Features
- **Links tab**: every match, newest first. Click to jump to the message in your Discord tab (no reload).
  Visited links are dimmed and marked "✓ visited". Delete one with ✕, or use *Clear all* / *Mark all read*.
- **☆ Save**: give a link your own name (e.g. "Important") and choose a collection. Saved links live in the **Saved** tab,
  grouped by collection. Click the name to open the link. Use ✎ to rename or move a link, and rename or delete whole collections.
- **Keywords tab**: type several keywords, one per line, then click *Add* (or press Ctrl+Enter). Duplicates are skipped
  without regard to case. Delete keywords one at a time with ×, or use *Clear all*.
  See "Keyword matching" below for how keywords are matched.
- **Alerts toggle** in the header turns system notifications on or off. Click a notification to open the message.
- **Settings**: pause monitoring, check the connection status, and clear data.

## Always-on monitoring
You don't need to look at Discord. Once installed, the extension:
- **Scans every server automatically** (deep scan is on by default), one channel after another, whatever tab or window you are using.
- **Keeps working in background tabs.** Chrome slows timers in background tabs to once a minute, so the scan's
  pacing comes from the extension's background worker, which Chrome doesn't throttle.
- **Keeps a Discord tab alive.** If none is open, it opens `discord.com/app` in a pinned background tab (checked every minute),
  and it stops Chrome's Memory Saver from unloading Discord tabs. Turn this off under *Settings → Keep a Discord tab open*.

The browser itself must be running, with you logged in to Discord in it.

### Keeping Discord fast
The scan is designed so that Discord itself stays responsive:
- **Discord goes first.** While Discord is loading a page (chat history, member list and so on) in any Discord tab, the scan
  waits for it, for at most 4 seconds. Discord's background traffic (analytics, typing, read markers) doesn't make it wait.
  While you are using Discord it sends at most one request every 1.5s.
- **No wasted downloads.** Channels whose newest message is older than the look-back window are not downloaded at all.
  Forum posts are re-read only when the forum listing shows a new reply. The channel list is rebuilt only when servers,
  channels or roles change.
- **Reloads continue where they left off.** Scan progress is saved in the Discord tab, so a reload does not download everything again.
- **The scan runs outside Discord's own request queue.** It uses its own requests, each with a timeout, so a slow request
  never holds up Discord's.
- **Poor connections.** On a clearly slow connection (over 1.5s per request) it paces itself to the response time. On connection errors it backs off from 2s up to 2 minutes, and it pauses
  while you are offline. Nothing is lost: it resumes from the last message it read, so messages posted during an outage are still found.

## How it works
Messages come from two sources:

1. **Live (always on, passive).** `src/hook.js` subscribes to the Discord web client's own `MESSAGE_CREATE`
   events. It sends no requests. **Limitation:** in large servers Discord only delivers these for channels you
   have opened, so on its own this misses messages in other channels.
2. **Deep scan (on by default).** Regularly reads everything you are allowed to read in every joined server:
   text, announcement, voice-chat and stage-chat channels; forum and media channels (each post's title, tags and
   messages); and active threads inside text channels. This includes channels hidden by "Channels & Roles" opt-in. It uses the client's own API
   module, so it never handles your token directly. Recently active channels are checked every pass, quiet ones
   less often. Rate limits are respected, and if several Discord tabs are open only one of them scans.
   When it first reaches a channel or post, it also checks back as far as the **Look back** setting (default 24 hours).

**What text is checked in every message:** the message body; embeds (title, description, author, fields, footer, site name);
bot layouts built from components, including the newer "Components V2" format many job-board bots use, plus button and
menu labels; attachment names and descriptions; poll questions and answers; sticker names; and forwarded messages.
Edited messages are checked again, and so are embeds that load after a message is posted.
   **⚠ This sends requests from your account and is against Discord's Terms of Service, so use a gentle speed.**

Matching, storage (`chrome.storage.local`) and notifications are handled in `src/background.js`. Keyword rules
are in `src/matcher.js`.

### Keyword matching
- **Word start** (default): `dev` matches "developer" but not "webdev".
- **Whole word**: `dev` matches only "dev".
- **Anywhere**: `dev` matches anywhere, even inside other words.
- `*` is a wildcard in every mode (`hir*`, `*dev*`). Case never matters. Embed text and forwarded messages are checked too.
- Use **Keywords → Test a message** to check whether a given message would be detected.

### How it attaches to Discord
The hook runs before Discord's own code starts and uses whichever of these work:
1. **Discord's live connection (gateway).** Every event Discord pushes to the browser passes through the app's JSON parsing,
   where the extension reads it without changing it. That gives real-time messages, edits, new posts and threads, and server
   events, plus the full list of servers, channels and roles at startup, so deep scan can begin immediately.
2. **The Discord app's internals** (module loader caught as it is created, or the classic chunk method), when reachable.
3. **API mode**: if the server list can't come from 1 or 2, it uses the login header Discord's own app sends (only ever
   sent back to discord.com) to get servers, channels and permissions from Discord's API.

**What is covered:** every readable text, announcement, voice-chat and stage-chat channel; forum and media posts, the
"cards" in post-style channels (title, tags, messages, image descriptions); threads, including announcement threads;
**server events** (name, description, location); and live **stage topics**. Mentions and replies are messages, so they are covered too.

**Live push for every server:** Discord only pushes new messages of large servers to the app for servers it has "subscribed" to,
which the app does for the server you open. The extension sends the same kind of subscription, copied from the app's own, for
every other server, so their new messages also arrive instantly. The server you have open is left to the app.

**Scan order:** each channel has its own schedule instead of one long pass:
- **Every server's channel list, every 3 minutes.** One request shows which channels, however quiet, have a newer message. Those
  channels, and forums with a new post, are read next.
- **Busy channels** (active in the last hour) about every 45s. Announcement, stage, forum/media channels and channels named like
  announcements, jobs, hiring, events, posts or help at least every 2 minutes. Forum listings every minute, and posts as soon as the
  listing shows a new reply.
- **Spare capacity** sweeps all channels evenly, longest-unchecked first. No channel is re-read within 15s.
- "Thread created" notices in a channel trigger an immediate look at its threads.

Settings shows the full coverage (e.g. "14 announcement · 6 forum · 3 media · …") and how often busy and all channels are checked.

**Cached servers:** Discord's web app caches servers locally, so at startup the live connection often omits their channel lists.
Those servers' channel lists are fetched from the API instead, so none are skipped.

Settings shows which parts were found (`live connection ✓ · server list ✓ · login ✓`). **Copy diagnostics** copies a technical report
without messages or login data.

### Troubleshooting a missed message
1. **Settings → Status.** "Messages checked" should keep rising. If it doesn't, press **Reconnect** or refresh the Discord tab.
2. Paste the message into **Keywords → Test a message**. If it says ✗, change the keywords or the match mode.
3. Check that **Deep scan** is on, and that the status says **All servers**. "Discord client: … ✗" means Discord changed something the extension relies on.

## Limitations
- A Discord tab must be open, though it can be in the background.
- Detection delay with deep scan is about one pass (shown in Settings). It grows with the number of channels and the scan speed.
- Archived (closed) forum posts and threads, private threads you haven't joined, and DMs are not scanned.
  Text inside images and the contents of attached files (PDFs and so on) are not read; only their names and descriptions are.

`tools/make_icons.py` regenerates the icons.
