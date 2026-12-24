import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, expect, it, vi } from 'vitest';

interface Cache {
  match(key: string): Promise<{ arrayBuffer(): Promise<ArrayBuffer> } | undefined>;
  put(key: string, response: Response): Promise<void>;
}
const env = vi.hoisted(() => ({}) as { customCache?: Cache });
vi.mock('#transformers', () => ({ env, pipeline: async () => ({}) }));
const { getEmbedder } = await import('../Embedder.js');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'engram-model-cache-'));
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

it('keeps no cut model file when a download cannot be written, and stores the next one', async () => {
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  await getEmbedder();
  const cache = env.customCache!;
  const url = 'https://huggingface.co/Xenova/some-model/resolve/main/onnx/model_quantized.onnx';
  const folder = path.join(home, '.engram', 'models', 'Xenova', 'some-model', 'onnx');

  vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (file) => {
    fs.writeFileSync(file as string, 'who');
    throw new Error('ENOSPC');
  });
  await expect(cache.put(url, new Response('whole model'))).rejects.toThrow('ENOSPC');
  expect(fs.readdirSync(folder)).toEqual([]);
  expect(await cache.match(url)).toBeUndefined();

  await cache.put(url, new Response('whole model'));
  // The place and name the runtime used before, so existing downloads still count.
  expect(fs.readdirSync(folder)).toEqual(['model_quantized.onnx']);
  expect(Buffer.from(await (await cache.match(url))!.arrayBuffer()).toString()).toBe('whole model');
  expect(await cache.match(path.join(home, 'elsewhere', 'model_quantized.onnx'))).toBeUndefined();
  if (process.platform !== 'win32') expect(fs.statSync(path.join(home, '.engram')).mode & 0o777).toBe(0o700);
});
