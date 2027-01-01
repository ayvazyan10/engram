<div align="center">

# @engram-ai-memory/web

**Atlas dashboard for Engram — Map, Recall, Code, Review, Timeline, Insights and Settings**

</div>

---

## Overview

The Atlas dashboard provides a map of memories, search and recall, a memory
sheet for inspection and editing, review queues, a timeline, insights, settings,
and an onboarding guide for connecting an AI.

Everything lives in one window: the top bar (project, switch, the one field,
Store a memory, Settings), the tree on the left (what waits for you, projects,
regions, code, reflections), the map in the centre with its list on the right
and the days strip below, and a state line. The other screens open in the same
frame. The switch beside the field turns the map between its two sides; click
it, drag it, or press `V`. On a phone the switch is at the bottom and the tree
opens from the project's name.

Open **Code** at `#/code` to choose an indexed project, explore areas and imports, inspect file outlines, search for definitions and see callers, impact and linked memories. You can rename, merge, keep apart or reset areas. See [Code map](../../docs/CONFIGURATION.md#code-map) for indexing instructions.

The view buttons on the map lazily load **Sky** (a WebGL memory sky), **Landscape** (retention terrain with a Now / +7 / +30 / +90-day decay preview), **River** (braided history by region, with brush-to-zoom and region following) and **Pulse** (a read-only recall explanation of ranks, graph pulls, token budget and exclusions) using the `view` query parameter, for example `#/?view=sky`.

## Tech Stack

- **React 19** + TypeScript
- **Canvas** + D3 (memory map)
- **three.js** (lazy Sky and Landscape views)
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
| Centre: the map, its tools, the other views | `features/map/` | `map.css`, `views/*.css` | `MapView({ area })` |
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
  (set it anywhere and the map flies there), `panel`, `hoverId`, `focusId`,
  `names`, `arrivals`.
- `features/days/daysStore.ts`: `span`, the days picked on the strip (null is
  every day); `inSpan(createdAt, span)` says whether a memory is of them.
- `features/recall/recallStore.ts`: `marks`, what the map marks of an answer
  (`ids` in order, the first `cut` of them given and numbered 1, 2, …; null
  when nothing is asked), `data`, the server's whole answer, and `limit`.
- `store/memoryStore.ts`: `records`, `searchQuery`, `searchResults`,
  `weakerResults`, `projectFilter`, `hiddenIds`.
- `store/neuralStore.ts`: `selectedNeuronId`, the open memory, kept in step with
  `?m=` by the shell.
- `features/review/queues.ts`: `summary`, the counts of what waits, and the
  queues themselves.
- `shell/switch/switchStore.ts`: `p` (0 on the first side, 1 on the second),
  `to`, `dragging`, `place` (the map as it was left). `p` changes every frame
  while the switch moves: read it with `useSwitch.subscribe`, or select only what
  flips at its ends, so that React does not render for it.

The switch's two sides are the entries of `shell/switch/sides.ts`: a word and a
`?view=` value. To put another view on the second side, change its entry there,
list its `?view=` value, and add the view to `VIEWS` in `features/map/MapView.tsx`.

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
| `GET /api/graph/edges` | Fault lines on the map |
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
