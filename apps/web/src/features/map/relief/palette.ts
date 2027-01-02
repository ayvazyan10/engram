import { Color } from 'three';

/** The scene's colours, all mixed from the tokens, so that the model follows them in light and dark. */
export interface Palette {
  dark: boolean;
  paper: Color;
  table: Color;
  /** The ground from its lowest step to its highest. */
  low: Color;
  high: Color;
  /** What a peg leans to from the tone of its ground. */
  fresh: Color;
  fading: Color;
  quiet: Color;
  lit: Color;
  asked: Color;
  fault: Color;
  /** The links: the plate the ground becomes, the cords from quiet to leading, the rings they meet in. */
  plateLow: Color;
  plateHigh: Color;
  plateThread: Color;
  cordLow: Color;
  cordMid: Color;
  cordLead: Color;
  weave: Color;
  ring: Color;
  ringLow: Color;
  tray: Color;
  /** A peg there by type (semantic, episodic, procedural), one without links, one laid down, one that stands out. */
  linkPegs: readonly [Color, Color, Color];
  lonePeg: Color;
  linkQuiet: Color;
  linkLit: Color;
  /** A dot on a protected memory, a hollow in a reflection. */
  stud: Color;
}

function channels(hex: string): [number, number, number] {
  const n = parseInt(hex.trim().replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Part of the way from one token to another, as the eye reads it (in sRGB). */
export function blend(from: string, to: string, share: number): Color {
  const a = channels(from);
  const b = channels(to);
  const [r, g, bl] = a.map((v, i) => Math.round(v + (b[i]! - v) * share));
  return new Color(`rgb(${r}, ${g}, ${bl})`);
}

export function readPalette(): Palette {
  const css = getComputedStyle(document.documentElement);
  const token = (name: string) => css.getPropertyValue(`--${name}`).trim() || '#808080';
  const mix = (a: string, b: string, share: number) => blend(token(a), token(b), share);
  const [r, g, b] = channels(token('paper'));
  const dark = r + g + b < 384;
  return {
    dark,
    paper: mix('paper', 'paper', 0),
    table: dark ? mix('terrain-2', 'terrain-3', 0.6) : mix('terrain-1', 'terrain-2', 0.5),
    low: dark ? mix('terrain-5', 'terrain-6', 0.5) : mix('terrain-3', 'terrain-4', 0.3),
    high: dark ? mix('epi', 'pro', 0.28) : mix('raised', 'terrain-1', 0.8),
    fresh: mix('ink', 'sem', 0.5),
    fading: dark ? mix('terrain-3', 'terrain-4', 0.45) : mix('terrain-1', 'raised', 0.5),
    quiet: dark ? mix('terrain-6', 'epi', 0.25) : mix('terrain-4', 'terrain-5', 0.5),
    lit: dark ? mix('ink', 'ink', 0) : mix('sem', 'epi', 0.3),
    asked: mix('accent', 'accent', 0),
    fault: mix('fault', 'fault', 0),
    plateLow: dark ? mix('terrain-4', 'terrain-5', 0.45) : mix('terrain-2', 'terrain-3', 0.3),
    plateHigh: dark ? mix('terrain-5', 'terrain-6', 0.7) : mix('terrain-1', 'raised', 0.4),
    plateThread: dark ? mix('terrain-3', 'terrain-4', 0.75) : mix('terrain-3', 'terrain-4', 0.5),
    cordLow: dark ? mix('terrain-6', 'terrain-6', 0) : mix('terrain-6', 'epi', 0.35),
    cordMid: dark ? mix('terrain-6', 'epi', 0.8) : mix('epi', 'pro', 0.3),
    cordLead: dark ? mix('ink', 'sem', 0.5) : mix('sem', 'pro', 0.35),
    weave: dark ? mix('terrain-6', 'epi', 0.4) : mix('terrain-6', 'epi', 0.7),
    ring: dark ? mix('ink', 'sem', 0.5) : mix('sem', 'pro', 0.35),
    ringLow: dark ? mix('terrain-5', 'terrain-6', 0.7) : mix('terrain-4', 'terrain-5', 0.5),
    tray: dark ? mix('terrain-4', 'terrain-5', 0.35) : mix('terrain-2', 'terrain-3', 0.7),
    linkPegs: dark
      ? [mix('terrain-6', 'epi', 0.7), mix('terrain-6', 'epi', 0.14), mix('terrain-6', 'epi', 0.45)]
      : [mix('terrain-6', 'pro', 0.55), mix('terrain-5', 'terrain-6', 0.3), mix('terrain-6', 'pro', 0.25)],
    lonePeg: dark ? mix('terrain-3', 'terrain-3', 0) : mix('raised', 'terrain-1', 0.4),
    linkQuiet: dark ? mix('terrain-4', 'terrain-5', 0.65) : mix('terrain-3', 'terrain-4', 0.4),
    linkLit: dark ? mix('epi', 'pro', 0.28) : mix('epi', 'pro', 0.5),
    stud: dark ? mix('paper', 'terrain-3', 0.5) : mix('terrain-5', 'terrain-6', 0.5),
  };
}
