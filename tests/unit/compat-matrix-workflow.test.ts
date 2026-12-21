import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.join(__dirname, "..", "..");
const WORKFLOW = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/compat-matrix.yml"), "utf8");
const WRAPPER_SCRIPT = path.join(REPO_ROOT, "scripts", "run-matrix-action-wrapper.mjs");

describe("offline compatibility matrix workflow (#784, #785)", () => {
  it("declares a validated protocol dispatch input and preserves the Protocol 28 default", () => {
    expect(WORKFLOW).toMatch(/workflow_dispatch:\s*\n\s+inputs:/);
    expect(WORKFLOW).toMatch(/\n\s+protocol:/);
    expect(WORKFLOW).toContain('default: "28"');
    expect(WORKFLOW).toContain("PROTOCOL: ${{ github.event.inputs['protocol'] || '28' }}");
  });

  it("selects fixtures/protocol-30 with --protocol 30 and keeps RPC/Soroban disabled", () => {
    expect(WORKFLOW).toContain('fixtures_dir="fixtures/protocol-${protocol}"');
    expect(WORKFLOW).toContain('--protocol "$protocol"');
    expect(WORKFLOW).toContain("offline-protocol-30.stellar-canary.toml");
    expect(WORKFLOW).toContain("PROTOCOL: ${{ matrix.protocol }}");
    expect(fs.readFileSync(path.join(REPO_ROOT, "tests/fixtures/real-engine/offline-protocol-30.stellar-canary.toml"), "utf8")).toMatch(/protocol = 30[\s\S]*xdr = true[\s\S]*rpc = false[\s\S]*soroban = false/);
    expect(WORKFLOW).not.toMatch(/rpc\s*=\s*true|soroban\s*=\s*true/);
  });

  it("runs the Action wrapper per cell and records wrapper evidence/classifications separately", () => {
    expect(WORKFLOW).toContain("Run offline Action-wrapper check");
    expect(WORKFLOW).toContain("node scripts/run-matrix-action-wrapper.mjs");
    expect(WORKFLOW).toContain("WRAPPER_OUTCOME: ${{ steps.run-action-wrapper.outcome }}");
    expect(WORKFLOW).toContain("ACTION_ENTRY: ${{ github.workspace }}/dist/index.js");
  });

  it("wrapper harness rejects an unsupported protocol before running anything", () => {
    const result = spawnSync(process.execPath, [WRAPPER_SCRIPT], {
      env: { ...process.env, MATRIX_PROTOCOL: "29", WRAPPER_EVIDENCE_DIR: os.tmpdir() },
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Unsupported MATRIX_PROTOCOL");
  });

  it.skipIf(process.platform === "win32")("records the report and status from @actions/core heredoc outputs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wrapper-outputs-"));
    try {
      const binary = path.join(dir, "stellar-canary");
      fs.writeFileSync(binary, "#!/bin/sh\necho 'stellar-canary 0.3.0'\n", { mode: 0o755 });
      const report = path.join(dir, "report.json");
      fs.writeFileSync(report, '{"status":"pass"}');
      const entry = path.join(dir, "action.cjs");
      fs.writeFileSync(
        entry,
        `const fs = require("fs");
         const block = (n, v) => n + "<<ghadelimiter_x\\n" + v + "\\nghadelimiter_x\\n";
         fs.appendFileSync(process.env.GITHUB_OUTPUT, block("status", "pass") + block("report", ${JSON.stringify(report)}));`,
      );
      const evidence = path.join(dir, "evidence");
      const result = spawnSync(process.execPath, [WRAPPER_SCRIPT], {
        env: {
          ...process.env,
          MATRIX_PROTOCOL: "28",
          STELLAR_CANARY_BIN: binary,
          WRAPPER_EVIDENCE_DIR: evidence,
          WRAPPER_WORKSPACE: REPO_ROOT,
          MATRIX_PACK_DIR: dir,
          ACTION_ENTRY: entry,
        },
        encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(path.join(evidence, "wrapper-status.txt"), "utf8").trim()).toBe("pass");
      expect(fs.readFileSync(path.join(evidence, "wrapper-report.json"), "utf8")).toBe('{"status":"pass"}');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
