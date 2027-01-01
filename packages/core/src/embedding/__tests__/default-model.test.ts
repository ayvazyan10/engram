/** The default model for real: its vectors must stay what every other computer and version gets. */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { cosineSimilarity } from '../../retrieval/VectorSearch.js';
import { DEFAULT_MODEL_ID, embed, getEmbeddingModelId, switchEmbeddingModel } from '../Embedder.js';

const reference = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/default-model.json'), 'utf8')) as
  Array<{ text: string; ids: number[]; vector: number[] }>;

const model = getEmbeddingModelId();
beforeEach(() => { switchEmbeddingModel(DEFAULT_MODEL_ID); });
afterEach(() => { switchEmbeddingModel(model); });

it('gives the reference tokens and vectors', async () => {
  for (const { text, vector } of reference) {
    const made = await embed(text);
    expect(made).toBeInstanceOf(Float32Array);
    expect(made).toHaveLength(384);
    expect(Math.hypot(...made)).toBeCloseTo(1, 5);
    expect(cosineSimilarity(made, Float32Array.from(vector), 384)).toBeGreaterThan(0.999);
  }
  const { Tokenizer } = await import('#tokenizers');
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(os.homedir(), '.engram/models', DEFAULT_MODEL_ID, file), 'utf8'));
  const tokenizer = new Tokenizer(read('tokenizer.json'), read('tokenizer_config.json'));
  for (const { text, ids } of reference) expect(tokenizer.encode(text).ids).toEqual(ids);
}, 300_000);
