// @ts-check
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  classifyCell,
  formatResultsTable,
  shouldFailJob,
} from "./classify-compat.mjs";

/** @typedef {import("./classify-compat.mjs").CellFacts} CellFacts */
/** @typedef {import("./classify-compat.mjs").ClassifiedCell} ClassifiedCell */
/** @typedef {import("./classify-compat.mjs").ExpectationEntry} ExpectationEntry */
/** @typedef {"success"|"failure"|"cancelled"|"skipped"|"unknown"} StepOutcome */
/** @typedef {"completed"|"failure"|"timeout"|"cancelled"|"skipped"|"unknown"} CheckOutcome */
/** @typedef {"pass"|"warning"|"fail"|"error"} CheckStatus */
/** @typedef {Record<string, string | undefined>} CellFactsEnvironment */
/**
 * @typedef {Object} GeneratedCellFacts
 * @property {1} schemaVersion
 * @property {string} cellId
 * @property {string} engineRef
 * @property {string} packRef
 * @property {number} [protocol]
 * @property {string|null} engineCommit
 * @property {string|null} fixturesCommit
 * @property {string} actionCommit
 * @property {string} runUrl
 * @property {string} executionMode
 * @property {StepOutcome} engineCheckoutOutcome
 * @property {StepOutcome} fixturesCheckoutOutcome
 * @property {StepOutcome} buildOutcome
 * @property {CheckOutcome} checkOutcome
 * @property {number|null} checkExitCode
 * @property {CheckStatus|null} actionStatus
 * @property {"fixture-parse"|null} cliFailureKind
 * @property {number|null} passed
 * @property {number|null} failures
 * @property {number|null} warnings
 * @property {number|null} errors
 * @property {number|null} total
 * @property {number|null} replayedCount
 * @property {string} firstDiagnostic
 * @property {boolean} ranNoChecks
 * @property {string|null} evidenceError
 * @property {string[]} evidenceFiles
 * @property {unknown} [wrapper]
 */
/**
 * @typedef {Object} MatrixEntry
 * @property {string} engine_ref
 * @property {string} pack_ref
 * @property {string} cell_id
 * @property {number} [protocol]
 */
/**
 * @typedef {Object} MatrixWorkflowIssue
 * @property {string} type
 * @property {string} reason
 * @property {string} actionCommit
 * @property {string} runUrl
 * @property {"infrastructure"} classification
 */
/**
 * @typedef {Object} MatrixCollectionReport
 * @property {1} schemaVersion
 * @property {string} actionCommit
 * @property {string} runUrl
 * @property {string} executionMode
 * @property {number} expectedCellCount
 * @property {Array<ClassifiedCell & { facts: CellFacts | null }>} cells
 * @property {MatrixWorkflowIssue[]} issues
 * @property {boolean} hasFailures
 * @property {string} table
 */
/**
 * @typedef {Object} ParsedCliReportResult
 * @property {string} testId
 * @property {number} protocol
 * @property {"xdr"|"rpc"|"soroban"} surface
 * @property {CheckStatus} status
 * @property {string} summary
 * @property {string} [details]
 * @property {number} durationMs
 * @property {unknown} [source]
 */
/**
 * @typedef {Object} ParsedCliReport
 * @property {1} schemaVersion
 * @property {string} toolVersion
 * @property {number} targetProtocol
 * @property {{ name: string, type: string }} project
 * @property {CheckStatus} status
 * @property {{ total: number, passed: number, failed: number, warnings: number, errors: number, skipped?: number }} counts
 * @property {ParsedCliReportResult[]} results
 */

const CHECK_STATUSES = new Set(["pass", "warning", "fail", "error"]);
const CHECK_OUTCOMES = new Set(["completed", "failure", "timeout", "cancelled", "skipped", "unknown"]);
const STEP_OUTCOMES = new Set(["success", "failure", "cancelled", "skipped"]);
const COUNT_FIELDS = ["total", "passed", "failed", "warnings", "errors"];
const PROJECT_TYPES = new Set(["soroban", "rpc-consumer", "stellar-sdk", "generic-stellar", "unknown"]);
const RESULT_SURFACES = new Set(["xdr", "rpc", "soroban"]);
const MAX_DIAGNOSTIC_LENGTH = 512;
const FIXTURE_PARSE_DIAGNOSTIC = /\b(?:invalid (?:soroban |xdr )?fixture(?: body)?|failed to parse fixture|unsupported arg kind)\b/i;
const CLI_NAME = "compat-matrix-results";
const EXPECTATIONS_PATH = "docs/compat-expectations.json";
const CLI_USAGE_HINT = "Usage: node scripts/compat-matrix-results.mjs <cell|collect> [-h|--help]";
export const CLI_USAGE = `Usage: node scripts/compat-matrix-results.mjs <cell|collect> [options]

Modes:
  cell      Collect per-cell execution facts into $EVIDENCE_DIR/cell-facts.json
  collect   Aggregate matrix cell facts into compat-matrix.json and $GITHUB_OUTPUT

Options:
  -h, --help  Show this help message and exit
`;

/**
 * #670: a results input file that is missing, unparseable or malformed must
 * fail with a formatted diagnostic that names the file, never with an
 * unhandled stack trace. The diagnostic is a GitHub Actions annotation
 * (`::error file=<path>::`) so the runner renders it on the pull request while
 * the `file=` token keeps the message machine-readable outside the runner.
 */
class ResultsInputError extends Error {
  /**
   * @param {string} filePath
   * @param {string} code
   * @param {string} reason
   */
  constructor(filePath, code, reason) {
    super(reason);
    this.name = "ResultsInputError";
    /** @type {string} */
    this.filePath = filePath;
    /** @type {string} */
    this.code = code;
  }
}

