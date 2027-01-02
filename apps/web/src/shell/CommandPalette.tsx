import { useEffect, useRef, useState } from 'react';
import { Command } from 'cmdk';
import { useRouteStore } from './routeStore.js';
import { useTheme, type ColourMode } from './theme.js';
import { useScopeChoices } from './ScopeSwitch.js';
import { showToast } from './Toasts.js';
import { Icon, type IconName } from './icons.js';
import { useMemoryStore } from '../store/memoryStore.js';
import { api, type CodeHit } from '../lib/api.js';
import { useCodeProject, useCodeStore } from '../features/code/codeStore.js';
import { Marked, at, hitHref } from '../features/code/parts.js';
import './palette.css';

/** Code results the palette lists, and the pause after typing before it asks. */
const CODE_SHOWN = 6;
const CODE_DELAY_MS = 200;

interface Props {
  open: boolean;
  onClose: () => void;
  /** Focus the search field (the shell knows where it is). */
  onSearch: () => void;
  onStore: () => void;
}

/** `g` then a letter goes to a destination; the shell binds these keys. */
export const GO_KEYS: Record<string, string> = {
  m: '/',
  r: '/recall',
  v: '/review',
  t: '/timeline',
  i: '/insights',
  c: '/code',
  s: '/settings',
};

const DESTINATIONS: { label: string; icon: IconName; to: string; key?: string; keywords?: string[] }[] = [
  { label: 'Map', icon: 'map', to: '/', key: 'm', keywords: ['home', 'memories'] },
  { label: 'Ask what my AI knows', icon: 'route', to: '/recall', key: 'r', keywords: ['recall', 'context'] },
  { label: 'Review queue', icon: 'review', to: '/review', key: 'v', keywords: ['contradictions', 'duplicates'] },
  { label: 'Timeline', icon: 'time', to: '/timeline', key: 't', keywords: ['date', 'history'] },
  { label: 'Insights: numbers', icon: 'insight', to: '/insights', key: 'i', keywords: ['analytics', 'charts'] },
  { label: 'Insights: reflections', icon: 'insight', to: '/insights/reflections', keywords: ['patterns'] },
  { label: 'Code', icon: 'code', to: '/code', key: 'c', keywords: ['symbols', 'files', 'areas', 'repository'] },
  { label: 'Settings', icon: 'settings', to: '/settings', key: 's', keywords: ['version', 'appearance'] },
  { label: 'Connect an AI', icon: 'plug', to: '/welcome', keywords: ['onboarding', 'setup', 'mcp', 'claude', 'cursor'] },
];

const MODES: { mode: ColourMode; label: string; icon: IconName; done: string }[] = [
  { mode: 'light', label: 'Light mode', icon: 'sun', done: 'Light mode on' },
  { mode: 'dark', label: 'Dark mode', icon: 'moon', done: 'Dark mode on' },
  { mode: 'auto', label: 'Match system colours', icon: 'contrast', done: 'Colours follow the system' },
];

/**
 * Plain word matching: cmdk's default fuzzy score ranked a command that
 * merely held the letters d-a-r-k above "Dark mode" for "dark". Every typed word must appear; a
 * command whose name starts with the first word ranks first, then one whose
 * name holds it, then one that matches by keyword only.
 */
export function matchCommand(value: string, search: string, keywords: string[] = []): number {
  const name = value.toLowerCase();
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `${name} ${keywords.join(' ').toLowerCase()}`;
  if (words.length === 0) return 1;
  if (!words.every((w) => hay.includes(w))) return 0;
  return name.startsWith(words[0]!) ? 1 : name.includes(words[0]!) ? 0.8 : 0.5;
}

/**
 * ⌘K: every destination, the main actions, colour mode and project scope,
 * filtered as you type. A modal: focus stays inside, Escape or a click on the
 * scrim closes, and focus goes back where it was.
 */
