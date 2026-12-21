import * as fs from "node:fs";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * #366: structural validation for the maintained reusable workflow.
 *
 * The repository has no YAML parser dependency (and adding one would change
 * the lockfile for a single test), so this test validates the workflow with a
 * small indentation-aware reader. It fails closed: an input without a
 * workflow_call-legal `type`, an output without a value, or a `permissions`
 * block that grants more than `contents: read` all fail the suite under
 * `npm test`.
 */
const WORKFLOW_PATH = path.join(__dirname, "..", "..", ".github", "workflows", "reusable-canary-check.yml");
const SOURCE = fs.readFileSync(WORKFLOW_PATH, "utf8");
const LINES = SOURCE.split(/\r?\n/);

/** Types accepted by the `workflow_call` input schema. */
const WORKFLOW_CALL_INPUT_TYPES = new Set(["string", "number", "boolean"]);

interface Block {
  readonly name: string;
  readonly lines: readonly string[];
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

/** Collects `key:` blocks at exactly `parentIndent`, keeping each block's own
 * (still indented) lines for recursive inspection. */
function collectChildren(lines: readonly string[], parentIndent: number): Block[] {
  const children: Block[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || indentOf(line) !== parentIndent || !trimmed.endsWith(":")) {
      index += 1;
      continue;
    }
    const block: string[] = [];
    let next = index + 1;
    while (next < lines.length) {
      const candidate = lines[next] ?? "";
      if (candidate.trim() !== "" && indentOf(candidate) <= parentIndent) {
        break;
      }
      block.push(candidate);
      next += 1;
    }
    children.push({ name: trimmed.slice(0, -1), lines: block });
    index = next;
  }
  return children;
}

