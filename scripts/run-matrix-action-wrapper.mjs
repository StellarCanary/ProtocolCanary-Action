import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

const protocol = String(process.env.MATRIX_PROTOCOL ?? "28").trim();
if (protocol !== "28" && protocol !== "30") {
  console.error(`Unsupported MATRIX_PROTOCOL ${JSON.stringify(protocol)}; expected 28 or 30.`);
  process.exit(1);
}

const workspace = process.env.WRAPPER_WORKSPACE || process.cwd();
const binary = process.env.STELLAR_CANARY_BIN;
const evidenceDir = process.env.WRAPPER_EVIDENCE_DIR;
const packDir = process.env.MATRIX_PACK_DIR || path.join(workspace, "fixtures", `protocol-${protocol}`);
const actionEntry = process.env.ACTION_ENTRY || path.join(workspace, "dist", "index.js");
const configPath =
  process.env.WRAPPER_CONFIG ||
  path.join(
    workspace,
    "tests",
    "fixtures",
    "real-engine",
    protocol === "30" ? "offline-protocol-30.stellar-canary.toml" : "offline.stellar-canary.toml",
  );

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!binary || !existsSync(binary)) fail(`STELLAR_CANARY_BIN is missing or does not exist: ${String(binary)}`);
if (!evidenceDir) fail("WRAPPER_EVIDENCE_DIR is required");
if (!existsSync(actionEntry)) fail(`Action entrypoint does not exist: ${actionEntry}`);
if (!existsSync(packDir)) fail(`Fixture pack directory does not exist: ${packDir}`);
if (!existsSync(configPath)) fail(`Offline config does not exist: ${configPath}`);

const evidence = (name) => path.join(evidenceDir, name);
mkdirSync(evidenceDir, { recursive: true });

const versionResult = spawnSync(binary, ["version"], { encoding: "utf8" });
const versionMatch = versionResult.status === 0 ? /(\d+\.\d+\.\d+)/.exec(versionResult.stdout ?? "") : null;
if (!versionMatch) {
  fail(`The engine binary did not report a semantic version: ${versionResult.stderr || versionResult.stdout || "no output"}`);
}
const version = versionMatch[1];

/**
 * Reads a GITHUB_OUTPUT file. `@actions/core` writes each output as a
 * `name<<delimiter` block; `name=value` lines are the other documented form.
 *
 * @param {string} text
 * @returns {Map<string, string>}
 */
function parseOutputFile(text) {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const outputs = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const block = /^([^=<]+)<<(.+)$/.exec(lines[i]);
    if (block) {
      const value = [];
      for (i += 1; i < lines.length && lines[i] !== block[2]; i += 1) value.push(lines[i]);
      outputs.set(block[1], value.join("\n"));
      continue;
    }
    const equals = lines[i].indexOf("=");
    if (equals > 0) outputs.set(lines[i].slice(0, equals), lines[i].slice(equals + 1));
  }
  return outputs;
}

const workDir = mkdtempSync(path.join(os.tmpdir(), "canary-matrix-wrapper-"));
const runnerTemp = path.join(workDir, "runner-temp");
const cargoHome = path.join(workDir, "cargo-home");
const binDir = path.join(runnerTemp, "stellar-canary-action", "bin");
const outputPath = path.join(workDir, "github-output");
const summaryPath = path.join(workDir, "github-summary.md");
mkdirSync(binDir, { recursive: true });
mkdirSync(cargoHome, { recursive: true });
writeFileSync(outputPath, "", "utf8");
writeFileSync(summaryPath, "", "utf8");

const exeName = process.platform === "win32" ? "stellar-canary.exe" : "stellar-canary";
const destBinary = path.join(binDir, exeName);
copyFileSync(binary, destBinary);
if (process.platform !== "win32") chmodSync(destBinary, 0o755);
const digest = createHash("sha256").update(readFileSync(destBinary)).digest("hex");
writeFileSync(path.join(binDir, "stellar-canary.sha256"), `${digest}\n`, { mode: 0o600 });
writeFileSync(path.join(binDir, "stellar-canary.origin"), "source-build\n", { mode: 0o600 });

const childEnv = { ...process.env };
for (const key of Object.keys(childEnv)) {
  if (key.startsWith("INPUT_")) delete childEnv[key];
}
Object.assign(childEnv, {
  CARGO_HOME: cargoHome,
  RUNNER_TEMP: runnerTemp,
  GITHUB_OUTPUT: outputPath,
  GITHUB_STEP_SUMMARY: summaryPath,
  "INPUT_NETWORK-PASSPHRASE": "\u0001",
  INPUT_PROTOCOL: protocol,
  INPUT_CONFIG: configPath,
  "INPUT_FIXTURES-DIR": packDir,
  INPUT_VERSION: version,
  "INPUT_UPLOAD-REPORT": "false",
  INPUT_ANNOTATIONS: "true",
  "INPUT_TIMEOUT-MINUTES": "2",
});

try {
  const result = spawnSync(process.execPath, [actionEntry], {
    cwd: workDir,
    env: childEnv,
    encoding: "utf8",
    timeout: 300_000,
  });
  const exitCode = result.error ? 127 : (result.status ?? 1);
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? `${result.error ? `${result.error.message}\n` : ""}${result.stderr ?? ""}`;
  const outputText = existsSync(outputPath) ? readFileSync(outputPath, "utf8") : "";
  const summaryText = existsSync(summaryPath) ? readFileSync(summaryPath, "utf8") : "";

  const outputs = parseOutputFile(outputText);
  const statusOutput = (outputs.get("status") ?? "").trim();
  const reportPath = (outputs.get("report") ?? "").trim();

  writeFileSync(evidence("wrapper-exit-code.txt"), `${exitCode}\n`, "utf8");
  writeFileSync(evidence("wrapper-status.txt"), `${statusOutput}\n`, "utf8");
  writeFileSync(evidence("wrapper-summary.md"), summaryText, "utf8");
  writeFileSync(evidence("wrapper-outputs.txt"), outputText, "utf8");
  writeFileSync(evidence("wrapper-stdout.log"), stdout, "utf8");
  writeFileSync(evidence("wrapper-stderr.log"), stderr, "utf8");
  const reportDest = evidence("wrapper-report.json");
  if (reportPath && existsSync(reportPath)) {
    copyFileSync(reportPath, reportDest);
  } else {
    writeFileSync(reportDest, "", "utf8");
  }
} catch (error) {
  writeFileSync(evidence("wrapper-harness-error.txt"), `${error instanceof Error ? error.stack : String(error)}\n`, "utf8");
  console.error(`Action-wrapper harness failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
