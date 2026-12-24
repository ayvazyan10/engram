/** Punctuation shortcuts by their place on the keyboard. */
const PLACES: Record<string, string> = { Slash: '/', BracketLeft: '[', BracketRight: ']' };

/**
 * The key a shortcut is matched against. A Russian, Armenian or Greek layout
 * sends its own letter for the K key, so there the key's place decides. Latin
 * letters and symbols are taken as typed: AZERTY and Dvorak keep theirs.
 */
export function keyOf(event: Pick<KeyboardEvent, 'key' | 'code' | 'shiftKey'>): string {
  const { key, code, shiftKey } = event;
  if ([...key].length !== 1 || key.charCodeAt(0) < 128 || /\p{Script=Latin}/u.test(key)) return key;
  const letter = /^Key([A-Z])$/.exec(code)?.[1];
  if (letter) return shiftKey ? letter : letter.toLowerCase();
  return PLACES[code] ?? key;
}