class CliUsageError extends Error {
  /**
   * @param {string} reason
   */
  constructor(reason) {
    super(reason);
    this.name = "CliUsageError";
    /** @type {string} */
    this.code = "invalid-arguments";
  }
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @param {unknown} error
 * @returns {string | null}
 */
function errorCode(error) {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = error.code;
    if (typeof code === "string") return code;
  }
  return null;
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function formatCliError(error) {
  const filePath = error instanceof ResultsInputError ? error.filePath : null;
  const code = error instanceof ResultsInputError || error instanceof CliUsageError
    ? error.code
    : "unexpected-error";
  const location = filePath === null ? "" : ` file=${filePath}`;
  const where = filePath === null ? "" : ` ${filePath}:`;
  return `::error${location}::${CLI_NAME}: ${code}:${where} ${errorMessage(error)}`;
}

/**
 * Reads a JSON results input, reporting a missing or unparseable file by path.
 *
 * @param {string} filePath
 * @returns {unknown}
 */
function readResultsInput(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const code = errorCode(error) === "ENOENT" ? "results-input-missing" : "results-input-unreadable";
    throw new ResultsInputError(filePath, code, errorMessage(error));
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new ResultsInputError(filePath, "results-input-unparseable", `invalid JSON: ${errorMessage(error)}`);
  }
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

/**
 * @param {unknown} value
 * @returns {value is number}
 */
function validCount(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/**
 * @param {string} filePath
 * @returns {string}
 */
function readText(filePath) {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

/**
 * @param {string} filePath
 * @returns {number | null}
 */
function parseExitCode(filePath) {
  const value = readText(filePath).trim();
  if (!/^-?\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * @param {string} reportPath
 * @returns {{ report: ParsedCliReport, error?: undefined } | { error: string, report?: undefined }}
 */
function parseCliReport(reportPath) {
  const raw = readText(reportPath);
  if (!raw.trim()) return { error: "The CLI report is missing or empty." };

  /** @type {unknown} */
  let report;
  try {
    report = JSON.parse(raw);
  } catch (error) {
    return { error: `The CLI report is malformed JSON: ${error instanceof Error ? error.message : String(error)}` };
  }

  if (!isObject(report)) return { error: "The CLI report must be a JSON object." };
  if (report.schemaVersion !== 1) return { error: "The CLI report has an unsupported or missing schemaVersion." };
  if (!nonEmptyString(report.toolVersion)) return { error: "The CLI report has a missing or invalid toolVersion." };
  if (typeof report.targetProtocol !== "number" || !Number.isSafeInteger(report.targetProtocol) || report.targetProtocol < 1) {
    return { error: "The CLI report has a missing or invalid targetProtocol." };
  }
  if (
    !isObject(report.project) ||
    !nonEmptyString(report.project.name) ||
    typeof report.project.type !== "string" ||
    !PROJECT_TYPES.has(report.project.type)
  ) {
    return { error: "The CLI report has a missing or invalid project object." };
  }
  if (typeof report.status !== "string" || !CHECK_STATUSES.has(report.status)) {
    return { error: "The CLI report has a missing or invalid status." };
  }
  if (!isObject(report.counts)) return { error: "The CLI report has a missing or invalid counts object." };
  if (!Array.isArray(report.results)) return { error: "The CLI report has a missing or invalid results array." };

  for (const field of COUNT_FIELDS) {
    if (!validCount(report.counts[field])) {
      return { error: `The CLI report has an invalid counts.${field} value.` };
    }
  }
  if (report.counts.skipped !== undefined && !validCount(report.counts.skipped)) {
    return { error: "The CLI report has an invalid counts.skipped value." };
  }
  const counts = /** @type {ParsedCliReport["counts"]} */ (report.counts);
  if (counts.total !== report.results.length) {
    return { error: "The CLI report counts.total does not match the number of result entries." };
  }
  if (counts.passed + counts.failed + counts.warnings + counts.errors !== counts.total) {
    return { error: "The CLI report outcome counts do not add up to counts.total." };
  }
  if (report.results.some((result) => (
    !isObject(result) ||
    !nonEmptyString(result.testId) ||
    typeof result.protocol !== "number" ||
    !Number.isSafeInteger(result.protocol) ||
    result.protocol < 1 ||
    typeof result.surface !== "string" ||
    !RESULT_SURFACES.has(result.surface) ||
    typeof result.status !== "string" ||
    !CHECK_STATUSES.has(result.status) ||
    !nonEmptyString(result.summary) ||
    typeof result.durationMs !== "number" ||
    !Number.isSafeInteger(result.durationMs) ||
    result.durationMs < 0
  ))) {
    return { error: "The CLI report contains a malformed result entry or an unknown result value." };
  }

  const parsedResults = /** @type {ParsedCliReportResult[]} */ (report.results);
  const countsByStatus = { pass: 0, warning: 0, fail: 0, error: 0 };
  for (const result of parsedResults) countsByStatus[result.status] += 1;
  if (
    countsByStatus.pass !== counts.passed ||
    countsByStatus.warning !== counts.warnings ||
    countsByStatus.fail !== counts.failed ||
    countsByStatus.error !== counts.errors
  ) {
    return { error: "The CLI report outcome counts do not match the result entries." };
  }
  const statusFromCounts = counts.errors > 0
    ? "error"
    : counts.failed > 0
      ? "fail"
      : counts.warnings > 0
        ? "warning"
        : "pass";
  if (report.status !== statusFromCounts) {
    return { error: "The CLI report status does not match its outcome counts." };
  }

  return { report: /** @type {ParsedCliReport} */ (/** @type {unknown} */ (report)) };
}

/**
 * @param {ParsedCliReport | undefined} report
 * @param {string} stderr
 * @returns {string}
 */
function firstDiagnostic(report, stderr) {
  if (report) {
    for (const result of report.results) {
      if (["fail", "error", "warning"].includes(result.status)) {
        const detail = typeof result.details === "string" ? result.details : "";
        const summary = typeof result.summary === "string" ? result.summary : "";
        const message = detail || summary;
        if (message.trim()) return (message.trim().split(/\r?\n/, 1)[0] ?? "").slice(0, MAX_DIAGNOSTIC_LENGTH);
      }
    }
  }
  const stderrLines = stderr.trim().split(/\r?\n/).filter((line) => line.trim());
  const failureLine = stderrLines.find((line) => /^\s*(?:error:|fatal:|failed(?:\s|:))/i.test(line));
  return (failureLine ?? stderrLines[0] ?? "").slice(0, MAX_DIAGNOSTIC_LENGTH);
}

/**
 * @param {number | null} exitCode
 * @param {boolean} hasReport
 * @param {string} stderr
 * @returns {"fixture-parse" | null}
 */
function cliFailureKind(exitCode, hasReport, stderr) {
  if (hasReport || exitCode === null || exitCode === 0) return null;
  return FIXTURE_PARSE_DIAGNOSTIC.test(stderr) ? "fixture-parse" : null;
}

/**
 * @param {string | undefined} value
 * @returns {StepOutcome}
 */
function normalizedStepOutcome(value) {
  if (value !== undefined && STEP_OUTCOMES.has(value)) {
    return /** @type {StepOutcome} */ (value);
  }
  return "unknown";
}

/**
 * @param {string | undefined} value
 * @returns {string | null}
 */
function normalizedCommit(value) {
  return typeof value === "string" && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(value)
    ? value.toLowerCase()
    : null;
}

/**
 * @param {unknown} value
 * @returns {{ protocol: number; error: string | null }}
 */
function parseProtocolValue(value) {
  if (value === undefined || value === null || String(value).trim() === "") {
    return { protocol: 28, error: null };
  }
  const text = String(value).trim();
  if (text === "28" || text === "30") {
    return { protocol: Number(text), error: null };
  }
  return { protocol: 28, error: `Unsupported protocol ${JSON.stringify(text)}; expected 28 or 30.` };
}

/**
 * @param {string} evidenceDir
 * @param {Record<string, string | undefined>} env
 * @param {number} protocol
 */
function readWrapperFacts(evidenceDir, env, protocol) {
  /** @type {string[]} */
  let names = [];
  try {
    names = readdirSync(evidenceDir).filter((name) => name.startsWith("wrapper-"));
  } catch {
    names = [];
  }
  const outcomeRaw = env.WRAPPER_OUTCOME;
  if ((outcomeRaw === undefined || outcomeRaw === "") && names.length === 0) {
    return null;
  }
  const outcome = normalizedStepOutcome(outcomeRaw ?? "unknown");
  const exitCode = parseExitCode(path.join(evidenceDir, "wrapper-exit-code.txt"));
  const parsed = parseCliReport(path.join(evidenceDir, "wrapper-report.json"));
  const report = parsed.report;
  const statusOutput = readText(path.join(evidenceDir, "wrapper-status.txt")).trim();
  const summaryText = readText(path.join(evidenceDir, "wrapper-summary.md"));
  const diagnostic = firstDiagnostic(report, readText(path.join(evidenceDir, "wrapper-stderr.log")));
  let evidenceError = parsed.error ?? null;
  if (!evidenceError && report && report.targetProtocol !== protocol) {
    evidenceError = `The Action-wrapper report targetProtocol ${report.targetProtocol} does not match the requested protocol ${protocol}.`;
  }
  if (!evidenceError && !report) {
    evidenceError = "The Action-wrapper report is missing or unreadable.";
  }
  if (!evidenceError && statusOutput === "") {
    evidenceError = "The Action-wrapper status output is missing.";
  }
  if (!evidenceError && report && statusOutput !== report.status) {
    evidenceError = `The Action-wrapper status output ${JSON.stringify(statusOutput)} does not match its report status ${JSON.stringify(report.status)}.`;
  }
  // An engine that cannot load the pack writes no report. The Action prints the
  // engine's diagnostic to stdout, which identifies this as a parser rejection
  // rather than missing evidence.
  let fixtureDiagnostic;
  if (!report && exitCode !== null && exitCode !== 0 && statusOutput === "execution-failed") {
    fixtureDiagnostic = readText(path.join(evidenceDir, "wrapper-stdout.log"))
      .split(/\r?\n/)
      .find((line) => line.startsWith("error:") && FIXTURE_PARSE_DIAGNOSTIC.test(line));
    if (fixtureDiagnostic) evidenceError = null;
  }
  return {
    outcome,
    exitCode,
    cliFailureKind: fixtureDiagnostic ? "fixture-parse" : null,
    evidenceError,
    reportStatus: report?.status ?? null,
    statusOutput,
    passed: report?.counts.passed ?? null,
    failures: report?.counts.failed ?? null,
    warnings: report?.counts.warnings ?? null,
    errors: report?.counts.errors ?? null,
    total: report?.counts.total ?? null,
    targetProtocol: report?.targetProtocol ?? null,
    firstDiagnostic: fixtureDiagnostic?.slice(0, MAX_DIAGNOSTIC_LENGTH) ?? diagnostic,
    ranNoChecks: report !== undefined && report.counts.total === 0,
    summaryWritten: summaryText.trim().length > 0,
  };
}

/**
 * @param {any} facts
 * @param {any} expectations
 * @returns {{ classification: import("./classify-compat.mjs").CellClassification; reason: string; evidence: string }}
 */
function classifyWrapperCell(facts, expectations) {
  const wrapper = facts.wrapper;
  /** @param {string} reason @returns {{ classification: import("./classify-compat.mjs").CellClassification; reason: string; evidence: string }} */
  const infra = (reason) => ({
    classification: "infrastructure",
    reason: `Action-wrapper: ${reason}`,
    evidence: facts.runUrl,
  });
  if (!isObject(wrapper)) return infra("evidence is missing or malformed.");
  if (wrapper.outcome !== "success") return infra(`step ended with ${wrapper.outcome}.`);
  if (wrapper.evidenceError) return infra(`evidence is incomplete: ${wrapper.evidenceError}`);
  if (wrapper.exitCode === null) return infra("exit code is missing or malformed.");
  if (!wrapper.summaryWritten) return infra("job summary was not written.");
  if (wrapper.cliFailureKind === "fixture-parse") {
    const rejected = classifyCell(
      {
        ...facts,
        checkOutcome: "completed",
        checkExitCode: wrapper.exitCode,
        actionStatus: null,
        firstDiagnostic: wrapper.firstDiagnostic,
        evidenceError: null,
        cliFailureKind: "fixture-parse",
      },
      expectations,
    );
    return {
      classification: rejected.classification,
      reason: `Action-wrapper: ${rejected.reason}`,
      evidence: rejected.evidence,
    };
  }
  if (typeof wrapper.reportStatus !== "string" || !CHECK_STATUSES.has(wrapper.reportStatus)) {
    return infra("report status is missing or invalid.");
  }
  for (const field of ["passed", "failures", "warnings", "errors", "total"]) {
    if (!validCount(wrapper[field])) return infra(`invalid ${field} count.`);
  }
  if (wrapper.reportStatus === "pass" && wrapper.exitCode !== 0) {
    return infra(`exited with code ${wrapper.exitCode} despite a pass report.`);
  }
  const synthetic = {
    ...facts,
    checkOutcome: "completed",
    checkExitCode: wrapper.exitCode,
    actionStatus: wrapper.reportStatus,
    passed: wrapper.passed,
    failures: wrapper.failures,
    warnings: wrapper.warnings,
    errors: wrapper.errors,
    total: wrapper.total,
    firstDiagnostic: wrapper.firstDiagnostic,
    ranNoChecks: wrapper.ranNoChecks,
    evidenceError: null,
    cliFailureKind: null,
  };
  const classified = classifyCell(synthetic, expectations);
  return {
    classification: classified.classification,
    reason: `Action-wrapper: ${classified.reason}`,
    evidence: classified.evidence,
  };
}

/**
 * @param {string} directory
 * @returns {string[]}
 */
function readEvidenceFiles(directory) {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name !== "cell-facts.json")
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * Builds the structured compatibility cell facts object from step environment and evidence files.
 *
 * @param {{ env?: CellFactsEnvironment, evidenceDir: string }} options
 * @returns {GeneratedCellFacts}
 */
export function createCellFacts({ env = process.env, evidenceDir }) {
  if (!nonEmptyString(evidenceDir)) throw new Error("An evidence directory is required");
  mkdirSync(evidenceDir, { recursive: true });

  const reportPath = path.join(evidenceDir, "report.json");
  const stderr = readText(path.join(evidenceDir, "stderr.txt"));
  const exitCode = parseExitCode(path.join(evidenceDir, "exit-code.txt"));
  const parsed = parseCliReport(reportPath);
  const report = parsed.report;
  const protocolInfo = parseProtocolValue(env.PROTOCOL);
  const diagnostic = firstDiagnostic(report, stderr);
  const checkStepOutcome = env.CHECK_OUTCOME ?? "unknown";
  /** @type {CheckOutcome} */
  let checkOutcome = "unknown";
  if (exitCode === 124 || exitCode === 137 || exitCode === 143) checkOutcome = "timeout";
  else if (checkStepOutcome === "cancelled") checkOutcome = "cancelled";
  else if (checkStepOutcome === "skipped") checkOutcome = "skipped";
  else if (checkStepOutcome === "failure") checkOutcome = "failure";
  else if (checkStepOutcome === "success" && exitCode !== null) checkOutcome = "completed";
  else if (checkStepOutcome === "success") checkOutcome = "failure";

  const buildOutcome = normalizedStepOutcome(env.BUILD_OUTCOME ?? "unknown");
  /** @type {GeneratedCellFacts} */
  const facts = {
    schemaVersion: 1,
    cellId: env.CELL_ID ?? "",
    protocol: protocolInfo.protocol,
    engineRef: env.ENGINE_REF ?? "",
    packRef: env.PACK_REF ?? "",
    engineCommit: normalizedCommit(env.ENGINE_COMMIT),
    fixturesCommit: normalizedCommit(env.FIXTURES_COMMIT),
    actionCommit: env.ACTION_COMMIT ?? "",
    runUrl: env.RUN_URL ?? "",
    executionMode: env.EXECUTION_MODE ?? "",
    engineCheckoutOutcome: normalizedStepOutcome(env.ENGINE_CHECKOUT_OUTCOME ?? "unknown"),
    fixturesCheckoutOutcome: normalizedStepOutcome(env.FIXTURES_CHECKOUT_OUTCOME ?? "unknown"),
    buildOutcome,
    checkOutcome,
    checkExitCode: exitCode,
    actionStatus: report?.status ?? null,
    cliFailureKind: cliFailureKind(exitCode, report !== undefined, stderr),
    passed: report?.counts.passed ?? null,
    failures: report?.counts.failed ?? null,
    warnings: report?.counts.warnings ?? null,
    errors: report?.counts.errors ?? null,
    total: report?.counts.total ?? null,
    replayedCount: report?.results.filter((result) => result.source === "cache").length ?? null,
    firstDiagnostic: diagnostic,
    ranNoChecks: report !== undefined && report.counts.total === 0,
    evidenceError: protocolInfo.error ?? parsed.error ?? null,
    wrapper: readWrapperFacts(evidenceDir, env, protocolInfo.protocol),
    evidenceFiles: readEvidenceFiles(evidenceDir),
  };

  if (!facts.evidenceError && report && report.targetProtocol !== protocolInfo.protocol) {
    facts.evidenceError = `The CLI report targetProtocol ${report.targetProtocol} does not match the requested protocol ${protocolInfo.protocol}.`;
  }
  if (!facts.evidenceError && !report) facts.evidenceError = "No usable CLI report was recorded.";
  if (exitCode === null && checkOutcome === "completed") {
    facts.evidenceError = "The CLI exit code is missing or malformed.";
  }
  if (!CHECK_OUTCOMES.has(facts.checkOutcome)) {
    facts.evidenceError = `Unknown check outcome: ${facts.checkOutcome}`;
    facts.checkOutcome = "unknown";
  }
  return facts;
}

/**
 * Generates and writes `cell-facts.json` into `options.evidenceDir`.
 *
 * @param {{ env?: CellFactsEnvironment, evidenceDir: string }} options
 * @returns {GeneratedCellFacts}
 */
export function writeCellFacts(options) {
  const facts = createCellFacts(options);
  writeFileSync(path.join(options.evidenceDir, "cell-facts.json"), `${JSON.stringify(facts, null, 2)}\n`, "utf8");
  return facts;
}

/**
 * @param {string} type
 * @param {string} reason
 * @param {string} actionCommit
 * @param {string} runUrl
 * @returns {MatrixWorkflowIssue}
 */
function workflowIssue(type, reason, actionCommit, runUrl) {
  return {
    type,
    reason,
    actionCommit,
    runUrl,
    classification: "infrastructure",
  };
}

/**
 * @param {string | { include: Array<{ engine_ref: string, pack_ref: string, cell_id: string }> }} matrixJson
 * @returns {MatrixEntry[]}
 */
function readMatrix(matrixJson) {
  /** @type {unknown} */
  const value = typeof matrixJson === "string" ? JSON.parse(matrixJson) : matrixJson;
  if (!isObject(value) || !Array.isArray(value.include) || value.include.length === 0) {
    throw new Error("The prepared matrix is missing or has no include cells.");
  }
  const seenIds = new Set();
  const seenPairs = new Set();
  /** @type {Array<MatrixEntry & { protocol: number }>} */
  const normalized = [];
  for (const cell of value.include) {
    if (
      !isObject(cell) ||
      !nonEmptyString(cell.engine_ref) ||
      !nonEmptyString(cell.pack_ref) ||
      !nonEmptyString(cell.cell_id) ||
      !/^[a-z0-9-]{1,96}$/.test(cell.cell_id)
    ) {
      throw new Error("The prepared matrix contains a malformed cell.");
    }
    const protocolInfo = parseProtocolValue(cell.protocol);
    if (protocolInfo.error) throw new Error(`The prepared matrix has an unsupported protocol: ${protocolInfo.error}`);
    const pair = JSON.stringify([cell.engine_ref, cell.pack_ref, protocolInfo.protocol]);
    if (seenIds.has(cell.cell_id) || seenPairs.has(pair)) {
      throw new Error("The prepared matrix contains duplicate cell identities or reference pairs.");
    }
    seenIds.add(cell.cell_id);
    seenPairs.add(pair);
    normalized.push({
      ...cell,
      engine_ref: cell.engine_ref,
      pack_ref: cell.pack_ref,
      cell_id: cell.cell_id,
      protocol: protocolInfo.protocol,
    });
  }
  return normalized;
}

/**
 * @param {unknown} facts
 * @param {MatrixEntry} expected
 * @param {string} actionCommit
 * @param {string} artifactDirectory
 * @returns {string | undefined}
 */
function validateCellFacts(facts, expected, actionCommit, artifactDirectory) {
  if (!isObject(facts)) return "The artifact facts must be a JSON object.";
  if (facts.schemaVersion !== 1) return "The artifact facts have an unsupported or missing schemaVersion.";
  if (facts.cellId !== expected.cell_id) return "The artifact cell identity does not match its matrix entry.";
  if (facts.engineRef !== expected.engine_ref || facts.packRef !== expected.pack_ref) {
    return "The artifact references do not match its matrix entry.";
  }
  const factsProtocol = facts.protocol === undefined ? 28 : facts.protocol;
  if ((factsProtocol !== 28 && factsProtocol !== 30) || factsProtocol !== (expected.protocol ?? 28)) {
    return "The artifact protocol does not match its matrix entry.";
  }
  if (facts.wrapper !== undefined && facts.wrapper !== null && !isObject(facts.wrapper)) {
    return "The artifact Action-wrapper facts are malformed.";
  }
  if (!nonEmptyString(facts.actionCommit) || facts.actionCommit !== actionCommit) {
    return "The artifact Action commit does not match the workflow commit.";
  }
  if (!nonEmptyString(facts.runUrl)) return "The artifact is missing its workflow run URL.";
  if (facts.executionMode !== "offline-xdr") {
    return "The artifact has a missing or unsupported execution mode.";
  }
  if (
    typeof facts.engineCheckoutOutcome !== "string" ||
    typeof facts.fixturesCheckoutOutcome !== "string" ||
    !STEP_OUTCOMES.has(facts.engineCheckoutOutcome) ||
    !STEP_OUTCOMES.has(facts.fixturesCheckoutOutcome)
  ) {
    return "The artifact has missing or malformed checkout outcomes.";
  }
  if (
    (facts.engineCommit !== null && (typeof facts.engineCommit !== "string" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(facts.engineCommit))) ||
    (facts.fixturesCommit !== null && (typeof facts.fixturesCommit !== "string" || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(facts.fixturesCommit)))
  ) {
    return "The artifact has a malformed Engine or Fixtures commit SHA.";
  }
  if (facts.engineCheckoutOutcome === "success" && facts.engineCommit === null) {
    return "The Engine checkout succeeded but its commit SHA is missing.";
  }
  if (facts.fixturesCheckoutOutcome === "success" && facts.fixturesCommit === null) {
    return "The Fixtures checkout succeeded but its commit SHA is missing.";
  }
  if (typeof facts.buildOutcome !== "string" || !STEP_OUTCOMES.has(facts.buildOutcome)) {
    return "The artifact has a missing or malformed build outcome.";
  }
  if (typeof facts.checkOutcome !== "string" || !CHECK_OUTCOMES.has(facts.checkOutcome)) {
    return "The artifact has a missing or malformed check outcome.";
  }
  if (facts.checkExitCode !== null && (typeof facts.checkExitCode !== "number" || !Number.isSafeInteger(facts.checkExitCode))) {
    return "The artifact has a malformed CLI exit code.";
  }
  if (facts.checkOutcome === "completed" && facts.checkExitCode === null) {
    return "The artifact is missing the CLI exit code.";
  }
  if (facts.actionStatus !== null && (typeof facts.actionStatus !== "string" || !CHECK_STATUSES.has(facts.actionStatus))) {
    return "The artifact has a missing or malformed CLI status.";
  }
  if (facts.cliFailureKind !== null && facts.cliFailureKind !== "fixture-parse") {
    return "The artifact has an unknown CLI failure kind.";
  }
  for (const field of ["passed", "failures", "warnings", "errors", "total", "replayedCount"]) {
    if (facts[field] !== null && !validCount(facts[field])) {
      return `The artifact has an invalid ${field} count.`;
    }
  }
  if (typeof facts.ranNoChecks !== "boolean") return "The artifact has an invalid ranNoChecks value.";
  if (facts.evidenceError !== null && typeof facts.evidenceError !== "string") {
    return "The artifact has an invalid evidenceError value.";
  }
  if (facts.firstDiagnostic !== "" && typeof facts.firstDiagnostic !== "string") {
    return "The artifact has an invalid firstDiagnostic value.";
  }
  if (!Array.isArray(facts.evidenceFiles) || facts.evidenceFiles.some((name) => (
    typeof name !== "string" ||
    !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(name)
  ))) {
    return "The artifact has an invalid evidenceFiles list.";
  }
  if (new Set(facts.evidenceFiles).size !== facts.evidenceFiles.length) {
    return "The artifact evidenceFiles list contains duplicate names.";
  }
  /** @type {string[]} */
  let actualFiles;
  try {
    const entries = readdirSync(artifactDirectory, { withFileTypes: true });
    if (entries.some((entry) => !entry.isFile() && entry.name !== "cell-facts.json")) {
      return "The cell artifact contains an unexpected directory or non-file entry.";
    }
    actualFiles = entries
      .filter((entry) => entry.isFile() && entry.name !== "cell-facts.json")
      .map((entry) => entry.name)
      .sort();
  } catch {
    return "The cell artifact evidence files are missing or unreadable.";
  }
  const reportedFiles = [...facts.evidenceFiles].sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify(reportedFiles)) {
    return "The cell artifact files do not match its evidenceFiles list.";
  }
  const requiredFiles = [];
  if (["completed", "timeout"].includes(facts.checkOutcome)) {
    requiredFiles.push("report.json", "stderr.txt", "exit-code.txt");
  } else if (facts.checkOutcome === "failure") {
    requiredFiles.push("stderr.txt");
  }
  if (["success", "failure"].includes(facts.buildOutcome)) {
    requiredFiles.push("build.stdout", "build.stderr");
  }
  if (requiredFiles.some((name) => !actualFiles.includes(name))) {
    return "The cell artifact is missing required execution evidence files.";
  }
  const rawReport = parseCliReport(path.join(artifactDirectory, "report.json"));
  const rawFailureKind = cliFailureKind(
    parseExitCode(path.join(artifactDirectory, "exit-code.txt")),
    rawReport.report !== undefined,
    readText(path.join(artifactDirectory, "stderr.txt")),
  );
  if (facts.cliFailureKind !== rawFailureKind) {
    return "The artifact CLI failure kind does not match its raw report, exit code, and stderr.";
  }
  return undefined;
}

/**
 * @param {MatrixEntry} expected
 * @param {string} actionCommit
 * @param {string} runUrl
 * @param {string} reason
 * @returns {ClassifiedCell & { facts: null }}
 */
function infrastructureCell(expected, actionCommit, runUrl, reason) {
  return {
    engineRef: expected.engine_ref,
    packRef: expected.pack_ref,
    actionCommit,
    runUrl,
    classification: "infrastructure",
    reason,
    evidence: runUrl,
    facts: null,
  };
}

/**
 * @param {unknown} value
 * @returns {ExpectationEntry[]}
 */
function loadExpectations(value) {
  if (!Array.isArray(value)) throw new Error("The compatibility expectations file must contain a JSON array.");
  for (const [index, expectation] of value.entries()) {
    if (
      !isObject(expectation) ||
      !nonEmptyString(expectation.engineRef) ||
      !nonEmptyString(expectation.packRef) ||
      typeof expectation.expectedStatus !== "string" ||
      !["fail", "error", "execution-failed", "warning"].includes(expectation.expectedStatus) ||
      !nonEmptyString(expectation.failureSignature) ||
      !nonEmptyString(expectation.runUrl) ||
      !nonEmptyString(expectation.dateAdded) ||
      !nonEmptyString(expectation.reason)
    ) {
      throw new Error(`The compatibility expectations entry at index ${index} is malformed.`);
    }
  }
  return /** @type {ExpectationEntry[]} */ (value);
}

/**
 * Collects and classifies compatibility matrix cell artifacts and workflow issues.
 *
 * @param {{
 *   matrixJson: string | { include: Array<{ engine_ref: string, pack_ref: string, cell_id: string }> },
 *   prepareResult: string,
 *   matrixResult: string,
 *   artifactRoot?: string | undefined,
 *   expectations?: readonly ExpectationEntry[] | unknown,
 *   actionCommit?: string,
 *   runUrl?: string,
 *   executionMode?: string,
 * }} options
 * @returns {MatrixCollectionReport}
 */
export function collectResults({
  matrixJson,
  prepareResult,
  matrixResult,
  artifactRoot,
  expectations = [],
  actionCommit = "",
  runUrl = "",
  executionMode = "",
}) {
  /** @type {MatrixWorkflowIssue[]} */
  const issues = [];
  /** @type {Array<ClassifiedCell & { facts: CellFacts | null }>} */
  const cells = [];
  /** @type {MatrixEntry[]} */
  let matrix = [];

  if (prepareResult !== "success") {
    issues.push(workflowIssue("prepare", `Matrix preparation ended with ${prepareResult}.`, actionCommit, runUrl));
  }
  if (executionMode !== "offline-xdr") {
    issues.push(workflowIssue("execution-mode", "The workflow did not declare the offline-xdr execution mode.", actionCommit, runUrl));
  }

  try {
    matrix = readMatrix(matrixJson);
  } catch (error) {
    issues.push(workflowIssue("matrix-input", error instanceof Error ? error.message : String(error), actionCommit, runUrl));
  }

  /** @type {ExpectationEntry[]} */
  let checkedExpectations;
  try {
    checkedExpectations = loadExpectations(expectations);
  } catch (error) {
    checkedExpectations = [];
    issues.push(workflowIssue("expectations", error instanceof Error ? error.message : String(error), actionCommit, runUrl));
  }

  if (matrixResult !== "success" && !(prepareResult !== "success" && matrixResult === "skipped")) {
    issues.push(workflowIssue("matrix-job", `The matrix job ended with ${matrixResult}.`, actionCommit, runUrl));
  }

  const expectedDirectories = new Set();
  for (const expected of matrix) {
    const directoryName = `cell-facts-${expected.cell_id}`;
    expectedDirectories.add(directoryName);
    const factsPath = path.join(artifactRoot ?? "", directoryName, "cell-facts.json");
    let raw;
    try {
      raw = readFileSync(factsPath, "utf8");
    } catch {
      cells.push(infrastructureCell(expected, actionCommit, runUrl, "The matrix cell artifact or cell-facts.json is missing."));
      continue;
    }

    /** @type {unknown} */
    let facts;
    try {
      facts = JSON.parse(raw);
    } catch (error) {
      cells.push(infrastructureCell(
        expected,
        actionCommit,
        runUrl,
        `The matrix cell facts are malformed JSON: ${error instanceof Error ? error.message : String(error)}`,
      ));
      continue;
    }

    const factsError = validateCellFacts(facts, expected, actionCommit, path.dirname(factsPath));
    if (factsError) {
      cells.push(infrastructureCell(expected, actionCommit, runUrl, factsError));
      continue;
    }

    const validFacts = /** @type {CellFacts & { wrapper?: unknown }} */ (facts);
    const classified = classifyCell(validFacts, checkedExpectations);
    if (validFacts.wrapper) {
      const wrapperClassified = classifyWrapperCell(validFacts, checkedExpectations);
      cells.push({
        ...classified,
        wrapperClassification: wrapperClassified.classification,
        wrapperReason: wrapperClassified.reason,
        wrapperEvidence: wrapperClassified.evidence,
        facts: validFacts,
      });
    } else {
      cells.push({ ...classified, facts: validFacts });
    }
  }

  if (artifactRoot) {
    try {
      for (const entry of readdirSync(artifactRoot, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name.startsWith("cell-facts-") && !expectedDirectories.has(entry.name)) {
          issues.push(workflowIssue("unexpected-artifact", `Unexpected cell artifact directory ${entry.name}.`, actionCommit, runUrl));
        }
      }
    } catch {
      if (matrix.length > 0) {
        issues.push(workflowIssue("artifact-download", "The downloaded cell artifact directory is missing or unreadable.", actionCommit, runUrl));
      }
    }
  } else if (matrix.length > 0) {
    issues.push(workflowIssue("artifact-download", "The downloaded cell artifact directory was not provided.", actionCommit, runUrl));
  }

  const hasFailures =
    issues.length > 0 ||
    cells.some((cell) =>
      shouldFailJob(cell.classification) ||
      (cell.wrapperClassification !== undefined && cell.wrapperClassification !== null && shouldFailJob(cell.wrapperClassification)),
    );
  return {
    schemaVersion: 1,
    actionCommit,
    runUrl,
    executionMode,
    expectedCellCount: matrix.length,
    cells,
    issues,
    hasFailures,
    table: formatResultsTable([
      ...cells,
      ...issues.map((issue) => ({
        engineRef: "workflow",
        packRef: issue.type,
        actionCommit: issue.actionCommit,
        runUrl: issue.runUrl,
        classification: /** @type {"infrastructure"} */ ("infrastructure"),
        reason: issue.reason,
        evidence: issue.runUrl,
      })),
    ]),
  };
}

/**
 * Appends `TABLE` and `HAS_FAILURES` outputs to `outputPath` (`GITHUB_OUTPUT`).
 *
 * @param {MatrixCollectionReport} report
 * @param {string | undefined} outputPath
 * @returns {void}
 */
export function writeCollectionOutputs(report, outputPath) {
  if (!nonEmptyString(outputPath)) throw new Error("GITHUB_OUTPUT is required to publish compatibility results");
  let delimiter = `COMPAT_${randomUUID().replaceAll("-", "")}`;
  while (report.table.includes(delimiter)) delimiter = `COMPAT_${randomUUID().replaceAll("-", "")}`;
  appendFileSync(outputPath, `TABLE<<${delimiter}\n${report.table}\n${delimiter}\nHAS_FAILURES=${String(report.hasFailures)}\n`, "utf8");
}

/**
 * @param {string} filePath
 * @returns {ExpectationEntry[]}
 */
function readExpectationsFile(filePath) {
  try {
    return loadExpectations(readResultsInput(filePath));
  } catch (error) {
    if (error instanceof ResultsInputError) throw error;
    throw new ResultsInputError(filePath, "results-input-invalid", errorMessage(error));
  }
}

function runCellCli() {
  const evidenceDir = process.env.EVIDENCE_DIR ?? "";
  const facts = writeCellFacts({ env: process.env, evidenceDir });
  console.log(`Wrote cell facts for ${facts.cellId || "an unidentified cell"}.`);
}

function runCollectCli() {
  /** @type {ExpectationEntry[]} */
  let expectations = [];
  /** @type {unknown} */
  let inputError;
  try {
    expectations = readExpectationsFile(EXPECTATIONS_PATH);
  } catch (error) {
    inputError = error;
  }
  const expectationsError = inputError === undefined ? undefined : errorMessage(inputError);

  const report = collectResults({
    matrixJson: process.env.MATRIX_JSON ?? "",
    prepareResult: process.env.PREPARE_RESULT ?? "unknown",
    matrixResult: process.env.MATRIX_RESULT ?? "unknown",
    artifactRoot: process.env.ARTIFACT_ROOT ?? "",
    expectations,
    actionCommit: process.env.ACTION_COMMIT ?? "",
    runUrl: process.env.RUN_URL ?? "",
    executionMode: process.env.EXECUTION_MODE ?? "",
  });
  if (expectationsError) {
    report.issues.push(workflowIssue("expectations", expectationsError, report.actionCommit, report.runUrl));
    report.hasFailures = true;
    report.table = formatResultsTable([
      ...report.cells,
      ...report.issues.map((issue) => ({
        engineRef: "workflow",
        packRef: issue.type,
        actionCommit: issue.actionCommit,
        runUrl: issue.runUrl,
        classification: /** @type {"infrastructure"} */ ("infrastructure"),
        reason: issue.reason,
        evidence: issue.runUrl,
      })),
    ]);
  }

  writeFileSync("compat-matrix.json", `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeCollectionOutputs(report, process.env.GITHUB_OUTPUT);
  console.log(`Classified ${report.cells.length} of ${report.expectedCellCount} expected compatibility cells.`);
  if (inputError !== undefined) {
    // #670: stdout and the written artifacts stay exactly as they are so the
    // matrix summary and upload steps keep working; the unreadable input is
    // reported on stderr with its path and fails the step with exit code 1.
    console.error(formatCliError(inputError));
    process.exitCode = 1;
  }
}

/**
 * @param {string[]} [argv]
 * @returns {{ help: true; mode: null } | { help: false; mode: "cell" | "collect" }}
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  /** @type {"cell" | "collect" | undefined} */
  let mode;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      return { help: true, mode: null };
    }
    if (arg.startsWith("-")) {
      throw new CliUsageError(`Unknown option "${arg}". ${CLI_USAGE_HINT}`);
    }
    if (mode === undefined) {
      if (arg !== "cell" && arg !== "collect") {
        throw new CliUsageError(`Expected 'cell' or 'collect' mode, got "${arg}". ${CLI_USAGE_HINT}`);
      }
      mode = arg;
      continue;
    }
    throw new CliUsageError(`Unexpected positional argument "${arg}". ${CLI_USAGE_HINT}`);
  }
  if (mode === undefined) {
    throw new CliUsageError(`Expected 'cell' or 'collect' mode. ${CLI_USAGE_HINT}`);
  }
  return { help: false, mode };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log(CLI_USAGE.trimEnd());
    } else if (parsed.mode === "cell") {
      runCellCli();
    } else {
      runCollectCli();
    }
  } catch (error) {
    console.error(formatCliError(error));
    process.exitCode = 1;
  }
}
