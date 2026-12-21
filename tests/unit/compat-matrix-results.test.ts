import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import * as ts from "typescript";
import * as classifyCompatModule from "../../scripts/classify-compat.mjs";
import * as compatMatrixResultsModule from "../../scripts/compat-matrix-results.mjs";
import { buildMatrix } from "../../scripts/compat-matrix-inputs.mjs";
import {
  formatResultsTable,
  shouldFailJob,
} from "../../scripts/classify-compat.mjs";
import {
  CLI_USAGE,
  collectResults,
  createCellFacts,
  parseCliArgs,
  writeCellFacts,
  writeCollectionOutputs,
} from "../../scripts/compat-matrix-results.mjs";

const ACTION_COMMIT = "action-commit-123";
const RUN_URL = "https://github.com/StellarCanary/ProtocolCanary-Action/actions/runs/123";
const ENGINE_COMMIT = "a".repeat(40);
const FIXTURES_COMMIT = "b".repeat(40);
const directories: string[] = [];

function temporaryDirectory() {
  const directory = mkdtempSync(path.join(os.tmpdir(), "compat-matrix-results-"));
  directories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function report(status: "pass" | "fail" = "pass", empty = false) {
  return {
    schemaVersion: 1,
    toolVersion: "0.2.0",
    targetProtocol: 28,
    project: { name: "fixtures", type: "generic-stellar" },
    status,
    counts: {
      total: empty ? 0 : 1,
      passed: !empty && status === "pass" ? 1 : 0,
      failed: !empty && status === "fail" ? 1 : 0,
      warnings: 0,
      errors: 0,
      skipped: 0,
    },
    results: empty
      ? []
      : [{
          testId: "fixture-1",
          protocol: 28,
          surface: "xdr",
          status,
          summary: status === "fail" ? "CAP-100 mismatch in transaction envelope" : "Fixture passed",
          durationMs: 4,
        }],
  };
}

function matrix() {
  return buildMatrix(["v0.1.1"], ["protocol-28"]);
}

function onlyCell() {
  const cell = matrix().include[0];
  if (!cell) throw new Error("Expected one compatibility matrix cell");
  return cell;
}

function createArtifact(root: string, cell = onlyCell(), options: {
  report?: unknown;
  exitCode?: string;
  engineRef?: string;
  packRef?: string;
  executionMode?: string;
  stderr?: string;
  factsContent?: string;
} = {}) {
  const evidenceDir = path.join(root, `cell-facts-${cell.cell_id}`);
  mkdirSync(evidenceDir, { recursive: true });
  if (options.factsContent !== undefined) {
    writeFileSync(path.join(evidenceDir, "cell-facts.json"), options.factsContent);
    return evidenceDir;
  }

  writeFileSync(
    path.join(evidenceDir, "report.json"),
    options.report === undefined ? "" : JSON.stringify(options.report),
  );
  writeFileSync(path.join(evidenceDir, "build.stdout"), "cargo install succeeded\n");
  writeFileSync(path.join(evidenceDir, "build.stderr"), "");
  writeFileSync(path.join(evidenceDir, "stderr.txt"), options.stderr ?? "");
  writeFileSync(path.join(evidenceDir, "exit-code.txt"), options.exitCode ?? "0");
  const facts = writeCellFacts({
    evidenceDir,
    env: {
      CELL_ID: cell.cell_id,
      ENGINE_REF: options.engineRef ?? cell.engine_ref,
      PACK_REF: options.packRef ?? cell.pack_ref,
      EXECUTION_MODE: options.executionMode ?? "offline-xdr",
      ENGINE_COMMIT,
      FIXTURES_COMMIT,
      ACTION_COMMIT,
      RUN_URL,
      ENGINE_CHECKOUT_OUTCOME: "success",
      FIXTURES_CHECKOUT_OUTCOME: "success",
      BUILD_OUTCOME: "success",
      CHECK_OUTCOME: "success",
    },
  });
  expect(facts.evidenceFiles).toEqual([
    "build.stderr",
    "build.stdout",
    "exit-code.txt",
    "report.json",
    "stderr.txt",
  ]);
  return evidenceDir;
}

function collect(artifactRoot: string, options: Record<string, unknown> = {}) {
  return collectResults({
    matrixJson: matrix(),
    prepareResult: "success",
    matrixResult: "success",
    artifactRoot,
    expectations: [],
    actionCommit: ACTION_COMMIT,
    runUrl: RUN_URL,
    executionMode: "offline-xdr",
    ...options,
  } as Parameters<typeof collectResults>[0]);
}

describe("compatibility matrix cell evidence", () => {
  it("generates structured facts with refs, outcomes and retained CLI evidence", () => {
    const artifactRoot = temporaryDirectory();
    const cell = onlyCell();
    const evidenceDir = createArtifact(artifactRoot, cell, { report: report() });

    const facts = JSON.parse(readFileSync(path.join(evidenceDir, "cell-facts.json"), "utf8"));
    expect(facts).toMatchObject({
      schemaVersion: 1,
      cellId: cell.cell_id,
      engineRef: "v0.1.1",
      packRef: "protocol-28",
      executionMode: "offline-xdr",
      engineCommit: ENGINE_COMMIT,
      fixturesCommit: FIXTURES_COMMIT,
      actionCommit: ACTION_COMMIT,
      engineCheckoutOutcome: "success",
      fixturesCheckoutOutcome: "success",
      buildOutcome: "success",
      checkOutcome: "completed",
      actionStatus: "pass",
      passed: 1,
      total: 1,
      ranNoChecks: false,
      evidenceError: null,
    });
    expect(facts.evidenceFiles).toEqual([
      "build.stderr",
      "build.stdout",
      "exit-code.txt",
      "report.json",
      "stderr.txt",
    ]);
  });

  it("prefers an execution error in stderr over an earlier warning", () => {
    const evidenceDir = temporaryDirectory();
    writeFileSync(path.join(evidenceDir, "stderr.txt"), [
      "warning: the RPC endpoint reports protocol 29, but this run targets protocol 28",
      "error: invalid fixture: unsupported fixture body value",
      "",
    ].join("\n"));
    writeFileSync(path.join(evidenceDir, "exit-code.txt"), "4\n");

    const facts = writeCellFacts({
      evidenceDir,
      env: {
        CELL_ID: onlyCell().cell_id,
        ENGINE_REF: "v0.2.0",
        PACK_REF: "main",
        EXECUTION_MODE: "offline-xdr",
        ENGINE_COMMIT,
        FIXTURES_COMMIT,
        ACTION_COMMIT,
        RUN_URL,
        ENGINE_CHECKOUT_OUTCOME: "success",
        FIXTURES_CHECKOUT_OUTCOME: "success",
        BUILD_OUTCOME: "success",
        CHECK_OUTCOME: "success",
      },
    });

    expect(facts.firstDiagnostic).toBe("error: invalid fixture: unsupported fixture body value");
  });

  it("classifies deterministic fixture parser failures as compatibility failures", () => {
    const diagnostics = [
      {
        exitCode: "3",
        stderr: 'error: soroban error: invalid soroban fixture body in fixtures/protocol-28/soroban/p28-soroban-sim-error-arg-type.toml: unsupported arg kind "i128"',
      },
      {
        exitCode: "4",
        stderr: 'error: invalid fixture: invalid soroban fixture body in fixtures/protocol-28/soroban/p28-soroban-sim-error-arg-type.toml: unsupported arg kind "i128"',
      },
      {
        exitCode: "3",
        stderr: 'error: xdr error: invalid xdr fixture body in fixtures/protocol-28/xdr/ledger-entry/p28-xdr-ledger-entry-account-truncated.toml: unsupported XDR type name "LedgerEntry": supported types are: StellarValue, ContractExecutable',
      },
      {
        exitCode: "4",
        stderr: 'error: invalid fixture: invalid xdr fixture body in fixtures/protocol-28/xdr/ledger-entry/p28-xdr-ledger-entry-account-truncated.toml: unsupported XDR type name "LedgerEntry": supported types are: StellarValue, ContractExecutable, ScVal',
      },
    ];

    for (const { exitCode, stderr } of diagnostics) {
      const artifactRoot = temporaryDirectory();
      createArtifact(artifactRoot, onlyCell(), { exitCode, stderr });

      const result = collect(artifactRoot);
      expect(result.cells[0]!.classification).toBe("unexpected-failure");
      expect(result.cells[0]!.reason).toContain("Engine rejected fixture data before compatibility checks");
      expect(result.cells[0]!.reason).toMatch(/unsupported arg kind "i128"|unsupported XDR type name "LedgerEntry"/);
      expect(result.cells[0]!.facts?.cliFailureKind).toBe("fixture-parse");
    }
  });

  it("matches the recorded ScVal and LedgerEntry incompatibilities for the exact release and pack refs", () => {
    const matrixJson = buildMatrix(["v0.1.1", "v0.2.0"], ["main"]);
    const artifactRoot = temporaryDirectory();
    const expectations = JSON.parse(readFileSync("docs/compat-expectations.json", "utf8"));

    for (const cell of matrixJson.include) {
      const isV011 = cell.engine_ref === "v0.1.1";
      createArtifact(artifactRoot, cell, {
        exitCode: isV011 ? "3" : "4",
        stderr: isV011
          ? 'error: xdr error: invalid xdr fixture body in fixtures/protocol-30/xdr/sc-val/p30-xdr-sc-val-empty-vec.toml: unsupported XDR type name "ScVal": supported types are: StellarValue, ContractExecutable'
          : 'error: invalid fixture: invalid xdr fixture body in fixtures/protocol-28/xdr/ledger-entry/p28-xdr-ledger-entry-account-truncated.toml: unsupported XDR type name "LedgerEntry": supported types are: StellarValue, ContractExecutable, ScVal',
      });
    }

    const result = collect(artifactRoot, { matrixJson, expectations });
    expect(result.cells.map((cell) => cell.classification)).toEqual([
      "expected-incompatible",
      "expected-incompatible",
    ]);
    expect(result.hasFailures).toBe(false);
  });

  it("keeps report-less RPC transport failures classified as infrastructure", () => {
    const artifactRoot = temporaryDirectory();
    createArtifact(artifactRoot, onlyCell(), {
      exitCode: "3",
      stderr: "error: RPC request failed: connection refused",
    });

    const result = collect(artifactRoot);
    expect(result.cells[0]!.classification).toBe("infrastructure");
    expect(result.cells[0]!.reason).toContain("Execution evidence is incomplete");
    expect(result.cells[0]!.facts?.cliFailureKind).toBeNull();
  });

  it("classifies a retrieved artifact using its actual execution facts", () => {
    const artifactRoot = temporaryDirectory();
    createArtifact(artifactRoot, onlyCell(), { report: report() });

    const result = collect(artifactRoot);
    expect(result.expectedCellCount).toBe(1);
    expect(result.executionMode).toBe("offline-xdr");
    expect(result.cells[0]!.classification).toBe("supported");
    expect(result.cells[0]!.facts?.engineRef).toBe("v0.1.1");
    expect(result.hasFailures).toBe(false);
  });

  it("rejects cell artifacts that do not identify the offline execution mode", () => {
    const artifactRoot = temporaryDirectory();
    createArtifact(artifactRoot, onlyCell(), { report: report(), executionMode: "live" });

    const result = collect(artifactRoot);
    expect(result.cells[0]!.classification).toBe("infrastructure");
    expect(result.cells[0]!.reason).toContain("execution mode");
    expect(result.hasFailures).toBe(true);
  });

  it("classifies missing and malformed artifacts as infrastructure failures", () => {
    const missing = collect(temporaryDirectory());
    expect(missing.cells[0]!.classification).toBe("infrastructure");
    expect(missing.cells[0]!.reason).toContain("artifact");
    expect(missing.hasFailures).toBe(true);

    const malformedRoot = temporaryDirectory();
    createArtifact(malformedRoot, onlyCell(), { factsContent: "{invalid" });
    const malformed = collect(malformedRoot);
    expect(malformed.cells[0]!.classification).toBe("infrastructure");
    expect(malformed.cells[0]!.reason).toContain("malformed JSON");
    expect(malformed.hasFailures).toBe(true);
  });

  it("does not accept facts when their raw report evidence is absent from the artifact", () => {
    const artifactRoot = temporaryDirectory();
    const evidenceDir = createArtifact(artifactRoot, onlyCell(), { report: report() });
    unlinkSync(path.join(evidenceDir, "report.json"));

    const result = collect(artifactRoot);
    expect(result.cells[0]!.classification).toBe("infrastructure");
    expect(result.cells[0]!.reason).toContain("files do not match");
    expect(result.hasFailures).toBe(true);
  });

  it("rejects cell facts that identify different refs or an incomplete report", () => {
    const wrongRefRoot = temporaryDirectory();
    createArtifact(wrongRefRoot, onlyCell(), { report: report(), engineRef: "v0.2.0" });
    expect(collect(wrongRefRoot).cells[0]!.classification).toBe("infrastructure");

    const malformedReportRoot = temporaryDirectory();
    createArtifact(malformedReportRoot, onlyCell(), { report: { schemaVersion: 1 } });
    const malformedReport = collect(malformedReportRoot);
    expect(malformedReport.cells[0]!.classification).toBe("infrastructure");
    expect(malformedReport.cells[0]!.reason).toContain("Execution evidence is incomplete");
  });

  it("keeps expected incompatibilities distinct and fails timeouts before expectation matching", () => {
    const expected = [{
      engineRef: "v0.1.1",
      packRef: "protocol-28",
      expectedStatus: "fail" as const,
      failureSignature: "CAP-100 mismatch",
      runUrl: "https://example.com/evidence",
      dateAdded: "2026-01-01",
      reason: "Documented CAP-100 incompatibility",
    }];
    const expectedRoot = temporaryDirectory();
    createArtifact(expectedRoot, onlyCell(), { report: report("fail") });
    const expectedResult = collect(expectedRoot, { expectations: expected });
    expect(expectedResult.cells[0]!.classification).toBe("expected-incompatible");
    expect(expectedResult.hasFailures).toBe(false);

    const timeoutRoot = temporaryDirectory();
    createArtifact(timeoutRoot, onlyCell(), { report: report(), exitCode: "124" });
    const timeoutResult = collect(timeoutRoot, { expectations: expected });
    expect(timeoutResult.cells[0]!.classification).toBe("infrastructure");
    expect(timeoutResult.hasFailures).toBe(true);
  });

  it("loads warning expectations and evaluates them for matrix cells", () => {
    const artifactRoot = temporaryDirectory();
    createArtifact(artifactRoot, onlyCell(), { report: report() });
    const expectations = [{
      engineRef: "v0.1.1",
      packRef: "protocol-28",
      expectedStatus: "warning" as const,
      failureSignature: "Deprecated API",
      runUrl: "https://example.com/expected-warning",
      dateAdded: "2026-01-01",
      reason: "Deprecated API is used by this fixture pack",
    }];

    const result = collect(artifactRoot, { expectations });
    expect(result.cells[0]!.classification).toBe("unexpected-pass");
    expect(result.cells[0]!.reason).toContain("Expected warning");
  });

  it("records zero-check reports as skipped rather than supported", () => {
    const artifactRoot = temporaryDirectory();
    createArtifact(artifactRoot, onlyCell(), { report: report("pass", true) });
    const result = collect(artifactRoot);
    expect(result.cells[0]!.classification).toBe("skipped");
    expect(result.hasFailures).toBe(false);
  });

  it("publishes TABLE and HAS_FAILURES as GitHub step outputs", () => {
    const artifactRoot = temporaryDirectory();
    const result = collect(artifactRoot);
    const outputPath = path.join(artifactRoot, "github-output.txt");
    writeCollectionOutputs(result, outputPath);
    const output = readFileSync(outputPath, "utf8");
    expect(output).toMatch(/^TABLE<<COMPAT_[a-f0-9]+\n/m);
    expect(output).toContain("| Engine | Pack | Classification | Reason | Evidence |");
    expect(output).toContain("HAS_FAILURES=true");
  });

  it("reports a matrix job that fails even if cell artifacts look successful", () => {
    const artifactRoot = temporaryDirectory();
    createArtifact(artifactRoot, onlyCell(), { report: report() });
    const result = collect(artifactRoot, { matrixResult: "failure" });
    expect(result.cells[0]!.classification).toBe("supported");
    expect(result.issues.some((issue) => issue.type === "matrix-job")).toBe(true);
    expect(result.hasFailures).toBe(true);
  });

  it("formats markdown table and evaluates job success when all matrix cells are skipped (#598)", () => {
    const cells: Parameters<typeof formatResultsTable>[0] = [
      {
        engineRef: "v0.1.1",
        packRef: "protocol-28",
        actionCommit: ACTION_COMMIT,
        runUrl: RUN_URL,
        classification: "skipped",
        reason: "Offline-xdr mode skipped live RPC fixtures | reason with <tags> & pipes",
        evidence: RUN_URL,
      },
      {
        engineRef: "v0.2.0",
        packRef: "protocol-29",
        actionCommit: ACTION_COMMIT,
        runUrl: RUN_URL,
        classification: "skipped",
        reason: "Cell ran but executed zero checks (no compatible fixtures)",
        evidence: RUN_URL,
      },
    ];

    // 1. Table generation and header assertion
    const table = formatResultsTable(cells);
    expect(table).toContain("| Engine | Pack | Classification | Reason | Evidence |");
    expect(table).toContain("|---|---|---|---|---|");

    // 2. Assert skip icon (⏭️) and rows formatting
    expect(table).toContain("| v0.1.1 | protocol-28 | ⏭️ skipped |");
    expect(table).toContain("| v0.2.0 | protocol-29 | ⏭️ skipped |");

    // 3. Verify pipe and special character escaping in reason
    expect(table).toContain("Offline-xdr mode skipped live RPC fixtures \\| reason with &lt;tags&gt; &amp; pipes");
    expect(table).not.toContain("<tags>");
    expect(table).not.toContain(" | reason");

    // 4. Assert shouldFailJob returns false for every cell in all-skipped set
    for (const cell of cells) {
      expect(shouldFailJob(cell.classification)).toBe(false);
    }
  });

  it("classifies passing v0.3.0 cells against protocol-28 and main as supported with docs/compat-expectations.json (#805)", () => {
    const matrixJson = buildMatrix(["v0.3.0"], ["protocol-28", "main"]);
    const artifactRoot = temporaryDirectory();
    const expectations = JSON.parse(readFileSync("docs/compat-expectations.json", "utf8"));

    for (const cell of matrixJson.include) {
      createArtifact(artifactRoot, cell, {
        report: {
          ...report(),
          toolVersion: "0.3.0",
        },
      });
    }

    const result = collect(artifactRoot, { matrixJson, expectations });
    expect(result.cells.map((cell) => cell.classification)).toEqual(["supported", "supported"]);
    expect(result.hasFailures).toBe(false);
  });
});

describe("protocol 30 and Action-wrapper matrix facts (#784, #785)", () => {
  function reportFor(protocol: 28 | 30, status: "pass" | "fail" = "pass", empty = false) {
    return {
      schemaVersion: 1,
      toolVersion: "0.3.0",
      targetProtocol: protocol,
      project: { name: "fixtures", type: "generic-stellar" },
      status,
      counts: {
        total: empty ? 0 : 1,
        passed: !empty && status === "pass" ? 1 : 0,
        failed: !empty && status === "fail" ? 1 : 0,
        warnings: 0,
        errors: 0,
        skipped: 0,
      },
      results: empty ? [] : [{
        testId: "cap-84-or-cap-88-fixture",
        protocol,
        surface: "xdr",
        status,
        summary: status === "fail" ? "CAP-88 mismatch" : "Fixture passed",
        durationMs: 4,
      }],
    };
  }

  function setup(options: {
    protocol?: 28 | 30;
    wrapper?: "none" | "pass" | "fail-report" | "missing-report" | "protocol-mismatch" | "parse-rejection";
    status?: "pass" | "fail";
  } = {}) {
    const root = temporaryDirectory();
    const protocol = options.protocol ?? 30;
    const cell = buildMatrix(["v0.3.0"], ["protocol-30"], protocol).include[0]!;
    const artifactRoot = path.join(root, "cell-facts");
    const evidenceDir = path.join(artifactRoot, `cell-facts-${cell.cell_id}`);
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(path.join(evidenceDir, "build.stdout"), "ok\n");
    writeFileSync(path.join(evidenceDir, "build.stderr"), "");
    writeFileSync(path.join(evidenceDir, "stderr.txt"), "");
    writeFileSync(path.join(evidenceDir, "exit-code.txt"), options.status === "fail" ? "1\n" : "0\n");
    writeFileSync(path.join(evidenceDir, "report.json"), JSON.stringify(reportFor(protocol, options.status ?? "pass")));
    const wrapperMode = options.wrapper ?? "none";
    if (wrapperMode !== "none") {
      writeFileSync(path.join(evidenceDir, "wrapper-exit-code.txt"), wrapperMode === "pass" ? "0\n" : "1\n");
      writeFileSync(path.join(evidenceDir, "wrapper-summary.md"), "# summary\n");
      writeFileSync(path.join(evidenceDir, "wrapper-status.txt"), `${options.status ?? "pass"}\n`);
      if (wrapperMode === "missing-report") {
        writeFileSync(path.join(evidenceDir, "wrapper-report.json"), "{ broken");
      } else if (wrapperMode === "protocol-mismatch") {
        writeFileSync(path.join(evidenceDir, "wrapper-report.json"), JSON.stringify(reportFor(28, options.status ?? "pass")));
      } else if (wrapperMode === "parse-rejection") {
        writeFileSync(path.join(evidenceDir, "wrapper-report.json"), "");
        writeFileSync(path.join(evidenceDir, "wrapper-status.txt"), "execution-failed\n");
        writeFileSync(
          path.join(evidenceDir, "wrapper-stdout.log"),
          'Running compatibility checks...\nerror: invalid fixture: unsupported XDR type name "LedgerEntry"\n',
        );
      } else if (wrapperMode === "fail-report") {
        writeFileSync(path.join(evidenceDir, "wrapper-report.json"), JSON.stringify(reportFor(protocol, "fail")));
        writeFileSync(path.join(evidenceDir, "wrapper-status.txt"), "fail\n");
      } else {
        writeFileSync(path.join(evidenceDir, "wrapper-report.json"), JSON.stringify(reportFor(protocol, "pass")));
      }
    }
    const facts = writeCellFacts({
      evidenceDir,
      env: {
        CELL_ID: cell.cell_id,
        ENGINE_REF: cell.engine_ref,
        PACK_REF: cell.pack_ref,
        PROTOCOL: String(protocol),
        EXECUTION_MODE: "offline-xdr",
        ENGINE_COMMIT,
        FIXTURES_COMMIT,
        ACTION_COMMIT,
        RUN_URL,
        ENGINE_CHECKOUT_OUTCOME: "success",
        FIXTURES_CHECKOUT_OUTCOME: "success",
        BUILD_OUTCOME: "success",
        CHECK_OUTCOME: "success",
        ...(wrapperMode === "none" ? {} : { WRAPPER_OUTCOME: "success" }),
      },
    });
    const result = collectResults({
      matrixJson: { include: [cell] },
      prepareResult: "success",
      matrixResult: "success",
      artifactRoot,
      expectations: [],
      actionCommit: ACTION_COMMIT,
      runUrl: RUN_URL,
      executionMode: "offline-xdr",
    });
    return { facts, result };
  }

  it("records protocol 30 in cell facts and rejects a report for the wrong protocol", () => {
    const ok = setup({ protocol: 30 });
    expect(ok.facts.protocol).toBe(30);
    expect(ok.facts.evidenceError).toBeNull();
    expect(ok.result.cells[0]!.classification).toBe("supported");

    const root = temporaryDirectory();
    const cell = buildMatrix(["v0.3.0"], ["protocol-30"], 30).include[0]!;
    const dir = path.join(root, `cell-facts-${cell.cell_id}`);
    mkdirSync(dir, { recursive: true });
    for (const name of ["build.stdout", "build.stderr", "stderr.txt"]) writeFileSync(path.join(dir, name), "");
    writeFileSync(path.join(dir, "exit-code.txt"), "0\n");
    writeFileSync(path.join(dir, "report.json"), JSON.stringify(reportFor(28)));
    const facts = writeCellFacts({
      evidenceDir: dir,
      env: {
        CELL_ID: cell.cell_id, ENGINE_REF: cell.engine_ref, PACK_REF: cell.pack_ref, PROTOCOL: "30",
        EXECUTION_MODE: "offline-xdr", ENGINE_COMMIT, FIXTURES_COMMIT, ACTION_COMMIT, RUN_URL,
        ENGINE_CHECKOUT_OUTCOME: "success", FIXTURES_CHECKOUT_OUTCOME: "success",
        BUILD_OUTCOME: "success", CHECK_OUTCOME: "success",
      },
    });
    expect(facts.evidenceError).toMatch(/targetProtocol/);
  });

  it("classifies a valid Action-wrapper run separately from the CLI result", () => {
    const { facts, result } = setup({ protocol: 30, wrapper: "pass" });
    expect(facts.wrapper).not.toBeNull();
    expect(facts.wrapper?.summaryWritten).toBe(true);
    expect(result.cells[0]!.classification).toBe("supported");
    expect(result.cells[0]!.wrapperClassification).toBe("supported");
    expect(result.hasFailures).toBe(false);
    expect(result.table).toContain("| Engine | Pack | Classification | Wrapper | Reason | Evidence |");
  });

  it("treats an engine that rejects the pack in the wrapper as a parser failure, not missing evidence", () => {
    const { facts, result } = setup({ protocol: 30, wrapper: "parse-rejection" });
    expect(facts.wrapper?.cliFailureKind).toBe("fixture-parse");
    expect(facts.wrapper?.evidenceError).toBeNull();
    // No expectation is recorded here, so the rejection still fails the matrix.
    expect(result.cells[0]!.wrapperClassification).toBe("unexpected-failure");
    expect(result.cells[0]!.wrapperReason).toContain('unsupported XDR type name "LedgerEntry"');
  });

  it("does not let a CLI pass hide a failing or incomplete Action-wrapper cell", () => {
    const failedWrapper = setup({ protocol: 30, wrapper: "fail-report" });
    expect(failedWrapper.result.cells[0]!.classification).toBe("supported");
    expect(failedWrapper.result.cells[0]!.wrapperClassification).toBe("unexpected-failure");
    expect(failedWrapper.result.hasFailures).toBe(true);

    const missingReport = setup({ protocol: 30, wrapper: "missing-report" });
    expect(missingReport.result.cells[0]!.classification).toBe("supported");
    expect(missingReport.result.cells[0]!.wrapperClassification).toBe("infrastructure");
    expect(missingReport.result.hasFailures).toBe(true);

    const wrongProtocol = setup({ protocol: 30, wrapper: "protocol-mismatch" });
    expect(wrongProtocol.result.cells[0]!.wrapperClassification).toBe("infrastructure");
  });
});

describe("compat-matrix-results CLI argument validation and help (#817)", () => {
  const scriptPath = path.resolve(__dirname, "..", "..", "scripts", "compat-matrix-results.mjs");

  function runCli(args: string[], cwd?: string) {
    return spawnSync(process.execPath, [scriptPath, ...args], {
      cwd: cwd ?? temporaryDirectory(),
      encoding: "utf8",
      env: { ...process.env },
    });
  }

  it("parses supported modes and help flags", () => {
    expect(parseCliArgs(["cell"])).toEqual({ help: false, mode: "cell" });
    expect(parseCliArgs(["collect"])).toEqual({ help: false, mode: "collect" });
    expect(parseCliArgs(["--help"])).toEqual({ help: true, mode: null });
    expect(parseCliArgs(["-h"])).toEqual({ help: true, mode: null });
    expect(parseCliArgs(["cell", "--help"])).toEqual({ help: true, mode: null });
    expect(parseCliArgs(["collect", "-h"])).toEqual({ help: true, mode: null });
  });

  it("rejects unknown flags, unexpected positional arguments, and missing or invalid modes in parseCliArgs", () => {
    expect(() => parseCliArgs([])).toThrow(/Expected 'cell' or 'collect' mode.*Usage:/);
    expect(() => parseCliArgs(["invalid"])).toThrow(/Expected 'cell' or 'collect' mode.*Usage:/);
    expect(() => parseCliArgs(["--unknown"])).toThrow(/Unknown option "--unknown".*Usage:/);
    expect(() => parseCliArgs(["cell", "--verbose"])).toThrow(/Unknown option "--verbose".*Usage:/);
    expect(() => parseCliArgs(["collect", "-x"])).toThrow(/Unknown option "-x".*Usage:/);
    expect(() => parseCliArgs(["cell", "extra"])).toThrow(/Unexpected positional argument "extra".*Usage:/);
    expect(() => parseCliArgs(["collect", "extra1", "extra2"])).toThrow(/Unexpected positional argument "extra1".*Usage:/);
    expect(() => parseCliArgs(["cell", "collect"])).toThrow(/Unexpected positional argument "collect".*Usage:/);
  });

  it.each(["--help", "-h"])("prints usage and exits 0 for %s without processing results", (flag) => {
    const cwd = temporaryDirectory();
    const res = runCli([flag], cwd);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain(CLI_USAGE.trimEnd());
    expect(res.stderr).toBe("");
    expect(existsSync(path.join(cwd, "compat-matrix.json"))).toBe(false);
  });

  it("prints usage and exits 0 for mode followed by --help without running the mode", () => {
    const cwd = temporaryDirectory();
    const res = runCli(["collect", "--help"], cwd);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("Usage:");
    expect(res.stderr).toBe("");
    expect(existsSync(path.join(cwd, "compat-matrix.json"))).toBe(false);
  });

  it("exits non-zero with a usage hint for unknown flags", () => {
    const cwd = temporaryDirectory();
    const res = runCli(["cell", "--bogus"], cwd);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('Unknown option "--bogus"');
    expect(res.stderr).toContain("Usage:");
    expect(res.stdout).toBe("");
  });

  it("exits non-zero with a usage hint for unexpected positional arguments", () => {
    const cwd = temporaryDirectory();
    const res = runCli(["collect", "unexpected-arg"], cwd);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('Unexpected positional argument "unexpected-arg"');
    expect(res.stderr).toContain("Usage:");
    expect(res.stdout).toBe("");
    expect(existsSync(path.join(cwd, "compat-matrix.json"))).toBe(false);
  });

  it("exits non-zero with a usage hint when no mode is provided", () => {
    const cwd = temporaryDirectory();
    const res = runCli([], cwd);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("Expected 'cell' or 'collect' mode");
    expect(res.stderr).toContain("Usage:");
  });
});

describe("compat script JSDoc and .d.mts declaration synchronization (#813)", () => {
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    allowJs: true,
    checkJs: false,
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    skipLibCheck: true,
    types: ["node"],
    noEmit: true,
  };

  function assertModuleMatchesDeclaration(
    mjsRelativePath: string,
    dmtsRelativePath: string,
    runtimeModule: Record<string, unknown>,
  ) {
    const repoRoot = path.resolve(__dirname, "..", "..");
    const mjsPath = path.join(repoRoot, mjsRelativePath);
    const dmtsPath = path.join(repoRoot, dmtsRelativePath);

    const jsProgram = ts.createProgram([mjsPath], compilerOptions);
    const jsDiagnostics = ts.getPreEmitDiagnostics(jsProgram).filter(
      (diag) => diag.file?.fileName === mjsPath || diag.file?.fileName.endsWith("classify-compat.mjs"),
    );
    expect(
      jsDiagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
    ).toEqual([]);

    const dtsProgram = ts.createProgram([dmtsPath], compilerOptions);
    const dtsDiagnostics = ts.getPreEmitDiagnostics(dtsProgram);
    expect(
      dtsDiagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")),
    ).toEqual([]);

    const jsChecker = jsProgram.getTypeChecker();
    const dtsChecker = dtsProgram.getTypeChecker();
    const jsSource = jsProgram.getSourceFile(mjsPath);
    const dtsSource = dtsProgram.getSourceFile(dmtsPath);
    expect(jsSource).toBeDefined();
    expect(dtsSource).toBeDefined();

    const jsExports = jsChecker
      .getExportsOfModule(jsChecker.getSymbolAtLocation(jsSource!)!)
      .filter((sym) => (sym.flags & ts.SymbolFlags.Value) !== 0)
      .map((sym) => sym.name)
      .sort();
    const dtsExports = dtsChecker
      .getExportsOfModule(dtsChecker.getSymbolAtLocation(dtsSource!)!)
      .filter((sym) => (sym.flags & ts.SymbolFlags.Value) !== 0)
      .map((sym) => sym.name)
      .sort();
    const runtimeExports = Object.keys(runtimeModule).sort();

    expect(dtsExports).toEqual(runtimeExports);
    expect(jsExports).toEqual(runtimeExports);

    for (const exportName of runtimeExports) {
      const jsSym = jsChecker
        .getExportsOfModule(jsChecker.getSymbolAtLocation(jsSource!)!)
        .find((s) => s.name === exportName)!;
      const dtsSym = dtsChecker
        .getExportsOfModule(dtsChecker.getSymbolAtLocation(dtsSource!)!)
        .find((s) => s.name === exportName)!;
      const jsType = jsChecker.getTypeOfSymbolAtLocation(jsSym, jsSource!);
      const dtsType = dtsChecker.getTypeOfSymbolAtLocation(dtsSym, dtsSource!);
      const jsSig = jsType.getCallSignatures()[0];
      const dtsSig = dtsType.getCallSignatures()[0];
      if (!jsSig && !dtsSig) {
        continue;
      }
      expect(jsSig, `${exportName} JS call signature`).toBeDefined();
      expect(dtsSig, `${exportName} .d.mts call signature`).toBeDefined();
      expect(
        dtsSig!.parameters.length,
        `${exportName} parameter count`,
      ).toBe(jsSig!.parameters.length);
      for (let i = 0; i < jsSig!.parameters.length; i++) {
        const jsParam = jsSig!.parameters[i]!;
        const dtsParam = dtsSig!.parameters[i]!;
        if (!/^__\d+$/.test(jsParam.name)) {
          expect(dtsParam.name, `${exportName} param[${i}] name`).toBe(jsParam.name);
        }
        expect(
          Boolean(dtsParam.flags & ts.SymbolFlags.Optional),
          `${exportName} param[${i}] optionality`,
        ).toBe(Boolean(jsParam.flags & ts.SymbolFlags.Optional));
      }
      expect(
        dtsChecker.typeToString(dtsSig!.getReturnType()),
        `${exportName} return type`,
      ).toBe(jsChecker.typeToString(jsSig!.getReturnType()));
    }
  }

  it("keeps scripts/classify-compat.mjs exports and signatures synchronized with .d.mts", () => {
    assertModuleMatchesDeclaration(
      "scripts/classify-compat.mjs",
      "scripts/classify-compat.d.mts",
      classifyCompatModule,
    );
  });

  it("keeps scripts/compat-matrix-results.mjs exports and signatures synchronized with .d.mts", () => {
    assertModuleMatchesDeclaration(
      "scripts/compat-matrix-results.mjs",
      "scripts/compat-matrix-results.d.mts",
      compatMatrixResultsModule,
    );
  });

  it("supports optional parameters declared in compat-matrix-results.d.mts at runtime", () => {
    const evidenceDir = temporaryDirectory();
    const facts = createCellFacts({ evidenceDir });
    expect(facts.schemaVersion).toBe(1);
    expect(facts.evidenceError).toBe("The CLI report is missing or empty.");

    const written = writeCellFacts({ evidenceDir });
    expect(written.schemaVersion).toBe(1);

    const reportResult = collectResults({
      matrixJson: matrix(),
      prepareResult: "success",
      matrixResult: "success",
    });
    expect(reportResult.expectedCellCount).toBe(1);
    expect(reportResult.hasFailures).toBe(true);
  });
});
