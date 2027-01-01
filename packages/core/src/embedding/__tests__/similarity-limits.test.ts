import { expect, it } from 'vitest';
import { DEFAULT_MODEL_ID, MODEL_DIMENSIONS, similarityLimits } from '../Embedder.js';

it('keeps the limits of every model there was before', () => {
  const models = Object.keys(MODEL_DIMENSIONS).filter((model) => model !== DEFAULT_MODEL_ID);
  expect(models).toHaveLength(7);
  for (const model of [...models, 'somebody/else']) {
    expect(similarityLimits(model)).toEqual({
      search: 0.45, recall: 0.3, trigger: 0.3, link: 0.5, merge: 0.97, nearDuplicate: 0.95,
      consolidation: 0.6, contradiction: 0.65, hint: 0.55, hintGap: 0.05, hintNearMiss: 0.35,
    });
  }
});

it('gives the default model its own', () => {
  expect(similarityLimits(DEFAULT_MODEL_ID)).toEqual({
    search: 0.36, recall: 0.25, trigger: 0.3, link: 0.45, merge: 0.9, nearDuplicate: 0.88,
    consolidation: 0.54, contradiction: 0.55, hint: 0.5, hintGap: 0.05, hintNearMiss: 0.35,
  });
});
