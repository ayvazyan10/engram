/**
 * Embedder — local text embeddings through ONNX Runtime, in this process.
 *
 * The default model runs directly, with the bundled @huggingface/tokenizers.
 * All other models run through the bundled @xenova/transformers, whose vectors
 * the rows of existing stores were made with. Models are downloaded once.
 * `#transformers` and `#tokenizers` are built by scripts/bundle-transformers.mjs.
 */

import { randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setImmediate as nextTurn } from 'timers/promises';
import { readEnvString } from '../lifecycle/envConfig.js';

// Dynamic import to support both CommonJS and ESM environments
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let pipeline: any = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let embedder: any = null;

/** Default embedding model. Can be overridden via ENGRAM_EMBEDDING_MODEL env var. */
const DEFAULT_MODEL_ID = 'hotchpotch/bekko-embedding-v1-a25m';
/** Its files as we measured them. What the branch `main` holds could change, and vectors under the same name with it. */
const DEFAULT_MODEL_REVISION = '44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c';
const DEFAULT_EMBEDDING_DIM = 384;
/** The default model reads this much of a text. It takes up to 8192 tokens, but time and memory grow with the length. */
const DEFAULT_MODEL_MAX_TOKENS = 1024;

/**
 * Active model ID (resolved at first embed call).
 *
 * `readEnvString`, not `??`: a blank ENGRAM_EMBEDDING_MODEL is what a host
 * templating an untouched optional field passes, and `'' ?? DEFAULT` keeps the
 * empty string — which would be handed to the transformers pipeline as a model
 * name and stamped onto every row as the embedding model that produced it.
 */
let activeModelId: string = readEnvString(process.env, 'ENGRAM_EMBEDDING_MODEL') ?? DEFAULT_MODEL_ID;

/** Known model dimensions, including dimensions learned by a brain's probe embedding. */
const MODEL_DIMENSIONS: Record<string, number> = {
  'hotchpotch/bekko-embedding-v1-a25m': 384,
  'Xenova/paraphrase-multilingual-MiniLM-L12-v2': 384,
  'Xenova/all-MiniLM-L6-v2': 384,
  'Xenova/all-MiniLM-L12-v2': 384,
  'Xenova/bge-small-en-v1.5': 384,
  'Xenova/bge-base-en-v1.5': 768,
  'Xenova/gte-small': 384,
  'Xenova/gte-base': 768,
};

/** Cosine limits. How alike two texts score depends on the model, so these go with it. */
export interface SimilarityLimits {
  /** Lowest score search() returns. */
  search: number;
  /** Lowest score recall() considers. */
  recall: number;
  /** Lowest score at which a trigger counts as matching the situation. */
  trigger: number;
  /** Lowest score at which a new memory is linked to a neighbour, and a link counts on the map. */
  link: number;
  /** Lowest score at which a repeated text is merged on store. */
  merge: number;
  /** Lowest score at which Review offers two memories as near-duplicates. */
  nearDuplicate: number;
  /** Lowest score at which episodes are consolidated. */
  consolidation: number;
  /** Lowest score at which two memories are checked for a contradiction. */
  contradiction: number;
  /** The prompt hook: lowest score it shows, how far below the best one it still shows, lowest score it logs. */
  hint: number;
  hintGap: number;
  hintNearMiss: number;
}

const COMMON_LIMITS: SimilarityLimits = {
  search: 0.45, recall: 0.3, trigger: 0.3, link: 0.5, merge: 0.97, nearDuplicate: 0.95,
  consolidation: 0.6, contradiction: 0.65, hint: 0.55, hintGap: 0.05, hintNearMiss: 0.35,
};

/** Models whose scores need other limits than the common ones. */
const MODEL_LIMITS: Record<string, SimilarityLimits> = {
  // Measured so that each use finds or compares as much as the earlier default did at its own limits.
  'hotchpotch/bekko-embedding-v1-a25m': {
    search: 0.36, recall: 0.25, trigger: 0.3, link: 0.45, merge: 0.9, nearDuplicate: 0.88,
    consolidation: 0.54, contradiction: 0.55, hint: 0.5, hintGap: 0.05, hintNearMiss: 0.35,
  },
};

