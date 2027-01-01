import { describe, expect, it } from 'vitest';
import { LINKS_TURN, ReliefCamera, type Point } from '../camera.js';

const corners: Point[] = [[-9, 0, -7], [9, 0, -7], [9, 1, 7], [-9, 0, 7]];

function camera(width: number, height: number, area = { left: 20, top: 100, right: width - 20, bottom: height - 60 }) {
  const c = new ReliefCamera();
  Object.assign(c, { width, height, area });
  c.setHomes(corners, { points: corners, turn: LINKS_TURN }, 10, 20);
  c.aim();
  return c;
}

describe('the camera over the relief', () => {
  it.each([[1440, 900], [390, 844]])('shows everything at home inside the free area (%i wide)', (width, height) => {
    const c = camera(width, height);
    for (const p of corners) {
      const [x, y] = c.project(...p);
      expect(x).toBeGreaterThan(c.area.left);
      expect(x).toBeLessThan(c.area.right);
      expect(y).toBeGreaterThan(c.area.top);
      expect(y).toBeLessThan(c.area.bottom);
    }
  });

  it('fits again when the window gives it another area, until the reader moves it', () => {
    const c = camera(390, 844);
    const wide = c.scale;
    c.area = { ...c.area, bottom: 380 };
    c.setHomes(corners, { points: corners, turn: LINKS_TURN }, 10, 20);
    c.aim();
    expect(c.scale).toBeLessThanOrEqual(wide + 1e-6);
    c.pan(30, 0);
    const { x } = c.look;
    c.setHomes(corners, { points: corners, turn: LINKS_TURN }, 10, 20);
    c.aim();
    expect(c.look.x).toBe(x);
  });

  it('comes nearer under the pointer and keeps that place still', () => {
    const c = camera(1440, 900);
    const at = [900, 420] as const;
    const before = c.scale;
    // The place under the pointer, found by walking the ground.
    let under: [number, number] = [0, 0];
    let low = Infinity;
    for (let x = -10; x <= 10; x += 0.1) for (let z = -8; z <= 8; z += 0.1) {
      const [sx, sy] = c.project(x, 0, z);
      const d = Math.hypot(sx - at[0], sy - at[1]);
      if (d < low) [low, under] = [d, [x, z]];
    }
    c.glideTo({ ...c.zoomed(0.8, at), tilt: c.look.tilt }, true);
    c.aim();
    expect(c.scale).toBeGreaterThan(before * 1.1);
    const [sx, sy] = c.project(under[0], 0, under[1]);
    expect(Math.hypot(sx - at[0], sy - at[1])).toBeLessThan(40);
  });

  it('goes from one home to the other with the switch', () => {
    const c = camera(1440, 900);
    c.side = 0.5;
    c.aim();
    expect(c.look.turn).toBeCloseTo(LINKS_TURN / 2);
    const seen = c.seenFrom({ ...c.look, turn: 0 }, corners);
    expect(seen).toHaveLength(4);
    expect(c.look.turn).toBeCloseTo(LINKS_TURN / 2);
  });

  it('glides home in time and is at home there', () => {
    const c = camera(1440, 900);
    c.turnBy(1, true);
    c.goHome(false);
    expect(c.advance(performance.now() + 2000)).toBe(true);
    expect(c.atHome).toBe(true);
    expect(c.look.turn).toBeCloseTo(0);
    expect(c.advance(0)).toBe(false);
  });
});
