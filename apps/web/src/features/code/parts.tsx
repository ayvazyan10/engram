import type { ReactNode } from 'react';
import { keyOf } from '../../lib/keys.js';
import type { CodeHit, CodeLayer, CodeMemoryRef } from '../../lib/api.js';

/** Below this the page shows one column at a time, as code-phone.css lays it out. */
export const NARROW = '(max-width: 1000px)';

/** Shade steps on Atlas's ordinal ramp (half of the first step, then heat 1–4): 0 is blank. */
export function shade(n: number): number {
  if (!n) return 0;
  if (n < 10) return 1;
  if (n < 30) return 2;
  if (n < 80) return 3;
  if (n < 200) return 4;
  return 5;
}

export function fmt(n: number): string {
  return n.toLocaleString('en-US');
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${fmt(n)} ${n === 1 ? one : many}`;
}

export function areaHref(id: string): string {
  return `#/code?${new URLSearchParams({ area: id })}`;
}

export function fileHref(path: string, sym?: string | null): string {
  return `#/code?${new URLSearchParams(sym ? { file: path, sym } : { file: path })}`;
}

/** Where a search hit opens: a symbol or file in its file, a folder in its area. */
export function hitHref(hit: CodeHit): string {
  if (hit.kind === 'symbol') return fileHref(hit.path, hit.name);
  if (hit.kind === 'file') return fileHref(hit.path);
  return hit.area ? areaHref(hit.area) : '#/code';
}

/** A path, with the line when there is one. */
export function at(path: string, line: number | null): string {
  return line ? `${path}:${line}` : path;
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function dirName(path: string): string {
  const at = path.lastIndexOf('/');
  return at === -1 ? '' : path.slice(0, at);
}

/** The words of an identifier or query: `createBillingServer` → create, billing, server. */
export function nameParts(text: string): string[] {
  const words = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((w) => w.toLowerCase())
    .filter((w) => w.length >= 3);
  return [...new Set(words)];
}

/** `text` with every part it shares with `query` marked, as Review marks the words that differ. */
export function Marked({ text, query }: { text: string; query: string }) {
  const parts = nameParts(query);
  if (parts.length === 0) return <>{text}</>;
  const pattern = new RegExp(`(${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})`, 'gi');
  const out: ReactNode[] = text.split(pattern).map((piece, i) => (i % 2 === 1 ? <mark key={i}>{piece}</mark> : piece));
  return <>{out}</>;
}

export const LAYER_LABEL: Record<CodeLayer, string> = { page: 'page', api: 'api', logic: 'logic', ui: 'ui', other: 'other' };

/** A small ring for linked memories; dashed when the link was inferred from text. */
export function Ring({ inferred = false }: { inferred?: boolean }) {
  return <i className="cd-ring" data-inferred={inferred || undefined} aria-hidden="true" />;
}

/** One key hint, as Review draws them: the key, then what it does. */
export function Hint({ keys, children }: { keys: string[]; children: ReactNode }) {
  return (
    <span className="cd-hint">
      {keys.map((k) => (
        <kbd key={k}>{k}</kbd>
      ))}
      {children}
    </span>
  );
}

/** "lines 217–254", or "line 26". */
export function lineSpan(from: number, to: number): string {
  return from === to ? `line ${from}` : `lines ${from}–${to}`;
}

/** What a memory's cited lines say now: the span, then how many moved or went. */
export function citeLabel(lines: NonNullable<CodeMemoryRef['lines']>): string {
  const nums = lines.map((l) => l.line);
  const span = lineSpan(Math.min(...nums), Math.max(...nums)).replace(/^lines? /, '');
  const moved = lines.filter((l) => typeof l.now === 'number').length;
  const gone = lines.filter((l) => l.now === null).length;
  const notes = [moved ? `${moved} moved` : '', gone ? `${gone} gone` : ''].filter(Boolean);
  return notes.length ? `cites ${span}, ${notes.join(', ')}` : `cites ${span}`;
}

/** The kind's one-letter mark in the outline: c class, f function, m method, t type, v variable. */
export function kindMark(kind: string): string {
  return (kind[0] ?? '?').toLowerCase();
}

/** When `g` was last pressed: the letter after it is the shell's jump. */
let jumpAt = 0;

/** True when the key belongs to someone else: a field, a modal, a modifier, a
 *  `g` jump, or Enter on a focused link or button. On the row already
 *  selected, where a click has nothing left to do, Enter still opens it. */
export function ignoreKey(event: KeyboardEvent): boolean {
  const target = event.target as HTMLElement | null;
  const typing = Boolean(target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)));
  const afterJump = event.key.length === 1 && Date.now() - jumpAt < 1200;
  jumpAt = !typing && keyOf(event) === 'g' ? Date.now() : 0;
  if (afterJump) return true;
  if (event.key === 'Enter' && target instanceof Element && target.closest('a, button, summary') && !target.closest('[aria-current="true"]')) return true;
  return event.defaultPrevented || typing || event.metaKey || event.ctrlKey || event.altKey || Boolean(document.querySelector('[aria-modal="true"]'));
}

/** Presses the visible button that carries this key hint (`data-key`), as if clicked. */
export function pressKey(key: string): boolean {
  const button = document.querySelector<HTMLButtonElement>(`[data-key="${key}"]:not(:disabled)`);
  if (!button) return false;
  button.click();
  return true;
}

interface StateProps {
  title: string;
  body?: ReactNode;
  action?: ReactNode;
  loading?: boolean;
}

/** A whole-screen state: loading, empty, not indexed, not found, failed. */
export function CodeState({ title, body, action, loading = false }: StateProps) {
  return (
    <div className="cd-state" role={loading ? 'status' : undefined}>
      <h2 className={loading ? 'cd-quiet' : 'cd-state-h'}>{title}</h2>
      {body && <p>{body}</p>}
      {action}
    </div>
  );
}