/** Cosine limits of a model, or of the active one. */
export function similarityLimits(modelId = activeModelId): SimilarityLimits {
  return MODEL_LIMITS[modelId] ?? COMMON_LIMITS;
}

const EMBEDDING_DIM = MODEL_DIMENSIONS[activeModelId] ?? DEFAULT_EMBEDDING_DIM;

/**
 * In-flight load, memoized so concurrent callers share one model load.
 * Without this, N simultaneous first embed() calls each downloaded and
 * instantiated the model, and a switchEmbeddingModel racing them could bind the
 * wrong model.
 */
let embedderLoading: Promise<typeof embedder> | null = null;

/**
 * The runtime's own file cache, with the same files, except that a download is
 * written aside and renamed. Its FileCache writes to the final name, so a full
 * disk or a stop halfway left a cut model that every later start trusted.
 */
function modelCache(dir: string) {
  // Asked for by URL: https://<hub>/<model>/resolve/<revision>/<file>. Local paths are not ours.
  const fileFor = (key: string) => {
    const [, name, file] = /^https?:\/\/[^/]+\/(.+)\/resolve\/[^/]+\/(.+)$/.exec(key) ?? [];
    return name && file ? path.join(dir, name, file) : undefined;
  };
  return {
    async match(key: string) {
      const file = fileFor(key);
      if (!file || !fs.existsSync(file)) return undefined;
      return { arrayBuffer: async () => (await fs.promises.readFile(file)).buffer };
    },
    async put(key: string, response: Response) {
      const file = fileFor(key);
      if (!file) return;
      await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.promises.writeFile(temporary, new Uint8Array(await response.arrayBuffer()), { flag: 'wx' });
        await fs.promises.rename(temporary, file);
      } finally {
        await fs.promises.rm(temporary, { force: true });
      }
    },
  };
}