/** Reads the scalar `key: value` fields inside a block. */
function fieldsOf(lines: readonly string[]): Map<string, string> {
  const fields = new Map<string, string>();
  for (const line of lines) {
    const match = /^\s*([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (match !== null) {
      fields.set(match[1] ?? "", (match[2] ?? "").trim());
    }
  }
  return fields;
}

function topLevel(): Block[] {
  return collectChildren(LINES, 0);
}

function child(blocks: readonly Block[], name: string): Block {
  const found = blocks.find((block) => block.name === name);
  if (found === undefined) {
    throw new Error(`Workflow is missing the "${name}" block.`);
  }
  return found;
}

const TOP = topLevel();
const WORKFLOW_CALL = child(collectChildren(child(TOP, "on").lines, 2), "workflow_call");
const WORKFLOW_CALL_CHILDREN = collectChildren(WORKFLOW_CALL.lines, 4);
const INPUTS = collectChildren(child(WORKFLOW_CALL_CHILDREN, "inputs").lines, 6);
const OUTPUTS = collectChildren(child(WORKFLOW_CALL_CHILDREN, "outputs").lines, 6);
const JOB = child(collectChildren(child(TOP, "jobs").lines, 2), "canary");

describe("reusable-canary-check workflow (#366)", () => {
  it("is declared as a reusable workflow_call workflow", () => {
    const triggers = collectChildren(child(TOP, "on").lines, 2).map((block) => block.name);
    expect(triggers).toEqual(["workflow_call"]);
    expect(WORKFLOW_CALL.lines.length).toBeGreaterThan(0);
  });

  it("declares the documented typed inputs", () => {
    expect(INPUTS.map((input) => input.name)).toEqual([
      "project-root",
      "protocol",
      "fixtures-version",
      "fail-on-warning",
      "baseline-report",
      "version",
      "strict-integrity",
    ]);

    for (const input of INPUTS) {
      const fields = fieldsOf(input.lines);
      const type = fields.get("type");
      expect(type, `input "${input.name}" must declare a type`).toBeDefined();
      expect(
        WORKFLOW_CALL_INPUT_TYPES.has(type ?? ""),
        `input "${input.name}" declares "${type}", which the workflow_call schema does not accept`,
      ).toBe(true);
      expect(fields.get("required"), `input "${input.name}" must declare required`).toBeDefined();
      expect(fields.get("default"), `input "${input.name}" must declare a default`).toBeDefined();
    }
  });

  it("applies sensible defaults", () => {
    const defaults = new Map(INPUTS.map((input) => [input.name, fieldsOf(input.lines).get("default") ?? ""]));
    expect(defaults.get("project-root")).toBe('"."');
    expect(defaults.get("protocol")).toBe("28");
    expect(defaults.get("fixtures-version")).toBe('""');
    expect(defaults.get("fail-on-warning")).toBe("false");
    expect(defaults.get("baseline-report")).toBe('""');
  });

  it("exposes report-path, diff-verdict and exit-code outputs wired to the job", () => {
    expect(OUTPUTS.map((output) => output.name)).toEqual(["report-path", "diff-verdict", "exit-code"]);
    for (const output of OUTPUTS) {
      expect(fieldsOf(output.lines).get("value"), `output "${output.name}" needs a value`).toContain(
        "jobs.canary.outputs.",
      );
    }
  });

  it("enforces read-only permissions at the workflow and job level", () => {
    const workflowPermissions = fieldsOf(child(TOP, "permissions").lines);
    expect([...workflowPermissions.entries()]).toEqual([["contents", "read"]]);

    const jobPermissions = fieldsOf(child(collectChildren(JOB.lines, 4), "permissions").lines);
    expect([...jobPermissions.entries()]).toEqual([["contents", "read"]]);

    // No step anywhere may request anything beyond contents: read.
    for (const line of LINES) {
      if (/^\s*(contents|actions|checks|issues|packages|pull-requests|statuses|security-events):/.test(line)) {
        expect(line.trim()).toBe("contents: read");
      }
    }
  });

  it("passes the declared inputs and token through to the Action without duplicating warning policy", () => {
    expect(SOURCE).toContain("uses: StellarCanary/ProtocolCanary-Action@v1");
    expect(SOURCE).toContain("protocol: ${{ inputs.protocol }}");
    expect(SOURCE).toContain("config: ${{ steps.paths.outputs.config }}");
    expect(SOURCE).toContain("fixtures-dir: ${{ steps.paths.outputs.fixtures-dir }}");
    expect(SOURCE).toContain("fixtures-pack-version: ${{ inputs.fixtures-version }}");
    expect(SOURCE).toContain("fail-on-warning: ${{ inputs.fail-on-warning }}");
    expect(SOURCE).toContain("baseline-report: ${{ inputs.baseline-report }}");
    expect(SOURCE).toContain("github-token: ${{ secrets.github-token || github.token }}");
    expect(SOURCE).toContain("BASELINE_REPORT: ${{ inputs.baseline-report }}");

    // Warning failure policy and GitHub token handling belong to the Action inputs,
    // not duplicated shell verdict logic or an env substitute.
    expect(SOURCE).not.toContain("FAIL_ON_WARNING:");
    expect(SOURCE).not.toContain("GITHUB_TOKEN:");
    expect(SOURCE).not.toMatch(/working-directory:\s*\$\{\{/);
  });

  it("asserts input parity between action.yml and reusable workflow inputs (#608)", () => {
    const actionPath = path.join(__dirname, "..", "..", "action.yml");
    const actionSource = fs.readFileSync(actionPath, "utf8");
    const actionLines = actionSource.split(/\r?\n/);
    const actionTop = collectChildren(actionLines, 0);
    const actionInputs = collectChildren(child(actionTop, "inputs").lines, 2);
    const actionInputNames = new Set(actionInputs.map((i) => i.name));

    const workflowInputNames = new Set(INPUTS.map((i) => i.name));

    // Runner-internal / action-specific inputs that are managed by the runner environment
    // or mapped under alternate names by the reusable workflow wrapper
    const RUNNER_INTERNAL_ALLOWLIST = new Set([
      "working-directory", // exposed as project-root
      "fixtures-pack-version", // exposed as fixtures-version
      "fixtures-dir", // computed dynamically from project-root
      "config", // discovered in project-root
      "version",
      "allow-empty",
      "annotations",
      "cache-dir",
      "diagnostics",
      "engine-env-passthrough",
      "fixture",
      "fixtures-pack-protocol",
      "generate-receipt",
      "github-token",
      "junit-report",
      "live-cache-ttl-seconds",
      "max-concurrency",
      "network",
      "network-passphrase",
      "no-cache",
      "offline",
      "pr-comment",
      "report-retention-days",
      "rpc-max-retries",
      "rpc-retry-delay-ms",
      "rpc-timeout-seconds",
      "rpc-url",
      "strict-integrity",
      "surface",
      "timeout-minutes",
      "upload-report",
    ]);

    // Every action input must be exposed in the reusable workflow or accounted for in the allowlist
    for (const name of actionInputNames) {
      const isExposed = workflowInputNames.has(name);
      const isAllowedInternal = RUNNER_INTERNAL_ALLOWLIST.has(name);
      expect(
        isExposed || isAllowedInternal,
        `Action input '${name}' is neither exposed in reusable-canary-check.yml nor listed in RUNNER_INTERNAL_ALLOWLIST`,
      ).toBe(true);
    }

    // Verify types and defaults for shared inputs
    const stripQuotes = (s?: string): string => (s ?? "").replace(/^["']|["']$/g, "").trim();
    for (const input of INPUTS) {
      const workflowFields = fieldsOf(input.lines);
      const actionInput = actionInputs.find((i) => i.name === input.name);
      if (actionInput) {
        const actionFields = fieldsOf(actionInput.lines);
        if (actionFields.has("default") && workflowFields.has("default")) {
          expect(stripQuotes(workflowFields.get("default"))).toBe(stripQuotes(actionFields.get("default")));
        }
      }
    }
  });
});

/**
 * #457: the stamped-release model. A caller's pin of the reusable workflow
 * must select the Action version the model promises, so three artifacts have
 * to agree: the workflow's Action reference (the stamp template), the release
 * workflow's stamping step, and the documentation of the guarantee. A change
 * to any one of them that the others do not follow fails here.
 */
describe("stamped-release Action reference (#457)", () => {
  const RELEASE_PATH = path.join(__dirname, "..", "..", ".github", "workflows", "release.yml");
  const DOCS_PATH = path.join(__dirname, "..", "..", "docs", "reusable-workflow.md");
  const release = fs.readFileSync(RELEASE_PATH, "utf8");
  const docs = fs.readFileSync(DOCS_PATH, "utf8");

  it("keeps the main-branch Action reference as the single @v1 stamp template", () => {
    const refs = SOURCE.split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => /^uses:\s+StellarCanary\/ProtocolCanary-Action@/.test(line));
    expect(refs).toEqual(["uses: StellarCanary/ProtocolCanary-Action@v1"]);
  });

  it("stamps exactly that reference with the release commit, expression-free", () => {
    // The sed target names the same repository/ref the template declares.
    expect(release).toContain("StellarCanary/ProtocolCanary-Action@");
    // The stamp writes a literal SHA plus an idempotency marker ...
    expect(release).toContain("${RELEASE_COMMIT} # release-stamp: ${RELEASE_TAG}");
    // ... verified after the rewrite ...
    expect(release).toContain("does not reference the release commit");
    // ... and the release tag moves to the stamped commit, with the
    // existing major-tag step then following the (moved) release tag.
    expect(release).toMatch(/git tag -fa "\$RELEASE_TAG"/);
    expect(release).toMatch(/git push origin "refs\/tags\/\$\{RELEASE_TAG\}" --force/);
    // No `uses:` value anywhere may be built from an expression.
    expect(release).not.toMatch(/^\s*-?\s*uses:.*\$\{/m);
  });

  it("cannot loop: an already-stamped workflow is skipped", () => {
    expect(release).toContain('grep -q "# release-stamp: ${RELEASE_TAG}"');
    expect(release).toContain("is already stamped for");
  });

  it("documents what each caller pin guarantees", () => {
    expect(docs).toContain("What your pin guarantees (#457)");
    expect(docs).toContain("stamp template");
    expect(docs).toContain("# release-stamp:");
    expect(docs).toMatch(/exact release tag \(`@v2\.0\.0`\)/);
    expect(docs).toContain("The stamped commit is not on `main`");
    expect(docs).toContain("contents: write");
  });
});

describe("reusable workflow input defaults", () => {
  // A quoted default on a boolean input makes GitHub reject the whole file
  // (startup_failure), which no job-level test can observe.
  it("gives every boolean input an unquoted boolean default", () => {
    const booleans = SOURCE.split(/\r?\n(?= {6}[\w-]+:\r?\n)/).filter((block) => /^ {8}type: boolean$/m.test(block));
    expect(booleans.length).toBeGreaterThan(0);
    for (const block of booleans) {
      const value = /^ {8}default: (.*)$/m.exec(block)?.[1];
      if (value !== undefined) expect(value, block.split("\n")[0]).toMatch(/^(true|false)$/);
    }
  });
});
