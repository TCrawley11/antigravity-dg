import type {
  Change,
  CoverageInfo,
  DecideAnswer,
  DgErrorKind,
  DiagramRole,
  Direction,
  Doc,
  DraftState,
  Layout,
  Op,
  ResolvedStyles,
  VersionDiff,
} from '../core/types.ts';
import type { DiagramSummary } from '../core/store.ts';

export const MAX_TOOL_PAYLOAD_BYTES = 950 * 1024; // stay safely under Antigravity's 1 MiB trajectory cap

export interface DiagramPayload {
  id: string;
  version: number;
  workspaceRoot: string;
  tooLarge?: true;
  doc?: Doc;
  layout?: Layout;
  styles?: ResolvedStyles;
  coverage?: CoverageInfo;
  diff?: VersionDiff;
  draft?: DraftState | null;
  diagrams?: DiagramSummary[];
}

export interface ListPayload {
  workspaceRoot: string;
  diagrams: DiagramSummary[];
}

export interface PreviewPayload {
  doc: Doc;
  changes: Change[];
  wireMessage: string;
  tags?: string[][];
}

export interface ApplyAppPayload extends DiagramPayload {
  wireMessage: string;
}

export interface ToolResponse<T = Record<string, unknown>> {
  text: string;
  structured?: T;
  isError?: boolean;
  errorKind?: DgErrorKind;
}

export interface HandlerContext {
  getDefaultWorkspace: () => Promise<string>;
  stylesPath?: string;
}

export interface DgToolHandlers {
  dgNew(args: {
    id: string;
    title: string;
    direction?: Direction;
    role?: DiagramRole;
    for?: string;
    workspace?: string;
  }): Promise<ToolResponse>;
  dgImport(args: { id: string; doc: unknown; expect?: number; workspace?: string }): Promise<ToolResponse<DiagramPayload>>;
  dgApply(args: { id: string; expect: number; ops: string; workspace?: string }): Promise<ToolResponse<DiagramPayload>>;
  dgDecisions(args: { id: string; expect: number; decisions: unknown; workspace?: string }): Promise<ToolResponse<DiagramPayload>>;
  dgShow(args: { id: string; items?: string[]; workspace?: string }): Promise<ToolResponse>;
  dgCheck(args: { id: string; workspace?: string }): Promise<ToolResponse>;
  dgKinds(): Promise<ToolResponse>;
  dgMsg(args: { message: string; workspace?: string }): Promise<ToolResponse<DiagramPayload>>;
  dgRender(args: { id: string; workspace?: string }): Promise<ToolResponse<DiagramPayload>>;
  dgStudio(args: { id?: string; workspace?: string }): Promise<ToolResponse<DiagramPayload>>;

  dgAppList(args: { workspace?: string }): Promise<ToolResponse<ListPayload>>;
  dgAppLoad(args: { id: string; fromVersion?: number; workspace?: string }): Promise<ToolResponse<DiagramPayload>>;
  dgAppPreview(args: {
    id: string;
    version: number;
    ops?: Op[];
    answers?: DecideAnswer[];
    note?: string;
    workspace?: string;
  }): Promise<ToolResponse<PreviewPayload>>;
  dgAppApply(args: { id: string; expect: number; ops: Op[]; workspace?: string }): Promise<ToolResponse<ApplyAppPayload>>;
  dgAppDecide(args: {
    id: string;
    expect: number;
    answers: DecideAnswer[];
    note?: string;
    workspace?: string;
  }): Promise<ToolResponse<ApplyAppPayload>>;
  dgAppDraftSave(args: { draft: DraftState; workspace?: string }): Promise<ToolResponse<{ saved: true }>>;
  dgAppDraftClear(args: { id: string; version: number; workspace?: string }): Promise<ToolResponse<{ cleared: true }>>;
}
