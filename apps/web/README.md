<div align="center">

# @engram-ai-memory/web

**The Engram dashboard — one map of your memories, with what your AI would be told, Code, Review, Timeline, Insights and Settings**

</div>

---

## Overview

The dashboard provides a map of memories, search and recall, a memory
sheet for inspection and editing, review queues, a timeline, insights, settings,
and an onboarding guide for connecting an AI.

Everything lives in one window: the top bar (project, switch, the one field,
Store a memory, Settings), the tree on the left (what waits for you, projects,
regions, code, reflections, and the Timeline at its foot), the map in the centre with its list on the right
and the days strip below, and a state line. The other screens open in the same
frame. The switch beside the field turns the map between its sides; click
one, drag the plate along the row, or press `V` for the next. On a phone the switch is at the bottom and the tree
opens from the project's name.

Open **Code** at `#/code` to choose an indexed project, explore areas and imports, inspect file outlines, search for definitions and see callers, impact and linked memories. You can rename, merge, keep apart or reset areas. See [Code map](../../docs/CONFIGURATION.md#code-map) for indexing instructions.

The switch's sides are views of one map. On **Relief** (`#/`) every memory is a peg on ground that is high where much is known: a taller peg is more important, what was stored this week stands out, what fades sinks back. **Links** (`#/?view=links`) lays the same ground flat and draws what joins the memories: a road for all links between two regions, a tray for memories linked to nothing. Open a memory there and its own links rise; pick a second one and the shortest way between the two is shown. **Galaxy** (`#/?view=galaxy`) shows the sky. Drag to move, scroll or pinch to zoom, Shift-drag to turn; on the map `Q` turns it, `T` shows it from above and `N` what is new. Where the browser cannot draw in 3D, and while the relief is on its way, the flat map stands in and says so.

**More views** on the map opens the **Flat map** (`#/?view=flat`) and lazily loads **Sky** (a WebGL memory sky), **Landscape** (retention terrain with a Now / +7 / +30 / +90-day decay preview), **River** (braided history by region, with brush-to-zoom and region following) and **Pulse** (a read-only recall explanation of ranks, graph pulls, token budget and exclusions) using the `view` query parameter, for example `#/?view=sky`.

## Tech Stack

- **React 19** + TypeScript
- **three.js** (the lazy relief and links, Sky and Landscape)
- **Canvas** + D3 (flat map)
- **Recharts** (Insights charts)
- **Zustand** (State management)
- **Vite** (Build tooling)
- **Socket.io** (Real-time updates)
- **date-fns** (Date formatting)

## Development

```bash
# From the monorepo root
pnpm install

# Build the workspace dependencies the API imports from dist
pnpm --filter @engram-ai-memory/core build
pnpm --filter @engram-ai-memory/mcp build

# Start the API server (required for data)
pnpm --filter @engram-ai-memory/server dev

# Start the web dev server
pnpm --filter @engram-ai-memory/web dev
# → http://localhost:4902
```

The dev server proxies API requests to `http://localhost:4901`.

## Production

```bash
pnpm --filter @engram-ai-memory/web build
```

The built dashboard is served automatically by the Engram server at `http://localhost:4901` when `apps/web/dist/index.html` exists.

## Architecture

```
src/
├── components/ui/      # Shared dialogs, error boundary and API-key gate
├── features/           # The map, its list, the tree, the days strip, the field, and every screen
├── shell/              # The frame, the switch, routes, commands and colour mode
├── styles/             # Tokens, fonts and global interaction styles
├── hooks/              # Real-time events and media-query subscriptions
├── lib/                # REST client, socket connection and formatting
└── store/              # Shared memory, auth, analytics and graph state
```

### The frame and who owns what

`shell/Shell.tsx` puts the parts together and owns the shared loads.
`shell/frame.css` owns where each part stands; a part never positions itself
outside its slot and reads the frame's measures: `--left`, `--right`, `--top`,
`--bot` (the bars and columns), `--dock` (the strip's height) and, on a phone,
`--list` (how high the list stands). One folder, one stylesheet, one owner:

| Part | Folder | Stylesheet | Props |
|------|--------|------------|-------|
| Centre: the map, its tools, the other views | `features/map/` | `map.css`, `relief/relief.css`, `views/*.css` | `MapView({ area })` |
| Right, while the Links view is open: roads, one road, a way | `features/map/LinksPanel.tsx` | `links.css` | `LinksPanel()` over the list; `LinkedWith({ id })` in the open memory |
| Left: the tree | `features/tree/` | `tree.css` | `Tree({ onCommands, onDone })` |
| Right: recent, results, regions | `features/list/` | `list.css` | `MapSheet({ loading, error, onRetry, onLoadMore, loadingMore, hasMore, onRegion })` |
| Right, over it: the open memory | `features/memory/` | `memory.css` | `MemorySheet()` |
| Under the map: days to pick, the Time lens's slider | `features/days/` | `days.css` | `Days()` |
| The field | `features/ask/` | `ask.css` | `SearchBar()` |
| The answer an AI would get (`#/recall?q=`): in the place of the list, and its limit in the place of the days | `features/recall/` | `recall.css` | `RecallView({ onStore })`, `Limit()` |
| Review | `features/review/` | `review.css` | `ReviewView()` |
| The other screens, each its own | `features/{timeline,insights,code,settings,onboarding}/` | same name | none, or `{ tab }` / `{ loading, onRefresh, onDone }` |
| Palette and dialogs | `shell/CommandPalette.tsx`, `components/ui/` | `palette.css`, `ui.css` | |
| The frame, the switch, shared buttons and menus | `shell/` | `frame.css`, `switch/switch.css`, `shell.css` | |

The parts never import each other's components to talk. They share state:

- `features/map/mapStore.ts`: `model`, `payload`, `lens`, `cutDays`, `regionId`
  (set it anywhere and the map flies there, the list shows that region and a
  search ends), `panel`, `hoverId`, `focusId`,
  `names`, `arrivals`; for the Links view `edges`, `road`, `overRoad` and `path`,
  the two memories whose way is asked for.
- `features/days/daysStore.ts`: `span`, the days picked on the strip (null is
  every day); `inSpan(createdAt, span)` says whether a memory is of them.
  `marked`, the days the map wants seen there (their midnights): of the open
  memory, and in the Links view of its links or of a way; `chosen`, those of the
  memories picked by hand.
- `features/recall/recallStore.ts`: `marks`, what the map marks of an answer
  (`ids` in order, the first `cut` of them given and numbered 1, 2, …; null
  when nothing is asked), `data`, the server's whole answer, and `limit`.
- `store/memoryStore.ts`: `records`, `searchQuery`, `searchResults`,
  `weakerResults`, `projectFilter`, `hiddenIds`.
- `store/neuralStore.ts`: `selectedNeuronId`, the open memory, kept in step with
  `?m=` by the shell.
- `features/review/queues.ts`: `summary`, the counts of what waits, and the
  queues themselves.
- `shell/switch/switchStore.ts`: `p` (where the plate is along the row: 0 on the
  first side, 1 on the second, 2 on the third), `to`, `dragging`, `place` (the
  map as it was left). `p` changes every frame while the switch moves: read it
  with `useSwitch.subscribe`, or select only what flips at a side, so that React
  does not render for it.

The switch's sides are the entries of `shell/switch/sides.ts`, left to right. A
side is its `?view=` value; `DEFAULT_SIDE` is the one `#/` opens. A side the map
does not draw itself stands in `OTHER_VIEWS` there and in `VIEWS` in
`features/map/MapView.tsx`, which show a part of its own in the map's place, as
the sky does for the galaxy now.

### The relief and the views beside it

`features/map/relief/` is one three.js scene for every side the map draws. It is
fetched on its own (`ReliefMap.tsx`), draws only when something changes, and
frees what it holds when it goes.

| File | What it is |
|------|------------|
| `ground.ts` | Where each peg stands so that none covers another, and how high the ground is there. No drawing. |
| `world.ts`, `palette.ts` | Ground, table and pegs as meshes; the scene's colours, mixed from the tokens. |
| `camera.ts` | Where the eye is, what home shows, and where a place of the scene is on the screen. |
| `pose.ts` | What every peg does in answer to what is asked: lens, region, search, open memory. No drawing. |
| `labels.ts` | Places names without one on another. Names are buttons and hold their text as text. |
| `scene.ts` | Joins these: heights, frames, shadows, the hand, and the way to the view beside. |
| `side.ts` | What a view beside the relief is. `linksView.ts` (with `linkLayout.ts` and `threads.ts`) is one. |

The relief stands in the middle, because every movement starts from it. A view
beside it implements `SideView` and is made in `ReliefScene.buildSides`: the
first place is the side to the left of the relief, the second the one to its
right. `travel(k)` leads from the relief (0) to the view (1), forwards, back and
held half way by the hand; on the way from one outer side to the other the
relief is passed without a stop. The scene moves every peg, the ground and the
camera along `k`; the view only says where things are at its end and draws what
it adds:

- It receives the ground, the model and the palette when it is made, and
  `Shown` (what is asked, pointed at and open) with every change.
- `xs`, `ys`, `zs` are where each peg stands there, `leaping` those that travel
  in an arc, `plate` how the ground lies and its colours, `home` what the camera
  shows and from which side.
- `pose(shown)` says which pegs stand out, `rest(i)` how high the others are,
  `colour(i, tone)` how each is lit. `settle` follows with what hangs on the
  pegs, once their new heights are known.
- `travel(k)` and `tick(now)` draw its own things: `k` comes from the switch,
  `tick` is its own movement and returns false when it rests.
- Names: `label(stage, shown)` offers them to `stage.placer` in the order of
  their weight; `stage.name`, `head` and `foot` say what a memory is called and
  where it is. A name with an `index` opens that memory, one with a `region`
  its region.
- Pointing and picking are the scene's: the nearest peg on the screen that
  stands is taken, and comes back through `onHover` and `onPick`. `roadAt` adds
  what the view has to point at besides memories, `look` where the camera goes
  for what is chosen.
- Its legend is a component in `MapControls.tsx`, chosen in `MapView`.
- A view that needs another light or a table that gives way blends them in
  `ReliefScene` next to the ground's colours (`paint`), where `k` is known.

`area` is the part of the window that no bar, column or strip covers
(`shell/frame.ts`). The map is drawn under the whole window and keeps what
matters inside `area`.

## Colour mode

`src/styles/tokens.css` is the source for colour, type, depth, spacing, radius
and motion. A component names a face only as `--font` or `--font-mono`, a size
with its line height as `--t-*`, a weight as `--w-*`, and the surface, edge and
shadow of its level (bar, panel, tool, control, field) by token, so the look is
changed in that one file. A hue has one meaning: blue is selected or asked now,
green stays, red is disputed or dangerous; memory types are told by shape and
brightness. Auto follows the system colour scheme; Light and Dark are explicit
overrides. `src/shell/theme.ts` persists the choice and sets the `data-theme`
attribute before React renders.

## API Integration

The dashboard connects to these server endpoints:

| Endpoint | Used by |
|----------|---------|
| `GET /api/memory` | Memory list and Timeline |
| `POST /api/memory`, `DELETE /api/memory/:id` | Store or archive a memory |
| `GET /api/map` | Project map and alternate views |
| `POST /api/search` | Map search pins |
| `POST /api/recall/explain` | Recall route and Pulse preview |
| `GET /api/code/projects`, `GET /api/code/overview` | Indexed projects, areas and dependencies |
| `GET /api/code/area`, `GET /api/code/file` | Area folders, file outlines and linked memories |
| `GET /api/code/search`, `GET /api/code/symbol` | Definitions, callers, impact and linked memories |
| `POST /api/code/areas` | Rename, merge, keep apart or reset areas |
| `GET /api/analytics` | Insights |
| `GET /api/reflections` | Insights → Reflections |
| `GET /api/reflection/status` | Reflection status |
| `GET /api/graph/:id` | Memory connections |
| `GET /api/graph/edges` | The Links view, and fault lines on the map |
| `GET /api/review/summary`, `GET /api/review/:queue` | Review counts and queue items |
| `POST /api/review/dismiss`, `POST /api/memory/:id/redact` | Dismiss a review item or redact detected secrets |
| `POST /api/contradictions/resolve`, `POST /api/contradictions/bulk/resolve` | Resolve individual or selected conflicts |
| `PATCH /api/memory/:id` | Inline editing |
| `POST /api/memory/:id/tags`, `DELETE /api/memory/:id/tags/:tag` | Add or remove a tag in the memory sheet |
| `POST /api/memory/bulk/tag` | Bulk tagging |
| `POST /api/memory/bulk/archive` | Bulk archival |
| `GET /api/health`, `GET /api/stats`, `GET /api/sync/status`, `GET /api/embeddings/status`, `GET /api/index/status` | Server and store status |
| `GET /api/decay/policy` | Retention previews |
| Socket.IO namespace `/neural` | Real-time events via `/socket.io` |
