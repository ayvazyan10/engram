import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const run = vi.hoisted(() => vi.fn());
const create = vi.hoisted(() => vi.fn(async () => ({ run })));
vi.mock('onnxruntime-node', () => ({ default: {
  InferenceSession: { create },
  Tensor: class { constructor(readonly type: string, readonly data: BigInt64Array, readonly dims: number[]) {} },
} }));
// One token for each character, between 2 and 1.
vi.mock('#tokenizers', () => ({ Tokenizer: class {
  encode = (text: string) => ({ ids: [2, ...[...text].map(() => 7), 1] });
} }));
const { DEFAULT_MODEL_ID, embed, getEmbeddingModelId, switchEmbeddingModel } = await import('../Embedder.js');

const model = getEmbeddingModelId();
const fetched = vi.fn(async (_url: string) => new Response('{}'));
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-default-model-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubGlobal('fetch', fetched);
  fetched.mockClear();
  // The first token says 3 and 4, all others 0.
  run.mockReset().mockImplementation(async ({ input_ids: { dims } }: { input_ids: { dims: number[] } }) => {
    const data = new Float32Array(dims[1]! * 2);
    data.set([3, 4]);
    return { last_hidden_state: { data } };
  });
  switchEmbeddingModel(DEFAULT_MODEL_ID);
});
afterEach(() => {
  switchEmbeddingModel(model);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fs.rmSync(home, { recursive: true, force: true });
});

it('downloads each file once, next to the other models', async () => {
  const vector = await embed('hello');
  expect([...vector]).toEqual([Math.fround(0.6), Math.fround(0.8)]);
  const base = `https://huggingface.co/${DEFAULT_MODEL_ID}/resolve/44f0b8af0f487acd0ccf1a7cb7ae7a29a6dfc09c/`;
  expect(fetched.mock.calls.map(([url]) => url)).toEqual(
    ['tokenizer.json', 'tokenizer_config.json', 'onnx/model.onnx'].map((file) => base + file));
  expect(create).toHaveBeenCalledWith(path.join(home, '.engram/models', DEFAULT_MODEL_ID, 'onnx/model.onnx'));

  switchEmbeddingModel(DEFAULT_MODEL_ID);
  await embed('again');
  expect(fetched).toHaveBeenCalledTimes(3);
});

it('reads a text with separate accents like the usual spelling', async () => {
  await embed('caf\u0065\u0301');
  expect(run.mock.calls[0]![0].input_ids.dims).toEqual([1, 6]); // Four letters between the two closing tokens.
});

it('says which file could not be downloaded, and tries again the next time', async () => {
  fetched.mockResolvedValueOnce(new Response('no', { status: 503 }));
  await expect(embed('hello')).rejects.toThrow(/Could not download .*tokenizer\.json: HTTP 503/);
  expect(await embed('hello')).toHaveLength(2);
});

it('cuts a long text and keeps the closing token', async () => {
  await embed('x'.repeat(5000));
  const { input_ids: ids, attention_mask: mask } = run.mock.calls[0]![0];
  expect(ids.dims).toEqual([1, 1024]);
  expect(ids.data).toHaveLength(1024);
  expect([ids.data[0], ids.data[1], ids.data.at(-1)]).toEqual([2n, 7n, 1n]);
  expect(mask.data.every((value: bigint) => value === 1n)).toBe(true);
});
