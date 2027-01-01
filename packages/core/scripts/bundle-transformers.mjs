/**
 * Bundle the text-embedding runtimes into dist. Users never install
 * @xenova/transformers itself: it is no longer maintained and pins image and
 * browser libraries (sharp, onnxruntime-web) with known vulnerabilities. Text
 * embeddings use neither, so both are replaced by an empty module here.
 *
 * Its successor, @huggingface/transformers, produces different vectors for the
 * same model, which would force every user to re-embed their memories.
 *
 * @huggingface/tokenizers reads the tokenizer of the default model, whose
 * format the old library does not know. Only the tokenizer comes from it.
 */

import { build } from 'esbuild';
import { readFileSync, realpathSync, writeFileSync } from 'fs';
import path from 'path';

await build({
  entryPoints: ['@xenova/transformers'],
  outfile: 'dist/embedding/transformers.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  external: ['onnxruntime-node'],
  alias: { sharp: './scripts/empty-module.mjs', 'onnxruntime-web': './scripts/empty-module.mjs' },
  banner: { js: '// @xenova/transformers 2.17.2, bundled without sharp and onnxruntime-web. See transformers.LICENSE.' },
  logLevel: 'error',
});

await build({
  entryPoints: ['@huggingface/tokenizers'],
  outfile: 'dist/embedding/tokenizers.mjs',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  banner: { js: '// @huggingface/tokenizers 0.3.0. See transformers.LICENSE.' },
  logLevel: 'error',
});

// The bundled packages require their license text to travel with the code.
const packages = path.resolve(realpathSync('node_modules/@xenova/transformers'), '../..');
writeFileSync('dist/embedding/transformers.LICENSE', [
  ['@xenova/transformers', path.join(packages, '@xenova/transformers')],
  ['@huggingface/jinja', path.join(packages, '@huggingface/jinja')],
  ['@huggingface/tokenizers', 'node_modules/@huggingface/tokenizers'],
].map(([name, folder]) => `${name}\n\n${readFileSync(path.join(folder, 'LICENSE'), 'utf8')}`)
  .join('\n\n'));
