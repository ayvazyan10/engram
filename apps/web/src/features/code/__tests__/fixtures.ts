import type { CodeArea, CodeAreaDetail, CodeFileDetail, CodeOverview, CodeProject, CodeSymbolDetail } from '../../../lib/api.js';

export const PROJECT: CodeProject = { ns: '/r/app', name: 'app', files: 30, symbols: 340, memories: 5, indexedAt: '2026-12-15T08:40:00.000Z' };

export function area(id: string, cells: CodeArea['cells'], extra: Partial<CodeArea> = {}): CodeArea {
  const files = Object.values(cells).reduce((n, c) => n + (c?.files ?? 0), 0);
  return { id, name: id, renamed: false, merged: [], files, symbols: files * 10, memories: 0, cells, ...extra };
}

export const OVERVIEW: CodeOverview = {
  project: { ns: '/r/app', name: 'app', files: 30, modules: 6, symbols: 340, imports: 60, calls: 120, memories: 5, refs: 9 },
  layers: ['page', 'api', 'logic', 'ui', 'other'],
  areas: [
    area('orders', { logic: { files: 12, memories: 0 }, ui: { files: 8, memories: 0 } }, { memories: 1 }),
    area('checkout', { ui: { files: 6, memories: 0 } }, { memories: 2 }),
    area('billing', { logic: { files: 4, memories: 0 } }, { memories: 3 }),
  ],
  links: [
    { from: 'orders', to: 'billing', imports: 15, calls: 3 },
    { from: 'billing', to: 'orders', imports: 12, calls: 0 },
    { from: 'checkout', to: 'billing', imports: 0, calls: 40 },
  ],
  cycles: [['billing', 'orders']],
  suggestions: [{ a: 'checkout', b: 'billing', imports: 0, calls: 40, reason: 'checkout calls into billing 40 times.' }],
};

export const MERGED: CodeOverview = {
  ...OVERVIEW,
  areas: [OVERVIEW.areas[0]!, area('checkout', { ui: { files: 6, memories: 0 }, logic: { files: 4, memories: 0 } }, { merged: ['billing'], memories: 5 })],
  suggestions: [],
};

export const AREA: CodeAreaDetail = {
  area: OVERVIEW.areas[2]!,
  folders: [
    {
      path: 'lib/billing',
      files: [
        { path: 'lib/billing/http.ts', name: 'http.ts', layer: 'logic', symbols: 30, memories: 1, importers: 2 },
        { path: 'lib/billing/conversations.ts', name: 'conversations.ts', layer: 'logic', symbols: 154, memories: 3, importers: 17 },
      ],
    },
    { path: 'lib/billing/engines', files: [{ path: 'lib/billing/engines/codex.ts', name: 'codex.ts', layer: 'logic', symbols: 9, memories: 0, importers: 0 }] },
  ],
};

export const PATH = 'lib/billing/conversations.ts';

export const FILE: CodeFileDetail = {
  file: { path: PATH, lang: 'typescript', area: 'billing', layer: 'logic', symbols: 154, importers: 17, stale: false },
  outline: [
    { name: 'HttpError', symbolKind: 'class', startLine: 71, endLine: 74, children: [{ name: 'status', symbolKind: 'variable', startLine: 72, endLine: 72 }] },
    {
      name: 'Conversations',
      symbolKind: 'class',
      startLine: 121,
      endLine: 1591,
      children: [{ name: 'learn', symbolKind: 'method', startLine: 210, endLine: 230 }],
    },
  ],
  memories: [
    { id: 'e9d36c4f-1', type: 'episodic', content: 'Refunds, stage 5: learn and forget run without a second confirmation', createdAt: '2026-12-14T02:40:48.322Z', inferred: true, symbols: ['learn'], lines: [{ path: PATH, line: 217 }, { path: PATH, line: 254, now: null }] },
    { id: 'a9438d07-1', type: 'semantic', content: 'Invoice numbers, update 2026-12-08 evening', createdAt: '2026-12-08T17:12:43.814Z', inferred: true, file: true },
  ],
};

export const SYMBOL: CodeSymbolDetail = {
  symbol: { name: 'HttpError', path: PATH, symbolKind: 'class', startLine: 71, endLine: 74 },
  callers: [
    { name: 'learn', path: PATH, symbolKind: 'method', startLine: 210, confidence: 0.9, depth: 1 },
    { name: 'serve', path: 'lib/billing/http.ts', symbolKind: 'function', startLine: 215, confidence: 0.5, depth: 1 },
  ],
  unassigned: 0,
  impact: [
    { name: 'learn', path: PATH, kind: 'method', depth: 1, confidence: 0.9, via: 'calls' },
    { name: 'http.ts', path: 'lib/billing/http.ts', kind: 'file', depth: 2, confidence: 0.8, via: 'imports conversations.ts' },
  ],
  memories: FILE.memories,
};
