import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { Marked, areaHref, baseName, citeLabel, dirName, fileHref, kindMark, lineSpan, nameParts, plural, shade } from '../parts.js';
import { abbreviate, buildMatrix } from '../ImportMatrix.js';
import { flatten, symbolAt } from '../FileView.js';
import { folderLayer } from '../AreaView.js';
import { MemoryLink, groupMemories, rankOf } from '../Memories.js';
import { searchNote } from '../Overview.js';
import type { CodeMemoryRef } from '../../../lib/api.js';
import { AREA, FILE, OVERVIEW } from './fixtures.js';

describe('code parts', () => {
  it('shades a count on the Atlas ramp, blank at zero', () => {
    expect([0, 1, 9, 10, 29, 30, 79, 80, 199, 200, 5000].map(shade)).toEqual([0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5]);
  });

  it('splits identifiers and queries into their words', () => {
    expect(nameParts('createDevAgentServer')).toEqual(['create', 'dev', 'agent', 'server']);
    expect(nameParts('DEV_AGENT_PORT')).toEqual(['dev', 'agent', 'port']);
    expect(nameParts('a b')).toEqual([]);
  });

  it('marks the parts a name shares with the query', () => {
    const { container } = render(<Marked text="createServerManager" query="createDevAgentServer" />);
    expect([...container.querySelectorAll('mark')].map((m) => m.textContent)).toEqual(['create', 'Server']);
    const plain = render(<Marked text="serve" query="x" />);
    expect(plain.container.querySelector('mark')).toBeNull();
  });

  it('links an area, a file and a symbol', () => {
    expect(areaHref('dev-chat')).toBe('#/code?area=dev-chat');
    expect(fileHref('lib/a.ts')).toBe('#/code?file=lib%2Fa.ts');
    expect(fileHref('lib/a.ts', 'serve')).toBe('#/code?file=lib%2Fa.ts&sym=serve');
  });

  it('names paths, spans, counts and kinds', () => {
    expect(baseName('lib/dev-agent/http.ts')).toBe('http.ts');
    expect(dirName('lib/dev-agent/http.ts')).toBe('lib/dev-agent');
    expect(dirName('README.md')).toBe('');
    expect(lineSpan(26, 26)).toBe('line 26');
    expect(lineSpan(217, 254)).toBe('lines 217–254');
    expect(plural(1, 'file')).toBe('1 file');
    expect(plural(1200, 'memory', 'memories')).toBe('1,200 memories');
    expect(kindMark('method')).toBe('m');
  });

  it('says what a memory cites and what became of the lines', () => {
    expect(citeLabel([{ path: 'a', line: 217 }, { path: 'a', line: 254 }])).toBe('cites 217–254');
    expect(citeLabel([{ path: 'a', line: 26, now: 30 }, { path: 'a', line: 40, now: null }])).toBe('cites 26–40, 1 moved, 1 gone');
  });
});

describe('import matrix', () => {
  it('abbreviates names for a narrow column', () => {
    expect(abbreviate('content-engine')).toBe('ce');
    expect(abbreviate('facebook')).toBe('fac');
  });

  it('keeps pairs at the floor or above, names the hub, importers first', () => {
    const m = buildMatrix(OVERVIEW);
    expect(m.ids).toEqual(['facebook', 'dev-agent']);
    expect(m.hub).toBe('dev-agent');
    expect(m.inbound[0]).toEqual({ id: 'dev-agent', n: 15 });
    expect(m.imports.get('dev-agent>facebook')).toBe(12);
  });
});

describe('file helpers', () => {
  it('flattens the outline and finds the innermost symbol for a line', () => {
    const rows = flatten(FILE.outline);
    expect(rows.map((r) => [r.node.name, r.depth])).toEqual([
      ['HttpError', 0],
      ['status', 1],
      ['Conversations', 0],
      ['learn', 1],
    ]);
    expect(symbolAt(rows, 217)?.name).toBe('learn');
    expect(symbolAt(rows, 900)?.name).toBe('Conversations');
    expect(symbolAt(rows, 5)).toBeNull();
  });

  it('colours a folder by the layer most of its files are in', () => {
    expect(folderLayer(AREA.folders[0]!.files)).toBe('logic');
    expect(folderLayer([])).toBe('other');
  });

  it('ranks a memory by how it is linked to the symbol on screen', () => {
    const [onLearn, whole] = FILE.memories as [CodeMemoryRef, CodeMemoryRef];
    expect(rankOf(onLearn, 'learn')).toBe('symbol');
    expect(rankOf(onLearn, 'HttpError')).toBe('other');
    expect(rankOf(onLearn, null)).toBe('other');
    expect(rankOf(whole, 'learn')).toBe('inferred');
    expect(rankOf({ ...whole, inferred: false }, 'learn')).toBe('explicit');
  });

  it('groups memories into the chosen symbol, elsewhere in the file and the whole file, once each', () => {
    const [onLearn, whole] = FILE.memories as [CodeMemoryRef, CodeMemoryRef];
    const extra: CodeMemoryRef = { id: 'x', type: 'semantic', content: 'HttpError carries a status', createdAt: '2026-12-10T00:00:00.000Z', inferred: false, symbols: ['HttpError'] };
    const g = groupMemories(FILE.memories, [onLearn, extra], 'HttpError');
    expect(g.on.map((m) => m.id)).toEqual(['x']);
    expect(g.elsewhere.map((m) => m.id)).toEqual([onLearn.id]);
    expect(g.whole.map((m) => m.id)).toEqual([whole.id]);
    expect(groupMemories(FILE.memories, [], 'learn').on.map((m) => m.id)).toEqual([onLearn.id]);
  });

  it('dates a memory by its text, not by the day it was stored', () => {
    const memory: CodeMemoryRef = { id: 'x', type: 'semantic', content: 'Pure', createdAt: '2026-12-10T10:00:00.000Z', inferred: false };
    expect(render(<MemoryLink memory={memory} cited={false} />).container).toHaveTextContent('Dec 10');
    const corrected = { ...memory, contentUpdatedAt: '2026-12-20T10:00:00.000Z' };
    expect(render(<MemoryLink memory={corrected} cited={false} />).container).toHaveTextContent('Dec 20');
  });

  it('says what the search found', () => {
    expect(searchNote(null, null)).toMatch(/^Each area is one folder name/);
    const hit = { name: 'serve', kind: 'symbol', path: 'lib/a.ts', line: 3, area: 'a' };
    expect(searchNote({ q: 'serve', hits: [hit], suggestions: [] }, new Map([['a', 1]]))).toBe('1 match in 1 area. Areas without one step back.');
    expect(searchNote({ q: 'nope', hits: [], suggestions: [hit] }, new Map())).toBe('Nothing is named nope. The near names share its parts.');
    expect(searchNote({ q: 'nope', hits: [], suggestions: [] }, new Map())).toBe('Nothing is named nope.');
  });
});
