import { describe, expect, it } from 'vitest';
import { keyOf } from '../keys.js';

const press = (key: string, code: string, shiftKey = false) => keyOf({ key, code, shiftKey });

describe('keyOf', () => {
  it('goes by the key\'s place on a layout without Latin letters', () => {
    expect(press('л', 'KeyK')).toBe('k');
    expect(press('Л', 'KeyK', true)).toBe('K');
    expect(press('կ', 'KeyK')).toBe('k');
    expect(press('κ', 'KeyK')).toBe('k');
    expect(press('х', 'BracketLeft')).toBe('[');
  });

  it('takes Latin letters, symbols and named keys as typed', () => {
    expect(press('a', 'KeyQ')).toBe('a'); // AZERTY
    expect(press('ü', 'BracketLeft')).toBe('ü');
    expect(press('.', 'Slash')).toBe('.');
    expect(press('Escape', 'Escape')).toBe('Escape');
    expect(press('е', '')).toBe('е');
  });
});
