import * as fs from "node:fs";
import * as path from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

/**
 * #408: Workflow security and pinning policy tests.
 *
 * All GitHub Actions workflow files in .github/workflows/ must follow two
 * repository security rules:
 *
 *  1. Top-level permissions block: every workflow must explicitly declare
 *     top-level `permissions:` (e.g. `contents: read`) to prevent inheriting
 *     broad default repository permissions.
 *
 *  2. Full commit SHA pinning: every external `uses:` action reference must be
 *     pinned to a 40-character hexadecimal commit SHA. Local `./` and `$/`
 *     references within this repository are excluded.
 */
const REPO_ROOT = path.join(__dirname, "..", "..");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");

function getWorkflowFiles(): { filename: string; filepath: string; content: string }[] {
  const discovered: { filename: string; filepath: string }[] = [];
  function visit(directory: string): void {
    const entries = fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const filepath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(filepath);
      } else if (entry.isFile() && (entry.name.endsWith(".yml") || entry.name.endsWith(".yaml"))) {
        discovered.push({
          filename: path.relative(WORKFLOWS_DIR, filepath).split(path.sep).join("/"),
          filepath,
        });
      }
    }
  }
  visit(WORKFLOWS_DIR);
  return discovered.map((entry) => ({
    ...entry,
    content: fs.readFileSync(entry.filepath, "utf8"),
  }));
}

describe("workflow security and pinning policy (#408)", () => {
  const workflows = getWorkflowFiles();

  it("finds workflow files recursively in .github/workflows", () => {
    expect(workflows.length).toBeGreaterThan(0);
    const filenames = workflows.map((workflow) => workflow.filename);
    expect(filenames).toContain("ci.yml");
    expect(filenames).toContain("examples/matrix-check.yml");
    expect(filenames).toContain("examples/matrix-aggregation.yml");
  });

  describe("top-level permissions key", () => {
    for (const { filename, content } of workflows) {
      it(`${filename} declares an explicit top-level permissions block`, () => {
        // Must declare a line starting with `permissions:` at root (no leading spaces)
        const hasTopLevelPermissions = /^permissions:\s*(?:#.*)?$/m.test(content) || /^permissions:\s*\S+/m.test(content);
        expect(hasTopLevelPermissions, `${filename} is missing a top-level permissions: block`).toBe(true);
      });
    }
  });

  describe("action reference SHA pinning", () => {
    for (const { filename, content } of workflows) {
      it(`pins all external uses in ${filename} to 40-character commit SHAs`, () => {
        const lines = content.split(/\r?\n/);
        const SHA_REGEX = /^[0-9a-f]{40}$/i;

        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i] ?? "";
          const usesMatch = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(line);
          if (!usesMatch) {
            continue;
          }

          const ref = usesMatch[1] ?? "";

          // Exclude local relative references (./... or $/...) and reusable workflows in the same repo
          if (ref.startsWith("./") || ref.startsWith("$/")) {
            continue;
          }

          // Expected format: <owner>/<repo>[/path]@<ref>
          const atIndex = ref.indexOf("@");
          expect(atIndex, `Line ${i + 1} in ${filename}: 'uses: ${ref}' is missing '@'`).toBeGreaterThan(0);

          const actionTarget = ref.slice(0, atIndex);
          const versionRef = ref.slice(atIndex + 1);

          // If the reusable workflow references this repo's own floating tag (@v1), check if it's explicitly justified
          if (actionTarget === "StellarCanary/ProtocolCanary-Action") {
            // Documented exception for reusable workflow calling the action by release tag
            continue;
          }

          expect(
            SHA_REGEX.test(versionRef),
            `Line ${i + 1} in ${filename}: 'uses: ${ref}' must be pinned to a 40-character commit SHA (got '${versionRef}')`,
          ).toBe(true);
        }
      });
    }
  });
});