export default function CommandPalette({ open, onClose, onSearch, onStore }: Props) {
  const navigate = useRouteStore((s) => s.navigate);
  const mode = useTheme((s) => s.mode);
  const setMode = useTheme((s) => s.setMode);
  const choices = useScopeChoices();
  const filter = useMemoryStore((s) => s.projectFilter);
  const setFilter = useMemoryStore((s) => s.setProjectFilter);
  const returnFocus = useRef<HTMLElement | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState('');
  const code = useCodeMatches(open, query);
  const codeItems = code ? (code.hits.length ? code.hits : code.suggestions).slice(0, CODE_SHOWN) : [];
  const firstCode = codeItems[0] ? codeValue(codeItems[0]) : null;

  // Code answers arrive after the commands are filtered; when no command
  // matched, the first of them is the one Enter opens.
  useEffect(() => {
    if (firstCode && !document.querySelector('.at-pal [cmdk-item][data-selected="true"]')) setSelected(firstCode);
  }, [firstCode]);

  // Remember what had focus before taking it, so closing can give it back.
  useEffect(() => {
    if (!open) return;
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    return () => {
      setQuery('');
      returnFocus.current?.focus();
    };
  }, [open]);

  if (!open) return null;

  const run = (action: () => void) => () => {
    onClose();
    action();
  };

  // The cursor stays in the field: closing must not take it back.
  const searchField = () => {
    returnFocus.current = null;
    onSearch();
  };

  return (
    <div
      className="at-pal-scrim"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Commands"
        className="at-pal"
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            onClose();
          }
          // The field is the dialog's one stop; arrows move through the list.
          if (event.key === 'Tab') event.preventDefault();
        }}
      >
        <Command label="Commands" loop filter={matchCommand} value={selected} onValueChange={setSelected}>
          <div className="at-pal-q">
            <Icon name="search" size={20} />
            <Command.Input ref={inputRef} placeholder="Type a command or search" value={query} onValueChange={setQuery} />
            <kbd>esc</kbd>
          </div>
          <Command.List>
            {!code && <Command.Empty>No command matches.</Command.Empty>}
            {code && (
              <Command.Group heading="Code" forceMount>
                {code.hits.length === 0 && (
                  <p className="at-pal-note">
                    <b>{code.q}</b> is not a symbol, file or area here.
                    {code.suggestions.length > 0 && ' These share its parts:'}
                  </p>
                )}
                {codeItems.map((hit) => (
                  <Command.Item
                    key={`${hit.path}:${hit.line}:${hit.name}`}
                    value={codeValue(hit)}
                    forceMount
                    onSelect={run(() => navigate(hitHref(hit)))}
                  >
                    <Icon name="code" size={18} />
                    <span className="at-pal-label at-pal-two">
                      <Marked text={hit.name} query={code.q} />
                      <em>
                        {hit.kind}, {at(hit.path, hit.line)}
                      </em>
                    </span>
                    <small className="at-pal-current">{hit.area}</small>
                  </Command.Item>
                ))}
              </Command.Group>
            )}
            <Command.Group heading="Do">
              <Item icon="search" label="Search your memories" keys={['/']} onSelect={run(searchField)} keywords={['find']} />
              <Item icon="plus" label="Store a memory" onSelect={run(onStore)} keywords={['new', 'add', 'write']} />
            </Command.Group>
            <Command.Group heading="Go to">
              {DESTINATIONS.map((d) => (
                <Item
                  key={d.to}
                  icon={d.icon}
                  label={d.label}
                  keys={d.key ? ['G', d.key.toUpperCase()] : undefined}
                  keywords={d.keywords}
                  onSelect={run(() => navigate(d.to))}
                />
              ))}
            </Command.Group>
            {choices.length > 2 && (
              <Command.Group heading="Project">
                {choices.map((c) => (
                  <Item
                    key={c.value ?? String(c.value)}
                    icon="layers"
                    label={c.value === undefined ? 'Show all projects' : `Show ${c.label}`}
                    keywords={['project', 'scope', c.detail ?? '']}
                    current={c.value === filter}
                    onSelect={run(() => setFilter(c.value))}
                  />
                ))}
              </Command.Group>
            )}
            <Command.Group heading="Colours">
              {MODES.map((m) => (
                <Item
                  key={m.mode}
                  icon={m.icon}
                  label={m.label}
                  keywords={['theme', 'colour', 'color', 'appearance']}
                  current={m.mode === mode}
                  onSelect={run(() => {
                    setMode(m.mode);
                    showToast(m.done);
                  })}
                />
              ))}
            </Command.Group>
          </Command.List>
        </Command>
      </div>
    </div>
  );
}

/** A code result's cmdk value: unique, and never a command's name. */
function codeValue(hit: CodeHit): string {
  return `code ${hit.path}:${hit.line} ${hit.name}`;
}

interface CodeMatches {
  q: string;
  hits: CodeHit[];
  suggestions: CodeHit[];
}

/** Symbols and files named like the typed text, in the project Code shows; null when there is nothing to say. */
function useCodeMatches(open: boolean, query: string): CodeMatches | null {
  const project = useCodeProject();
  const loadProjects = useCodeStore((s) => s.loadProjects);
  const [matches, setMatches] = useState<CodeMatches | null>(null);
  useEffect(() => {
    if (open) void loadProjects();
  }, [open, loadProjects]);
  const ns = project?.ns ?? null;
  useEffect(() => {
    const q = query.trim();
    setMatches(null);
    if (!open || !ns || q.length < 2) return;
    let live = true;
    const timer = setTimeout(() => {
      api
        .codeSearch(ns, q)
        .then((res) => {
          if (live && (res.hits.length || res.suggestions.length)) setMatches({ q, ...res });
        })
        // The palette's own commands still answer; a failed code search just adds nothing.
        .catch(() => undefined);
    }, CODE_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [open, ns, query]);
  return matches;
}

interface ItemProps {
  icon: IconName;
  label: string;
  onSelect: () => void;
  keys?: string[];
  keywords?: string[];
  current?: boolean;
}

function Item({ icon, label, onSelect, keys, keywords, current }: ItemProps) {
  return (
    <Command.Item value={label} keywords={keywords} onSelect={onSelect}>
      <Icon name={icon} size={18} />
      <span className="at-pal-label">{label}</span>
      {current && <small className="at-pal-current">Current</small>}
      {keys && (
        <span className="at-keys" aria-hidden="true">
          {keys.map((k) => (
            <kbd key={k}>{k}</kbd>
          ))}
        </span>
      )}
    </Command.Item>
  );
}
