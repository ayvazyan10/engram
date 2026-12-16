export type CodeNodeKind = 'project' | 'module' | 'file' | 'symbol';
export type CodeEdgeKind = 'contains' | 'imports' | 'calls' | 'requests';
export type CodeMapOp = 'where' | 'who_calls' | 'impact' | 'outline' | 'hint';

export interface CodeNodeRef {
  id: string;
  kind: CodeNodeKind;
  name: string;
  path: string;
  description?: string;
  symbolKind?: string;
  startLine?: number;
  endLine?: number;
  lang?: string;
  stale: boolean;
}

export interface IndexReport {
  filesSeen: number;
  filesParsed: number;
  filesRemoved: number;
  nodes: number;
  edges: number;
  ms: number;
}