/**
 * Issue #618: job-level permission audit.
 *
 * A workflow-level `permissions:` block is not a ceiling. GitHub lets a job
 * replace it with its own `permissions:` block, so a job can grant itself a
 * write scope the workflow deliberately withheld. The #408 suite above only
 * proves every workflow declares *some* top-level permissions; these tests
 * prove no job widens the token beyond a reviewed, cataloged exception.
 *
 * The same audit covers checkout credential persistence: a checkout step
 * without `persist-credentials: false` leaves the token in the workspace's
 * `.git/config` for any later step (including fork-controlled code) to read.
 *
 * Workflows are parsed with the `yaml` devDependency already used elsewhere in
 * the suite, not with line-oriented regexes, so nested `permissions:` and
 * `with:` blocks cannot be confused with the top-level ones. The files under
 * `.github/workflows/examples/` are documentation copied by users, but they
 * are maintained workflow YAML in this repository, so both readers discover
 * them recursively and apply the same applicable policy checks.
 */
interface WorkflowStep {
  readonly name?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly if?: string;
  readonly shell?: string;
  readonly with?: Record<string, unknown>;
}

interface WorkflowStrategy {
  readonly "fail-fast"?: boolean;
  readonly matrix?: Record<string, unknown>;
}

interface WorkflowJob {
  readonly name?: string;
  readonly uses?: string;
  readonly "runs-on"?: string;
  readonly "timeout-minutes"?: number;
  readonly strategy?: WorkflowStrategy;
  readonly permissions?: Record<string, string>;
  readonly steps?: readonly WorkflowStep[];
}

interface WorkflowConcurrency {
  readonly group?: string;
  readonly "cancel-in-progress"?: boolean | string;
}

interface WorkflowDocument {
  readonly on?: Record<string, unknown>;
  readonly permissions?: Record<string, string>;
  readonly concurrency?: WorkflowConcurrency;
  readonly jobs?: Record<string, WorkflowJob>;
}

/**
 * Scopes that no job may ever receive, cataloged or not. The repository's
 * security model keeps the canary path off these capabilities entirely, and
 * the release/weekly jobs have no use for them either.
 */
const NEVER_GRANTED_WRITE_SCOPES: readonly string[] = ["actions", "pull-requests", "security-events"];

interface JobWriteException {
  readonly workflow: string;
  readonly job: string;
  readonly scopes: readonly string[];
  readonly justification: string;
}

/**
 * Reviewed job-level write grants. Anything not listed here must be read-only.
 * Adding an entry is a security decision, so each one records why the job
 * cannot do its work with a narrower token.
 */
const AUDITED_JOB_WRITE_EXCEPTIONS: readonly JobWriteException[] = [
  {
    workflow: "release.yml",
    job: "release",
    scopes: ["attestations", "contents", "id-token"],
    justification:
      "the publish job pushes the floating major tag and the release commit, signs build provenance, and publishes release assets",
  },
  {
    workflow: "weekly-live.yml",
    job: "track-failure",
    scopes: ["issues"],
    justification:
      "the main-only failure tracker (#420) opens, comments on and closes the single weekly-live issue; the job is gated on github.ref == 'refs/heads/main'",
  },
];

interface CheckoutCredentialException {
  readonly workflow: string;
  readonly job: string;
  readonly justification: string;
}

/**
 * Reviewed checkout steps that deliberately keep credentials in the workspace.
 * Everything else must set `persist-credentials: false`.
 */
const AUDITED_CHECKOUT_CREDENTIAL_EXCEPTIONS: readonly CheckoutCredentialException[] = [
  {
    workflow: "release.yml",
    job: "release",
    justification:
      "the publish job needs the repository credentials to push the floating major tag (documented `zizmor: ignore[artipacked]` on the step)",
  },
];

function parseWorkflow(filename: string, content: string): WorkflowDocument {
  const document = parse(content) as WorkflowDocument | null;
  expect(document, `${filename} is not a YAML mapping`).toBeTruthy();
  return document as WorkflowDocument;
}

function getDocumentJobIds(document: WorkflowDocument): string[] {
  return Object.keys(document.jobs ?? {});
}

/**
 * Line number of each job id under the top-level `jobs:` key. Parsed YAML
 * values carry no positions, and a policy failure has to point at the file
 * and line a reviewer can open, so the keys are located positionally.
 */
