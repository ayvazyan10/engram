# Changelog

All notable changes to Engram are documented here.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/)
Versioning: [Semantic Versioning](https://semver.org/)

---

## [0.24.1] — 2027-01-02

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.24.1. `@engram-ai-memory/vis` stays at 0.5.1. Private workspace versions unchanged.

### Fixed

- Engram starts faster. With 10,000 memories a start takes about 0.3 s instead of 1.2 s, and about 0.4 s instead of 5.2 s with a saved index. With 50,000 it is 1.7 s instead of 11.4 s, and 2.2 s instead of 19.4 s. Measured on GitHub machines, without loading the search model.

### Changed

- The speed figures in the README are measured anew, on GitHub machines, and the repository has the script and the workflow to repeat them.

---

## [0.24.0] — 2027-01-02

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.24.0. `@engram-ai-memory/vis` stays at 0.5.1. Private workspace versions unchanged.

The dashboard has a new design, in light and dark, and a new map.

### Added

- The map shows your memories in three views, and a switch you can drag turns one into the next. **Galaxy** opens first: each memory is a star, each link a thread. **Relief** is higher where more is known. **Links** shows the roads between regions, the net of a memory and the shortest way between two.
- **Ask** shows on the map what your AI would be told: the memories numbered in their order, why each was taken, the exact text, and a limit to drag.
- A strip of days under the map. Pick one or more, and the map and the list show what was stored then.
- The importance of an open memory can be moved by hand and is saved by itself.

### Changed

- One window instead of a rail of pages: a bar on top with one field for searching and asking, a tree on the left with what waits for you, projects and regions, and a line on the state of the server at the bottom. All earlier links to a screen work.
- Engram has a new emblem, a summit and the layers under it, in the dashboard, its browser tab and the README.
- The earlier map is the **Flat map** under **More views**, beside Sky, Landscape, River and Pulse. It also stands in where the browser has no 3D.

### Fixed

- A note file that was imported or mirrored is called by its description on the map and in Review, not `---`.
- The demo script of the repository (`npx tsx scripts/demo.ts`) works with the new search model. It stopped in 0.23.0. Installed versions were not affected.
- `pnpm db:generate` and `pnpm db:migrate` in the repository root do their work again. They did nothing and reported success, also in CI.
- The error for `ENGRAM_DATABASE=postgresql` links to the cloud sync guide of this repository.
- README, guides and package pages match 0.23.0. The Smithery links are gone, because Engram is not listed there at present.

---

## [0.23.0] — 2027-01-01

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.23.0. `@engram-ai-memory/vis` stays at 0.5.1. Private workspace versions unchanged.

Engram has a new search model that finds more. In our test with 92 questions, the right memory was among the first ten for 60 of them, and for 35 with the earlier model. Your existing store keeps its model after the update. Nothing is re-embedded.

**To use the new model with the memories you have:** update Engram, restart your AI apps, then run this once in a terminal:

```bash
engram model switch   # or: npx -y @engram-ai-memory/cli@latest model switch
```

`engram update` from 0.22.2 or earlier does not mention this yet. Search goes on meanwhile, a few thousand memories can take half an hour or more, and you can stop and go on later. `engram model switch <old model>` goes back in seconds. Nothing else needs it: you can also stay on your model.

**With cloud sync:** update Engram on every computer first, then follow [the order of steps](docs/CLOUD-SYNC.md#5-embedding-model-compatibility). `engram cloud sync --re-embed` moves the sync database, and with it all computers. An older Engram on another computer may then advise to run `engram cloud sync --re-embed` there. Do not: it would move everything back and can lose a correction. Update Engram there, then run `engram model switch`.

**If you once set `ENGRAM_EMBEDDING_MODEL`** in an AI app, a project's `.mcp.json` or a service, remove it there. That program would find no memories after the change.

### Added

- A new search model, `hotchpotch/bekko-embedding-v1-a25m`, for new and empty databases. It is multilingual, reads twice as much of a long memory and runs on your computer like the others, on Linux, macOS (Apple and Intel) and Windows. The first use downloads about 235 MB instead of 135 MB. On a slow line the first save can show a timeout in the AI app, but the memory is stored. Existing databases keep the model their memories were embedded with, and get the same vectors as before. Engram 0.22 and earlier cannot run the new model: every search and save fails there until you update. Ignore their advice to run `re_embed`, which would move your memories back.
- `engram model switch` moves your memories to another search model. Search keeps working with the old one until all are ready, and the computer stays usable. It changes nothing while an older Engram or an AI session from before the update still uses your memories, and tells which ones to update or restart. `engram model` shows what is in use. See [the guide](docs/CONFIGURATION.md#move-existing-memories-to-another-model).
- From this version on, `engram update` tells you when your memories use the default model of an earlier version. It never changes them by itself.

### Changed

- The similarity limits follow the search model, because the new one gives lower scores. This goes for search, recall, links, merging, near-duplicates in Review, consolidation, contradiction candidates and the Claude Code prompt hook. Nothing changes for databases on an earlier model, and a limit you set yourself stays. See [similarity limits](docs/CONFIGURATION.md#similarity-limits).
- The Claude Code prompt hook gets its limits from the server. Run `engram update` to install the new hook. An old hook shows fewer memories with the new model.
- `POST /api/search` also returns `hint`, the limits of the prompt hook. `engram search` and `search_memory` use the limit of the model when you give no threshold.
- Changing one decay setting no longer saves the consolidation threshold with it. A threshold that an earlier version saved this way stays as it is until you set `consolidation.similarityThreshold`.
- Cloud sync: a second computer takes finished vectors from the sync database instead of calculating them again. A correction made on another computer during the move is kept. The other computers pause their sync and go on with their own vectors until you run the switch there too. See [the order of steps](docs/CLOUD-SYNC.md#5-embedding-model-compatibility).
- Cloud sync: a new computer without memories starts with the search model of the sync database. It used to refuse when its default was another one.

### Fixed

- After another program re-embedded the store with another model, a running server or AI app follows with any call. A correction, `re_embed`, `embedding_status`, an index rebuild, the map and Review went on with the earlier model. A memory saved at that very moment stays findable too.
- `engram cloud sync --re-embed` no longer replaces a correction that another computer has not sent yet by the older text. It also no longer gives the other computers vectors that their programs cannot search.
- A refused cloud sync names the command that helps, and says when it moves all other computers.
- The PM2 file restarts the server at 1500 MB instead of 1 GB.

---

## [0.22.2] — 2027-01-01

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.22.2. `@engram-ai-memory/vis` stays at 0.5.1. Private workspace versions unchanged.

Repairs the 39 faults that a third audit found and a second look confirmed. The important ones: the dashboard could archive the memory you had just corrected, and two synced computers could undo each other's corrections and store facts twice. Run `engram update`, or reinstall the npm packages, and restart your AI clients. With the Claude Code plugin, update the plugin too. Nothing is re-embedded.

**With cloud sync: update every device.** An older Engram on another computer still overwrites memory files of the same name and makes its own summaries. If a sync already fails with "FOREIGN KEY constraint failed", run `engram cloud disconnect` and `engram cloud connect` once on that computer.

**With the code map hook:** run `engram map hook install` once in each repository that has it.

### Fixed

- Dashboard: after you correct a memory in its sheet, "Keep newest" and "Keep oldest" below go by the new text. They archived the wrong one of the two, and the page said the opposite.
- Review: "Archive older" no longer archives a memory that you or an AI corrected while Review was open. The server compares the texts as they are at that moment, and the page shows the corrected text.
- Cloud sync: an automatic cleanup no longer undoes what you corrected, pinned or used on another computer shortly before. Engram syncs first, and does not clean up when that fails. See [how sync works](docs/CLOUD-SYNC.md#3-how-sync-works) for clients without sync settings.
- Cloud sync: Claude memory files of the same name on two computers no longer replace each other in Engram. Each computer keeps its own. After you move to a new computer with `engram import`, a memory file you change there is stored beside the imported one.
- Nightly upkeep on several synced computers no longer stores every fact twice. Each run syncs first, the computers take turns, and a run is skipped when the sync fails. With an encrypted sync, keep the Engram server running at night.
- `engram configure set` tells you how to refresh your AI clients after you change a setting they keep a copy of, such as the database path. They went on storing into the old database. The guide now also says how to take your memories along.
- Code map: `who_calls` and `impact` find callers in JavaScript and TypeScript projects that import by `compilerOptions.baseUrl` alone, as NestJS projects do. They used to leave them out without saying so.
- Claude Code recalls memories for Chinese and Japanese prompts, also short ones. The prompt hook took a whole sentence for one or two words and skipped it.
- Memories copied from Claude Code files are no longer shown under the name "---". A long path at the start of a note is no longer told twice.
- The session digest shows the decision behind a list number or an abbreviation such as "e.g.", and no longer cuts an emoji in half.
- A prompt that begins with a file path, such as `/var/log/nginx/error.log`, gets automatic recall.
- Changing folders during a Claude Code session keeps recall, memory files and session summaries with the project you started in.
- An AI can read the full text of a memory from another project by its ID, with `crossNamespace`.
- `engram import` of a newer copy of a mirrored memory file keeps the date of the backup, so the file no longer counts as newer than a later decision.
- Cloud sync: long sessions sent over a very slow line no longer go missing on the other computer.
- Cloud sync: a correction made after a wrong clock was put right reaches your other computers, also when the next sync runs much later.
- Cloud sync: two computers that merge the same old events at the same time no longer leave the summary twice.
- Cloud sync: the first sync of a store with more than 32,766 memories no longer fails once with "too many SQL variables".
- Dashboard: "Load older" reaches every memory. One was left out for each older memory that was stored again while the page was open.
- Dashboard: a region you renamed has its new name in Sky, Landscape, River and Pulse too.
- Dashboard: River opens in stores of more than about 125,000 memories. The whole dashboard failed there.
- Dashboard: Timeline shows the new text of a corrected older memory at once.
- Dashboard: after an update that leaves the old server running, the dashboard opens. It was an empty page until the restart.
- Dashboard: "Connect your AI" names the database this server uses. If that is not the usual file, as with Docker, it also gives the address for a connection over HTTP, and the Docker dashboard passes that address on.
- Code page: picking another project on the page of a file or an area opens the overview of that project. It said that the file was not indexed.
- Code page: undoing a merge of two areas keeps the name you gave the area and your "Keep apart" answers.
- Hiding a password in Review no longer undoes a correction that an AI makes at the same moment. The corrected text is kept and masked.
- Setting the clock of the computer back no longer makes the server refuse requests for hours.
- A server in `filter` mode without a project lists, counts and exports only the global memories, as search already did.
- API: `null` for the threshold of `POST /api/consolidate` counts as not given. It merged events that have nothing to do with each other.
- Ollama proxy: model downloads and uploads can take longer than five minutes. For them the limit counts only the time without activity.
- Rebasing or cherry-picking a series of commits no longer starts a code map refresh for each of them.
- The supplied PM2 configuration uses the `ENGRAM_DB_PATH` of your shell.
- The preview of a cleanup says that it does not check which events would be merged. It used to say none.
- The documentation says that memories stored over HTTP MCP carry the source `mcp-client` unless the client or the server names another one.
- `scripts/verify-migration-against-real-db.mjs` no longer reports a failure for a correct migration of a database from 0.21.
- npm library: opening a second isolated project that uses another embedding model is refused. Before, the first project silently found nothing.
- npm library: `semantic.update()` refuses a forgotten memory and removes the summary of the old text.

### Changed

- API: `POST /api/memory/bulk/archive` takes `ifOlder` and then answers with `notOlder`. `POST /api/code/areas` takes the action `unmerge`.
- npm library: `runDecaySweepIfDue()` takes a function that syncs first. In a synced store, a call without it cleans up only shortly after a successful sync.

---

## [0.22.1] — 2026-12-31

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.22.1. `@engram-ai-memory/vis` stays at 0.5.1. Private workspace versions unchanged.

The Claude Code prompt hook brings fewer unrelated and repeated memories. Run `engram update`, which also installs the new hook. The Claude Code plugin has no prompt hook, so nothing changes there. Nothing is re-embedded.

### Added

- `ENGRAM_RECALL_SKIP_TAGS`: comma-separated tags of memories the Claude Code prompt hook leaves out, for a client that already keeps them in its own prompt.

### Fixed

- The prompt hook searches by the first 400 characters of a prompt. The embedding model finds all long texts alike, so a long prompt used to bring the same unrelated long memories every time.
- The prompt hook does not give a session the same memory again within 20 prompts, unless its text was corrected since. `recall.log` now holds the session ID.

---

## [0.22.0] — 2026-12-24

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.22.0. `@engram-ai-memory/vis` stays at 0.5.1. Private workspace versions unchanged.

A second audit repaired every serious and medium fault it found. The important ones: an older statement could replace a newer decision, an AI was not told whose fact it recalled, and a memory that held half an emoji could freeze the server. Run `engram update`, or reinstall the npm packages, and restart your AI clients. With the Claude Code plugin, update the plugin too. Nothing is re-embedded.

**With cloud sync: update every device.** The first sync after the update may send everything once.

### Fixed

- One rule now says which of two memories is newer: the date the text is from. A correction makes a memory newer, and so does storing the same text again. Tagging, redacting, re-embedding, extracting facts from an old session, merging old events and restoring a backup do not. See [the date a text is from](docs/ARCHITECTURE.md#the-date-a-text-is-from).
  - A fact extracted from Monday's session no longer replaces the decision you made on Tuesday, even if you close its window on Wednesday or open the session again just to look: a session counts from its last answer. The Claude Code hooks pass that time, so update the plugin too.
  - An old fact that an AI only repeated in a session no longer becomes the newest one overnight. Storing it with `store_memory` does make it newer, and the answer then names the conflicts that are still open.
  - Of two facts from one session, the one stored last counts as the newer one everywhere.
  - Old events merged by the nightly cleanup no longer replace a newer fact, and recall shows them under their own day.
  - "Archive older" on the Review screen and "Keep newest" in the memory sheet keep the text that was corrected last. Both show the date they go by.
  - Hiding a password in an outdated memory no longer makes it the newest one.
  - Recall dates and ranks a corrected memory by its correction, and hits in the dashboard search show that date. A handover you keep up to date stays in the session digest.
  - After `engram import`, a restored correction is still newer than what it corrected, a cancellation newer than the plan, and events keep their day, also those before 1970.
  - An event that happens again is found and shown under its new date. An event still to come keeps its day when it is told again or merged with others.
  - The session digest shows a handover from a computer whose clock is a little ahead.
  - `engram import` of an older backup no longer replaces a mirrored memory file that was corrected since.
- Cloud sync: an edit of a memory that was written while the clock ran ahead is no longer undone at the next start, and reaches your other computers. A correction that 0.20 or 0.21.0 made after the clock was put right is kept and sent too, unless the memory was also changed while the clock ran ahead or 0.21.0 was restarted since.
- Cloud sync: a backup from the time a clock ran ahead is recognised after it is restored, as long as its last sync has a time that is still to come.
- The session hook no longer shows the text of a session, and the prompt hook no longer shows recalled memories, in the process list that other users of the computer can read.
- Restoring a large backup no longer costs you the sessions that end meanwhile. `engram import` leaves a fifth of the rate limit to the hooks of running AI sessions, and the session hook saves to the database itself when the server refuses it for the rate limit. A restore takes about a minute per 240 memories.
- Long sessions in Russian, Armenian, Japanese or with emoji keep every character. The session hooks lost some of them.
- A session whose folder is gone when it ends is saved as a global memory, as documented. The installed hook lost it.
- On Windows the prompt, code-hint and memory-mirror hooks work. The curl of Git Bash could not read what they passed to it, so they failed, mostly without a message.
- With the server on a network address, the hooks no longer send prompts, sessions and the API key to a proxy from your environment.
- The plugin's hooks fetch the Engram package from your home folder, so the `.npmrc` and `node_modules` of the open project no longer decide which code gets your sessions. This does not cover the plugin's MCP entry, which Claude Code starts in the project. See [Claude Code plugin](docs/INTEGRATIONS.md#claude-code-plugin-recommended).
- Nightly upkeep uses the Claude or Codex account of the shell you enabled it in (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`). Run `engram nightly enable` once more to apply this. The plugin mirrors the memory files of such a second Claude account too, and files of the same name in two accounts no longer replace each other.
- `engram status`, `start`, `stop` and `update` work in small containers without `ps`, and recognise there that a server has ended.
- `engram update` no longer brings a protected server back without its key after you changed the port. On macOS and Windows it leaves a server running that does not answer.
- `engram update` says when a setting gets lost. It leaves the server running if cloud sync would lose its address or, on Linux, its passphrase, and names other settings the new server no longer has (Linux). Everywhere it reports a cloud sync that fails after the restart. `engram status` and `engram doctor` show it too.
- `engram doctor` finds clients that cannot start Engram because its folder, or the Node.js their entry names, was deleted or moved.
- `engram import` names the server that received the memories.
- Editing or redacting a memory that holds half an emoji no longer freezes the server for good, and `re_embed` no longer skips such a memory. The Ollama proxy and the automatic label cut a text in front of an emoji, not through it.
- Facts that an AI stored with 0.20 or earlier no longer disappear after the update. Nothing tells them from the events of that time, so the first start tags all live events `protected`, except raw sessions. Real events of that time therefore no longer fade or get merged until you remove the tag. What was archived before stays archived. With cloud sync, update every device.
- A new project in `isolated` mode uses the embedding model of the store it joins. In a store kept on the former model, the dashboard and other clients could not find what such a project stored. Projects that already have memories keep their model; run `re_embed` for those.
- npm library: shutting down one brain no longer closes the database for the others on the same file. A call that is still running when its own brain shuts down fails with an error; it used to answer "nothing found" and write the question into the default database.
- Review: "Pin" and "Tag" work for a selection in which a memory has been archived elsewhere. That memory is skipped.
- Dashboard: a memory that an AI stores right after you edited, tagged or archived something appears in the list and on the map.
- API: `null` in an edit no longer clears importance, tags and concept, and `null` in a settings update no longer turns automatic cleanup off or sets a threshold to 0. On every route `null` in an optional field and an empty `namespace` count as not given, so a memory stored with `"namespace": ""` is found.
- Cloud sync: after a move to a new Postgres, memories, links and sessions of a computer you no longer use arrive completely, not only the first 500 of each. If you moved with 0.21.0, the next sync sends the missing links and sessions once.
- Cloud sync: when the Postgres behind the same address was lost and set up again, or a memory in it is missing, every device sends everything it holds again, also while it keeps running. Until now only new memories arrived, and the status said all was fine. A memory deleted by hand in Postgres comes back this way. Forget it in Engram instead.
- Cloud sync: the first sync finishes on a slow line again. Since 0.21.0 every page had 30 seconds, too little for 500 long sessions below about 1 Mbit/s, and it started over each time.
- Facts from a session outside a project, such as one in your home folder, stay available everywhere. They used to land in whichever project cleared the upkeep, and were missing at home.
- Code map: an AI that works in a linked worktree and passes absolute paths gets answers for them, and its `code_refs` appear at the function they name.
- Code map: `impact` finds what imports a Python file whose package lies under `src/`, `backend/` or another folder. It said that nothing depends on it. The same holds for a module that is imported from its package (`from shop import db`), wherever it lies. The map rebuilds itself at the next start or commit.
- Code map: `who_calls`, `impact` and the Code page say how many callers they had to leave out because several definitions share the name (`unassigned`). They used to answer that nobody calls it.
- Code map: a function that calls one of the same name in an imported file, such as `saveOrder` calling `store.saveOrder()`, is found as its caller. It was taken for a call to itself.
- One rule now says what a memory states: its name and its text. See [what a memory says](docs/ARCHITECTURE.md#what-a-memory-says).
  - An AI is told the name of a fact it recalls. "May be restarted at any time" came back without "web-1", and two true facts about two servers looked like a conflict in which one had to go. Recall, search, the prompt and code-hint hooks of Claude Code, conflict tasks, the session digest, reflection prompts, tag lists and the code map all give it now, as do `engram search` and the memory lists of the dashboard.
  - The same text under another name, trigger or action is stored as its own memory. It was dropped, and the AI was told that the text already exists.
  - Results from several projects say which project each one belongs to, and recall no longer leaves out a project because another one has the same text.
  - Some memories of older versions have a name that is not theirs, and nobody is told it: a summary of old events had the name of one of them, and a text corrected with 0.12.1 or earlier the first words of the text before. The stored name stays. Names of exactly five words from that time are not told either, unless the text begins with them.
  - npm library: `brain.semantic.update()` gives a corrected text its new automatic label, as `updateMemory()` does.
  - A summary of old events tells whole events in the order they happened. It dropped every line that had occurred before, so three evening checks became one text with "ok" and "down" for both servers, and the last check was gone.
- Review calls two memories identical only if they are. It said so about long notes that differ after 600 words, about texts that differ only in Markdown marks and about an old and a new password. The highlighter now finds a difference anywhere in a long note.
- Review and "Archive older" archive a memory only while the one you keep is still there. If an AI or another device archived it meanwhile, yours stays and Review says so.
- Near-duplicates are compared as they are now. A memory you rewrote no longer stays a duplicate of what it once resembled.

### Changed

- MCP: `search_memory`, `list_tags`, `check_contradictions`, `get_contradiction_tasks`, the conflicts named by `store_memory` and code map answers carry `concept` when the text does not begin with it, and `namespace` when several projects are read. Recall shows `name: text`, and the project after the date.
- API: the results of `POST /api/search` carry `name` when the text alone does not say it. In mode `none` the prompt hook shows the project of each memory.
- API: `GET /api/contradictions` and the memories of a recall carry `concept` in the same way. Review pairs carry `identical`, and `strength` of a near-duplicate is its current similarity. `POST /api/memory/bulk/archive` takes `keep` and answers with `refused`.
- The same text stored once with a name and once without gives two memories.
- npm library: `memoryName()`, `memoryStatement()`, `sameStatement()` and `cosineSimilarity()` are exported. `forget(id, keptId)` archives only while the memory kept instead is there.
- API and MCP: `contentUpdatedAt` comes with every dated memory whose text is not from the day it was stored: in search, recall, contradictions, Review, graph and code map answers. It counts instead of `createdAt`.
- API and MCP: `since` and `until` find a corrected fact by the date of its correction. For events they still go by the day of the event.
- API: `POST /api/memory` and `POST /api/memory/batch` accept `eventAt`. `engram import` sends it.
- API and MCP: the answer to a text that is stored again names its open conflicts, like the answer to a new one.
- Recall ranks an event by its own day, not by the day it was stored. An event told weeks later no longer counts as recent.
- Recall shows `2026-12-16, corrected 2026-12-24` for an event corrected on a later day.
- npm library: `brain.episodic.getRecent()` and `getBySource()` go by the day of an event. `updateMemory()` takes `redaction: true` for a text that only loses a secret. `store()` takes `extracted: true` for a fact found in an old session. `statementDate()`, `compareStatements()` and `contentDates()` are exported.
- API answers carry the `X-RateLimit-*` headers, not only a `429`.
- npm library: `getDb()` without a path throws after the last brain was shut down, unless that brain used the default database. Pass the path, or initialize a brain.

## [0.21.0] — 2026-12-24

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.21.0 and `@engram-ai-memory/vis` 0.5.1. Private workspace versions unchanged.

A full audit of Engram found and fixed about a hundred faults. Two of them could lose memories. Run `engram update`, or reinstall the npm packages, and restart your AI clients. There is no migration of your local store and no re-embedding.

**With cloud sync: update every device.** A version up to 0.20.1 can still use an existing sync database, but cannot join one that 0.21.0 created.

### Fixed

**Memories that got lost**

- A corrected or longer version of a memory is stored. Engram used to take it for a duplicate, keep the old text and still tell the AI that it was stored. Only texts that are equal apart from white space and a final full stop are merged now, and the AI is told when that happens.
- A computer that was off or offline no longer undoes corrections, brings back forgotten memories or archives memories you use elsewhere. With cloud sync, automatic cleanup waits until a sync succeeded within the last hour.
- Facts that an AI stores without a type no longer disappear after about ten days.
- Automatic summaries of old events keep every line, their date and their tags. Groups longer than 500 characters stay as separate memories.
- An event that is repeated or corrected no longer disappears because of its old age.
- "Keep newest" keeps the memory that was corrected last.
- Review never offers a memory it has just archived as the one to keep, and "Archive older" keeps one memory of every chain of versions.
- `POST /api/consolidate` leaves pinned, protected and waiting memories alone.

**Backup, setup and commands**

- Backups of more than 300 memories can be restored: `engram import` waits for the rate limit instead of skipping the rest. A restored backup keeps the order of your memories, so the latest handover stays the latest.
- `engram export` includes global memories in `filter` mode and starts over if a memory is archived meanwhile.
- Importing large note folders works. Code blocks stay whole, headings that are rules are kept, and names with a backslash no longer stop the import.
- `engram setup` over a remote entry switches the client to the local server. For Codex it asks you to remove the old table first.
- `engram update` stops when `config.json` cannot be read, instead of using defaults.
- `engram stop` and `engram update` work without `lsof`. `engram start` leaves a server running that is still downloading its model, and `--foreground` exits with an error when the server is killed, so systemd can restart it.
- Setup, update and doctor follow `CLAUDE_CONFIG_DIR`, and setup and update build with `NODE_ENV=production` in the shell.
- On Windows, folders outside Git use the same project name everywhere. (This entry also announced the mirror of Claude memory files on Windows. It did not work yet.)
- A transcript with one damaged line is still saved. An update no longer breaks the session-start hook that is running.
- `engram init` works when `.clinerules` is a folder. `engram configure set` keeps a linked `config.json` linked.
- `--importance` and `--threshold` refuse anything but a number from 0 to 1. Before, "high" or "0,8" was stored as 0.
- Ollama proxy: model uploads of any size pass through, and replies from more OpenAI-compatible servers are remembered.

**Cloud sync**

- Moving to a new Postgres brings all memories, including those of computers you no longer use.
- Sync recovers when the connection dies silently, and sends the last memory when the client closes.
- Sync no longer fails while memories are being imported, or after a clock correction.
- Memories lost by copying a backup over the database come back from Postgres.
- `engram cloud sync` uses the embedding model your store was built with.
- Engram can share a Postgres database with an app that uses Drizzle.

**AI clients and search**

- The MCP server ends when its AI client crashes. It could keep a whole CPU core busy until it was killed.
- The ID shown at session start opens the full memory with `search_memory`, and pinned notes with a "User:" line appear there.
- `code_map` accepts absolute paths, says when a target is unknown or an answer is cut, and no longer counts outside Python functions as callers.
- Empty `types` or `sources` lists mean "no filter", and an empty namespace means the current project.
- A slow Git no longer files memories under a subfolder.
- The server keeps answering during cleanup and re-embedding, and a search no longer interrupts a move to another model.
- An interrupted model download is fetched again instead of breaking every later start. A model file already cut short by an older version has to be deleted by hand.
- A global rules file that is not UTF-8 is left unchanged instead of being destroyed.
- Several AI clients can start together on a new database without "database is locked".
- `~/` works in the index path and no longer creates a folder named `~`.
- Hybrid recall no longer ranks linked memories above better matches.
- Engram says at start when memories are left out of search because their embedding model is unknown.

**Server, dashboard and Docker**

- Docker: the container can store, search and recall. It keeps its embedding model when it is recreated.
- The dashboard works from a phone, another computer or behind a proxy without extra settings.
- "Store a memory" saves to the project you selected and says who can recall it.
- Typed text is no longer lost: the Store dialog and the memory sheet ask before closing, and a draft survives switching between Edit and Read.
- "What my AI would be told" includes the global memories an AI in that project receives. On a server fixed to one project, the lists, map, Review and Insights show the global memories the totals count.
- The map shows edited and redacted text at once, names memories without a concept, keeps your region names, and works above 125,000 memories. "Protected" there means lasting protection, not the day after a recall.
- A memory your AI stores no longer throws you back in the list, River, Sky or Landscape.
- Keyboard shortcuts and search highlighting work on Russian, Armenian and Greek layouts. On Code, Enter presses the focused button, and G then M no longer merges areas.
- Reflection is no longer shown as due right after your AI did it. Code opens while a project is being indexed.
- With an API key, a new tab no longer opens the welcome page. A tab left open across an update reloads itself.
- Review says so when the database refused an archive, and bulk tagging keeps tags another tool sets at the same moment.
- API: `null` in an optional field means "not set", and batch items accept `namespace: null`. Tagging a forgotten memory reports an error. MCP over HTTP explains mistakes the AI can fix.
- `@engram-ai-memory/vis`: `stop()` works inside a listener.

### Changed

- `store_memory` stores facts by default. Use `episodic` for events that may fade.
- Setup and update name the database and isolation values they replace in a client entry, and warn when hooks from an earlier setup are still active next to the plugin.
- Claude tells you once when the server refuses its API key. `engram doctor` reports no false problems after `engram setup --npx`.
- A nightly run that cleared nothing no longer stops connected AIs from being asked to clear the queue.
- `engram cloud disconnect` also clears the local sync progress. If you only remove `ENGRAM_SYNC_URL`, automatic cleanup stays paused until you run it.
- Webhooks with a login in the URL or without events are refused.
- npm library: opening a second database file in the same process throws an error instead of silently using the first one. `brain.episodic`, `brain.semantic` and `brain.procedural` stay within the active project in `filter` mode.
- API: new optional `includeGlobal` on `/api/memory`, `/api/map`, `/api/review/*`, `/api/analytics`, `/api/graph/edges` and `/api/recall/explain`. `counter` in `/api/reflection/status` counts the memories stored since the newest reflection. `POST /api/memory/bulk/archive` answers 500 when the database refuses. `POST /api/embeddings/backfill` labels old memories with the model of that time.
- The guides explain Postgres servers with their own certificate, projects with different paths on two computers, and how much of a memory search reads.

### Security

- `engram update` no longer restarts a server without the API key it was started with. If the key is missing in your shell, the server keeps running and the update tells you.
- With `http_proxy` or `ALL_PROXY` set, the Claude Code hooks no longer send prompts, session text and the API key to the proxy. Requests to the local server stay on your computer.
- Engram creates its data folder so that only your account can open it. For an existing installation run `chmod 700 ~/.engram`.
- A sync database encrypted from the start by this version refuses unencrypted memories, so its operator cannot plant any.
- "Possible secrets" finds passwords in JSON and in URLs without a user name, and hides and redacts every copy of a secret. A long text full of addresses can no longer stall the server during a Review count.
- The standalone session hook no longer shows session text in the process list and no longer runs a copy of the package found inside a project.

## [0.20.1] — 2026-12-22

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.20.1. Private workspace versions unchanged.

### Security

- Engram's dependencies no longer carry known vulnerabilities. Run `engram update`, or reinstall the npm packages, and restart your AI clients. Your memories stay as they are: no migration and no re-embedding.
  - **Local server (`engram start`)**: Fastify, Socket.IO, the MCP SDK and the libraries under them had published flaws, mostly ways to exhaust memory or CPU with crafted requests. A program that can reach the server's port could have tried the ones that apply to it. By default the server accepts connections only from your own computer. Update first if you opened it to a network.
  - **Core, MCP and CLI**: `drizzle-orm` had an SQL injection through table and column names. Engram never builds those from input, so we know of no way to use it here.
  - **Embeddings**: `@xenova/transformers` is no longer maintained and installed old versions of `sharp`, `onnxruntime-web` and `protobufjs`. Engram never gave them any data. They are no longer installed: Engram ships the text part of that library inside core. The same model produces exactly the same vectors.

### Changed

- Embedding models are kept in `~/.engram/models`, so updates no longer touch them. Installs made with `engram setup` go on using the model they have. npm and `npx` installs download it once more on first use (about 135 MB for the default model) and need a connection for that.
- An npm install of the CLI and MCP server takes about half the disk space.

## [0.20.0] — 2026-12-20

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.20.0. Private workspace versions unchanged.

### Changed

- Two past sessions that still wait for fact extraction are no longer compared with each other for contradictions. Each is still compared with other memories, and so are the facts extracted from it.
- The AI reviewing possible contradictions sees up to 6000 characters of each memory. It gets five pairs by default. Nightly upkeep reviews up to 15 pairs and 30 past sessions per project, five at a time.
- The Claude Code hooks installed by setup and the standalone session hook keep the last 6000 characters of assistant text in a separate record for each session.

### Fixed

- When the local server is down, Claude Code saves the session directly and tells the AI that automatic recall hints are off. Memory tools still work.
- On Linux, `engram update` restarts the systemd service that runs the server. It used to stop the service and leave a separate process instead, which could later be killed together with the program that started the update.
- Health, Swagger and dashboard settings show the version of Engram core running on the server.

## [0.19.3] — 2026-12-20

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.19.3. Private workspace versions unchanged.

### Fixed

- The contradiction search reads every alphabet, not only Latin letters, so two unrelated texts in another script no longer look like a changed number. It also knows Russian negations, change words and opposites. Deduplication uses the same check, so a Russian statement and its negation are no longer merged.

### Changed

- Summaries that Engram consolidates from events are no longer compared with each other for contradictions. They are still compared with other memories.

## [0.19.2] — 2026-12-20

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.19.2. Private workspace versions unchanged.

### Changed

- `engram nightly` serves every project with waiting work, busiest first, instead of only the busiest one. Each project gets one small batch, all within the same 25 minutes. More projects mean more tokens from your subscription.

## [0.19.1] — 2026-12-20

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.19.1. Private workspace versions unchanged.

### Fixed

- MCP over HTTP (`/mcp`) no longer returns internal error text, such as database messages, to the client. The details go to the server log again. Errors the caller can fix still come through. Broken since 0.16.0.

## [0.19.0] — 2026-12-20

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.19.0. Private workspace versions unchanged.

**Engram looks after itself.** Cleanup runs without a server, every connected AI learns what is waiting, and an optional nightly run clears it.

### Added

- Opt in during setup or with `engram nightly enable` to have your Claude Code or Codex review small batches of past sessions and possible contradictions at 04:30 local time. It can use only Engram memory tools and leaves disputed decisions to you.
- Every connected AI, over stdio or HTTP, sees one instruction line when past sessions or possible contradictions are waiting, with the tools that clear them in small batches. The line is absent when nothing waits or a nightly run served the project in the last two days.

### Changed

- MCP-only installs now archive stale events and automatic summaries, once an hour by default. Set `ENGRAM_DECAY_INTERVAL=0` to turn off automatic sweeps. If you have a saved decay policy, set its `decayIntervalMs` to `0` instead.
- Decay no longer ages out facts and workflows, whichever AI stored them. Before, only memories from Claude Code, Ollama and REST were exempt, so an unused fact from Codex, Cursor or another client was archived after about two weeks.
- Clients that connect over HTTP (`/mcp`) now receive the same server instructions as stdio clients, without the code map and update lines.

## [0.18.1] — 2026-12-18

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.18.1. Private workspace versions unchanged.

### Changed

- Only indexed projects ask Claude Code to load `code_map` up front. MCP instructions and global memory rules prompt agents to check callers or impact before changing a function, type or export in a mapped repository.
- Search hints show up to three callers and point to `code_map who_calls` for the rest. Prompt hints show each place once per session.

### Fixed

- The Claude Code hook strips `<system-reminder>` blocks before recalling memories and looking up code locations.
- Code hints still return during a reindex when the map is locked for writes. The server waits up to 250 ms for a lock and skips the usage log entry if the write fails.

## [0.18.0] — 2026-12-16

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.18.0. Private workspace versions unchanged.

**Code map.** Engram indexes a repository and answers where a name is defined, who calls it and what a change may affect, next to the memories that explain the code. Run `engram setup` again to turn it on in an existing install.

### Added

- `engram setup` enables code map tools by default, keeps a client's existing setting, and turns it off with `--no-code-map`. In eligible git projects the agent asks once for permission to index and install a post-commit hook. `engram map on` and `engram map off` change the decision per project.
- **Code map sees React components and path aliases.** `<Panel />` is a call of `Panel`, `@/lib/x` resolves through tsconfig `paths`, and names imported from outside packages no longer match project symbols by accident. The first index after the update reparses all supported files.
- Indexed projects now announce the code map in MCP instructions when enabled. Claude Code hooks show relevant locations beside recalled memories and callers after exact symbol searches. `engram map stats` counts hints separately.
- **Code map.** `engram map index` builds a tree-sitter index of a git repository in `codemap.db` next to the memory database; `engram map hook install` keeps it fresh after each commit and `engram map stats` shows usage. With `ENGRAM_CODEMAP=1` the MCP server adds a `code_map` tool (where a name is defined, who calls a symbol, what a change may affect, file and directory outlines) that also returns the memories linked to the code, and `store_memory` accepts `code_refs` to link a memory to files and symbols. Without the variable the tool list and the `store_memory` schema are unchanged.
- **Code map links memories by their text.** `engram map index` and `store_memory` link memories to the files and symbols they name (repo paths, `path:symbol`, unique names written as code), marked `inferred` in `code_map` answers after explicit `code_refs`.
- **Code tab in Atlas.** Areas of a project and the imports between them, files with their symbols, callers, what a change may reach, and the memories linked to each. Next.js routes and pages, shell scripts and Markdown headings are part of the map.
- **`search_memory` accepts `limit`** as an alias of `topK` (same 1–50 bounds); `topK` wins when both are given.
- `GET /api/code/symbol` accepts a positive `line` to select one definition and its callers, impact and linked memories.

### Changed

- Code map offers name the checkout and skip explicit namespaces. Private post-commit hooks refresh the main checkout incrementally, retaining the installation's database and namespace. Enabled MCP sessions also refresh existing maps in the background unless declined.
- A project fingerprint forces a full reparse on index format, alias, workspace package name or checkout changes, including on partial updates.
- **Compact `code_map` answers.** Nodes leave out `id` and `lang` (the file extension gives it) and print `stale` only when true; outlines of a file leave out each symbol's `path`, and outlines of a directory give each file a `symbols` count.
- **`code_map` suggests near names on a `where` miss.** Up to five `suggestions` (name, kind, path) that share a camelCase, snake_case or kebab-case part with the query or that the query starts with.
- **Smaller memory list in `code_map`.** Three linked memories by default (`memory_limit` 0–10), explicit first then newest, as previews of up to 160 characters cut at a word; `moreMemories` counts the rest, and memory-file mirrors preview from their description.

### Removed

- The Claude Desktop extension (`.mcpb` bundle). Releases no longer attach it. Claude Desktop connects through Smithery or `claude_desktop_config.json`.

### Fixed

- Code map answers filter inaccessible memories before ranking. Caller, impact and hint lookups use consistent snapshots. Schema updates are atomic and background indexing no longer blocks MCP answers on optional writes.
- Hook installation preserves existing shell scripts and skips shared or incompatible hooks. Recall and search hints pass bodies through file descriptors, including long prompts.
- Code indexing bounds Markdown scans, reads workspace JSON regardless of formatting, filters unresolved wildcard aliases and non-request URL arguments, and excludes session summaries from inferred links.
- OpenCode setup preserves the existing enabled state and custom fields.

## [0.17.0] — 2026-12-10

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.17.0, and the Claude Desktop extension bundle 0.17.0. Private workspace versions unchanged.

### Changed

- **SessionStart shows a short, current digest.** Claude Code's SessionStart hook now prints up to three pinned memories, the newest handover from the last seven days (cut at a sentence end near 1500 characters, with its ID for the full text) and the first sentence of up to five decisions of importance ≥0.8 from the last seven days. Handovers are chosen by recency, so an older handover stored at a higher importance no longer hides today's. Older unpinned memories are left out, and Claude memory-file mirrors appear by their frontmatter `description`.
- **Search and recall skip `auto-stored` memories by default.** `search_memory`, `recall_context`, `brain.search()`, `brain.recall()` and the `/api/search` and `/api/recall*` routes leave out memories tagged `auto-stored` (raw session summaries and machine-written events) unless the request sets `sources` or asks for the `auto-stored` tag. Tag and ID lookups are unchanged. Writers of automatic events can add the tag to keep them out of everyday lookups.

## [0.16.0] — 2026-11-30

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.16.0, and the Claude Desktop extension bundle 0.16.0. Private workspace versions unchanged.

### Changed

- **Memory search uses a higher default similarity threshold.** `search_memory`, `brain.search()`, `POST /api/search` and `engram search` now use a minimum cosine similarity of 0.45, up from 0.3. Hybrid search can still return keyword matches below this threshold.

### Fixed

- **MCP tools report unrecognized arguments.** For example, passing `limit` to `search_memory` now returns an error naming `limit`. Use `topK` to set the result count.

## [0.15.3] — 2026-11-30

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.15.3, and the Claude Desktop extension bundle 0.15.3. Private workspace versions unchanged.

### Fixed

- **The stale-build notice no longer reads as "Engram is down".** When the running MCP or HTTP server is older than the installed build, the SessionStart notice now says the memory tools work now and a restart only loads the new build. The old wording ("was started before the installed build — restart the client") led an agent to skip memory for a whole session.

## [0.15.2] — 2026-11-27

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.15.2, and the Claude Desktop extension bundle 0.15.2. Private workspace versions unchanged.

### Fixed

- **The API Docker image builds again.** `apps/server/Dockerfile` now copies `packages/mcp`, which the server needs for `POST /mcp`.

### Changed

- **Documentation matches the code.** The README, package READMEs, SKILL.md and every guide in `docs/` were checked against 0.15.1 and corrected. Among the corrections: 15 default MCP tools plus 11 admin tools, namespace defaults per entry point, hooks and setup behaviour, MCP over HTTP, all 62 REST routes and 26 MCP tools in the API reference, and that namespaces do not separate tenants on a shared sync database.

## [0.15.1] — 2026-11-25

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.15.1, and the Claude Desktop extension bundle 0.15.1. Private workspace versions unchanged.

### Fixed

- **The MCP server no longer fails to start when its working directory has been deleted.** `process.cwd()` was read in every namespace mode and threw `ENOENT: uv_cwd`. It is now read only in `project` mode, and if it fails Engram uses the global namespace.
- **Claude Code’s SessionStart hook keeps the version notice when the directory is gone.** Without a `cwd` in the hook payload, it no longer calls `process.cwd()` itself and falls back to the global namespace instead.

## [0.15.0] — 2026-11-25

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.15.0, and the Claude Desktop extension bundle 0.15.0. Private workspace versions unchanged.

### Added

- **`engram setup` and `engram update` write global memory rules for configured or detected clients.** The rules go between `<!-- engram:start -->` and `<!-- engram:end -->` in `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.config/opencode/AGENTS.md`, Windsurf’s `~/.codeium/windsurf/memories/global_rules.md` or Cline’s `~/Documents/Cline/Rules/engram.md`. On startup, the MCP server refreshes the block for the client named by `ENGRAM_SOURCE`. Pass `--no-global-rules` to setup or update to skip the CLI write, or set `ENGRAM_GLOBAL_RULES=0` to disable writes by the CLI and server.
- **Claude Code mirrors project memory files into Engram.** Local setup and the plugin register a `PostToolUse` hook for `Write|Edit|MultiEdit`. The hook skips the `MEMORY.md` index, and the plugin invokes `engram-store-memory-file` for matching Markdown files. Saving the same file again updates its existing memory.

### Changed

- **MCP instructions explain that a tool’s own memory is visible only to that tool on that machine.** They direct tools to save durable facts in Engram so other tools can recall them.
- **Claude Code’s SessionEnd hook now captures session summaries on `/clear`.** Both the locally installed hook and the plugin skip only `resume` when checking why the session ended.
- **The next Claude Code session finishes hook setup after an update by an older CLI.** If the memory-mirror script is missing, SessionStart runs the rebuilt CLI to install the hook and refresh local integrations.

### Fixed

- **Contradiction detection requires a shared subject for temporal, change-phrase and opposite-sentiment signals.** Temporal cues and change phrases require overlapping content words across the two memories. Opposite sentiments require overlap near the opposing words, so those cues alone no longer flag unrelated memories. Engram suggests a destructive resolution only when confidence exceeds 0.7.

## [0.14.0] — 2026-11-25

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.14.0, and the Claude Desktop extension bundle 0.14.0. Private workspace versions unchanged.

This release fixes 165 defects found by a full audit of sync, the core engine, the server/MCP/adapters and the CLI/web dashboard.

### Added

- **`engram cloud sync --re-embed` brings the cloud up to date from one device that switched embedding models.** Run it on the device with the latest edits. It re-embeds stale local memories, pushes pending changes including archives and decay, converts the remaining shared Postgres vectors to this device’s model, then syncs again to verify the model and pull the converted rows.
- **`engram cloud migrate-model <source> <target>` switches a fleet to a new embedding model.** Once every device has synced and stopped, run it once with the full model IDs and the usual key for encrypted sync. It checks the source model and converts all remaining Postgres vectors, including those of archived memories, in one transaction for devices to pull after switching to the target model.

### Changed

- **SessionStart ranks project memories without a similarity search.** It shows up to three distinct entries from the exact project, ordered by pinned status, handover status, importance and then creation time, newest first.
- **The Ollama proxy returns 403 for an untrusted Host or Origin.** With no explicit port, `ENGRAM_UPSTREAM` uses 80 for HTTP and 443 for HTTPS. The legacy `OLLAMA_TARGET` still defaults to 11434 for HTTP.
- **`engram start` and `engram status` report an error when they cannot verify the recorded server PID.** `engram stop` requires a positive match between the PID and the owner of the listening port before it signals the process.
- **A connection foreign-key error or a pull blocked by decryption fails the sync cycle.** The pull keeps its previous checkpoint so it can retry once the missing memory or the correct encryption key is available.
- **Overlapping sync requests share one cycle.** A second request to the same sync engine waits for the active cycle and receives its counts or its error.
- **Postgres records the shared embedding model in sync metadata.** Devices connecting to a new target concurrently must agree on the model, and normal sync rejects a legacy target containing multiple model labels.
- **Encrypted sync accepts only the legacy and current scrypt key-derivation profiles.** Clients reject other stored parameter combinations before deriving a key.
- **Engram rejects NUL characters in text fields that sync to Postgres.** If an older SQLite row blocks a push, the error names the table, row ID and column to repair.
- **Resolving a contradiction requires a confirmed `contradicts` edge.** Both memories must be distinct, live and visible to the caller. A candidate alone cannot authorize archiving either memory.
- **`engram update` preserves staged and unstaged lockfile edits.** Git reports a conflict if the update would overwrite them, and forced recovery includes them in the stash.
- **Setup and update respect the `.claude.json` lock.** If Claude holds the lock or another writer changes the file during setup, Engram reports that the operation needs a retry.
- **A relative `dbPath` in CLI settings resolves from the user’s home directory.** The CLI, REST server, MCP clients and installed hooks can open the same database from different working directories.
- **`engram import` distinguishes processed records from new memories.** File imports with `--from` print the server’s `Processed` count. JSON and NDJSON imports from stdin report new records under `Imported` and show `Merged` when matches were deduplicated.

### Fixed

- **Sync picks up edits made during a long push or pull.** Each scan saves progress only through its start time, and backdated decay changes stay eligible for upload. Idle devices eventually stop resending the same rows.
- **Sync checkpoints follow the actual Postgres target and device identity.** Changing the effective host, port, user or database selects the corresponding checkpoint. A running sync detects a device ID reset before saving its progress.
- **Sync propagates recalls of another device’s memories.** Devices merge the highest access count and latest access time without taking ownership of the content. A reply arriving after a local recall preserves the newer counters.
- **Sync reconciles graph links created independently on two devices.** Both copies adopt the Postgres link ID and keep the winning edit or deletion, including for encrypted links.
- **Automatic sync backs off after failures.** Scheduled and write-triggered syncs observe the same retry delay, while a manual sync can retry immediately. SDK clients that omit the sync mode now get automatic sync as documented.
- **Database setup handles a fresh home directory and simultaneous cloud upgrades.** The SDK creates the directory for its default SQLite database on first use. Devices sharing Postgres take turns applying schema migrations, and the migration and its journal entry commit together.
- **Global-only memory statistics and reflections stay in scope.** In filter mode with no project selected, tag counts, statistics and reflections use only global memories. A collection counts a memory once even when several of its tags share the collection prefix.
- **Filtered memory searches can find matches farther down the ranking.** Exact-project and global searches rank within the requested scope. Source, date and tag filters keep looking until they have enough matches or exhaust the results.
- **Memory and graph indexes pick up changes made by another process.** Searches refresh edited vectors even if a different memory has a newer timestamp. Recall also sees added, confirmed or deleted links after a sync that changed only connections.
- **Re-embedding repairs vectors with the wrong dimension.** The default pass checks the stored vector length even when the model label matches. If a memory is edited during embedding, the batch skips the obsolete vector.
- **Concurrent memory edits preserve tags and searchable text.** Adding or removing a tag keeps changes from other writers. If another edit changes the content or concept during embedding, Engram retries against the current memory.
- **Recall history respects archives across devices and during streaming.** A remote archive removes local recall history entries that referenced the memory. A stream finishing after an archive rechecks which memories are live and visible before returning its final context or recording access.
- **Contradiction checks preserve the first verdict on a candidate.** A competing verdict cannot revive a dismissed link, and a manually created contradiction stays confirmed after a graph reload. Repeating an identical statement with words like “now” no longer creates a candidate.
- **Decay protects sessions awaiting distillation and respects edits made during a sweep.** A sweep skips a memory recalled, edited or newly protected since it was examined. In filter mode without a project, the sweep and its history cleanup apply only to global records.
- **A decay preview returns counts without running consolidation or sending notifications.** The REST endpoint also rejects misspelled options and non-boolean `dryRun` values before a live sweep can start.
- **Consolidation keeps summaries in the project that owns the episodes.** Automatic runs honor protection rules and leave episodes live if a source changed or the summary would be empty. An interrupted run can finish archiving the matching episodes on retry.
- **The REST server checks the whole batch for project mismatches before storing memories.** An isolated server rejects a conflicting namespace before writing the first item. In filter mode, Review can list global contradictions and dismiss visible global items.
- **Stopping a foreground server shuts down its child process.** The CLI forwards interrupt and termination signals to the REST server, which gives open HTTP connections up to 30 seconds to drain before closing them.
- **HTTP MCP coordinates maintenance with the REST server and scheduler.** If a re-embed or decay sweep is already running, another request for the same operation reports that it is in progress.
- **MCP distillation keeps facts in the source session’s project.** A fact explicitly marked global still goes to the shared namespace. For ordinary writes, `store_memory` now tells unscoped clients that omitting the namespace stores a global memory.
- **Claude Desktop repairs an incomplete MCP installation on launch.** If the installed server entrypoint is missing, the extension reinstalls it. SessionStart also recognizes stale MCP servers launched through npm.
- **The Ollama adapter preserves the original answer when a tool retry fails.** It cancels a pending generation when the client disconnects, and an interrupted upstream stream now reaches the client as a broken connection. Streamed replies over 1 MiB reach the client in full and skip automatic storage.
- **The CLI and REST hooks can authenticate to a keyed server.** CLI requests, prompt recall and session-end capture use `ENGRAM_API_KEY`. The CLI also sends `engram forget` without a JSON content type so a bodyless request reaches the archive handler.
- **Claude’s SessionEnd plugin can store summaries on Windows.** It skips malformed transcript lines and passes the summary to the storage process over standard input, keeping session text out of process listings.
- **CLI backup restores preserve global memories and procedural patterns.** JSON and NDJSON imports retain an explicit global namespace and the procedure’s trigger and action.
- **CLI updates recover from incomplete installs.** Update rebuilds when the dashboard or SessionStart script is missing and retries a failed global CLI install even when the checkout is current. Setup and update verify that the configured checkout belongs to Engram before changing it.
- **CLI setup and update preserve client configuration.** Hooks-only Claude installs stay hooks-only, clearing a managed namespace restores project discovery, and updating a symlinked config preserves the link. Codex setup preserves single-quoted environment values.
- **The web dashboard keeps map searches in the selected project.** Switching projects clears the previous project’s matches and highlights from view. A late reply from a search closed during navigation cannot replace the current search.
- **The dashboard reflects archives and new arrivals from other clients.** The list and map refresh when the active-memory count drops, and an initially empty Timeline shows its first live memory in the selected scope.
- **The memory sheet keeps edits with the selected memory.** A late tag response applies to the original record. Editing importance preserves untouched tags containing commas, and editing content clears the old summary when the server does.
- **Review handles bulk actions that succeed only in part.** Tag and Pin send at most 1,000 distinct memory IDs per request and report how many succeeded. If a later archive batch fails, Review restores only the items still eligible.
- **Secret redaction covers overlapping matches.** Review masks the full matching span in both the preview and the saved memory. After a successful redaction, cached list and search results stay masked even if refreshing the memory fails.
- **Cloud sync keeps plaintext writes out of an encrypted database.** An already-connected client checks for newly enabled encryption before each plaintext push batch. Encryption setup and MCP sync also reject whitespace-only passphrases.
- **Postgres connection settings keep credentials private and honor the requested TLS mode.** CLI configuration output and sync logs mask the password and drop URL query parameters, which can carry one too. Duplicate `sslmode` settings are rejected, and unrelated URL text cannot turn off TLS.
- **Webhooks stop retrying once the receiver accepts a delivery.** A local error recording a successful response cannot send the event twice. Temporary DNS failures are retried, and delivery results count actual POST attempts.

## [0.13.1] — 2026-11-21

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.13.1 (core and mcp republished unchanged to keep the release line together), and the Claude Desktop extension bundle 0.13.1. Private workspace versions unchanged.

### Fixed

- **Auto-recall skips messages that are not the user's prompt.** Messages from other sessions, subagent reports and background-task notifications reach the UserPromptSubmit hook too. Their wrapper (sender names, socket paths) pushed unrelated memories over the 0.5 gate, so the hook now injects nothing for them.

## [0.13.0] — 2026-11-21

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.13.0, and the Claude Desktop extension bundle 0.13.0. Private workspace versions unchanged.

### Added

- **Agents offer `engram update`.** When a newer release is on master (checked at most once a day), the SessionStart hook and the MCP server instructions tell the agent to offer the user an update.
- **Stale MCP server warning.** MCP clients keep the Engram server alive for days, and `/clear` does not restart it. SessionStart now says when this session's MCP server predates the installed build, and when the HTTP server does. `engram update` lists the servers still running the old build.

### Changed

- **Auto-recall prefers nothing to noise.** The UserPromptSubmit hook no longer injects raw `User: … Assistant: …` transcripts of any type, or other clients' episodes. The default gate is now 0.5 (override with `ENGRAM_RECALL_MIN_SIM`). Each line shows similarity and source, and the header says the recall already ran, so the agent calls `recall_context` only for targeted lookups.
- **SessionStart injects pinned, handover or high-importance memories** of the exact project namespace, instead of a fuzzy search on the folder name and branch, and nothing when none qualify.

### Fixed

- **Vectors are only compared within their own embedding model.** Procedural trigger search scored rows of any model against the query. Rows without a model stamp stay out of vector scoring until `re_embed`, and `engram stats` / `engram status` list per-model counts when a store holds more than one model.

## [0.12.3] — 2026-11-15

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.12.3 (core and mcp republished unchanged to keep the release line together), and the Claude Desktop extension bundle 0.12.3. Private workspace versions unchanged.

### Fixed

- **`engram setup` on Windows.** The prerequisite check reported `pnpm: not found (spawnSync pnpm ENOENT)` even with pnpm installed, because pnpm is a `.cmd` shim that cannot be started without a shell. The check now runs through the shell on Windows.

## [0.12.2] — 2026-11-15

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.12.2, and the Claude Desktop extension bundle 0.12.2. Private workspace versions unchanged: `@engram-ai-memory/desktop-extension` 0.2.0, `@engram-ai-memory/server` 0.9.0 and `@engram-ai-memory/web` 0.7.0.

A bug-fix release from a full review of 0.12.1.

### Fixed

- **Embedding model switches made by another process.** A long-running MCP server now notices when the store has been re-embedded with another model and follows it, instead of writing memories that no other process can search. `re_embed` and `embedding_status` cover every live memory, not only the active project. Unknown models take their dimension from a probe embedding.
- **Recall consistency.** The streaming recall selects and budgets exactly like `recall_context`. A `filter` client with no namespace reads global memories only, on every path. The `sources` filter no longer lets memories without a source through. `update_memory` refreshes the auto-derived concept and drops a stale summary when the content changes.
- **Sync.** Legacy connections and sessions with no `updated_at` no longer stall the push queue, and a second device can no longer claim the first device's legacy rows. The first sync after upgrading re-sends everything once. SQLite migrations and device-id re-minting are atomic across processes.
- **Server.** Socket.IO handshakes are checked against the Host allowlist (DNS rebinding over long-polling). Resolving a contradiction requires a live contradiction between two different memories. The secret scanner can no longer freeze the server on long identifiers. Embeddings are no longer sent in API responses or realtime events. Non-GET API requests from disallowed origins are refused. `decayIntervalMs` must be 0 or at least one second.
- **Hooks and CLI.** The hooks no longer need GNU `timeout` (stock macOS), follow the configured namespace mode, and use the same namespace as the MCP server outside git. Git worktrees share their main repository's namespace; a server started in `/` or the home directory (Claude Desktop, global editor configs) uses global memories only. `engram setup`/`update` keep user-added MCP env such as `ENGRAM_ADMIN_TOOLS`, edit the Codex TOML in place, and no longer rewrite `~/.claude.json` (or leave a backup) when nothing changed. Session summaries keep the most recent 1500 characters.
- **Dashboard.** The map's Recent list no longer loops on "load more" after a memory stored over MCP. Archived memories stay gone from the Timeline. A redacted memory no longer shows its old text. Undo works for every pending action, not only the last one.

### Added

- Claude Desktop extension: an **Admin tools** setting that shows the 11 admin tools.

## [0.12.1] — 2026-11-15

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.12.1 (core republished unchanged to keep the release line together), and the Claude Desktop extension bundle 0.12.1. Private workspace versions unchanged: `@engram-ai-memory/desktop-extension` 0.2.0, `@engram-ai-memory/server` 0.9.0 and `@engram-ai-memory/web` 0.7.0.

### Changed

- Engram describes itself as the shared long-term memory for every AI tool the user works with, the same memories in Claude Code, Codex, Cursor and others, and the place to store durable facts. 0.12.0 called it a complement to the host's memory, which read as secondary and kept tools writing durable facts to local files that other tools cannot see. Explicit user instructions (CLAUDE.md, AGENTS.md, rules) still win when a recalled memory conflicts with them. This applies to the MCP instructions, `engram init`, SKILL.md, the desktop bundle and the Claude Code plugin.

## [0.12.0] — 2026-11-15

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.12.0, and the Claude Desktop extension bundle 0.12.0. Private workspace versions: `@engram-ai-memory/desktop-extension` 0.2.0, `@engram-ai-memory/server` 0.9.0 and `@engram-ai-memory/web` 0.7.0.

Engram now works alongside AI coding tools instead of crowding them. Users reported that it filled the context with unrelated memories, insisted on being the primary memory, and mixed projects up. This release fixes the causes.

### Changed

- **Engram complements the host's memory.** The MCP instructions are five neutral lines: Engram complements CLAUDE.md, AGENTS.md, rules and built-in memory, and the host and the user win on conflict. There is no more "do this FIRST", "never ask", "silently", or end-of-session homework. `engram init` writes the same text.
- **15 tools by default.** The 11 admin tools (`decay_sweep`, `decay_policy`, `plugin_list`, `webhook_subscribe`, `webhook_list`, `index_status`, `embedding_status`, `re_embed`, `memory_stats`, `check_contradictions`, `resolve_contradiction`) appear only with `ENGRAM_ADMIN_TOOLS=1`.
- **Multilingual embeddings by default** (`Xenova/paraphrase-multilingual-MiniLM-L12-v2`, 384-dim). The English-only model matched a Russian prompt to any Russian memory and almost never to an English one. An existing database keeps the model its rows were embedded with. To move it over, set `ENGRAM_EMBEDDING_MODEL` (or `engram configure set embeddingModel …`) and run `re_embed`. The CLI default for `embeddingModel` is now empty, meaning automatic.
- **Recall stays on topic.** Recency is a memory's age, not its last recall, so recall no longer reinforces whatever it returned before. Identical text appears once. Graph neighbours must clear the similarity threshold. An explicit namespace or global recall searches only that scope. Recall items include `createdAt`.
- **Quieter hooks.** The prompt hook injects at most 3 memories that each clear 0.35, with `[id · date]`, and does not touch access stats. Session start uses the same threshold and 600 tokens, returns nothing when nothing is relevant, and no longer nags about contradictions or distillation. Session end cuts text without breaking UTF-8, stores at importance 0.3, and skips `/clear` and resume.
- **Outside a git repository** the MCP server scopes to the current directory instead of reading and writing every project's memories.
- `search_memory` and `get_contradiction_tasks` cap content at 500 characters, and contradiction excerpts say when they are truncated. `recall_context` returns the context text only.

### Added

- `engram setup --source codex` registers Engram in `~/.codex/config.toml`, and `--source opencode` registers it in `~/.config/opencode/opencode.json`. `engram init` writes `AGENTS.md` for Codex.
- `touch: false` on recall (`POST /api/recall` and the core API) recalls without updating access stats or the audit log.
- `engram doctor` warns about a legacy `mcpServers.engram` in `~/.claude/settings.json`.

### Fixed

- `engram update` refreshes the Claude Code MCP entry, and unchanged config files are no longer rewritten or backed up.
- The session-start hook keeps working when an older CLI performs the update.

### Upgrading

`engram update` runs the CLI you already have installed, so run it twice. The second run lets the new CLI refresh the MCP entry. If your config says `namespaceMode: "none"`, MCP clients will read and write every project. `engram configure set namespaceMode project` scopes them per project.

## [0.11.2] — 2026-10-30

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.11.2 (core and mcp republished unchanged to keep the release line together), and the Claude Desktop extension bundle 0.11.2. Private workspace versions unchanged: `@engram-ai-memory/desktop-extension` 0.2.0, `@engram-ai-memory/server` 0.8.0 and `@engram-ai-memory/web` 0.7.0.

### Fixed

- `engram update` refreshes the Claude Code hooks even when it finds nothing new to pull. The update that brings new hook templates runs the previous CLI, so without this, existing installs would never get them.
- The session-end hook that `engram setup` installs never stored a summary: it looked for transcript entries of type `message`, but Claude Code writes them as type `assistant`.
- Setup hooks store memories in the current git project and recall project plus shared memories. Updates refresh installed hooks and replace legacy hook paths without duplicate registration.

### Added

- Local setup installs a SessionStart hook that runs the built MCP session-start script with the configured database.

## [0.11.1] — 2026-10-30

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.11.1, and the Claude Desktop extension bundle 0.11.1. Private workspace versions unchanged: `@engram-ai-memory/desktop-extension` 0.2.0, `@engram-ai-memory/server` 0.8.0 and `@engram-ai-memory/web` 0.7.0.

### Changed

- `store_memory` now includes existing candidate memory excerpts and instructions to judge contradictions immediately. SessionStart reminds the connected AI about pending contradiction judgments alongside distillation.

## [0.11.0] — 2026-10-30

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.11.0, and the Claude Desktop extension bundle 0.11.0. Private workspace versions: `@engram-ai-memory/desktop-extension` 0.2.0, `@engram-ai-memory/server` 0.8.0 and `@engram-ai-memory/web` 0.7.0.

### Changed
- Heuristic contradiction findings are now unverified candidates, including legacy edges without a status. Only model-confirmed pairs appear in contradiction queues, dashboard graphs/maps, or recall traversal; auto-resolution never acts on candidates.
- Added MCP `get_contradiction_tasks` and `complete_contradiction_check` (26 tools total). The connected AI confirms or permanently dismisses each pair, optionally resolving confirmed conflicts. Candidate status and dismissal tombstones sync through existing SQLite/PostgreSQL connection fields.

### Fixed
- `POST /api/recall` accepts `namespace` and `global`, as `/api/search` and `/api/recall/explain` already did. Before this, Fastify dropped both and recall was never scoped to a project.
- `none` mode keeps an explicit namespace on store again (it was dropped from v0.4.0 on). An omitted namespace still stores NULL, and reads stay unscoped. The REST server always runs as `none`, so `POST /api/memory` with a `namespace` stored a global memory.

## [0.10.0] — 2026-10-20

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.10.0 (republished unchanged to keep the release line together), and the Claude Desktop extension bundle 0.10.0. Private workspace versions: `@engram-ai-memory/desktop-extension` 0.2.0, `@engram-ai-memory/server` 0.7.0 and `@engram-ai-memory/web` 0.7.0.

### Added

- **`@engram-ai-memory/web`** — The Atlas Map page gains four lazily loaded views of the same memory alongside the existing map, selected through `#/?view=sky|landscape|river|pulse`.

- **`@engram-ai-memory/web`** — Sky renders a WebGL night sky with stars placed by meaning, depth by age, brightness by retention, size by importance and halos for protected memories. Links and contradictions form threads; clicking a star flies to it.

- **`@engram-ai-memory/web`** — Landscape raises WebGL terrain from retention, with the archive threshold as the waterline. A Now / +7 / +30 / +90-day scrubber projects decay forward: protected memories float as buoys while unprotected memories sink toward archival. The scrubber previews decay without archiving memories.

- **`@engram-ai-memory/web`** — River shows memory history as a braided river, with one band per region, square-root widths, particles sized and lit by importance and retention, and contradiction whirlpools. Brush to zoom or follow a region.

- **`@engram-ai-memory/web`** — Pulse explains a recall with candidates on rings by rank, inferred threads for graph pulls, a wave filling the token budget and reasons for each exclusion. It uses the existing read-only `POST /api/recall/explain` endpoint.

### Changed

- **`@engram-ai-memory/web`** — three.js loads in a lazy chunk. `check:bundle` adds a 220 KB gzip budget for Sky and Landscape and keeps three.js out of initial loading; initial JavaScript measures 176.6 KB against the existing 200 KB budget.

### Fixed

- **`@engram-ai-memory/web`** — River reuses cached glow sprites for smooth rendering, and River and Pulse headings clear the view switcher.

## [0.9.0] — 2026-10-19

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.9.0, and the Claude Desktop extension bundle 0.9.0. Private workspace versions: `@engram-ai-memory/desktop-extension` 0.2.0, `@engram-ai-memory/server` 0.7.0 and `@engram-ai-memory/web` 0.6.0.

### Added

- **`@engram-ai-memory/web`** — **Atlas**, a complete dashboard redesign with Map, Recall, Review, Timeline, Insights, Settings and Welcome. Hash routes preserve browser history and link to an open memory with `?m=<id>`. A desktop rail and phone bottom navigation share an All / Global / project scope that persists across memory views.

- **`@engram-ai-memory/web`** — The memory map places memories by meaning over density terrain, with named regions, type shapes and colors, reflection markers, and server-reported retention and protection. Meaning, Faults and Time lenses expose similarity, contradictions and recency. Search results appear as linked pins, including weaker matches; Recent, Regions and Results lists provide an accessible alternative to the canvas. Region names can be overridden on this device.

- **`@engram-ai-memory/web`** — Recall shows what the AI would be told as a numbered route on the map, with graph-expanded stops distinguished from direct retrieval. Route and Exact tabs link each memory to its context span, show token-budget decisions and offer copyable context. Previewing recall does not mark memories as accessed.

- **`@engram-ai-memory/web`** — Review has four project-scoped queues: contradictions, near-duplicates, fading-but-important memories and possible secrets. Pair cards highlight word differences; keyboard triage and bulk selection support keeping, dismissing, pinning, tagging and archiving. Redact confirms replacement of detected secrets using masked previews.

- **`@engram-ai-memory/web`** — A memory sheet opens over any route with text, importance, retention, tags, project, dates, connections and contradictions. Edit saves only changed fields. Archive and memory-sheet contradiction resolutions are deferred behind a six-second Undo, available by button or Ctrl/Cmd+Z; pending writes are sent when leaving the page. Review archives use the same Undo window.

- **`@engram-ai-memory/web`** — Timeline groups memories by local day, folds repeated machine streams, supports jumping to a date and pages through the store with a stable time anchor. Insights brings Numbers (charts and table equivalents with 7/30/90-day ranges, counting every project) and Reflections (filtered reports, folded near-identical reports and cycle status).

- **`@engram-ai-memory/web`** — Settings offers color mode, AI connection steps, server and live-update health, database path, memory counts, search-index and embedding status, and read-only decay and cloud-sync status. Welcome provides setup for Claude Code, Claude Desktop, Cursor, VS Code and Codex CLI, then waits for the first memory.

- **`@engram-ai-memory/web`** — A word-ranked command palette opens with ⌘K / Ctrl+K, with search and navigation shortcuts. Light and dark modes can follow the system or be selected explicitly; the choice is applied before first paint. Atlas uses locally served Archivo fonts and shared design tokens.

- **`@engram-ai-memory/web`** — Phone layouts include bottom sheets and full-screen memory details. Keyboard map navigation, live announcements, dialog focus management, chart tables and accessible lists accompany 44 px touch targets and text contrast checks. `check:bundle` enforces gzip JavaScript budgets of 200 KB for initial loading and 125 KB for lazy Insights, including charts.

- **`@engram-ai-memory/server`** — `GET /api/map` returns a scoped, cached 2D projection refined by similarity links, named regions, and each memory's retention and protection. Small additions are placed near their neighbours; a count change of at least 10% triggers a full layout. `POST /api/map/rebuild` forces recomputation with a single-flight guard. Region names prefer tags and concepts, preserve dominant phrases and omit stopwords and numeric tokens.

- **`@engram-ai-memory/core`**, **`@engram-ai-memory/server`** — `NeuralBrain.explainRecall()` and `POST /api/recall/explain` preview exact context with ranks, context positions and offsets, retrieval origin, estimated tokens and inclusion/budget decisions. They share recall's retrieval and filters without database writes or recall plugin hooks; the endpoint also accepts exact project or global scope.

- **`@engram-ai-memory/server`** — `GET /api/review/summary` and `GET /api/review/:queue` provide scoped counts and paginated Review items. Near-duplicates use existing similarity edges; fading uses the active decay policy. `POST /api/review/dismiss` stores idempotent device-local dismissals for duplicates, fading and secrets; contradictions use keep-both resolution.

- **`@engram-ai-memory/server`** — `POST /api/contradictions/bulk/resolve` processes up to 500 pairs through the existing resolution, sync and realtime path, with ordered per-item results and partial failures. `GET /api/memory` adds an exclusive `before` timestamp and exact `tag` filter; `GET /api/contradictions` adds `offset`, `total` and project/global filters requiring both memories in scope.

### Changed

- **`@engram-ai-memory/core`** — `ContextAssembler` separates read-only planning from committing access statistics and audit rows. Existing recall, streaming recall, MCP recall and REST recall output and side effects are preserved.

- **`@engram-ai-memory/core`** — `getContradictions()` filters live, visible edges and paginates in SQL before loading their memories, with stable edge-ID ordering. `getContradictionCount()` supplies the matching total. `updateMemory()` accepts summary updates for redaction.

- **`@engram-ai-memory/web`** — Canvas and D3 replace the previous dashboard rendering stack. Insights and its charts load on demand; shared D3 dependencies stay outside the chart chunk so the map does not pull charts into initial loading.

### Removed

- **`@engram-ai-memory/web`** — The 3D scene, five visualization plates (Links, Hotspots, Over time, Communities and Overview), plate data layer and route, and three-theme system (Neural / Mono / Midnight) are gone. Atlas replaces the old Home, inspector and view switchers; three.js, React Three Fiber, Drei and postprocessing dependencies and their chunk rules have been removed from the dashboard.

### Fixed

- **`@engram-ai-memory/web`** — Phone Review cards no longer overlap the list; the Time lens fits above navigation, the scope picker opens inward and Recall badges avoid collisions with usable touch targets. Dialogs and the memory sheet restore focus, and map region-member labels strip Markdown for readable tooltips and announcements.

- **`@engram-ai-memory/web`** — Command search requires every typed word and prioritizes name prefixes, avoiding unrelated results above matching commands.

### Security

- **`@engram-ai-memory/server`** — Review masks detected secrets in content, concept and summary across every queue, returning rule names, offsets and masked previews instead of matched values. `POST /api/memory/:id/redact` rescans the live memory and replaces selected spans with `[REDACTED]` through the normal update, re-embedding and sync path; it does not purge archived copies. New endpoints enforce existing authentication, namespace visibility and rate limits, with whole-store limits on Review reads and map rebuilds and heavy limits on recall explain, redaction and bulk resolution.

## [0.8.0] — 2026-10-19

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.8.0, and the Claude Desktop extension bundle 0.8.0. Private workspace versions: `@engram-ai-memory/desktop-extension` 0.2.0, `@engram-ai-memory/server` 0.6.0 and `@engram-ai-memory/web` 0.5.0.

### Added

- **`@engram-ai-memory/core`** — Opt-in hybrid search combines SQLite FTS5 keyword ranking (BM25) with vector results through reciprocal rank fusion in search, recall and streaming recall. Set `hybridSearch: true` or `ENGRAM_HYBRID_SEARCH=1` / `true`; it is **off by default**, preserving vector-only ranking. Migration `0002_memory_fts.sql` populates the index from existing content, concepts and tags, and triggers keep it current even while hybrid search is disabled, so enabling it needs no rebuild. Keyword matches can surface below the cosine threshold; returned search scores remain cosine similarities, and namespace, type and archive restrictions still apply.

- **`@engram-ai-memory/core`**, **`@engram-ai-memory/mcp`**, **`@engram-ai-memory/server`** — Search and recall accept inclusive `since` / `until` date bounds and `tags` requiring every supplied tag. Dates use `eventAt`, falling back to `createdAt`; the filters apply to graph expansion and streaming results as well as vector hits. Available through core, `search_memory`, `recall_context`, `POST /api/search`, `POST /api/recall` and `GET /api/recall/stream`.

- **`@engram-ai-memory/core`** — `store()` deduplicates against a live memory of the same type and namespace when similarity reaches `ENGRAM_DEDUP_THRESHOLD` (default `0.97`) and the memories do not contradict. It merges tags and importance into the existing memory and reports `deduplicated` in the result.

- **`@engram-ai-memory/core`**, **`@engram-ai-memory/mcp`**, **`@engram-ai-memory/server`** — `NeuralBrain.updateMemory()` and the `update_memory` MCP tool edit a memory in place, re-embedding when content or concept changes. Updates accept a full id or a unique prefix of at least eight characters; `PATCH /api/memory/:id` uses the same core path. The shared MCP tools expose this over both stdio and HTTP.

- **`@engram-ai-memory/core`**, **`@engram-ai-memory/mcp`** — Core `forget()` and the MCP `forget` tool accept unique id prefixes of at least eight characters. REST deletion and bulk archive continue to require exact ids.

- **`@engram-ai-memory/core`** — `storeBatch()` embeds a whole batch in one call, then stores each item in order with the same validation, deduplication, linking, contradiction handling and hooks as `store()`.

- **`@engram-ai-memory/core`** — `store({ namespace: null })` explicitly stores a global memory in `filter` mode; `isolated` mode rejects it.

- **`@engram-ai-memory/mcp`** — `store_memory` accepts `global: true` to store a memory for every project (preferences, identity, working style). It is rejected in `isolated` mode.

- **`@engram-ai-memory/mcp`** — Client-side session distillation adds `get_distill_tasks` and `complete_distill`, bringing the server to **24 MCP tools**. SessionEnd marks raw summaries `pending-distill`; the connected AI extracts facts, which pass through normal storage before the raw session is archived. Facts discarded by the contradiction policy are reported. SessionStart reminds the client about pending sessions without losing recalled context if the count fails. Engram runs no LLM for distillation.

- **`@engram-ai-memory/mcp`** — A Claude Code plugin bundles the MCP server, SessionStart project/branch recall and SessionEnd capture. Install through `/plugin marketplace add ayvazyan10/engram` followed by `/plugin install engram@engram`; `engram setup` recommends this path. Hooks honor `ENGRAM_DB_PATH` and `ENGRAM_SOURCE`, and session-start recall fails silently after eight seconds or on an error.

- **`@engram-ai-memory/mcp`** — Integration guides include client configurations for VS Code, Codex CLI, Gemini CLI, OpenCode, Zed, Continue and LM Studio.

- **`@engram-ai-memory/server`** — Stateless Streamable HTTP MCP is available at `POST /mcp`, sharing the server's brain, tools and sync notifications. API-key authentication and Host / Origin allowlists cover it; `GET` and `DELETE /mcp` return `405` because there is no standalone event stream or session to delete. HTTP MCP retains the server-wide namespace scope.

- **`@engram-ai-memory/server`** — `GET /api/memory` accepts `namespace=<exact>` for one project or `global=true` for memories with no namespace, combined with the existing list filters.

- **`@engram-ai-memory/server`** — `POST /api/search` accepts `namespace` or `global: true` with the same project meanings as the list route. Supplying both returns `400`; these filters only narrow the brain's permitted scope.

- **`@engram-ai-memory/core`**, **`@engram-ai-memory/mcp`**, **`@engram-ai-memory/server`** — Core `stats()`, `memory_stats` and `GET /api/stats` report `dbPath` and `byNamespace`.

- **`@engram-ai-memory/cli`** — `engram import --from markdown|chatgpt|claude <path>` imports Markdown directories and exported memories. Markdown headings become concepts, frontmatter memory files remain whole and `MEMORY.md` link indexes are skipped; ChatGPT input accepts one fact per line or JSON arrays of strings or memory objects. File imports use batches of 1000, report failed batches as skipped and support `--dry-run` previews.

- **`@engram-ai-memory/adapter-ollama`** — `ENGRAM_UPSTREAM` points the memory proxy at any OpenAI-compatible API, including upstreams with a path prefix such as OpenRouter. `OLLAMA_TARGET` remains supported; chat completions work with plain and streaming responses, and `/v1/models` passes through.

- **`@engram-ai-memory/web`** — Home is the default view, with search and recent-memory cards showing type, source, date and tags; cards open the inspector.

- **`@engram-ai-memory/web`** — Empty stores show “Connect your AI in 30 seconds” with copyable configuration for Claude Code, Claude Desktop, Cursor, VS Code and Codex CLI. Onboarding waits for the first memory through socket events or stats polling, including writes from MCP clients.

- **`@engram-ai-memory/web`** — The inspector edits content, concept, importance and tags in place, sends only changed fields and refreshes cards after saving.

- **`@engram-ai-memory/web`** — Home's “What my AI knows” tab shows the exact recall context for a query, with copyable text and memory links on each `[id · date]` citation.

- **`@engram-ai-memory/web`** — Project labels appear on Home cards, inspector details and 3D sidebar rows, with full paths available and parent names disambiguating same-named folders. Global-only stores omit the extra labels.

- **`@engram-ai-memory/web`** — Home's All / Global / project picker shows counts and filters listing and search on the server; changing the project re-runs an active search, and leaving Home resets the picker.

- **`@engram-ai-memory/web`** — The status tooltip shows the database path.

- **`@engram-ai-memory/core`** — `bench:longmemeval` measures retrieval recall@k overall and per question type, with JSON output, `--limit` and `--per-type N` sampling. The latter takes the first N questions of each type and records the sample in the output; [docs/BENCHMARKS.md](docs/BENCHMARKS.md) describes the method and limitations.

### Changed

- **`@engram-ai-memory/core`**, **`@engram-ai-memory/mcp`**, **`@engram-ai-memory/cli`**, **`@engram-ai-memory/server`** — Database resolution uses core's `resolveDbPath`, defaulting to `~/.engram/engram.db`; a blank path means the default and `~` is expanded. The old working-directory default is gone, so entry points share one database by default.

- **`@engram-ai-memory/mcp`** — `ENGRAM_NAMESPACE_MODE` defaults to `project`: inside a git repository the stdio server and hooks scope to the absolute git top-level path and read that project's memories plus global ones; outside a repository they use the shared pool. An explicit `ENGRAM_NAMESPACE` wins, and SessionStart uses the hook payload's working directory.

- **`@engram-ai-memory/cli`** — New configurations and configurations with no namespace mode default to `project`, and `engram setup` writes it. When starting or restarting the REST server, `project` maps to `none` so the dashboard sees every project; explicit `filter` and `isolated` modes retain their behavior.

- **`@engram-ai-memory/core`** — `filter` mode reads its namespace plus global memories in recall, search, stats and tags. `crossNamespace` still permits reading across projects; `isolated` remains restricted to its configured namespace.

- **`@engram-ai-memory/core`** — Recall bullets include `[8-char id · YYYY-MM-DD]` citations, making memories identifiable for updates and forgetting.

- **`@engram-ai-memory/server`** — `POST /api/memory/batch` uses core's batch embedding path. `ENGRAM_BATCH_CONCURRENCY` has been removed because it no longer controls this operation.

- **`@engram-ai-memory/server`** — Memory-list responses omit embedding vectors, reducing the data sent to dashboard and API clients.

- **`@engram-ai-memory/web`** — Five visualization plates replace Cosmos, Neural Net and Clusters: Links, Hotspots, Over time, Communities and Overview. Captions describe what each plate shows, with a “?” method note; plate colors distinguish agreement from contradiction, while memory type remains available as text, glyphs and filters.

- **`@engram-ai-memory/web`** — Dashboard typography and controls have been refreshed, with IBM Plex Sans, Archivo and Spectral served locally for offline use. The standalone `apps/web/observatory` retains the visualization candidates for exploration.

- **`@engram-ai-memory/core`**, **`@engram-ai-memory/server`** — Cloud-sync documentation now describes the implemented behavior: decay fields and reflections sync with memories; indexes, recall audit logs, webhooks, device identity and cursors stay local. It also corrects REST sync validation, explains how undecryptable rows pin the pull cursor and documents that moving a database to a new path re-mints its device id.

### Fixed

- **`@engram-ai-memory/cli`** — `engram setup` presents the Claude Code plugin as an alternative and skips MCP and hook registration when it is enabled, preventing duplicate tools, session storage and recall. Claude Code registration and plugin advice run once per setup; setup's session-end hook now tags summaries for distillation while preserving the existing `session` tag.

- **`@engram-ai-memory/core`** — A `filter`/`project` client could forget, update, tag or resolve contradictions on another namespace's memories after finding them with `crossNamespace`. Mutations now resolve ids only within its own namespace plus global memories.

- **`@engram-ai-memory/core`** — Local writes no longer hide unseen commits from another process, so a memory stored through MCP remains searchable through the server without a restart.

- **`@engram-ai-memory/core`** — Sync pulls re-index the exact memories they applied even when remote timestamps are older than the newest local row.

- **`@engram-ai-memory/core`** — Initialization clears stale vectors before loading the index, preventing memories removed while a brain was shut down from surviving reinitialization.

- **`@engram-ai-memory/core`** — Decay's backdated updates are included in the first push page's conflict-window overlap, so they still sync to other devices.

- **`@engram-ai-memory/core`** — Re-embedding skips memories archived or edited during the run and uses each memory type's original embedding template, including semantic concepts and procedural triggers/actions.

- **`@engram-ai-memory/core`** — Consolidation skips clusters already archived by another pass instead of consolidating them twice.

- **`@engram-ai-memory/core`** — Duplicate PostgreSQL connection pairs no longer fail every later sync cycle; only the conflicting pair is skipped while other rows continue to push.

- **`@engram-ai-memory/core`** — Decay-policy updates persist in the local database, are shared by processes using it and survive restarts. Nested consolidation updates merge with the existing policy; protection callbacks remain process-local.

- **`@engram-ai-memory/core`** — Forgetting and decay remove recall audit assemblies referencing archived memories, and sweeps prune assemblies older than 30 days.

- **`@engram-ai-memory/core`** — Contradiction detection recognizes changed numbers in otherwise identical statements, such as a port changing from 4901 to 4902.

- **`@engram-ai-memory/core`** — `tsx` is declared as a development dependency for `bench:longmemeval`, so the benchmark runner is available after a normal workspace install.

- **`@engram-ai-memory/server`** — `POST /api/memory` accepts `metadata` and passes only declared fields to core; undeclared `eventAt` or `triggerPattern` fields no longer cause a `500`.

- **`@engram-ai-memory/server`** — Updating an archived memory returns `404` without re-indexing it, and re-embedding an edited memory records the active embedding model.

- **`@engram-ai-memory/server`** — Scheduled decay, manual decay and consolidation share a single-flight guard, preventing overlapping runs.

- **`@engram-ai-memory/server`** — Changing `decayIntervalMs` through the REST decay-policy endpoint reschedules the timer.

- **`@engram-ai-memory/server`** — Streaming recall preserves the CORS and security headers queued by hooks when taking over the raw SSE response.

- **`@engram-ai-memory/mcp`** — The `mcp` binary alias makes bare `npx -y @engram-ai-memory/mcp` installs executable again. Smithery and documented client configurations use the explicit `-p @engram-ai-memory/mcp … engram-mcp` form; local-build examples use absolute paths.

- **`@engram-ai-memory/mcp`** — When `ENGRAM_SOURCE` is unset, stored memories use the connected client's name as their source.

- **`@engram-ai-memory/mcp`** — `store_memory` rejects empty content.

- **`@engram-ai-memory/mcp`** — `get_reflections` is correctly marked read-only for clients.

- **`@engram-ai-memory/mcp`** — Session capture recognizes Claude Code's `type: "assistant"` transcript records and invokes `engram-store-session` through `npx -p`, restoring the session hook.

- **`@engram-ai-memory/desktop-extension`** — The bootstrap launcher verifies the installed MCP package version before trusting its install marker, so a stale or incomplete install is repaired.

- **`@engram-ai-memory/cli`** — Single-record NDJSON imports no longer disappear, imported records preserve `sessionId` and `metadata`, and malformed lines count as skipped and make the command exit `1`.

- **`@engram-ai-memory/cli`** — Registered hook paths are quoted so hooks run when the home directory contains spaces.

- **`@engram-ai-memory/adapter-ollama`** — Upstream mid-body errors no longer crash the proxy; passthrough requests honor timeouts and release the upstream when the client disconnects. Disconnecting during recall no longer starts generation.

- **`@engram-ai-memory/adapter-ollama`** — Missed tool-call retries occur only after user turns and respect `tool_choice: "none"`; memory capture stores only the answer delivered to the client.

- **`@engram-ai-memory/adapter-ollama`** — Requests to Engram send `ENGRAM_API_KEY` as `X-API-Key`, and the first API failure is logged instead of silently losing memory integration.

- **`@engram-ai-memory/web`** — Search results highlight memories on the visualization plates.

- **`@engram-ai-memory/web`** — Clearing search clears the reported recall time.

- **`@engram-ai-memory/web`** — Escape dismisses the archive confirmation without also clearing the selected memory.

- **`@engram-ai-memory/web`** — Plates load once on a cold start and load correctly under the Vite development server's StrictMode lifecycle.

- **`@engram-ai-memory/web`** — The header displays the server-reported version instead of the stale web-package version, and hides it until known.

- **`@engram-ai-memory/web`** — “Load more” pages beyond the newest 200 memories.

- **`@engram-ai-memory/web`** — Type counters cover the whole store instead of just the loaded page.

- **`@engram-ai-memory/web`** — The status bar refreshes when memories change.

- **`@engram-ai-memory/web`** — Inspector connections name and link the memory at the other end and report loading failures.

- **`@engram-ai-memory/web`** — Ctrl/Cmd+Enter submits the store-memory form.

- **`@engram-ai-memory/web`** — Unavailable-server errors use readable messages.

- **`@engram-ai-memory/web`** — Narrow-screen layouts keep the Links coil in view, prevent overlapping Overview bands and keys covering content, and use a single-row mobile header with readable plate captions.

### Security

- **`@engram-ai-memory/server`** — Fixed the percent-encoded `/%61pi` authentication bypass: `/%61pi/memory` previously reached API routes without an API key, Host allowlist enforcement or rate limiting. Guards now use the route matched by the router; encoded OpenAPI paths such as `/%64ocs/json` are protected too.

- **`@engram-ai-memory/server`** — Socket authentication rejects non-string tokens instead of throwing while comparing them.

- **`@engram-ai-memory/server`** — Per-client request rate limiting also covers `/mcp`, closing the gap between the HTTP MCP transport and the REST API.

## [0.7.0] — 2026-09-04

Published as `@engram-ai-memory/core`, `@engram-ai-memory/mcp` and `@engram-ai-memory/cli` 0.7.0, `@engram-ai-memory/vis` 0.5.0, and the Claude Desktop extension bundle 0.7.0.

### Breaking

- **`@engram-ai-memory/server`** — `GET /api/analytics` has been restructured. One response used to mix two time windows and say nothing about it: `dailyGrowth` and `hourlyActivity` were scoped to the requested window while `total`, `byType`, `bySource` and `topConcepts` were all-time. Measured live, the windowed aggregates summed to 87 against a `total` of 651 in the same payload — six surfaces on one screen disagreeing by a factor of 7.5. Every field now sits under `window`, `windowed` or `allTime`, so no number exists outside a container that names its scope. **`byType`, `bySource` and `topConcepts` are now windowed where they used to be all-time**; the old `total` is `allTime.total`. `windowed.avgImportance` is `null` rather than `0` on an empty scope, `bySource` reports a NULL source as `"unknown"` and is never truncated, and the new `windowed.conceptCount` is the statistic that `topConcepts.length` was being misread as — 79 in a typical window against a page size that is always 20, now named `topConceptsLimit`. See [docs/API.md](docs/API.md#analytics).

- **`@engram-ai-memory/server`** — `GET /api/analytics` accepts `days` and nothing else. An unknown query key is a `400` rather than being stripped: `?day=90`, one letter short, used to answer `200` with a 30-day window the caller read as 90.

- **`@engram-ai-memory/server`** — An `ENGRAM_API_KEY` that is set but empty now aborts startup. `if (API_KEY)` is false for `''`, so `ENGRAM_API_KEY=""` — exactly what a host templating an unset optional field produces — turned authentication off while every config file and dashboard still said a key was configured. Unset means "no auth wanted"; empty means "auth wanted, value lost", and only one of those is safe to guess at.

- **`@engram-ai-memory/server`** — A `Host` allowlist now covers `/api/*`. IP literals and `localhost` / `*.localhost` always pass, so nothing that works today breaks; **a deployment reached by hostname — behind a reverse proxy, or as a Docker service name — must now set `ENGRAM_ALLOWED_HOSTS`**, or every API request answers `403`. `ENGRAM_ALLOWED_HOSTS=*` turns the check off for deployments that terminate it elsewhere.

- **`@engram-ai-memory/server`**, **`@engram-ai-memory/cli`** — An `ENGRAM_SYNC_ENCRYPTION_KEY` that is set but empty is now refused: the server aborts startup, and `engram cloud sync` and `engram cloud status` fail with the same message instead of running. `''` is falsy, so `if (!encryptionKey)` read it as "no encryption configured" and the whole local store was pushed to Postgres in the clear while the config that set the variable still said encryption was on. Core refuses to push plaintext at a database that already holds ciphertext, but a fresh sync target has no history to check against, and that is the case that ends with an unencrypted copy of every memory on a remote database. Same rule as `ENGRAM_API_KEY` above: unset means "no encryption wanted", empty means "wanted, value lost".

- **`@engram-ai-memory/server`** — A blank `HOST` binds loopback instead of every interface. `process.env['HOST'] ?? '127.0.0.1'` keeps the empty string — `??` falls back only when a variable is *absent* — and `listen({ host: '' })` listens on `0.0.0.0`, so a host templating an untouched optional field published on the whole network an API whose documented default is loopback and whose default is no authentication. Blank now means unset. **A deployment that was reachable off-box because `HOST` was set to nothing must now set `HOST=0.0.0.0` explicitly.** It is the same defect as the Ollama proxy's bind host below, in the process that holds the memories.

- **`@engram-ai-memory/server`**, **`@engram-ai-memory/adapter-ollama`** — A malformed value in a variable that bounds something now stops the process at startup rather than being silently ignored. `parseInt` answers `NaN` and `NaN` survives `??` — it is not nullish — so each of these disabled the thing it was meant to configure while everything still reported it as set. `ENGRAM_SYNC_INTERVAL=5m` reached `setInterval(NaN)`, a timer firing about every millisecond against the user's own Postgres. `ENGRAM_MAX_BODY_BYTES=10mb` did not raise the body cap on an unauthenticated proxy, it removed it — `size > NaN` is false for every size — while the startup banner went on printing a limit. `PORT` and `OLLAMA_PROXY_PORT` reached `listen()` as a request for an arbitrary free port, so the process came up somewhere nothing was configured to talk to. `ENGRAM_SYNC_MODE` was cast with `as`, so an unrecognised mode passed intact to `SyncEngine`, whose `mode !== 'auto'` check then turned the scheduler off: a typo silently disabled sync. Values parse with `Number` rather than `parseInt`, so `10mb` is an error rather than `10`. (`ENGRAM_NAMESPACE_MODE` already refused an unrecognised value and still does; it reads through the same helper now, so a whitespace-only value counts as unset instead of aborting.)

- **`@engram-ai-memory/server`** — Every `GET` route with a query schema answers `400` for an unknown query parameter: `/api/memory`, `/api/tags/:tag`, `/api/graph/:id`, `/api/graph/edges`, `/api/contradictions`, `/api/reflections`, `/api/webhooks` and `/api/recall/stream`. Fastify's ajv runs with `removeAdditional`, so an unknown key was stripped and the request answered `200` — `?limt=5` on `/api/memory` was read as no page size at all and answered with the default 50, and `?minStrenght=0.9` on `/api/graph/edges` was answered with every edge in the store as though it had been filtered. Only `/api/graph/edges` actually lied about it, declaring `additionalProperties: false` without the hook that enforces it; the other seven declared nothing and were honestly permissive, but the failure a caller sees is the same wrong answer with a `200` on it. Every in-repo client sends only known parameters.

- **`@engram-ai-memory/core`**, **`@engram-ai-memory/server`** — `stats().graphEdges` and `GET /api/stats`'s `graphEdges` count connections, not directions. A bidirectional link is stored as a mirrored pair of adjacency entries and summing the adjacency lists counted both halves, so on a store where most links are bidirectional the number was exactly double: on the 651-node graph measured elsewhere in this section, `graphEdges` read 16,984 beside `GET /api/graph/edges`'s own `stored` count of 8,492 — two numbers for one noun. It reads 8,492 now and the two agree. **The value roughly halves on a bidirectional-heavy graph**; `engram stats`' `Edges:` line is where it is most visible.

- **`@engram-ai-memory/core`** — The `secret` on a webhook subscription is gone from every response; a `hasSecret` boolean replaces it. The value is what a receiver uses to verify `X-Engram-Signature`, so handing it back on a read let anyone with API read access forge deliveries the receiver would accept. It is write-only now: supplied on subscribe, kept for the signer, never serialized out. A caller that has lost it rotates it by re-subscribing.

- **`@engram-ai-memory/core`** — Webhook deliveries no longer follow redirects at all, which is stricter than the previous manual handling: an endpoint that answers `302` now fails delivery.

- **`@engram-ai-memory/core`** — Synced ciphertext is bound to its table, row and column through AES-GCM associated data, and the scrypt cost goes from `N=2^15` to `N=2^17`. `enc:v1` rows keep decrypting, but `enc:v2` rows cannot be read by an older client, so **all devices on one encrypted database must upgrade together**. The cost is recorded per database, so a database bootstrapped before this change keeps opening at the cost it was built with.

- **`@engram-ai-memory/core`** — A client with no passphrase now refuses to sync against a database that has encryption established. Pushing would have sent that device's whole database in plaintext, and the last-write-wins upsert would have overwritten ciphertext rows encrypted peers had already pushed — silently and irreversibly downgrading the store for everyone.

- **`@engram-ai-memory/core`** — `isPrivateAddress` is re-exported from the package root and its behaviour changed: a hostname now classifies as private. Nothing in this repo passes one, but external callers should know.

- **`@engram-ai-memory/adapter-ollama`** — The proxy binds `127.0.0.1` instead of every interface. It listened wide while Ollama itself defaults to loopback, so any peer on the network could drive the user's GPU through an unauthenticated proxy. **Reaching the proxy from another machine now requires `ENGRAM_PROXY_HOST`**; the startup banner says which mode is active. A blank `ENGRAM_PROXY_HOST` counts as unset for the same reason: `'' ?? '127.0.0.1'` keeps the empty string and `listen(port, '')` binds every interface, so narrowing the default alone would have left a compose file that templates an untouched optional field still handing the LAN an unauthenticated endpoint onto the GPU.

- **`@engram-ai-memory/web`** — The Nebula and Galaxy 3D views are gone. Nebula was Cosmos with a larger radius and the type colours thrown away; Galaxy encoded nothing in position at all, and could never show the spiral it was named for. Cosmos, Neural Net and Clusters remain, and are now framings over one real layout rather than five scatter functions.

### Added

- **`@engram-ai-memory/server`** — `GET /api/graph/layout` returns a deterministic PCA projection of every memory's embedding into a fixed 3D box, cached on a fingerprint of the store and invalidated by any write. Measured on a 651-memory store: 157 ms cold, ~4 ms cached, 38.1% of variance in three components. Memories with no usable embedding are placed on a shell outside the box and reported as `unprojected`, so a client can say so rather than mixing them in among nodes placed by meaning.

- **`@engram-ai-memory/server`** — `GET /api/graph/edges` returns the whole renderable edge set in one request, with `minStrength` and `limit`, and reports its own denominators: `total` (renderable), `stored` (all non-deleted rows, including edges onto archived memories), `matching`, `returned` and `truncated`. On the store above, 3,099 of 8,492 connections are renderable — the rest point at archived memories and have no node to draw to. Ordering is strongest-first, so a `limit` drops the weakest rather than an arbitrary slice of insertion order.

- **`@engram-ai-memory/server`** — Per-client request rate limiting on `/api/*`, in three tiers, because the endpoints differ by two orders of magnitude in cost: `global` (1000/min), `heavy` (300/min — anything that embeds text or runs a search) and `whole-store` (30/min — the full-store passes). Configurable with `ENGRAM_RATE_LIMIT_WINDOW_MS`, `ENGRAM_RATE_LIMIT_MAX`, `ENGRAM_RATE_LIMIT_HEAVY_MAX`, `ENGRAM_RATE_LIMIT_WHOLE_STORE_MAX` and `ENGRAM_RATE_LIMIT_DISABLED`. A `429` carries `Retry-After` and the `X-RateLimit-*` headers.

- **`@engram-ai-memory/server`** — Security headers on every response, including the static bundle and the SPA fallback: a Content-Security-Policy, `X-Content-Type-Options`, `Referrer-Policy`, `X-Frame-Options` and `Cross-Origin-Opener-Policy`. The CSP is written against what the built dashboard actually loads rather than copied from a template — including the CDN the 3D text library fetches its font index from at runtime, which a templated policy would have broken silently. Override with `ENGRAM_CSP`, or `ENGRAM_CSP=off`; `ENGRAM_HSTS_MAX_AGE` opts into HSTS.

- **`@engram-ai-memory/server`** — Whole-store operations (`consolidate`, `decay`, `embeddings/backfill`, `embeddings/re-embed`, `index/rebuild`, `index/save`, `sync/trigger`) hold a process-wide single-flight guard and answer `409` when one is already running. Two concurrent index rebuilds could previously interleave one call's `clear()` with the other's writes, leaving the index missing whatever had already been written.

- **`@engram-ai-memory/server`** — `ENGRAM_BATCH_CONCURRENCY` (default 16) bounds how many `POST /api/memory/batch` items embed at once. The endpoint accepts up to 1000 items and used to hand every one of them to a single `Promise.all`.

- **`@engram-ai-memory/core`** — `resetDeviceId()` re-mints this installation's sync identity and re-stamps its rows, for the copied-database case described under Fixed.

- **`@engram-ai-memory/adapter-ollama`** — `ENGRAM_MAX_BODY_BYTES` (default 10 MiB) caps a buffered request body; over the limit the proxy answers `413` and destroys the socket rather than draining a body it has already refused.

- **`@engram-ai-memory/web`** — 202 tests at 95% line coverage. The package previously had none.

### Changed

- **Deployment** — `docker-compose.yml` publishes the API, the dashboard and Postgres on `127.0.0.1` only. `4901:4901` published an API with no authentication on every interface of the host, and `5432:5432` published a database whose password was written three lines below it. The Postgres password now comes from the environment (`POSTGRES_PASSWORD`, default `dev_password`), and `ENGRAM_API_KEY` is deliberately left commented out rather than templated — an unset variable would expand to the empty string the server now refuses to start with.

- **`@engram-ai-memory/cli`** — `engram stop` waits for the process to actually exit (up to 10 s, polling every 100 ms) and exits `1` if it may still be running. It also refuses to signal a PID that does not own the port, which is what a stale pidfile looks like.

- **`@engram-ai-memory/cli`** — `engram doctor` exits `1` when it reports findings, so it can be used as a check in a script.

- **`@engram-ai-memory/cli`** — `engram update` keys on a build stamp (`~/.engram/build.json`, the git revision a build last *completed* for) as well as git state. A checkout with no recorded build always rebuilds, so the first run after upgrading can no longer report "already up to date" over a stale or failed `dist/`.

- **`@engram-ai-memory/cli`** — `engram setup` writes the config file each MCP client actually reads — `~/.claude.json`, `~/.cursor/mcp.json`, `~/.codeium/windsurf/mcp_config.json` — and never `~/.mcp.json`, which nothing reads. A source it does not recognise now prints the JSON block to paste and records the step as skipped, rather than reporting success for a file that configures nothing.

- **`@engram-ai-memory/cli`** — `engram cloud encrypt` takes the passphrase from a hidden prompt when none is given. The argument still works and is still accepted from `ENGRAM_SYNC_ENCRYPTION_KEY`, but passing it on the command line now warns that it is in the shell history and was visible in `ps`. With no TTY and no other source, the command exits `1` rather than prompting into the void.

- **`@engram-ai-memory/cli`** — `ENGRAM_DEVICE_NAME` is removed. `engram start` and `engram update` exported it into the server's environment, where nothing has ever read it: the server's identity is the per-install device id minted in core, and `engram cloud status` reads the name straight from the CLI's own config file. The `deviceName` config key is unchanged and still labels this device in `cloud status` and `cloud devices`. A setting that only looks like it does something is worse than no setting.

- **`@engram-ai-memory/web`** — With `ENGRAM_API_KEY` set, the dashboard was entirely non-functional and said nothing about it: no REST header, no socket token, and no way to supply one. The key is now entered in the UI and held in the browser session, read per call, with the socket re-reading it on every reconnect attempt. It is never built into the bundle, and the server serves the dashboard shell and its assets without it — a browser cannot attach a header to a top-level navigation.

- **`@engram-ai-memory/core`**, **`@engram-ai-memory/server`**, **`@engram-ai-memory/adapter-ollama`** — A malformed tuning knob — `ENGRAM_WEBHOOK_MAX_CONCURRENCY`, `ENGRAM_BATCH_CONCURRENCY`, `ENGRAM_DECAY_INTERVAL`, `ENGRAM_DECAY_THRESHOLD`, `ENGRAM_MAX_TOKENS`, `ENGRAM_UPSTREAM_TIMEOUT_MS` — now names itself on stderr and uses the documented default. `ENGRAM_WEBHOOK_MAX_CONCURRENCY=many` parsed to `NaN`, and `inFlight >= NaN` is false for every value of `inFlight`, so the ceiling that stops one batch store from stacking hundreds of detached deliveries vanished entirely — at the exact moment someone had tried to configure it. `ENGRAM_BATCH_CONCURRENCY` fell back through `|| 16`, which also turned a deliberate `0` into 16 and clamped a negative to 1. The decay pair already fell back correctly but said nothing about it. None of these abort startup, unlike the bounds above — a wrong batch size costs throughput, not safety — but a typo is no longer indistinguishable from never having set the variable.

- **CI** — Linting had never run once: eslint was not a dependency of anything, no flat config existed, and CI never invoked it. It runs now, from the shared config package, as a real gate with no `continue-on-error`. Of 314 raw findings, 33 were genuine defects and are fixed; the rest went away through five documented rule tunes. CI also runs `test:coverage` in place of `test`, which runs the same suites and additionally fails a package that drops below its thresholds.

- **`@engram-ai-memory/cli`**, **`@engram-ai-memory/mcp`** — The two package READMEs npm renders were describing an older program. The CLI README documented four of the six `engram cloud` subcommands, omitted reflections entirely, and said nothing about exit codes — which is the whole interface for anyone scripting it. The MCP README gave a database path default that is no longer the default and left out the sync variables added since.

- **Documentation** — Three claims elsewhere were wrong rather than stale. `docs/INTEGRATIONS.md` said the CLI "works directly with the database — no running server needed"; it speaks HTTP to the REST API, and every data command fails without a server. The same page told readers to set `ENGRAM_DB_PATH` to reach that database, which does nothing at all: the CLI never reads the ambient variable, and the path it hands to a server it starts comes from its own config file. `docs/CONFIGURATION.md` put the MCP block in `~/.claude/settings.json`, where `engram doctor` warns about it, rather than `~/.claude.json`. `docs/CLOUD-SYNC.md` also contradicted itself about copied databases — section 4 still described the pre-fix behaviour that section 10 corrects — and the Smithery badge and links pointed at a server path that no longer resolves.

### Fixed

- **`@engram-ai-memory/core`** — Sync could stop pushing local writes permanently. The push query selected every row newer than the cursor with no device filter, so rows pulled from a peer were pushed back and their foreign-clock timestamp became the new cursor; any later local write stamped by this device's slower clock then fell below it and was never selected again. One row on the server with a bogus future timestamp disabled push on every device that pulled it. Push now filters on this device, paginates on `(updated_at, id)`, and never derives the cursor from rows it did not author.

- **`@engram-ai-memory/core`** — The pull cursor round-tripped through a JS `Date`, truncating Postgres microseconds to milliseconds, so the id tiebreak could never match and a same-timestamp group larger than one page stalled the loop. It carries full precision now.

- **`@engram-ai-memory/core`** — Encryption bootstrap writes the salt, the KDF parameters and the sentinel in one first-wins transaction. A race or a crash could previously leave salt-present / sentinel-absent — a database that refused the correct passphrase forever, with the salt's presence stopping the setup branch from ever retrying.

- **`@engram-ai-memory/core`** — A copied `engram.db` (backup restore, disk clone, `cp`) duplicated the device id onto both installations. The pull filter is "not written by me", so with a shared id every row from the twin looked like an echo of this device's own push and was skipped in *both* directions — two installations exchanging nothing, with `engram cloud status` reporting no error because nothing failed. Each installation now records a fingerprint of the file its id was minted for and re-mints when it no longer matches, re-stamping locally-owned rows in the same transaction so nothing pending is stranded.

- **`@engram-ai-memory/core`** — Memories pulled from another device stayed unsearchable until restart. Index reconciliation was gated on `PRAGMA data_version`, which SQLite only moves for commits made by another *connection*, and the sync engine applies pulled rows through the same singleton connection. The gate is a count-and-max-timestamp fingerprint now. Reconciliation also only ever added and removed ids, so a pulled *update* kept its superseded vector; changed rows are re-indexed.

- **`@engram-ai-memory/core`** — `brain.semantic`, `.episodic` and `.procedural` wrote to SQLite only — no index, no graph, no embedding model recorded — so a memory stored through them could not be found at all, and `semantic.update` left a stale vector that survived restarts because `initialize` trusted the on-disk cache by id. They go through the same path `store()` uses, and `initialize` now compares each cached entry against the stored row.

- **`@engram-ai-memory/core`** — Contradiction auto-resolution could destroy both sides: it archived an existing memory in favour of a new one that a later iteration archived in turn. It plans the whole batch before applying any of it. Consolidation respects the discarded flag instead of archiving a cluster whose summary was already gone, and a similarity threshold of exactly 1 no longer divides by zero and silently switches contradiction detection off.

- **`@engram-ai-memory/core`** — An embedding model with a different vector width made the brain un-initialisable, and the documented remedy could not run because re-embedding requires an initialised brain. Every upsert site now skips and counts an incompatible vector instead of throwing, and `rebuild` swaps in a fully built index rather than clearing first.

- **`@engram-ai-memory/core`**, **`@engram-ai-memory/cli`** — Three more variables where a blank value beat the default, found by sweeping every `??` read of `process.env`. A blank `ENGRAM_EMBEDDING_MODEL` was handed to the transformers pipeline as a model name and stamped onto every row as the model that produced its vector. A blank `ENGRAM_INDEX_PATH` resolved to `''` and silently disabled index persistence, so the vector index was rebuilt from the store on every start. A blank `ENGRAM_HOME` made `config.json`, `server.pid` and the log path resolve relative to whatever directory `engram` was run from, so the CLI found a different install per shell. Blank means unset in all three.

- **`@engram-ai-memory/mcp`** — The Claude Desktop extension discarded every memory. `ENGRAM_DB_PATH` was templated from a config field whose default is an empty string, and whose description told the user to leave it empty; the empty string survived all the way down, and better-sqlite3 reads an empty filename as an anonymous temporary database that is deleted on close. `store_memory` answered "Memory stored successfully"; after a restart `memory_stats` reported zero and no database file had ever been created. A blank path is now treated as unset, and the resolved path is written back into the environment so every later reader agrees.

- **`@engram-ai-memory/cli`** — `engram setup` replaced `~/.claude.json` with a near-empty object whenever it failed to parse the existing one — no backup, no warning. That file holds the account and every project's trust state. Reads now refuse an unparseable file, writes go through a timestamped backup and an atomic rename, and the closing banner reports skipped steps instead of success.

- **`@engram-ai-memory/cli`** — The extension launcher could not run on Windows at all: `npm.cmd` cannot be resolved without a shell, and Node refuses to spawn `.cmd` without one. It uses this process's own node binary and npm's own CLI script, which is a plain argv spawn everywhere — and fixes nvm and Homebrew installs on macOS as a side effect.

- **`@engram-ai-memory/adapter-ollama`** — `curl -X POST /api/chat -d 'null'` killed the process, and so did `{"messages":[null]}`: `JSON.parse` accepts the literal `null`, the result was cast to an object without a check, and the dereference happened inside an async `end` listener with no catch. Bodies are validated before anything reads them and answer `400`. Header filtering also ran only on the chat paths, so `/api/tags` and the rest forwarded `connection`, `upgrade`, `te`, `transfer-encoding` and `proxy-authorization` straight through; every path is filtered now, in both directions. An `https` target with no explicit port connected to 11434 instead of 443.

- **`@engram-ai-memory/web`** — Storing a memory inserted it twice: the modal callback added it and the server broadcast for the same request added it again. The store is idempotent by id, since either path can legitimately arrive first.

- **`@engram-ai-memory/web`** — Node positions were re-derived on every records change and three of five layouts drew fresh random numbers, so adding a tag relocated the whole graph. The hash used for jitter was also broken: salts differing in their last character were almost perfectly correlated (0.978), which is why Clusters drew three diagonal rods instead of three clouds. The salt goes first now, through murmur3's `fmix32`.

- **`@engram-ai-memory/web`** — 3D text labels had never worked in production. troika bootstraps its worker via `importScripts` on a blob URL, which `script-src` governs, so every label failed silently — invisible under the Vite dev server, which sends no CSP, and never rendered from the server that actually ships the dashboard.

- **`@engram-ai-memory/web`** — The memory-type palette failed its lightness band (amber outranked indigo on lightness alone, whatever the two meant), text carried the data colour on five surfaces including every 3D label, and the analytics heatmap's ramp was an opacity ramp over whatever the active theme supplied — 1.02:1 in one template. The palette is re-stepped, identity now comes from a mark beside the text rather than the text colour, and the heatmap is a real single-hue sequential ramp with the count printed in the cell.

- **`@engram-ai-memory/web`** — The 3D scene key stated a 30-day recency half-life. The server's is 7, and the client never asked: a constant invented for node brightness was being printed as the definition of the channel, so a 30-day-old memory drew as fresh while the server put its strength on the archive threshold. The policy is fetched now, with no default anywhere, and the channel switches off (and says so) when it cannot be reached.

### Security

- **`@engram-ai-memory/server`** — The origin allowlist did not gate the WebSocket. Returning `false` from the CORS callback only omits response headers; it never rejects the upgrade, and browsers do not apply CORS to upgrades at all. With no API key set — the documented default — any page the user visited could connect to `/neural` and receive `memory:stored` with full content, contradictions, and every recall stream. Rejection now happens in `allowRequest`, before a transport exists. A missing `Origin` is still allowed, because the CLI and MCP legitimately send none.

- **`@engram-ai-memory/core`** — The webhook SSRF guard recognised only the dotted IPv4-mapped spelling, but the URL parser always serialises an IPv6 hostname in hex, so that branch was dead for anything that came through `new URL()`. `http://[::ffff:127.0.0.1]:9000/` and `http://[::ffff:169.254.169.254]/latest/meta-data/` both passed, as did NAT64 and 6to4 forms. Classification is now normalisation plus an allow-list: only `2000::/3` is global unicast, documentation blocks are carved back out, and anything that parses as neither IPv4 nor IPv6 is treated as unsafe.

- **`@engram-ai-memory/core`** — The address that was validated was not the address that was connected to. The guard resolved the hostname and discarded the result; `fetch` then resolved again, so an attacker's nameserver could answer public for the check and internal milliseconds later, with a fresh attempt on every stored memory. Delivery moved to `node:http` with a lookup that returns only the cleared addresses, and connection pooling off so a socket cannot outlive the check that authorised it. `Host` and TLS SNI still carry the hostname.

- **`@engram-ai-memory/server`** — 5xx response bodies echoed driver text and absolute paths. A duplicate `POST /api/connections` answered with `UNIQUE constraint failed: memory_connections.source_id, ...`, and a failing index write answered with an absolute path under the user's home directory — the caller learned the schema, the storage engine and the server's filesystem layout from an error they could trigger on purpose. 5xx bodies now carry a fixed string and the detail goes to the log. 4xx bodies are unchanged: they describe the caller's own input and are the only way to know what to fix.

- **`@engram-ai-memory/server`** — Updating the decay policy over HTTP could strip every protection rule. `protectionRules` carry predicate functions that JSON cannot express, so the key is refused outright — by a `preValidation` hook rather than a schema keyword, because ajv runs with `removeAdditional` here and would have stripped it silently while reporting success.

- **`@engram-ai-memory/server`** — `POST /api/memory/bulk/archive` had no body schema at all. `{"ids":"abc"}` iterated the string's characters and reported three archived rows; `{"ids":12}` threw "ids is not iterable"; a 1 MiB body held ~25k ids, i.e. 25k sequential transactions and 25k webhook dispatches from one request. Unknown ids were also counted as archived and fired a `forgotten` webhook for a memory that never existed.

- **`@engram-ai-memory/server`** — Pagination had ceilings but no floors, and SQLite reads `LIMIT -1` as unlimited.

## [0.6.5] — 2026-09-03

Published as `@engram-ai-memory/core` 0.6.2, `@engram-ai-memory/mcp` 0.6.3 and `@engram-ai-memory/cli` 0.6.5.

### Fixed

- **`@engram-ai-memory/core`** — `better-sqlite3` moves from `^11.9.1` to `^12.11.1`, because 11.x publishes prebuilt binaries only for Node ABIs 108 through 131, which stops at Node 23. On Node 24 `prebuild-install` found no binary and fell through to a `node-gyp` source build, so installing Engram required a full C++ toolchain — Visual Studio Build Tools on Windows, which a reported install did not have and could not finish. 12.11.1 ships prebuilds for Node 22 and 24 on every supported platform, `win32-arm64` included, so nothing is compiled locally. The bundled SQLite moves 3.49.2 to 3.53.2; none of its announced behaviour changes touch the API this package uses.

- **`@engram-ai-memory/cli`** — A failed `pnpm install` during `engram setup` or `engram update` said only `Install failed. Check the output above for details.` The install inherits the terminal, so its output cannot be parsed here — but two causes account for nearly every report, and both end in the same unexplained `ELIFECYCLE` line. Both are now named with their fix: a Node version with no prebuilt native binary, quoting the version actually running, and a Windows file lock from a running Engram process, which `engram stop` clears.

## [0.6.4] — 2026-09-02

### Fixed

- **`@engram-ai-memory/cli`** — `engram setup` and `engram update` refreshed the global CLI with a bare `npm install -g .`, which resolves whatever `npm config get prefix` reports. That is not necessarily the prefix the running binary lives under: a CLI installed under `~/.npm-global` on a machine whose npm config still points at `/usr` produced an `EACCES` on `/usr/lib/node_modules`, and the printed advice resolved the same wrong prefix and failed identically. The prefix is now derived from the resolved path of the running module, covering both the POSIX `<prefix>/lib/node_modules` and Windows `<prefix>/node_modules` layouts, and falls back to the previous prefix-less command when the CLI is not running from a global install. The executed command and the advice printed on failure are built from that one value, so they can no longer disagree.

- **`@engram-ai-memory/cli`** — Both global-install call sites captured npm's output with `stdio: 'pipe'` and then discarded it in a bare `catch`, so a permissions failure and a network failure were indistinguishable single warning lines. npm's own last lines are now shown, bounded so they cannot bury the fix line beneath them.

- **`@engram-ai-memory/cli`** — Reading the new revision for the closing banner could turn a completed update into a bare stack trace. The update has already happened by that point, so a git failure there now degrades to a warning.

### Changed

- **`@engram-ai-memory/cli`** — `engram update` no longer reports success it did not have. A failed global-CLI refresh or a server that does not come back replaces the green banner with a summary naming what did not happen, and exits `1`. An unattended run could previously not tell a clean update from one that left the server down.

- **`@engram-ai-memory/cli`** — When the server was not running before an update, `engram update` said nothing at all and ended on a green banner that read as "restarted fine". It now states that there was nothing to restart and how to start it. This is not treated as a failure: a stopped server is a choice.

- **`@engram-ai-memory/cli`** — The `--non-interactive` option on `engram setup` is documented as accepted for script compatibility. Setup has no prompt to suppress, and removing the option would break scripts that pass it, since unknown options are rejected.

## [0.6.3] — 2026-09-02

### Fixed

- **`@engram-ai-memory/cli`** — `engram update` and `engram setup` could hang on a credential prompt nobody could see. Git writes that prompt straight to the tty even when stdout is piped, so a stale entry in a credential helper turned a `git fetch` — or the initial clone — into an invisible password question instead of an error. Every git call now runs with terminal prompts disabled, with `GIT_ASKPASS` and `SSH_ASKPASS` removed from the environment rather than blanked (git execs whatever the variable holds, so an empty program name is worse than none), and with stdin closed.

- **`@engram-ai-memory/cli`** — Any failed fetch was reported as `Could not reach the remote repository. Check your connection.`, including the HTTP 401 git had already named. Failures are now classified as auth, not-found, network or unknown, each with its own guidance. Auth is matched before the network wording on purpose: a rejected credential surfaces as `RPC failed; HTTP 401 curl 22 ...`, which would otherwise send users off debugging their connection.

## [0.6.2] — 2026-08-28

Published as `@engram-ai-memory/core` 0.6.1 and `@engram-ai-memory/cli` / `@engram-ai-memory/mcp` 0.6.2.

### Fixed

- **`@engram-ai-memory/core`** — Pull pagination skipped rows. The cursor was a strict `>` on `server_updated_at` alone, so whenever many rows shared one timestamp — a bulk migration, a mass `device_id` update — the rows past a page boundary at that timestamp were stepped over and never pulled. Pulls now use a composite `(server_updated_at, id)` cursor — `ts > cursor OR (ts = cursor AND id > lastId)` — with `id` as the secondary sort for deterministic ordering, `drainPullBatches()` carries both halves of the cursor between batches, and a guard breaks the loop if the composite cursor fails to advance.

- **`@engram-ai-memory/core`** — Rows written before per-row device attribution existed carry a `NULL` `device_id`, and the pull filter (`device_id IS NULL OR device_id <> ours`) can never recognise one as the local device's own, so every such row was re-pulled and re-applied on every sync cycle — a sync loop pinned at 100% CPU. `PgSyncClient.backfillNullDeviceIds()` now stamps the connecting device's id onto the orphan rows in `memories`, `memory_connections` and `sessions`. It runs once per connection lifetime from `ensureConnected()`, right after migrations and before the first push or pull, never from the per-cycle sync path, and is idempotent — a no-op once no `NULL` rows remain.

## [0.6.1] — 2026-08-28

### Fixed

- **`@engram-ai-memory/cli`**, **`@engram-ai-memory/mcp`** — The `0.6.0` publish of both packages went out with the workspace-internal `workspace:*` range on `@engram-ai-memory/core` rather than a resolved version, so neither installed from npm. Republished as `0.6.1` with no code changes; `@engram-ai-memory/core` stays at `0.6.0`.

## [0.6.0] — 2026-08-28

### Added

- **Multi-device cloud sync** — Engram now replicates memories, sessions, and connections across devices through a shared PostgreSQL instance. SQLite remains the local-first primary backend; Postgres is purely a sync target. Enable with `ENGRAM_SYNC_URL`. See [docs/CLOUD-SYNC.md](docs/CLOUD-SYNC.md).

- **`@engram-ai-memory/core`** — `SyncEngine` orchestrates push/pull replication with configurable modes (`auto`, `manual`, `off`), exponential backoff on errors, embedding model compatibility checks, and a concurrency guard. `PgSyncClient` handles batched upserts (500 rows) with Last-Write-Wins conflict resolution and MAX-merge for counters. Cursor-based pull with a 5-minute overlap window catches late-committed transactions.

- **`@engram-ai-memory/core`** — PostgreSQL schema (`packages/core/src/db/pg/`) with Drizzle ORM: `memories`, `sessions`, `memory_connections` tables plus a `sync_metadata` table for device registration and embedding model tracking. `server_updated_at` column with a `BEFORE UPDATE` trigger provides a reliable pull cursor independent of device clocks.

- **`@engram-ai-memory/cli`** — `engram cloud` command group: `connect`, `disconnect`, `status`, `sync`, `devices`. Config file permissions set to `0600` to protect connection strings.

- **`@engram-ai-memory/mcp`** — SyncEngine integration: writes from `store_memory`, `add_knowledge`, `forget`, `tag_memory`, `decay_sweep`, `resolve_contradiction`, `store_reflection`, and `re_embed` all notify the sync engine for debounced replication.

- **`@engram-ai-memory/server`** — SyncEngine lifecycle in the REST server. New routes: `GET /api/sync/status`, `POST /api/sync/trigger`. All 15 mutation routes across memory, tags, analytics, graph, contradictions, health, and embeddings notify the sync engine.

- **`@engram-ai-memory/server`** — Socket.io `/neural` namespace now requires API key authentication (timing-safe comparison) when `ENGRAM_API_KEY` is set. Backward compatible — unauthenticated connections still work when no key is configured.

- **Smithery / MCPB** — `syncUrl` and `syncMode` added to configuration schemas for both distribution channels.

- **End-to-end encryption for cloud sync** — memory rows can now be encrypted client-side before they reach Postgres, using AES-256-GCM with scrypt key derivation (`N=2^15, r=8, p=1`). Enable with `ENGRAM_SYNC_ENCRYPTION_KEY`. See [docs/CLOUD-SYNC.md](docs/CLOUD-SYNC.md#8-end-to-end-encryption).

- **`@engram-ai-memory/cli`** — `engram cloud encrypt <passphrase>` initializes encryption on a sync target: generates a salt, derives the key, and stores a verification sentinel in Postgres.

- **`@engram-ai-memory/core`** — `EncryptionManager` class derives and holds the AES-256 key for a sync connection and exposes `encryptRow`/`decryptRow`/`tryDecryptRow` for encrypting and decrypting memory rows (content, summary, metadata, tags, embedding) on the push and pull paths.

- **`@engram-ai-memory/core`** — `sync_metadata` PostgreSQL table stores the encryption salt and sentinel, shared across every device syncing against the same database.

- **`ENGRAM_SYNC_ENCRYPTION_KEY` environment variable** — when set, `SyncEngine` derives the encryption key on connect and encrypts every push / decrypts every pull automatically. Unset keeps push/pull byte-for-byte unchanged from before encryption existed.

- **Sentinel verification** — a fixed plaintext encrypted under the derived key is stored alongside the salt, so a device with the wrong passphrase fails fast with a clear `WRONG_PASSPHRASE` error instead of silently pushing or pulling undecryptable data.

### Changed

- **`@engram-ai-memory/server`** — Socket.io setup extracted into `setupRealtime()` for testability — tests can attach Socket.io to a Fastify-controlled server without side effects from `start()`.

- **`docs/CONFIGURATION.md`** — PostgreSQL section rewritten: no longer describes Postgres as a primary storage backend (it was never functional as one). Now points to Cloud Sync documentation.

### Security

- **Password redaction** — `redactSyncUrl()` masks credentials in all connection string surfaces: error messages, sync status responses, and log output. Tested with 10 unit/integration tests.

- **TLS enforcement** — `validateSyncUrl()` rejects non-TLS PostgreSQL connections unless `ENGRAM_SYNC_ALLOW_UNENCRYPTED=true` is explicitly set.

- **Socket.io auth** — `/neural` WebSocket namespace validates `auth.token` against `ENGRAM_API_KEY` using constant-time comparison. Tested with 4 integration tests.

- **End-to-end encryption at rest** — when `ENGRAM_SYNC_ENCRYPTION_KEY` is set, all synced data (content, summary, metadata, tags, embeddings) is encrypted client-side before it leaves the device, so it's encrypted at rest in PostgreSQL, not just in transit.

- **Zero-knowledge design** — the encryption key is derived from the passphrase locally and never sent to or stored in Postgres; the server/database operator can only ever see ciphertext, never memory content.

- **Per-field random nonces** — every field and embedding gets its own random 12-byte nonce on each encryption, preventing ciphertext correlation across rows or across repeated encryptions of the same plaintext.

## [0.4.1] — 2026-08-13

### Fixed

- **`@engram-ai-memory/mcp`**, **`@engram-ai-memory/server`** — An empty `ENGRAM_NAMESPACE_MODE` aborted startup with `ENGRAM_NAMESPACE_MODE must be one of: none, filter, isolated`. Both read the variable with `??`, which only falls back on an absent variable, but a host that templates an untouched optional config field — the Claude Desktop extension among them — passes an empty string instead of omitting it. An empty value is now treated as unset, the same as before namespace modes existed.

- **`@engram-ai-memory/cli`** — A hand-edited `~/.engram/config.json` carrying an empty or unrecognised `namespaceMode` was exported verbatim into the MCP server's environment, moving the crash above into a child process. Unrecognised values now fall back to the legacy derivation (`filter` when a namespace is set, otherwise `none`).

- **`@engram-ai-memory/server`** — `POST /api/graph/connections` rejected a self-connection with 404. The namespace pre-check matched the returned row count against a literal 2, and naming the same memory as source and target returns one row. The endpoint ids are now deduplicated before the comparison.

- **`@engram-ai-memory/server`** — `GET /api/sessions` returned nothing for sessions recorded before v0.4.0 once `filter` mode was enabled: those rows predate the `namespace` column and carry `NULL`. `filter` mode is soft scoping, so it now shows them alongside the namespaced ones; `isolated` mode still excludes them.

### Changed

- **`@engram-ai-memory/vis`** — Added a `files` allowlist so the published tarball carries `dist` only, matching the other packages.

- **`@engram-ai-memory/server`** — The package version had been left at `0.3.2`, and `GET /api/health` and the Swagger document read it straight from `package.json`, so both reported a release two versions behind the running code.

- **Release pipeline** — `Release` now checks for the `NPM_TOKEN` secret before building and fails in seconds with an actionable message when it is missing, which is how v0.4.0 failed: npm reported it as `ENEEDAUTH` only at the end, from inside the publish loop. It also builds and validates the `.mcpb` Desktop Extension bundle and creates the GitHub release with the bundle attached and the notes taken from this file, and accepts a manual run that exercises everything except publishing.

- **Release pipeline** — `CI` did not run on any namespaced branch. Its push filter was `'*'`, which stops at a slash and therefore never matched `fix/…` or `agent/…`, and its pull-request filter named a `main` branch this repository does not have — it is `master`. Together those meant a branch could be developed, opened as a pull request and merged without a single check; PR #4 was. Both filters are corrected, and CI now validates the Desktop Extension manifest, whose schema rejects keys that look reasonable.

## [0.4.0] — 2026-08-12

### Added

- Namespace behavior is now explicit through `namespaceMode`: `none` (the default), `filter`, or `isolated`. `none` ignores namespace inputs; `filter` preserves optional scoping and overrides; `isolated` requires one fixed namespace and rejects overrides and cross-namespace queries.

- **`@engram-ai-memory/core`** — `VectorSearch.saveToDiskAsync()` and `NeuralBrain.saveIndexAsync()` persist the vector index without blocking the event loop. `reEmbed()`, `rebuildIndex()` and `POST /api/index/save` now use them — previously each ran a synchronous, full-index `writeFileSync` inside a live request handler. The synchronous `saveToDisk()`/`saveIndex()` remain for callers that cannot await, such as `shutdown()`.

  Every save — synchronous or not — now writes to a temp sibling and renames it over the target, so an interrupted save leaves the previous index readable instead of a truncated one. Entries are serialized before the first await, so each caller persists a snapshot from the moment of its own call.

  Because the synchronous write used to serialize concurrent callers just by blocking the event loop, async saves needed that ordering back explicitly: they are queued per instance, and a write whose snapshot has been superseded by a newer save steps aside instead of renaming over it. Without both, two overlapping saves — a re-embed racing an explicit index save, or a re-embed still in flight when `shutdown()` runs during a restart — could silently discard the fresher snapshot while every caller still saw success.

  Note that the index is not fsynced: the rename is atomic against a process crash, but a power loss can still revert to the previous snapshot. That is acceptable because the index is a cache rebuildable from SQLite, and a missing or corrupt one already falls back to a full rebuild.

### Changed

- **BREAKING** — Namespaces are now opt-in, and the default `none` mode ignores namespace inputs entirely. Before this release, a per-call `namespace` was honoured even when the brain had none configured: `store({ content, namespace: 'x' })`, `POST /api/memory` with a `namespace` field, and the MCP `store_memory` tool's `namespace` argument all wrote that value to the row. Under the default they are silently dropped and the memory lands in the shared pool. Callers that relied on per-call namespaces must set `namespaceMode: 'filter'` (`ENGRAM_NAMESPACE_MODE=filter`) to keep the old behavior. A configuration that already sets `namespace`/`ENGRAM_NAMESPACE` without a mode is upgraded to `filter` automatically and is unaffected. Stored rows are never rewritten — only how new writes are stamped changes.

- **`@engram-ai-memory/core`** — The persisted index header now carries the embedding model id and a CRC-32 over the entry payload, and `deserialize()` refuses an index whose model or checksum does not match, or whose entry count disagrees with the payload length — `count` sits outside the CRC, so a lowered count would otherwise parse a prefix of the entries with a valid checksum (format version 2). A refused load leaves the in-memory index untouched. Previously only the dimension was checked, so an index built by a different model — two models can share a dimension — loaded silently and every query scored against vectors it could not be compared to; a truncated file could likewise load as if intact. `IndexMetadata` gained an `embeddingModel` field, `VectorSearch` takes an optional model id as its second constructor argument and exposes `setModelId()`, and `NeuralBrain` passes the active model through. Version 1 files are rejected rather than migrated: the index is a cache, so the first startup after upgrading rebuilds it from the database. No action is needed on upgrade, and switching embedding models no longer requires deleting the index by hand.

### Removed

- OpenClaw support has been removed: both the TypeScript adapter and standalone plugin are no longer part of the workspace or documentation.

### Fixed

- **`@engram-ai-memory/core`** — `reEmbed()` updated SQLite and the in-memory index but never wrote the vector index to disk, leaving that to `shutdown()`. Since `deserialize()` validates only the dimension, a restart — or another process persisting its own index over the same file — silently resurrected the pre-re-embed vectors. Refreshed vectors are now saved as soon as the run finishes (best-effort: an unconfigured path or an unwritable disk no longer fails the re-embed). Note that processes sharing one `ENGRAM_DB_PATH` still default to a single `<db>.index` file; give each its own `ENGRAM_INDEX_PATH` when running more than one.

---

## [0.3.2] — 2026-07-25

### Added

- **`@engram-ai-memory/cli`** — `engram setup` now wires up Claude Code automatic memory end to end. It registers the MCP server at **user scope** (`~/.claude.json`) so it loads in every session without the manual approval a project-scope `~/.mcp.json` entry needs, and installs two hooks: a `UserPromptSubmit` recall hook that injects relevant long-term memories on each prompt (relevance-gated, fail-open) and a `SessionEnd` hook that stores a session summary. Detected automatically when `~/.claude` is present; opt out with `--no-claude-hooks`. Hooks are shipped as templates (`packages/cli/templates/`) and installed to `~/.engram/hooks/`. `engram doctor` reports their status.

---

## [0.3.1] — 2026-07-25

The published `0.3.0` was frozen on 2026-07-17, before a full codebase audit. This
release ships the accumulated reliability, correctness and security fixes to npm.
No API changes — a drop-in upgrade.

### Fixed — data integrity (silent-but-serious)

- **`@engram-ai-memory/core`** — `search()` discarded the similarity it ranked by, so every consumer saw `0%` scores. Similarity is now returned on each hit.
- **`@engram-ai-memory/core`** — FP16 embedding codec dropped the implicit mantissa bit, corrupting the small components of every persisted vector. Subnormals are now packed correctly.
- **`@engram-ai-memory/core`** — Importance decay recompounded on every sweep (memories hit the floor in ~2 days instead of ~45). Decay now checkpoints against `updatedAt`.
- **`@engram-ai-memory/core`** — `void db.update(...)` never executed (Drizzle builders are lazy PromiseLikes), so access counts stayed 0 and decay archived active memories. All such writes are now awaited with atomic SQL increments.
- **`@engram-ai-memory/server`** — `POST /api/memory/batch` silently dropped `importance`, `source`, `tags`, `concept` and `namespace`. All per-item fields are now honoured.

### Fixed — atomicity

- **`@engram-ai-memory/core`** — `store()`, `forget()`/`consolidate()` and `resolveContradiction()` are now single transactions; a failure part-way through no longer leaves partial state.

### Added — security

- **`@engram-ai-memory/server`** — Webhook SSRF guard: delivery to loopback/private addresses is rejected unless `ENGRAM_WEBHOOK_ALLOW_PRIVATE=true`.
- **`@engram-ai-memory/server`** — CORS is now an allowlist (`ENGRAM_ALLOWED_ORIGINS`) instead of reflecting any origin.
- **`@engram-ai-memory/server`** — Optional bearer/`X-API-Key` auth via `ENGRAM_API_KEY` (timing-safe compare); unset keeps the local-first open default.

### Fixed — other

- **`@engram-ai-memory/mcp`** — `GET /api/graph/:id` now honours its `depth` parameter and returns edges in both directions.
- **`@engram-ai-memory/server`** — `ENGRAM_DATABASE=postgresql` now fails fast with an explanatory error instead of appearing to connect and breaking on the first write (the PostgreSQL backend is not implemented).
- **`@engram-ai-memory/cli`** — `engram start` verifies the port actually bound before printing success; `engram status` verifies the pidfile PID is alive and owns the port.
- **`@engram-ai-memory/adapter-ollama`** — OpenAI-compatible `/v1/chat/completions` interception and one-shot tool-call retry (`ENGRAM_TOOL_RETRY`, default `true`).
- **`@engram-ai-memory/cli`** — `dev` script changed to `tsc --watch` so `turbo run dev` no longer aborts the workspace.
- **`@engram-ai-memory/server`** — Dashboard static path resolves against `process.cwd()`, fixing serving from a non-root working directory.

---

## [0.1.0] — 2026-03-21

### Added

- **`@engram-ai-memory/core`** — NeuralBrain class with full Episodic / Semantic / Procedural memory model
- **`@engram-ai-memory/core`** — Local ONNX embeddings via `@xenova/transformers` (`all-MiniLM-L6-v2`, 384-dim, no API required)
- **`@engram-ai-memory/core`** — HNSW-lite in-memory vector index with cosine similarity search
- **`@engram-ai-memory/core`** — Knowledge graph with BFS traversal (depth-configurable)
- **`@engram-ai-memory/core`** — Context assembler: embed → vector search → graph expand → score → truncate → inject
- **`@engram-ai-memory/core`** — Importance scoring: semantic similarity + recency + importance weight + access frequency
- **`@engram-ai-memory/core`** — Ebbinghaus forgetting curve importance decay
- **`@engram-ai-memory/core`** — FP16 embedding compression (Float32[384] → Int16[384], 2× storage reduction)
- **`@engram-ai-memory/core`** — Drizzle ORM schema: `memories`, `memory_connections`, `sessions`, `context_assemblies`
- **`@engram-ai-memory/core`** — SQLite WAL mode (>10,000 memory writes/sec)
- **`@engram-ai-memory/mcp`** — MCP Server for Claude Code: `store_memory`, `recall_context`, `search_memory`, `add_knowledge`, `memory_stats`, `forget`
- **`@engram-ai-memory/server`** — Fastify 5 REST API on port 4901 with Swagger UI at `/docs`
- **`@engram-ai-memory/server`** — Socket.io WebSocket on `/neural` namespace: `memory:stored`, `memory:activated`, `graph:updated`
- **`@engram-ai-memory/server`** — Batch memory endpoint: `POST /api/memory/batch` (up to 200 per request)
- **`@engram-ai-memory/web`** — React 3D visualization dashboard with React Three Fiber
- **`@engram-ai-memory/web`** — 5 visualization modes: Cosmos, Nebula, Neural Net, Galaxy, Clusters
- **`@engram-ai-memory/web`** — Bloom + Vignette postprocessing via `@react-three/postprocessing`
- **`@engram-ai-memory/web`** — Real-time memory updates via Socket.io
- **`@engram-ai-memory/adapter-ollama`** — Transparent HTTP proxy: intercepts Ollama requests, injects memory context, stores exchanges
- **`@engram-ai-memory/adapter-openclaw`** — `EngramClient` class + `withMemory()` wrapper for OpenClaw integration
- **`@engram-ai-memory/vis`** — Force-directed layout, animation engine, color mapper for visualization
- Demo seed script: 67 memories + 34 knowledge graph connections across AI/ML, architecture, and project history topics
- Full documentation: ARCHITECTURE, API, INTEGRATIONS, DEVELOPMENT, CONFIGURATION
- CI workflow (GitHub Actions): build → typecheck → test on every push/PR
- Release workflow: publish `@engram-ai-memory/core`, `@engram-ai-memory/mcp`, `@engram-ai-memory/vis` to npm on version tag
- Docker Compose: PostgreSQL 16 + pgvector + API + dashboard

### Performance (measured on M2 / SQLite WAL)

- Memory write: >10,000 records/sec (batch)
- Recall latency: <20ms p50, <100ms p99
- Embedding: ~150ms first call (model load), <5ms subsequent
- Dashboard: >60 FPS at 67 neurons

---

[Unreleased]: https://github.com/ayvazyan10/engram/compare/v0.11.2...HEAD
[0.11.2]: https://github.com/ayvazyan10/engram/releases/tag/v0.11.2
[0.11.1]: https://github.com/ayvazyan10/engram/releases/tag/v0.11.1
[0.11.0]: https://github.com/ayvazyan10/engram/releases/tag/v0.11.0
[0.10.0]: https://github.com/ayvazyan10/engram/releases/tag/v0.10.0
[0.9.0]: https://github.com/ayvazyan10/engram/releases/tag/v0.9.0
[0.8.0]: https://github.com/ayvazyan10/engram/releases/tag/v0.8.0
[0.7.0]: https://github.com/ayvazyan10/engram/releases/tag/v0.7.0
[0.6.5]: https://github.com/ayvazyan10/engram/releases/tag/v0.6.5
[0.6.4]: https://github.com/ayvazyan10/engram/releases/tag/v0.6.4
[0.6.3]: https://github.com/ayvazyan10/engram/releases/tag/v0.6.3
[0.6.2]: https://github.com/ayvazyan10/engram/releases/tag/v0.6.2
[0.6.1]: https://github.com/ayvazyan10/engram/releases/tag/v0.6.1
[0.6.0]: https://github.com/ayvazyan10/engram/releases/tag/v0.6.0
[0.4.1]: https://github.com/ayvazyan10/engram/releases/tag/v0.4.1
[0.4.0]: https://github.com/ayvazyan10/engram/releases/tag/v0.4.0
[0.1.0]: https://github.com/ayvazyan10/engram/releases/tag/v0.1.0
