/**
 * Bundle the text-embedding runtime into dist, so that users never install
 * @xenova/transformers itself: it is no longer maintained and pins image and
 * browser libraries (sharp, onnxruntime-web) with known vulnerabilities. Text
 * embeddings use neither, so both are replaced by an empty module here.
 *
 * Its successor, @huggingface/transformers, produces different vectors for the
 * same model, which would force every user to re-embed their memories.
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

// Both bundled packages require their license text to travel with the code.
const packages = path.resolve(realpathSync('node_modules/@xenova/transformers'), '../..');
writeFileSync('dist/embedding/transformers.LICENSE', ['@xenova/transformers', '@huggingface/jinja']
  .map((name) => `${name}\n\n${readFileSync(path.join(packages, name, 'LICENSE'), 'utf8')}`)
  .join('\n\n'));