function getJobLineNumbers(content: string): Map<string, number> {
  const lines = content.split(/\r?\n/);
  const result = new Map<string, number>();
  const jobsIndex = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (jobsIndex === -1) {
    return result;
  }
  for (let i = jobsIndex + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/^\S/.test(line)) {
      break;
    }
    const match = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (match) {
      result.set(match[1] as string, i + 1);
    }
  }
  return result;
}

/** Line numbers of `uses: actions/checkout` occurrences in [start, end). */
function getCheckoutLineNumbers(content: string, start: number, end: number): number[] {
  const lines = content.split(/\r?\n/);
  const result: number[] = [];
  for (let i = start - 1; i < end - 1 && i < lines.length; i += 1) {
    if (/^\s*(?:-\s+)?uses:\s*actions\/checkout@/.test(lines[i] ?? "")) {
      result.push(i + 1);
    }
  }
  return result;
}

function isWriteScope(value: string | undefined): boolean {
  return value === "write";
}

describe("workflow job-level permissions and checkout credentials (#618)", () => {
  const workflows = getWorkflowFiles().map((workflow) => ({
    ...workflow,
    document: parseWorkflow(workflow.filename, workflow.content),
  }));

  it("catalogs every exception against a workflow and job that still exist", () => {
    for (const exception of AUDITED_JOB_WRITE_EXCEPTIONS) {
      const workflow = workflows.find((entry) => entry.filename === exception.workflow);
      expect(workflow, `write exception names unknown workflow ${exception.workflow}`).toBeTruthy();
      const job = workflow?.document.jobs?.[exception.job];
      expect(job, `write exception names no job ${exception.workflow}#${exception.job}`).toBeTruthy();
      const granted = Object.entries(job?.permissions ?? {})
        .filter(([, value]) => isWriteScope(value))
        .map(([scope]) => scope);
      for (const scope of exception.scopes) {
        expect(
          granted,
          `${exception.workflow}#${exception.job} no longer grants the cataloged '${scope}: write' scope; remove the stale exception`,
        ).toContain(scope);
      }
    }
    for (const exception of AUDITED_CHECKOUT_CREDENTIAL_EXCEPTIONS) {
      const workflow = workflows.find((entry) => entry.filename === exception.workflow);
      expect(workflow, `checkout exception names unknown workflow ${exception.workflow}`).toBeTruthy();
      const job = workflow?.document.jobs?.[exception.job];
      expect(job, `checkout exception names no job ${exception.workflow}#${exception.job}`).toBeTruthy();
      const checkouts = (job?.steps ?? []).filter((step) => step.uses?.startsWith("actions/checkout") === true);
      expect(
        checkouts.length,
        `${exception.workflow}#${exception.job} has no checkout step for its persisted-credentials exception to cover`,
      ).toBeGreaterThan(0);
    }
  });

  describe("job-level permissions", () => {
    for (const { filename, content, document } of workflows) {
      it(`${filename} grants write scopes only through the audited exception list`, () => {
        const jobLines = getJobLineNumbers(content);
        for (const jobId of getDocumentJobIds(document)) {
          const job = document.jobs?.[jobId];
          const line = jobLines.get(jobId) ?? 1;
          const location = `${filename}:${line} (job ${jobId})`;
          const exception = AUDITED_JOB_WRITE_EXCEPTIONS.find(
            (entry) => entry.workflow === filename && entry.job === jobId,
          );

          for (const [scope, value] of Object.entries(job?.permissions ?? {})) {
            if (!isWriteScope(value)) {
              continue;
            }
            expect(
              NEVER_GRANTED_WRITE_SCOPES,
              `${location} must never request '${scope}: write': the canary and release paths have no use for that capability`,
            ).not.toContain(scope);
            expect(
              exception?.scopes ?? [],
              `${location} requests unauthorized '${scope}: write'. Narrow it to read, or add a reviewed entry to AUDITED_JOB_WRITE_EXCEPTIONS with a justification`,
            ).toContain(scope);
          }
        }
      });
    }
  });

  describe("checkout credential persistence", () => {
    for (const { filename, content, document } of workflows) {
      it(`${filename} disables credential persistence on every checkout except cataloged exceptions`, () => {
        const jobLines = getJobLineNumbers(content);
        const jobIds = getDocumentJobIds(document);
        const lineCount = content.split(/\r?\n/).length + 1;
        for (let jobIndex = 0; jobIndex < jobIds.length; jobIndex += 1) {
          const jobId = jobIds[jobIndex] as string;
          const job = document.jobs?.[jobId];
          const start = jobLines.get(jobId) ?? 1;
          const nextJobId = jobIds[jobIndex + 1];
          const end = nextJobId !== undefined ? (jobLines.get(nextJobId) ?? lineCount) : lineCount;
          const checkoutSteps = (job?.steps ?? []).filter(
            (step) => step.uses?.startsWith("actions/checkout") === true,
          );
          if (checkoutSteps.length === 0) {
            continue;
          }

          const exception = AUDITED_CHECKOUT_CREDENTIAL_EXCEPTIONS.find(
            (entry) => entry.workflow === filename && entry.job === jobId,
          );
          if (exception !== undefined) {
            continue;
          }

          const checkoutLines = getCheckoutLineNumbers(content, start, end);
          checkoutSteps.forEach((step, stepIndex) => {
            const line = checkoutLines[stepIndex] ?? start;
            expect(
              step.with?.["persist-credentials"],
              `${filename}:${line} (job ${jobId}) checkout step must set 'persist-credentials: false' so the token never survives in .git/config`,
            ).toBe(false);
          });
        }
      });
    }
  });
});

