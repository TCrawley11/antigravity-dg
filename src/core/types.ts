export type Direction = 'RIGHT' | 'DOWN';
export type DiagramRole = 'architecture' | 'tests';

export interface Group {
  id: string;
  label: string;
  parent?: string;
}

export interface Node {
  id: string;
  label: string;
  group?: string;
  kind?: string;
  note?: string;
  src?: string;
  tests?: string[];
}

export interface Edge {
  id: string;
  from: string;
  to: string;
  label?: string;
  kind?: string;
}

export interface Choice {
  label: string;
  detail?: string;
  why?: string;
  cost?: string;
  recommended?: boolean;
  ops?: string;
}

export interface Decision {
  question: string;
  anchors?: string[];
  multi?: boolean;
  options: Choice[];
}

export interface Doc {
  id: string;
  title: string;
  version: number;
  direction: Direction;
  role?: DiagramRole;
  for?: string;
  groups: Group[];
  nodes: Node[];
  edges: Edge[];
  decisions?: Decision[];
}

export type Op =
  | { op: 'rename'; id: string; label: string }
  | { op: 'add'; id: string; label: string; group?: string | null }
  | { op: 'group'; id: string; label: string; parent?: string | null }
  | { op: 'del'; id: string }
  | { op: 'link'; from: string; to: string; label?: string | null }
  | { op: 'unlink'; edge: string }
  | { op: 'move'; id: string; to: string | null }
  | { op: 'note'; id: string; text: string }
  | { op: 'kind'; id: string; kind: string | null };

export type ChangeKind = 'added' | 'modified' | 'removed';

export interface Change {
  kind: ChangeKind;
  id: string;
}

export interface VersionDiff {
  fromVersion: number;
  toVersion: number;
  changes: Change[];
}

export interface ApplyResult {
  doc: Doc;
  changes: Change[];
  diff: VersionDiff;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface EdgeLayout {
  points: [number, number][];
  label: Rect | null;
}

export interface Layout {
  width: number;
  height: number;
  groups: Record<string, Rect>;
  nodes: Record<string, Rect>;
  edges: Record<string, EdgeLayout>;
}

export interface KindStyle {
  name: string;
  label?: string;
  meaning: string;
  color: string;
  shape: string;
  border: string;
  fade: number;
  icon?: string;
  tag?: string;
  needs_tests?: boolean;
  match?: string[];
}

export interface EdgeStyle {
  name: string;
  label?: string;
  meaning: string;
  color?: string;
  border: string;
  arrow: string;
  covers?: boolean;
}

export interface StylesConfig {
  path: string;
  kinds: KindStyle[];
  edges: EdgeStyle[];
}

export interface ResolvedStyles {
  kinds: Omit<KindStyle, 'match'>[];
  edges: EdgeStyle[];
  resolved: {
    auto: Record<string, string>;
    nodes: Record<string, string>;
    edges: Record<string, string>;
  };
  warnings: string[];
}

export interface CoverageInfo {
  pairedTestDiagramId?: string;
  coveredNodes: Record<string, string[]>;
  uncoveredNodeIds: string[];
}

export interface DecideAnswer {
  decision: number; // 1-based index into doc.decisions
  picks: number[];  // 0-based indices into decision.options
  other?: string;
}

export interface DraftState {
  id: string;
  version: number;
  pendingOps: Op[];
  decisionPicks?: Array<{ picks: number[]; other: string | null; skip: boolean }>;
  decisionNote?: string;
  recall?: {
    targets: string[];
    answers: Record<string, { given: string; grade: string }>;
    revealed: string[];
  };
}

export type DgErrorKind = 'bad_input' | 'stale' | 'missing' | 'render_failed';

export const EXIT_CODE: Record<DgErrorKind, number> = {
  bad_input: 1,
  stale: 2,
  missing: 3,
  render_failed: 4,
};

export class DgError extends Error {
  readonly kind: DgErrorKind;
  readonly exitCode: number;

  constructor(kind: DgErrorKind, message: string) {
    super(message);
    this.name = 'DgError';
    this.kind = kind;
    this.exitCode = EXIT_CODE[kind];
  }
}
