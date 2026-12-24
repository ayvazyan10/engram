import type { CodeMemoryRef } from '../../lib/api.js';
import { formatShortDate, textDate } from '../../lib/dates.js';
import { toPlainText } from '../../lib/plainText.js';
import { useNeuralStore } from '../../store/neuralStore.js';
import { TYPE_NAME, TypeMark } from '../memory/MemoryRow.js';
import { citeLabel } from './parts.js';

export type LinkRank = 'symbol' | 'other' | 'explicit' | 'inferred';

/**
 * How well a memory is tied to the code on screen: it names the chosen
 * symbol, it names another symbol of the file, it was linked to the whole
 * file, or the file was read out of its text.
 */
export function rankOf(memory: CodeMemoryRef, symbol: string | null): LinkRank {
  if (memory.file) return memory.inferred ? 'inferred' : 'explicit';
  return symbol !== null && memory.symbols?.includes(symbol) ? 'symbol' : 'other';
}

export const RANK_LABEL: Record<LinkRank, string> = {
  symbol: 'names this symbol',
  other: 'names another symbol here',
  explicit: 'whole file, explicit link',
  inferred: 'whole file, inferred from text',
};

export interface MemoryGroups {
  /** Linked to the chosen symbol. */
  on: CodeMemoryRef[];
  /** Linked to other symbols of the file. */
  elsewhere: CodeMemoryRef[];
  /** Linked to the whole file only. */
  whole: CodeMemoryRef[];
}

/** The file's memories (and any the symbol answer adds) split by what they are linked to, each in the server's order. */
export function groupMemories(
  fileMemories: CodeMemoryRef[],
  symbolMemories: CodeMemoryRef[],
  symbol: string | null,
  /** Settles a name that occurs more than once: is the memory on the selected occurrence? */
  onSelected: (memory: CodeMemoryRef) => boolean = () => true
): MemoryGroups {
  const seen = new Set<string>();
  const all = [...fileMemories, ...symbolMemories].filter((m) => !seen.has(m.id) && Boolean(seen.add(m.id)));
  const on = all.filter((m) => rankOf(m, symbol) === 'symbol' && onSelected(m));
  return {
    on,
    elsewhere: all.filter((m) => !m.file && !on.includes(m)),
    whole: all.filter((m) => m.file),
  };
}

function asType(type: string): keyof typeof TYPE_NAME {
  return type === 'episodic' || type === 'procedural' ? type : 'semantic';
}

interface RowProps {
  memory: CodeMemoryRef;
  cited: boolean;
  onCite?: (memory: CodeMemoryRef) => void;
  /** Given, the symbols it names become buttons that select the symbol. */
  onSymbol?: (memory: CodeMemoryRef, name: string) => void;
}

/** One memory as Map lists them, with how it is linked and, when it cites lines, a jump to them. */
export function MemoryLink({ memory, cited, onCite, onSymbol }: RowProps) {
  const selectNeuron = useNeuralStore((s) => s.selectNeuron);
  const type = asType(memory.type);
  const lines = memory.lines ?? [];
  return (
    <li className="cd-memrow" data-cited={cited || undefined}>
      <TypeMark type={type} />
      <div>
        <button type="button" className="cd-memtext" onClick={() => selectNeuron(memory.id)}>
          {toPlainText(memory.content)}
        </button>
        <p className="cd-memmeta">
          <b>{TYPE_NAME[type]}</b>
          {memory.file && <span className="cd-whole">whole file{memory.inferred ? ', inferred' : ''}</span>}
          {(memory.symbols ?? []).map((name) =>
            onSymbol ? (
              <button key={name} type="button" className="cd-memsym" onClick={() => onSymbol(memory, name)}>
                on {name}
              </button>
            ) : (
              <span key={name} className="cd-memsym">
                on {name}
              </span>
            )
          )}
          <span>{formatShortDate(textDate(memory))}</span>
          {lines.length > 0 ? (
            onCite ? (
              <button type="button" className="cd-cite" aria-pressed={cited} onClick={() => onCite(memory)}>
                {citeLabel(lines)}
              </button>
            ) : (
              <span className="cd-cite">{citeLabel(lines)}</span>
            )
          ) : (
            <span>no lines cited</span>
          )}
        </p>
      </div>
    </li>
  );
}

interface ListProps {
  memories: CodeMemoryRef[];
  citedId?: string | null;
  onCite?: (memory: CodeMemoryRef) => void;
  onSymbol?: (memory: CodeMemoryRef, name: string) => void;
}

export function MemoryList({ memories, citedId = null, onCite, onSymbol }: ListProps) {
  return (
    <ul className="cd-mems">
      {memories.map((m) => (
        <MemoryLink key={m.id} memory={m} cited={m.id === citedId} onCite={onCite} onSymbol={onSymbol} />
      ))}
    </ul>
  );
}

/** The ranking key: how many of the memories on screen hold each kind of link, best first. */
export function RankKey({ groups }: { groups: MemoryGroups }) {
  const counts: Record<LinkRank, number> = {
    symbol: groups.on.length,
    other: groups.elsewhere.length,
    explicit: groups.whole.filter((m) => !m.inferred).length,
    inferred: groups.whole.filter((m) => m.inferred).length,
  };
  const ranks: LinkRank[] = ['symbol', 'other', 'explicit', 'inferred'];
  return (
    <dl className="cd-rank">
      {ranks.map((r) => (
        <div key={r} data-rank={r}>
          <i aria-hidden="true" />
          <dt>{RANK_LABEL[r]}</dt>
          <dd>{counts[r]}</dd>
        </div>
      ))}
    </dl>
  );
}