describe("workflow concurrency groups (#818)", () => {
  const workflows = getWorkflowFiles().map((workflow) => ({
    ...workflow,
    document: parseWorkflow(workflow.filename, workflow.content),
  }));

  it.each(["ci.yml", "test.yml", "test-fork-boundary.yml"])(
    "%s defines a workflow/ref concurrency group that cancels non-main runs only",
    (filename) => {
      const workflow = workflows.find((entry) => entry.filename === filename);
      expect(workflow, `missing workflow ${filename}`).toBeDefined();
      const concurrency = workflow?.document.concurrency;
      expect(concurrency, `${filename} must define top-level concurrency`).toBeDefined();
      expect(concurrency?.group).toContain("github.workflow");
      expect(concurrency?.group).toContain("github.ref");
      expect(concurrency?.["cancel-in-progress"]).toBe("${{ github.ref != 'refs/heads/main' }}");
    },
  );
});

describe("CI actionlint coverage for example workflows (#819)", () => {
  it("runs actionlint against both .github/workflows/*.yml and examples/*.yml in ci.yml", () => {
    const ciContent = fs.readFileSync(path.join(WORKFLOWS_DIR, "ci.yml"), "utf8");
    const ciDoc = parseWorkflow("ci.yml", ciContent);
    const lintSteps = ciDoc.jobs?.["workflow-lint"]?.steps ?? [];
    const actionlintStep = lintSteps.find((step) => step.name === "Run actionlint");
    expect(actionlintStep, "ci.yml workflow-lint job must define a 'Run actionlint' step").toBeDefined();
    expect(actionlintStep?.run).toContain(".github/workflows/*.yml");
    expect(actionlintStep?.run).toContain("examples/*.yml");
  });

  it("ships non-empty valid YAML workflows under examples/", () => {
    const examplesDir = path.join(REPO_ROOT, "examples");
    const files = fs.readdirSync(examplesDir).filter((name) => name.endsWith(".yml")).sort();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const content = fs.readFileSync(path.join(examplesDir, file), "utf8");
      const doc = parseWorkflow(`examples/${file}`, content);
      expect(Object.keys(doc.jobs ?? {}).length, `examples/${file} must define at least one job`).toBeGreaterThan(0);
    }
  });
});