/** The default model: its tokenizer is newer than the old runtime can read, so tokenizing and pooling happen here. */
async function loadDefaultModel(cacheDir: string) {
  const cache = modelCache(cacheDir);
  const download = async (file: string): Promise<string> => {
    const url = `https://huggingface.co/${DEFAULT_MODEL_ID}/resolve/${DEFAULT_MODEL_REVISION}/${file}`;
    if (!await cache.match(url)) {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Could not download ${url}: HTTP ${response.status}`);
      await cache.put(url, response);
    }
    return path.join(cacheDir, DEFAULT_MODEL_ID, file);
  };
  const readJson = async (file: string) => JSON.parse(await fs.promises.readFile(await download(file), 'utf8'));

  const { Tokenizer } = await import('#tokenizers');
  const runtime = await import('onnxruntime-node');
  const { InferenceSession, Tensor } = runtime.default ?? runtime; // tsx, which runs the scripts from source, gives no default.
  const tokenizer = new Tokenizer(await readJson('tokenizer.json'), await readJson('tokenizer_config.json'));
  const session = await InferenceSession.create(await download('onnx/model.onnx'));

  return async (text: string): Promise<{ data: Float32Array }> => {
    // macOS file names, for one, spell é as e and an accent. The model knows é, and this tokenizer does not join them.
    let { ids } = tokenizer.encode(text.normalize('NFC'));
    // The closing token stays when a text is cut.
    if (ids.length > DEFAULT_MODEL_MAX_TOKENS) ids = [...ids.slice(0, DEFAULT_MODEL_MAX_TOKENS - 1), ids.at(-1)!];
    const tensor = (values: number[]) => new Tensor('int64', BigInt64Array.from(values, BigInt), [1, values.length]);
    const output = await session.run({ input_ids: tensor(ids), attention_mask: tensor(ids.map(() => 1)) });
    const tokens = output['last_hidden_state']!.data as Float32Array;
    // Mean over the tokens, then length 1.
    const sum = new Float64Array(tokens.length / ids.length);
    for (let i = 0; i < tokens.length; i++) sum[i % sum.length]! += tokens[i]!;
    const length = Math.hypot(...sum);
    return { data: Float32Array.from(sum, (value) => value / length) };
  };
}

export async function getEmbedder(): Promise<typeof embedder> {
  if (embedder) return embedder;
  if (embedderLoading) return embedderLoading;

  const loadingFor = activeModelId;

  // Outside the package folder, which every update replaces.
  const cacheDir = path.join(os.homedir(), '.engram', 'models');

  const load = (async () => {
    if (!pipeline && loadingFor !== DEFAULT_MODEL_ID) {
      const transformers = await import('#transformers');
      transformers.env.cacheDir = cacheDir;
      transformers.env.useFSCache = false;
      transformers.env.useCustomCache = true;
      transformers.env.customCache = modelCache(cacheDir);
      // Checkouts already hold models here from 0.20.0 and earlier: read them
      // instead of downloading again. npm installs have no such folder.
      transformers.env.localModelPath = path.join(__dirname, '../../node_modules/@xenova/transformers/.cache');
      pipeline = transformers.pipeline;
    }

    const loaded = loadingFor === DEFAULT_MODEL_ID
      ? await loadDefaultModel(cacheDir)
      : await pipeline('feature-extraction', loadingFor, {
        quantized: true, // use quantized ONNX weights
      });

    // The active model was switched while this load was running. The result was
    // already correctly kept out of the cache — but it was still handed back to
    // every caller waiting on it, and store() then tagged the resulting vector
    // with the NEW model id, so the row claimed a model that never produced it.
    // Load the model that is actually active instead.
    //
    // Safe to recurse: switchEmbeddingModel is the only thing that can move
    // activeModelId, and it clears embedderLoading, so this call starts a fresh
    // load rather than awaiting itself.
    if (loadingFor !== activeModelId) return getEmbedder();

    embedder = loaded;
    return loaded;
  })();

  embedderLoading = load;

  try {
    return await load;
  } finally {
    // Only if it is still ours: switchEmbeddingModel, or the retry above, may
    // have put a newer load in this slot, and clearing that one would let the
    // next caller start a duplicate load of the same model.
    if (embedderLoading === load) embedderLoading = null;
  }
}

/** Bind an operation to its chosen model even if another caller switches during loading. */
async function getEmbedderFor(modelId: string): Promise<typeof embedder> {
  const pipe = await getEmbedder();
  if (activeModelId !== modelId || pipe !== embedder) {
    throw new Error(`Embedding model changed while loading ${modelId}. Retry the operation.`);
  }
  return pipe;
}

/**
 * Embed a single text string into a Float32Array of the active model's dimension.
 */
export async function embed(text: string, modelId = activeModelId): Promise<Float32Array> {
  const pipe = await getEmbedderFor(modelId);
  const output = await pipe(text, { pooling: 'mean', normalize: true });
  return output.data as Float32Array;
}

/**
 * Embed multiple texts in batch. More efficient than calling embed() in a loop.
 */
export async function embedBatch(texts: string[], modelId = activeModelId): Promise<Float32Array[]> {
  const pipe = await getEmbedderFor(modelId);
  const results: Float32Array[] = [];

  for (const text of texts) {
    const output = await pipe(text, { pooling: 'mean', normalize: true });
    results.push(output.data as Float32Array);
    // The model blocks while it runs: let requests through in between.
    await nextTurn();
  }

  return results;
}

/**
 * Dimension of the DEFAULT model, frozen at module load.
 *
 * @deprecated Prefer {@link getEmbeddingDimension} — this constant does not
 * follow switchEmbeddingModel, so using it after a model switch silently
 * desyncs the vector index from the vectors actually being produced.
 */
export const EMBEDDING_DIMENSION = EMBEDDING_DIM;

/** Dimension of the CURRENTLY ACTIVE embedding model. */
export function getEmbeddingDimension(): number {
  return getModelDimension();
}

/** Get the currently active embedding model ID. */
export function getEmbeddingModelId(): string {
  return activeModelId;
}

/** Get the dimension for a given model ID, or the current model's dimension. */
export function getModelDimension(modelId?: string): number {
  return MODEL_DIMENSIONS[modelId ?? activeModelId] ?? DEFAULT_EMBEDDING_DIM;
}

/**
 * Switch the active embedding model at runtime.
 * Clears the cached embedder so the next embed() call loads the new model.
 * Returns the new dimension for the model.
 */
export function switchEmbeddingModel(modelId: string): number {
  activeModelId = modelId;
  embedder = null; // force reload on next embed()
  embedderLoading = null; // abandon any in-flight load of the previous model
  return MODEL_DIMENSIONS[modelId] ?? DEFAULT_EMBEDDING_DIM;
}

/** Default model and all known model IDs with their dimensions. */
export { DEFAULT_MODEL_ID, MODEL_DIMENSIONS };

// ─── FP16 compression utilities ──────────────────────────────────────────────

/**
 * Pack a Float32Array into a Buffer using FP16 (half-precision).
 * Reduces storage from 1536 bytes (384×4) to 768 bytes (384×2) — 2x compression.
 */
export function packFP16(f32: Float32Array): Buffer {
  const buf = Buffer.allocUnsafe(f32.length * 2);
  for (let i = 0; i < f32.length; i++) {
    buf.writeUInt16LE(float32ToFloat16(f32[i] ?? 0), i * 2);
  }
  return buf;
}

/** The value of every possible FP16 number. Every start unpacks 384 of them per memory. */
let float16Table: Float32Array | undefined;

/**
 * Unpack a FP16 Buffer back into a Float32Array.
 */
export function unpackFP16(buf: Buffer): Float32Array {
  float16Table ??= Float32Array.from({ length: 65_536 }, (_, bits) => float16ToFloat32(bits));
  const f32 = new Float32Array(buf.length / 2);
  for (let i = 0; i < f32.length; i++) {
    f32[i] = float16Table[buf.readUInt16LE(i * 2)]!;
  }
  return f32;
}

// One number seen as a float and as its bits. Allocated once: a start packs 384 numbers per memory.
const floatView = new Float32Array(1);
const bitsView = new Uint32Array(floatView.buffer);

function float32ToFloat16(val: number): number {
  floatView[0] = val;
  const u32 = bitsView[0]!;

  const sign = (u32 >> 31) & 0x1;
  const exp = (u32 >> 23) & 0xff;
  const frac = u32 & 0x7fffff;

  if (exp === 0xff) {
    // NaN or Inf
    return (sign << 15) | 0x7c00 | (frac ? 0x200 : 0);
  }
  if (exp === 0) {
    // An FP32 subnormal (or zero): |value| < 2^-126, which is many orders of
    // magnitude below the smallest FP16 subnormal (2^-24), so the only faithful
    // FP16 result is signed zero. Emitting `frac >> 13` as an FP16 subnormal
    // mantissa reinterpreted a value of frac x 2^-149 as (frac >> 13) x 2^-24
    // instead — turning 1e-40 into 4.77e-7, a number seventeen decades too big.
    return sign << 15;
  }

  const newExp = exp - 127 + 15;
  if (newExp >= 31) return (sign << 15) | 0x7c00; // overflow → Inf

  if (newExp <= 0) {
    // Underflow into the FP16 subnormal range. A normal FP32 significand is
    // 1.frac — the implicit leading 1 (0x800000) must be restored before
    // shifting, otherwise the most significant mantissa bit is dropped and
    // values like 2^-15 collapse to zero.
    const shift = 14 - newExp;
    if (shift >= 32) return sign << 15; // below the smallest subnormal → signed zero
    return (sign << 15) | (((frac | 0x800000) >> shift) & 0x3ff);
  }

  return (sign << 15) | (newExp << 10) | (frac >> 13);
}

function float16ToFloat32(val: number): number {
  const sign = (val >> 15) & 0x1;
  const exp = (val >> 10) & 0x1f;
  const frac = val & 0x3ff;

  let f32: number;
  if (exp === 0) {
    f32 = frac === 0 ? 0 : frac * Math.pow(2, -24);
  } else if (exp === 31) {
    f32 = frac ? NaN : Infinity;
  } else {
    f32 = (1 + frac / 1024) * Math.pow(2, exp - 15);
  }

  return sign ? -f32 : f32;
}

/** Text used by typed stores and by re-embedding persisted rows. */
export function memoryEmbeddingText(memory: {
  content: string; type?: string; concept?: string | null;
  triggerPattern?: string | null; actionPattern?: string | null;
}): string {
  if (memory.type === 'procedural') {
    return `${memory.triggerPattern ?? ''} → ${memory.actionPattern ?? ''}. ${memory.content}`;
  }
  return memory.type === 'semantic' && memory.concept
    ? `${memory.concept}: ${memory.content}` : memory.content;
}
