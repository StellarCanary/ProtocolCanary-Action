import type { CellClassification, CellFacts, ClassifiedCell, ExpectationEntry } from "./classify-compat.mjs";

export type StepOutcome = "success" | "failure" | "cancelled" | "skipped" | "unknown";
export type CheckOutcome = "completed" | "failure" | "timeout" | "cancelled" | "skipped" | "unknown";
export type CheckStatus = "pass" | "warning" | "fail" | "error";

export interface CellFactsEnvironment {
  CELL_ID?: string | undefined;
  ENGINE_REF?: string | undefined;
  PACK_REF?: string | undefined;
  PROTOCOL?: string | undefined;
  WRAPPER_OUTCOME?: string | undefined;
  ENGINE_COMMIT?: string | undefined;
  FIXTURES_COMMIT?: string | undefined;
  ACTION_COMMIT?: string | undefined;
  RUN_URL?: string | undefined;
  ENGINE_CHECKOUT_OUTCOME?: string | undefined;
  FIXTURES_CHECKOUT_OUTCOME?: string | undefined;
  BUILD_OUTCOME?: string | undefined;
  CHECK_OUTCOME?: string | undefined;
  EXECUTION_MODE?: string | undefined;
  [key: string]: string | undefined;
}

export interface GeneratedCellFacts {
  schemaVersion: 1;
  cellId: string;
  engineRef: string;
  packRef: string;
  protocol?: number;
  engineCommit: string | null;
  fixturesCommit: string | null;
  actionCommit: string;
  runUrl: string;
  executionMode: string;
  engineCheckoutOutcome: StepOutcome;
  fixturesCheckoutOutcome: StepOutcome;
  buildOutcome: StepOutcome;
  checkOutcome: CheckOutcome;
  checkExitCode: number | null;
  actionStatus: CheckStatus | null;
  cliFailureKind: "fixture-parse" | null;
  passed: number | null;
  failures: number | null;
  warnings: number | null;
  errors: number | null;
  total: number | null;
  replayedCount: number | null;
  firstDiagnostic: string;
  ranNoChecks: boolean;
  evidenceError: string | null;
  evidenceFiles: string[];
  wrapper?: {
    outcome?: StepOutcome;
    exitCode?: number | null;
    evidenceError?: string | null;
    cliFailureKind?: "fixture-parse" | null;
    reportStatus?: CheckStatus | null;
    statusOutput?: string;
    passed?: number | null;
    failures?: number | null;
    warnings?: number | null;
    errors?: number | null;
    total?: number | null;
    targetProtocol?: number | null;
    firstDiagnostic?: string;
    ranNoChecks?: boolean;
    summaryWritten?: boolean;
    [key: string]: unknown;
  } | null;
}

export interface MatrixWorkflowIssue {
  type: string;
  reason: string;
  actionCommit: string;
  runUrl: string;
  classification: "infrastructure";
}

export interface MatrixCollectionReport {
  schemaVersion: 1;
  actionCommit: string;
  runUrl: string;
  executionMode: string;
  expectedCellCount: number;
  cells: Array<ClassifiedCell & {
    wrapperClassification?: CellClassification | null;
    wrapperReason?: string | null;
    wrapperEvidence?: string | null;
    facts: CellFacts | null;
  }>;
  issues: MatrixWorkflowIssue[];
  hasFailures: boolean;
  table: string;
}

export function createCellFacts(options: {
  env?: CellFactsEnvironment | undefined;
  evidenceDir: string;
}): GeneratedCellFacts;

export function writeCellFacts(options: {
  env?: CellFactsEnvironment | undefined;
  evidenceDir: string;
}): GeneratedCellFacts;

export function collectResults(options: {
  matrixJson: string | { include: Array<{ engine_ref: string; pack_ref: string; cell_id: string }> };
  prepareResult: string;
  matrixResult: string;
  artifactRoot?: string | undefined;
  expectations?: readonly ExpectationEntry[] | unknown;
  actionCommit?: string | undefined;
  runUrl?: string | undefined;
  executionMode?: string | undefined;
}): MatrixCollectionReport;

export const CLI_USAGE: string;

export function parseCliArgs(argv?: string[]): { help: true; mode: null } | { help: false; mode: "cell" | "collect" };

export function writeCollectionOutputs(report: MatrixCollectionReport, outputPath: string | undefined): void;