describe("CI non-Ubuntu test step naming (#820)", () => {
  const ciDoc = parseWorkflow("ci.yml", fs.readFileSync(path.join(WORKFLOWS_DIR, "ci.yml"), "utf8"));

  it("uses the OS-neutral label 'Test (non-Ubuntu)' for the matrix.os != 'ubuntu-latest' step", () => {
    const steps = ciDoc.jobs?.test?.steps ?? [];
    expect(steps.some((step) => step.name === "Test (Windows)")).toBe(false);

    const nonUbuntuStep = steps.find((step) => step.name === "Test (non-Ubuntu)");
    expect(nonUbuntuStep, "ci.yml test job must define a 'Test (non-Ubuntu)' step").toBeDefined();
    expect(nonUbuntuStep?.if).toBe("matrix.os != 'ubuntu-latest'");
    expect(nonUbuntuStep?.run?.trim()).toBe("npm test");
  });
});

describe("CI root-file guard enforcement (#822)", () => {
  const ciPath = path.join(WORKFLOWS_DIR, "ci.yml");
  const ciDoc = parseWorkflow("ci.yml", fs.readFileSync(ciPath, "utf8"));

  it("runs npm run check:root in the main CI test job after checkout and Node.js setup", () => {
    const steps = ciDoc.jobs?.test?.steps ?? [];
    const checkoutIndex = steps.findIndex((step) => step.uses?.startsWith("actions/checkout") === true);
    const setupNodeIndex = steps.findIndex((step) => step.uses?.startsWith("actions/setup-node") === true);
    const rootGuardIndex = steps.findIndex((step) => step.run?.trim() === "npm run check:root");

    expect(checkoutIndex).toBeGreaterThanOrEqual(0);
    expect(setupNodeIndex).toBeGreaterThan(checkoutIndex);
    expect(rootGuardIndex).toBeGreaterThan(setupNodeIndex);
  });
});

describe("test.yml and ci.yml stay aligned (#821)", () => {
  const ci = parseWorkflow("ci.yml", fs.readFileSync(path.join(WORKFLOWS_DIR, "ci.yml"), "utf8"));
  const test = parseWorkflow("test.yml", fs.readFileSync(path.join(WORKFLOWS_DIR, "test.yml"), "utf8"));

  function stepByName(job: WorkflowJob | undefined, name: string): WorkflowStep | undefined {
    return job?.steps?.find((step) => step.name === name);
  }

  it("documents why both workflows exist and points at this test", () => {
    const source = fs.readFileSync(path.join(WORKFLOWS_DIR, "test.yml"), "utf8");
    expect(source).toContain("#821: why both test.yml and ci.yml exist");
    expect(source).toContain('tests/unit/workflow-policy.test.ts ("test.yml and ci.yml stay aligned")');
  });

  it("keeps the shared test-job steps identical", () => {
    const shared = ["Checkout", "Install dependencies", "Typecheck", "Lint", "Build", "Verify committed dist/ matches a fresh build"];
    for (const name of shared) {
      const ciStep = stepByName(ci.jobs?.test, name);
      const testStep = stepByName(test.jobs?.test, name);
      expect(ciStep, `ci.yml test job has no "${name}" step`).toBeDefined();
      expect(testStep, `test.yml test job has no "${name}" step`).toEqual(ciStep);
    }
    const ciNode = stepByName(ci.jobs?.test, "Setup Node.js");
    const testNode = stepByName(test.jobs?.test, "Setup Node.js");
    expect(testNode?.uses).toBe(ciNode?.uses);
    expect(testNode?.with?.cache).toBe(ciNode?.with?.cache);
  });

  it("runs on the same operating systems, on a Node version ci.yml also covers, with the same timeout", () => {
    const ciMatrix = ci.jobs?.test?.strategy?.matrix ?? {};
    const testMatrix = test.jobs?.test?.strategy?.matrix ?? {};
    expect(testMatrix.os).toEqual(ciMatrix.os);
    const testNode = stepByName(test.jobs?.test, "Setup Node.js")?.with?.["node-version"];
    expect(ciMatrix["node-version"] as unknown[]).toContain(testNode);
    expect(test.jobs?.test?.["timeout-minutes"]).toBe(ci.jobs?.test?.["timeout-minutes"]);
    expect(test.jobs?.test?.strategy?.["fail-fast"]).toBe(ci.jobs?.test?.strategy?.["fail-fast"]);
  });

  it("keeps the workflow-lint job's tools, versions and timeout identical", () => {
    const ciLint = ci.jobs?.["workflow-lint"];
    const testLint = test.jobs?.["workflow-lint"];
    expect(testLint?.name).toBe(ciLint?.name);
    expect(testLint?.["timeout-minutes"]).toBe(ciLint?.["timeout-minutes"]);
    for (const name of ["Checkout", "Setup Python", "Install zizmor", "Install actionlint", "Run zizmor"]) {
      expect(stepByName(testLint, name), `workflow-lint step "${name}" differs`).toEqual(stepByName(ciLint, name));
    }
    // The actionlint invocation may cover more files in ci.yml, but both must lint every maintained workflow.
    expect(stepByName(testLint, "Run actionlint")?.run).toContain("actionlint .github/workflows/*.yml");
    expect(stepByName(ciLint, "Run actionlint")?.run).toContain("actionlint .github/workflows/*.yml");
  });

  it("preserves each workflow's own triggers and read-only permissions", () => {
    expect(Object.keys(ci.on ?? {}).sort()).toEqual(["pull_request", "push", "schedule"]);
    expect(Object.keys(test.on ?? {}).sort()).toEqual(["pull_request", "push"]);
    expect(test.permissions).toEqual({ contents: "read" });
    expect(ci.permissions).toEqual({ contents: "read" });
  });
});

