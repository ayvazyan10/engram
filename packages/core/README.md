# @engram-ai-memory/core

The Brain — memory engine, embeddings, knowledge graph, and retrieval for [Engram](https://github.com/ayvazyan10/engram).

## Install

```bash
npm install @engram-ai-memory/core
```

## Quick Start

```typescript
import { NeuralBrain } from '@engram-ai-memory/core';

const brain = new NeuralBrain({
  dbPath: './engram.db',
  defaultSource: 'my-app',
});

await brain.initialize();

// Store a memory
const { memory } = await brain.store({
  content: 'User prefers TypeScript',
  type: 'semantic',
  importance: 0.8,
});

// Recall context
const result = await brain.recall('What language does the user prefer?');
console.log(result.context);

// Search
const results = await brain.search('TypeScript');

// Stats
const stats = await brain.stats();

brain.shutdown();
```

## Features

- **3 Memory Types** — Episodic (events), Semantic (facts + knowledge graph), Procedural (patterns)
- **7-Step Recall** — Embed, vector search, graph expand, score, rank, truncate, log
- **Hybrid Search** — Optionally combine vector similarity and SQLite FTS5/BM25. Search and recall can filter on dates and tags
- **Recall Preview** — `explainRecall` returns the ranked candidates, token budget and context without recording a recall
- **Memory Decay** — Ebbinghaus forgetting curve with auto-consolidation
- **Namespace Isolation** — Scoped memory workspaces per project/agent. Set `namespaceMode` and `namespace` on `NeuralBrain`. The default is `none`, or `filter` when only a namespace is supplied
- **Contradiction Detection** — Heuristics nominate possible conflicts for verification before resolution
- **Embedding Upgradability** — Swap models, re-embed pipeline, model tracking
- **Streaming Recall** — Progressive context assembly via async generator
- **Batch Storage & Deduplication** — `storeBatch` embeds a batch together. Repeated same-type memories with the same name and text merge in the same namespace
- **Index Persistence** — Reuse compatible cached vectors at startup. The [historical ~27× comparison](https://github.com/ayvazyan10/engram/blob/master/README.md#performance) used 1,000 memories and was not reproduced on 0.18.1
- **Webhooks** — Subscribe to memory events (stored, forgotten, decayed, consolidated, contradiction, reflected)
- **Tags & Collections** — Tag cloud, filter by tag, prefix-based collections
- **Plugin System** — 7 lifecycle hooks (onStore, onRecall, onForget, onDecay, onReflect, onStartup, onShutdown)
- **Reflection** — Generate tasks for a connected AI and store its insights
- **Cloud Sync** — `SyncEngine` replicates through PostgreSQL with optional end-to-end encryption

Search defaults to 10 hits and a cosine threshold that [fits the embedding model](https://github.com/ayvazyan10/engram/blob/master/docs/CONFIGURATION.md#similarity-limits). Hybrid keyword matches can score lower. Search and recall skip `auto-stored` memories by default. Pass `tags: ["auto-stored"]` for raw summaries. Supplying `sources` also lifts the exclusion. Include `""` in the list to match a null source.

## Repository code map

Core exports `CodeMap`, `defaultCodeMapPath` and `codeMapLanguages`. The structural index lives in `codemap.db` beside the memory database. It covers JavaScript and TypeScript (including JSX and TSX), Python, Bash and Markdown headings. It recognizes React component calls and local path aliases.

A citation such as `src/auth.ts:42` can link a memory to its enclosing symbol. In MCP results, `lines` can include the original `line` and a changed `now` location, or `now: null` if the line can no longer be matched. See [Code map](https://github.com/ayvazyan10/engram/blob/master/docs/CONFIGURATION.md#code-map) for indexing and refresh behavior.

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `ENGRAM_DB_PATH` | `~/.engram/engram.db` | SQLite database path (the only supported primary backend) |
| `ENGRAM_INDEX_PATH` | `{dbPath}.index` with an explicit `dbPath` | Index persistence is off if neither path is configured. Isolated mode appends a namespace hash |
| `ENGRAM_EMBEDDING_MODEL` | automatic | Existing databases prefer the most common model label among live vectors, falling back to `Xenova/all-MiniLM-L6-v2` if all are unlabelled. An explicit model takes effect at startup. To move existing memories, leave it empty and run `engram model switch`. |
| `ENGRAM_HYBRID_SEARCH` | off | `1` or `true` enables hybrid retrieval unless `hybridSearch` is set in `BrainConfig` |
| `ENGRAM_DEDUP_THRESHOLD` | [by model](https://github.com/ayvazyan10/engram/blob/master/docs/CONFIGURATION.md#similarity-limits) | Minimum cosine similarity for a store-time merge of the same name and text (greater than 0, up to 1) |

## Embedding

New databases use `hotchpotch/bekko-embedding-v1-a25m` (384-dim, multilingual, ~235 MB download). Existing databases keep their model. `similarityLimits(modelId)` returns the default cosine thresholds of a model. ONNX inference runs locally after the weights download. FP16 halves vector storage compared with FP32.

## Links

- [GitHub](https://github.com/ayvazyan10/engram)
- [Documentation](https://github.com/ayvazyan10/engram/tree/master/docs)
- [Website](https://engram.ayvazyan.pro)

## License

MIT
