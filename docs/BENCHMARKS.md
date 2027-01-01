# Benchmarks

## LongMemEval retrieval (recall@k)

### What is measured

Retrieval only. For each LongMemEval-S question, Engram stores the question's
haystack in a fresh, temporary database and asks `NeuralBrain.search(question)`
for the top 10 memories. A question is a **hit at k** if any of the top-k
memories belongs to one of the question's `answer_session_ids`.

- Each conversation turn (`user:` or `assistant:`) is submitted as an episodic
  memory with its `sessionId`. Batch storage merges turns with the same text.
- Abstention questions (`question_id` ending in `_abs`) are skipped, as in the
  LongMemEval paper.
- Reported: recall@1, recall@5 and recall@10, overall and per `question_type`,
  plus mean store latency and mean search latency per question.
- Search runs with `threshold: -1` so the full top-10 ranking is evaluated.
- Each question's temporary database (including SQLite `-wal`/`-shm` files and the
  vector index) is deleted after that question is evaluated.

### What is not measured

- No answer-generation LLM is involved. These numbers are **not** end-to-end QA
  accuracy and are not comparable to LongMemEval QA scores reported elsewhere.
- No reranker. The benchmark calls `brain.search` and disables contradiction detection and reflection for the temporary brain.

### Setup

- Dataset: LongMemEval-S cleaned, `longmemeval_s_cleaned.json` from
  <https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned>. The file is
  not stored in this repository.
- Embedding model: `Xenova/all-MiniLM-L6-v2` (384-dimensional, an earlier default
  model, not the one of new databases), run locally with
  ONNX through the bundled `@xenova/transformers`. Remote model fetching is disabled during
  the benchmark, so the model must already be cached.
- Historical setup used an AMD Ryzen 7 5800X (8 cores / 12 threads), 31 GiB RAM, CPU only,
  WSL2 Linux.
- Runtime recorded for the original benchmark: Node.js v22.22.0, Engram core 0.7.0.

### Command

```sh
cd packages/core
pnpm bench:longmemeval --allow-heavy-load --data /path/to/longmemeval_s_cleaned.json --out results.json
```

Flags:

- `--allow-heavy-load`: required. The bench loads every CPU core and has crashed a host with unstable hardware.
- `--data <path>`: required path to the LongMemEval JSON file.
- `--limit <N>`: evaluate only the first N non-abstention questions. This is a
  smoke-test subset, not a representative sample. The first questions in the
  file are all `single-session-user`.
- `--per-type <N>`: take the first N eligible questions of each type in file
  order. Choose either `--limit` or `--per-type`, using a positive integer.
- `--out <json>`: write the full result (counts, overall, per-type, latency,
  wall time) as JSON.

### Results

No full LongMemEval-S results are checked in. The harness measures retrieval recall@1, @5 and @10 with cached `Xenova/all-MiniLM-L6-v2`, plus store and search time per question. The hardware and core 0.7.0 notes above describe a historical setup. They do not establish the machine used for the [README performance figures](../README.md#performance).

### Caveats

- Local MiniLM-384 embeddings only. A larger or hosted embedding model will
  produce different numbers.
- No reranker and no query rewriting.
- Retrieval recall@k measures whether the evidence session is retrieved. It does
  not measure whether an answer generated from it is correct.
- Store latency includes batch embedding and ordered stores for the whole
  haystack. The model warmup counts only toward wall time.
- Latency depends on hardware and machine load. Record both when reporting a run.
