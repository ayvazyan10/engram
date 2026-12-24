import { afterEach, expect, it, vi } from 'vitest';
import { isMissingChunk, reloadOnStaleBuild } from '../staleBuild.js';

afterEach(() => {
  document.body.innerHTML = '';
  sessionStorage.clear();
});

it('reloads once when a view file of an older build is gone, never over an open dialog or in a loop', () => {
  const reload = vi.fn();
  reloadOnStaleBuild(reload);
  const missing = () => window.dispatchEvent(new Event('vite:preloadError'));
  document.body.innerHTML = '<div aria-modal="true"></div>';
  missing();
  expect(reload).not.toHaveBeenCalled();
  document.body.innerHTML = '';
  missing();
  missing();
  expect(reload).toHaveBeenCalledTimes(1);
});

it('knows the browsers\' words for a view that could not be fetched', () => {
  for (const message of [
    'Failed to fetch dynamically imported module: http://localhost/assets/InsightsView-1.js',
    'error loading dynamically imported module: http://localhost/assets/InsightsView-1.js',
    'Importing a module script failed.',
    'Unable to preload CSS for /assets/InsightsView-1.css',
  ]) expect(isMissingChunk(new Error(message))).toBe(true);
  expect(isMissingChunk(new Error('kaboom'))).toBe(false);
});