describe("verify-engine-compat-439.yml has no stale branch dependency (#823)", () => {
  const source = fs.readFileSync(path.join(WORKFLOWS_DIR, "verify-engine-compat-439.yml"), "utf8");
  const doc = parseWorkflow("verify-engine-compat-439.yml", source);

  it("no longer references the feat/436-439-batch development branch in configuration", () => {
    expect(JSON.stringify(doc)).not.toContain("feat/436-439-batch");
  });

  it("is manual-only and every engine checkout uses an explicit tag or the dispatch input", () => {
    expect(Object.keys(doc.on ?? {})).toEqual(["workflow_dispatch"]);
    const refs = Object.values(doc.jobs ?? {})
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.uses?.startsWith("actions/checkout@") === true && step.with?.repository === "StellarCanary/Protocol-Canary")
      .map((step) => step.with?.ref);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(String(ref)).toMatch(/^(?:v\d+\.\d+\.\d+|\$\{\{ inputs\.engine_ref \|\| 'v\d+\.\d+\.\d+' \}\})$/);
    }
  });
});

describe("Cargo caching for Engine builds (#824)", () => {
  const CACHE_ACTION = "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9";
  const files = ["engine-compat.yml", "verify-engine-compat-439.yml"];

  for (const file of files) {
    const doc = parseWorkflow(file, fs.readFileSync(path.join(WORKFLOWS_DIR, file), "utf8"));
    for (const [jobId, job] of Object.entries(doc.jobs ?? {})) {
      const steps = job.steps ?? [];
      const buildIndex = steps.findIndex((step) => step.run?.includes("cargo build --release --locked") === true);
      if (buildIndex === -1) continue;

      it(`${file} ${jobId}: restores a pinned Cargo cache keyed on runner, toolchain and Cargo.lock before building`, () => {
        const cacheIndex = steps.findIndex((step) => step.uses?.startsWith("actions/cache@") === true);
        expect(cacheIndex, `${jobId} has no Cargo cache step`).toBeGreaterThanOrEqual(0);
        expect(cacheIndex).toBeLessThan(buildIndex);
        const cache = steps[cacheIndex]!;
        expect(cache.uses).toBe(CACHE_ACTION);
        const key = String(cache.with?.key);
        expect(key).toContain("${{ runner.os }}");
        expect(key).toContain("${{ steps.rust.outputs.version }}");
        expect(key).toMatch(/hashFiles\('engine-under-test\/Cargo\.lock'/);
        expect(String(cache.with?.path)).toContain("~/.cargo/registry/cache");
        expect(String(cache.with?.path)).toContain("engine-under-test/target");
      });

      it(`${file} ${jobId}: still builds with --locked`, () => {
        expect(steps[buildIndex]!.run).toContain("cargo build --release --locked");
      });
    }
  }
});
