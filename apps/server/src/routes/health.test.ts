import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { isRunning } from '../lib/exclusive.ts';

const directory = mkdtempSync(join(tmpdir(), 'engram-decay-route-'));
let app: FastifyInstance;
let brain: typeof import('../index.ts')['brain'];

beforeAll(async () => {
  process.env['ENGRAM_DB_PATH'] = join(directory, 'test.db');
  process.env['ENGRAM_DECAY_INTERVAL'] = '0';
  const server = await import('../index.ts');
  brain = server.brain;
  await brain.initialize();
  app = await server.buildApp();
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  brain?.shutdown();
  rmSync(directory, { recursive: true, force: true });
});

it.each([
  { interval: 2000, closeAt: 750, expected: 1 },
  { interval: 2000, closeAt: 250, expected: 0 },
  { interval: 0, closeAt: 750, expected: 0 },
])('checks once under the consolidation guard at startup ($interval ms, close at $closeAt ms)',
  async ({ interval, closeAt, expected }) => {
    const { healthRoutes } = await import('./health.ts');
    const instance = Fastify();
    brain.updateDecayPolicy({ decayIntervalMs: interval });
    let guarded = false;
    const due = vi.spyOn(brain, 'runDecaySweepIfDue').mockImplementation(async () => {
      guarded = isRunning('consolidate');
      return null;
    });
    const sweep = vi.spyOn(brain, 'runDecaySweep');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    try {
      instance.register(healthRoutes);
      await instance.ready();
      expect(due).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(closeAt);
      await instance.close();
      await vi.advanceTimersByTimeAsync(2000);
      expect(due).toHaveBeenCalledTimes(expected);
      expect(guarded).toBe(expected === 1);
      expect(sweep).not.toHaveBeenCalled();
    } finally {
      brain.updateDecayPolicy({ decayIntervalMs: 0 });
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

it('enables, changes and disables the decay timer without resetting consolidation siblings', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  // Checks at half the interval; the brain itself knows whether a sweep is due.
  const check = vi.spyOn(brain, 'runDecaySweepIfDue').mockResolvedValue(null);
  const consolidation = { enabled: true, minClusterSize: 8, similarityThreshold: 0.9, minEpisodicAgeMs: 1234 };
  const put = (payload: Record<string, unknown>) => app.inject({ method: 'PUT', url: '/api/decay/policy', payload });
  try {
    expect((await put({ consolidation, decayIntervalMs: 1000 })).statusCode).toBe(200);
    await vi.advanceTimersByTimeAsync(500);
    expect(check).toHaveBeenCalledTimes(1);
    const response = await put({ consolidation: { enabled: false }, decayIntervalMs: 2500 });
    expect(response.statusCode).toBe(200);
    expect(response.json().consolidation).toEqual({ ...consolidation, enabled: false });
    await vi.advanceTimersByTimeAsync(1249);
    expect(check).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(check).toHaveBeenCalledTimes(2);
    await put({ decayIntervalMs: 0 });
    await vi.advanceTimersByTimeAsync(2000);
    expect(check).toHaveBeenCalledTimes(2);
  } finally {
    await put({ decayIntervalMs: 0 });
    check.mockRestore();
    vi.useRealTimers();
  }
});

it('takes a null threshold as not given when it consolidates (APPS-3)', async () => {
  const consolidate = vi.spyOn(brain, 'consolidate').mockResolvedValue([]);
  try {
    const response = await app.inject({ method: 'POST', url: '/api/consolidate', payload: { minClusterSize: null, threshold: null } });
    expect(response.statusCode).toBe(200);
    expect(consolidate).toHaveBeenCalledWith(3, undefined);
  } finally { consolidate.mockRestore(); }
});
