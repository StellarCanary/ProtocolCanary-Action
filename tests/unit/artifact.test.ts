import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const { uploadArtifactMock } = vi.hoisted(() => ({ uploadArtifactMock: vi.fn() }));

vi.mock("@actions/artifact", () => ({
  DefaultArtifactClient: class {
    uploadArtifact = uploadArtifactMock;
  },
}));

import type { ArtifactUploadOutcome } from "../../src/artifact";
import { ARTIFACT_NAME, MAX_DIFFERENTIATOR_LENGTH, RECEIPT_ARTIFACT_PREFIX, fallbackArtifactName, isArtifactNameCollision, receiptArtifactName, uploadReceipt, uploadReport } from "../../src/artifact";

const REPORT_PATH = "/tmp/stellar-canary-report.json";
const REPORT_DIR = "/tmp";
const RECEIPT_PATH = "/tmp/stellar-canary-receipt.json";

/** The exact error `@actions/artifact` throws for a duplicate name. */
function conflictError(): Error {
  return new Error(
    "Received non-retryable error: Failed request: (409) Conflict: " +
      "an artifact with this name already exists on the workflow run",
  );
}

afterEach(() => {
  uploadArtifactMock.mockReset();
});

describe("uploadReport", () => {
  it("reports success and uses the fixed artifact name", async () => {
    uploadArtifactMock.mockResolvedValue({ id: 1, size: 100 });
    const outcome = await uploadReport(REPORT_PATH);
    expect(outcome).toEqual({ uploaded: true, name: ARTIFACT_NAME, id: 1 });
    expect(uploadArtifactMock).toHaveBeenCalledTimes(1);
    expect(uploadArtifactMock).toHaveBeenCalledWith(ARTIFACT_NAME, [REPORT_PATH], REPORT_DIR);
  });

  it("uploads additional files (e.g. the JUnit rendering) alongside the report (#423)", async () => {
    uploadArtifactMock.mockResolvedValue({ id: 1, size: 100 });
    const outcome = await uploadReport(REPORT_PATH, undefined, ["/tmp/stellar-canary-report.junit.xml"]);
    expect(outcome).toEqual({ uploaded: true, name: ARTIFACT_NAME, id: 1 });
    expect(uploadArtifactMock).toHaveBeenCalledWith(
      ARTIFACT_NAME,
      [REPORT_PATH, "/tmp/stellar-canary-report.junit.xml"],
      REPORT_DIR,
    );
  });

  it("keeps the stable name even when a differentiator is supplied but the name is free", async () => {
    uploadArtifactMock.mockResolvedValue({ id: 1, size: 100 });
    const outcome = await uploadReport(REPORT_PATH, "protocol-28");
    expect(outcome).toEqual({ uploaded: true, name: ARTIFACT_NAME, id: 1 });
    expect(uploadArtifactMock).toHaveBeenCalledTimes(1);
    expect(uploadArtifactMock).toHaveBeenCalledWith(ARTIFACT_NAME, [REPORT_PATH], REPORT_DIR);
  });

  it("retries under a differentiator-derived name when the stable name already exists", async () => {
    uploadArtifactMock
      .mockRejectedValueOnce(conflictError())
      .mockResolvedValueOnce({ id: 2, size: 100 });

    const outcome = await uploadReport(REPORT_PATH, "protocol-28-network-testnet");

    expect(outcome).toEqual({
      uploaded: true,
      name: `${ARTIFACT_NAME}-protocol-28-network-testnet`,
      id: 2,
    });
    expect(uploadArtifactMock).toHaveBeenCalledTimes(2);
    expect(uploadArtifactMock).toHaveBeenNthCalledWith(1, ARTIFACT_NAME, [REPORT_PATH], REPORT_DIR);
    expect(uploadArtifactMock).toHaveBeenNthCalledWith(
      2,
      `${ARTIFACT_NAME}-protocol-28-network-testnet`,
      [REPORT_PATH],
      REPORT_DIR,
    );
  });

  it("produces distinct artifact names for two colliding invocations with different inputs", async () => {
    uploadArtifactMock
      .mockRejectedValueOnce(conflictError())
      .mockResolvedValueOnce({ id: 1, size: 1 })
      .mockRejectedValueOnce(conflictError())
      .mockResolvedValueOnce({ id: 2, size: 1 });

    const outcome1 = await uploadReport(REPORT_PATH, "protocol-28-network-testnet");
    const outcome2 = await uploadReport(REPORT_PATH, "protocol-28-network-mainnet");

    expect(outcome1.name).toBe(`${ARTIFACT_NAME}-protocol-28-network-testnet`);
    expect(outcome2.name).toBe(`${ARTIFACT_NAME}-protocol-28-network-mainnet`);

    const names = uploadArtifactMock.mock.calls.map((call) => call[0] as string);
    expect(names).toEqual([
      ARTIFACT_NAME,
      `${ARTIFACT_NAME}-protocol-28-network-testnet`,
      ARTIFACT_NAME,
      `${ARTIFACT_NAME}-protocol-28-network-mainnet`,
    ]);
    expect(new Set(names).size).toBe(3);
  });

  it("falls back to a short unique name when no differentiator was given", async () => {
    uploadArtifactMock
      .mockRejectedValueOnce(conflictError())
      .mockResolvedValueOnce({ id: 1, size: 1 });

    const outcome = await uploadReport(REPORT_PATH);

    expect(outcome.uploaded).toBe(true);
    expect(outcome.id).toBe(1);
    const fallbackName = uploadArtifactMock.mock.calls[1]?.[0] as string;
    expect(outcome.name).toBe(fallbackName);
    expect(fallbackName).toMatch(new RegExp(`^${ARTIFACT_NAME}-[a-z0-9]+-[a-z0-9]+$`));
    expect(fallbackName).not.toBe(ARTIFACT_NAME);
  });

  it("forwards retentionDays option to uploadArtifact when provided", async () => {
    uploadArtifactMock.mockResolvedValue({ id: 42, size: 200 });
    const outcome = await uploadReport(REPORT_PATH, undefined, 7);
    expect(outcome).toEqual({ uploaded: true, name: ARTIFACT_NAME, id: 42 });
    expect(uploadArtifactMock).toHaveBeenCalledWith(
      ARTIFACT_NAME,
      [REPORT_PATH],
      REPORT_DIR,
      { retentionDays: 7 },
    );
  });

  it("forwards retentionDays during collision retry", async () => {
    uploadArtifactMock
      .mockRejectedValueOnce(conflictError())
      .mockResolvedValueOnce({ id: 43, size: 200 });
    const outcome = await uploadReport(REPORT_PATH, "protocol-28", 14);
    expect(outcome).toEqual({
      uploaded: true,
      name: `${ARTIFACT_NAME}-protocol-28`,
      id: 43,
    });
    expect(uploadArtifactMock).toHaveBeenNthCalledWith(
      1,
      ARTIFACT_NAME,
      [REPORT_PATH],
      REPORT_DIR,
      { retentionDays: 14 },
    );
    expect(uploadArtifactMock).toHaveBeenNthCalledWith(
      2,
      `${ARTIFACT_NAME}-protocol-28`,
      [REPORT_PATH],
      REPORT_DIR,
      { retentionDays: 14 },
    );
  });

  it("omits id from outcome when client does not return one", async () => {
    uploadArtifactMock.mockResolvedValue({ size: 100 });
    const outcome = await uploadReport(REPORT_PATH);
    expect(outcome).toEqual({ uploaded: true, name: ARTIFACT_NAME });
    expect(outcome.id).toBeUndefined();
  });

  it("does not retry on a non-collision failure, and reports the reason", async () => {
    uploadArtifactMock.mockRejectedValue(new Error("service unavailable"));
    const outcome = await uploadReport(REPORT_PATH, "protocol-28");
    expect(outcome.uploaded).toBe(false);
    expect(outcome.reason).toContain("service unavailable");
    expect(uploadArtifactMock).toHaveBeenCalledTimes(1);
  });

  it("never throws when the fallback upload also fails (#494)", async () => {
    uploadArtifactMock.mockRejectedValue(conflictError());
    const outcome = await uploadReport(REPORT_PATH, "protocol-28");
    expect(outcome.uploaded).toBe(false);
    expect(outcome.reason).toContain("(409) Conflict");
    expect(uploadArtifactMock).toHaveBeenCalledTimes(3);
  });

  it("keeps every report artifact across five consecutive invocations with the same differentiator (#494)", async () => {
    const usedNames = new Set<string>();
    uploadArtifactMock.mockImplementation(async (artifactName: string) => {
      if (usedNames.has(artifactName)) {
        throw conflictError();
      }
      usedNames.add(artifactName);
      return { id: usedNames.size, size: 100 };
    });

    const outcomes: ArtifactUploadOutcome[] = [];
    for (let i = 0; i < 5; i += 1) {
      outcomes.push(await uploadReport(REPORT_PATH, "protocol-28-config-.stellar-canary.toml"));
    }

    expect(outcomes.every((o) => o.uploaded)).toBe(true);
    expect(usedNames.size).toBe(5);

    const names = Array.from(usedNames);
    // 1. First call uses stable ARTIFACT_NAME
    expect(names[0]).toBe(ARTIFACT_NAME);
    // 2. Second call uses readable differentiator name
    expect(names[1]).toBe(`${ARTIFACT_NAME}-protocol-28-config-.stellar-canary.toml`);
    // 3. Subsequent calls use distinct valid names
    for (const name of names) {
      expect(name).toMatch(/^[A-Za-z0-9._-]+$/);
    }
    expect(new Set(names).size).toBe(5);
  });

  it("handles a non-Error failure reason when upload fails", async () => {
    uploadArtifactMock.mockRejectedValue("string-rejection-reason");
    const outcome = await uploadReport(REPORT_PATH, "protocol-28");
    expect(outcome).toEqual({ uploaded: false, reason: "string-rejection-reason" });
    expect(uploadArtifactMock).toHaveBeenCalledTimes(1);
  });

  it("deduplicates duplicate report and additional file paths (#849)", async () => {
    uploadArtifactMock.mockResolvedValue({ id: 50, size: 100 });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "canary-artifact-dedup-"));
    try {
      const reportFile = path.join(tmpDir, "stellar-canary-report.json");
      const junitFile = path.join(tmpDir, "stellar-canary-report.junit.xml");
      fs.writeFileSync(reportFile, "{}\n", "utf8");
      fs.writeFileSync(junitFile, "<testsuites/>\n", "utf8");

      const outcome = await uploadReport(reportFile, undefined, [
        reportFile,
        junitFile,
        junitFile,
        path.join(tmpDir, ".", "stellar-canary-report.junit.xml"),
      ]);

      expect(outcome).toEqual({ uploaded: true, name: ARTIFACT_NAME, id: 50 });
      expect(uploadArtifactMock).toHaveBeenCalledTimes(1);
      expect(uploadArtifactMock).toHaveBeenCalledWith(
        ARTIFACT_NAME,
        [reportFile, junitFile],
        tmpDir,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("allows valid in-root additional files including nested subdirectories and dot-dot filenames (#849)", async () => {
    uploadArtifactMock.mockResolvedValue({ id: 51, size: 100 });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "canary-artifact-inroot-"));
    try {
      const reportFile = path.join(tmpDir, "stellar-canary-report.json");
      const nestedDir = path.join(tmpDir, "nested");
      fs.mkdirSync(nestedDir);
      const nestedFile = path.join(nestedDir, "extra.xml");
      const dotDotFile = path.join(tmpDir, "..notes.txt");
      fs.writeFileSync(reportFile, "{}\n", "utf8");
      fs.writeFileSync(nestedFile, "<extra/>\n", "utf8");
      fs.writeFileSync(dotDotFile, "ok\n", "utf8");

      const outcome = await uploadReport(reportFile, undefined, [nestedFile, dotDotFile]);

      expect(outcome).toEqual({ uploaded: true, name: ARTIFACT_NAME, id: 51 });
      expect(uploadArtifactMock).toHaveBeenCalledWith(
        ARTIFACT_NAME,
        [reportFile, nestedFile, dotDotFile],
        tmpDir,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rejects out-of-root additional files via traversal or sibling prefix without uploading (#849)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "canary-artifact-root-"));
    const siblingDir = `${tmpDir}-sibling`;
    fs.mkdirSync(siblingDir);
    try {
      const reportFile = path.join(tmpDir, "stellar-canary-report.json");
      const siblingFile = path.join(siblingDir, "secret.txt");
      const traversalPath = path.join(tmpDir, "..", path.basename(siblingDir), "secret.txt");
      fs.writeFileSync(reportFile, "{}\n", "utf8");
      fs.writeFileSync(siblingFile, "secret\n", "utf8");

      for (const badPath of [siblingFile, traversalPath, tmpDir, ""]) {
        uploadArtifactMock.mockClear();
        const outcome = await uploadReport(reportFile, undefined, [badPath]);
        expect(outcome.uploaded).toBe(false);
        expect(outcome.reason).toBeTruthy();
        expect(uploadArtifactMock).not.toHaveBeenCalled();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(siblingDir, { recursive: true, force: true });
    }
  });

  it("rejects symlinked additional files that escape the report directory (#849)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "canary-artifact-sym-in-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "canary-artifact-sym-out-"));
    try {
      const reportFile = path.join(tmpDir, "stellar-canary-report.json");
      const outsideFile = path.join(outsideDir, "outside.txt");
      const escapeLink = path.join(tmpDir, "escape.txt");
      fs.writeFileSync(reportFile, "{}\n", "utf8");
      fs.writeFileSync(outsideFile, "secret\n", "utf8");

      try {
        fs.symlinkSync(outsideFile, escapeLink);
      } catch {
        // Windows runners without symlink privileges cannot create file symlinks; skip gracefully.
        return;
      }

      const outcome = await uploadReport(reportFile, undefined, [escapeLink]);
      expect(outcome.uploaded).toBe(false);
      expect(outcome.reason).toContain("outside the allowed upload root");
      expect(uploadArtifactMock).not.toHaveBeenCalled();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("deduplicates a symlinked additional file targeting the report inside the root (#849)", async () => {
    uploadArtifactMock.mockResolvedValue({ id: 52, size: 100 });
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "canary-artifact-sym-same-"));
    try {
      const reportFile = path.join(tmpDir, "stellar-canary-report.json");
      const sameLink = path.join(tmpDir, "report-link.json");
      fs.writeFileSync(reportFile, "{}\n", "utf8");

      try {
        fs.symlinkSync(reportFile, sameLink);
      } catch {
        return;
      }

      const outcome = await uploadReport(reportFile, undefined, [sameLink]);
      expect(outcome).toEqual({ uploaded: true, name: ARTIFACT_NAME, id: 52 });
      expect(uploadArtifactMock).toHaveBeenCalledWith(ARTIFACT_NAME, [reportFile], tmpDir);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps the stable default name when the differentiator is empty or whitespace-only", async () => {
    uploadArtifactMock.mockResolvedValue({ id: 1, size: 100 });

    for (const differentiator of ["", "   ", "\t\n "]) {
      uploadArtifactMock.mockClear();
      const outcome = await uploadReport(REPORT_PATH, differentiator);

      // The first attempt always uses the documented stable name, whatever the
      // differentiator resolves to.
      expect(outcome).toEqual({ uploaded: true, name: ARTIFACT_NAME, id: 1 });
      expect(uploadArtifactMock).toHaveBeenCalledTimes(1);
      expect(uploadArtifactMock).toHaveBeenCalledWith(ARTIFACT_NAME, [REPORT_PATH], REPORT_DIR);
    }
  });

  it("retries under a unique name, not a dangling default name, when a blank differentiator collides", async () => {
    uploadArtifactMock
      .mockRejectedValueOnce(conflictError())
      .mockResolvedValueOnce({ id: 2, size: 100 });

    const outcome = await uploadReport(REPORT_PATH, "   ");

    const retryName = uploadArtifactMock.mock.calls[1]?.[0] as string;
    expect(outcome).toEqual({ uploaded: true, name: retryName, id: 2 });
    expect(retryName).toMatch(new RegExp(`^${ARTIFACT_NAME}-[a-z0-9]+-[a-z0-9]+$`));
    expect(retryName).not.toBe(`${ARTIFACT_NAME}-`);
    expect(uploadArtifactMock).toHaveBeenNthCalledWith(2, retryName, [REPORT_PATH], REPORT_DIR);
  });

  it("sanitizes whitespace and punctuation in the differentiator used by a collision retry", async () => {
    uploadArtifactMock
      .mockRejectedValueOnce(conflictError())
      .mockResolvedValueOnce({ id: 3, size: 100 });

    const outcome = await uploadReport(REPORT_PATH, "  protocol 28 / testnet: !! ");

    expect(outcome).toEqual({
      uploaded: true,
      name: `${ARTIFACT_NAME}-protocol-28-testnet`,
      id: 3,
    });
    expect(uploadArtifactMock).toHaveBeenNthCalledWith(
      2,
      `${ARTIFACT_NAME}-protocol-28-testnet`,
      [REPORT_PATH],
      REPORT_DIR,
    );
  });
});

describe("fallbackArtifactName", () => {
  it("sanitizes a differentiator into a valid artifact name", () => {
    expect(fallbackArtifactName("protocol-28 network: testnet")).toBe(
      `${ARTIFACT_NAME}-protocol-28-network-testnet`,
    );
  });

  it("generates unique names when no differentiator is available", () => {
    expect(fallbackArtifactName()).not.toBe(fallbackArtifactName());
  });

  it("falls back to a unique name when the differentiator sanitizes away", () => {
    const name = fallbackArtifactName("!!!");

    expect(name).toMatch(new RegExp(`^${ARTIFACT_NAME}-[a-z0-9]+-[a-z0-9]+$`));
    expect(name).not.toBe(`${ARTIFACT_NAME}-`);
  });

  it("trims leading, trailing, and internal whitespace deterministically", () => {
    expect(fallbackArtifactName("  protocol-28  ")).toBe(`${ARTIFACT_NAME}-protocol-28`);
    expect(fallbackArtifactName("protocol 28 network testnet")).toBe(
      `${ARTIFACT_NAME}-protocol-28-network-testnet`,
    );
    expect(fallbackArtifactName("\tprotocol-28\nnetwork ")).toBe(
      `${ARTIFACT_NAME}-protocol-28-network`,
    );
  });

  it("keeps consecutive hyphens inside the value and trims only the ends", () => {
    expect(fallbackArtifactName("--protocol--28---testnet--")).toBe(
      `${ARTIFACT_NAME}-protocol--28---testnet`,
    );
    expect(fallbackArtifactName("protocol!!!28")).toBe(`${ARTIFACT_NAME}-protocol-28`);
  });

  it("collapses punctuation, symbols, and emoji into single hyphens", () => {
    expect(fallbackArtifactName("protocol/28 network:testnet@v2")).toBe(
      `${ARTIFACT_NAME}-protocol-28-network-testnet-v2`,
    );
    expect(fallbackArtifactName("protocol-28 (testnet) [eu-west]")).toBe(
      `${ARTIFACT_NAME}-protocol-28-testnet-eu-west`,
    );
    expect(fallbackArtifactName("protocol 28 🔥 network")).toBe(
      `${ARTIFACT_NAME}-protocol-28-network`,
    );
  });

  it("preserves the characters GitHub allows in an artifact name (dots, underscores, hyphens)", () => {
    expect(fallbackArtifactName("protocol.28_v2-final")).toBe(
      `${ARTIFACT_NAME}-protocol.28_v2-final`,
    );
    expect(fallbackArtifactName("protocol..28")).toBe(`${ARTIFACT_NAME}-protocol..28`);
  });

  it("never emits characters outside GitHub's artifact-name alphabet", () => {
    const names = [
      fallbackArtifactName("protocol 28 / 🔥 / testnet"),
      fallbackArtifactName("!!! protocol 28 !!!"),
      fallbackArtifactName("protocol..28"),
      // A sanitizer-away value still yields a unique, valid name.
      fallbackArtifactName("!!!"),
    ];

    for (const name of names) {
      expect(name).toMatch(/^[A-Za-z0-9._-]+$/);
    }
  });

  it("returns the default unique name when the differentiator is empty or whitespace-only", () => {
    for (const differentiator of ["", "   ", "\t\n ", "  \u00a0  "]) {
      const name = fallbackArtifactName(differentiator);

      // No readable suffix, so the unique fallback applies — never a bare
      // `stellar-protocol-canary-report-` with a dangling separator.
      expect(name).toMatch(new RegExp(`^${ARTIFACT_NAME}-[a-z0-9]+-[a-z0-9]+$`));
      expect(name).not.toBe(ARTIFACT_NAME);
      expect(name).not.toBe(`${ARTIFACT_NAME}-`);
    }
  });

  it("normalizes dot-only differentiators to a unique fallback name (#847)", () => {
    for (const differentiator of [".", "..", "...", " . "]) {
      const name = fallbackArtifactName(differentiator);
      expect(name).toMatch(new RegExp(`^${ARTIFACT_NAME}-[a-z0-9]+-[a-z0-9]+$`));
      expect(name).not.toContain("..");
      expect(name).not.toBe(`${ARTIFACT_NAME}-.`);
      expect(name).not.toBe(`${ARTIFACT_NAME}-..`);
    }
  });

  it("caps sanitized differentiator length and removes invalid trailing separators (#847)", () => {
    const long = `protocol-${"a".repeat(MAX_DIFFERENTIATOR_LENGTH + 40)}---end`;
    const name = fallbackArtifactName(long);
    const suffix = name.slice(`${ARTIFACT_NAME}-`.length);

    expect(name.startsWith(`${ARTIFACT_NAME}-protocol-`)).toBe(true);
    expect(suffix.length).toBeLessThanOrEqual(MAX_DIFFERENTIATOR_LENGTH);
    expect(suffix).not.toMatch(/-$/);
    expect(name).toMatch(/^[A-Za-z0-9._-]+$/);
  });

  it("keeps normal differentiators readable after normalization (#847)", () => {
    expect(fallbackArtifactName("protocol 28 / testnet")).toBe(
      `${ARTIFACT_NAME}-protocol-28-testnet`,
    );
  });
});

describe("isArtifactNameCollision", () => {
  it("recognizes the duplicate-name conflict and ignores unrelated failures", () => {
    expect(isArtifactNameCollision(conflictError())).toBe(true);
    expect(isArtifactNameCollision(new Error("service unavailable"))).toBe(false);
    expect(isArtifactNameCollision(new Error("File /tmp/report.json does not exist"))).toBe(false);
  });

  it("recognizes collisions across Error, string, and object inputs", () => {
    // Error instances
    expect(isArtifactNameCollision(new Error("Failed request: (409)"))).toBe(true);
    expect(isArtifactNameCollision(new Error("Upload conflict detected"))).toBe(true);
    expect(isArtifactNameCollision(new Error("an artifact with this name already exists"))).toBe(true);
    expect(isArtifactNameCollision(new Error("something already exists on disk"))).toBe(false);
    expect(isArtifactNameCollision(new Error("artifact upload timed out"))).toBe(false);
    expect(isArtifactNameCollision(new Error("unrelated error"))).toBe(false);

    // String error values
    expect(isArtifactNameCollision("Received HTTP (409)")).toBe(true);
    expect(isArtifactNameCollision("Conflict: name already registered")).toBe(true);
    expect(isArtifactNameCollision("an artifact already exists in this run")).toBe(true);
    expect(isArtifactNameCollision("file already exists")).toBe(false);
    expect(isArtifactNameCollision("arbitrary string error")).toBe(false);

    // Object values with toString representation
    expect(isArtifactNameCollision({ toString: () => "status: (409) Conflict" })).toBe(true);
    expect(isArtifactNameCollision({ toString: () => "Error: Conflict occurred" })).toBe(true);
    expect(isArtifactNameCollision({ toString: () => "an artifact with this name already exists" })).toBe(true);
    expect(isArtifactNameCollision({ toString: () => "plain object without collision info" })).toBe(false);
    expect(isArtifactNameCollision({})).toBe(false);
  });
});

/**
 * #362: the Execution Receipt artifact. Named per workflow run
 * (`stellar-canary-receipt-<run-id>`), auxiliary like the report artifact —
 * an upload failure is reported through the outcome and never throws, so it
 * cannot crash the action (#362 negative testing: "upload failure does not
 * crash action").
 */
describe("uploadReceipt", () => {
  afterEach(() => {
    delete process.env.GITHUB_RUN_ID;
  });

  it("uploads under the run-scoped name when GITHUB_RUN_ID is set", async () => {
    process.env.GITHUB_RUN_ID = "4321";
    uploadArtifactMock.mockResolvedValue({ id: 7, size: 10 });

    const outcome = await uploadReceipt(RECEIPT_PATH);

    expect(outcome).toEqual({ uploaded: true, name: `${RECEIPT_ARTIFACT_PREFIX}-4321`, id: 7 });
    expect(uploadArtifactMock).toHaveBeenCalledTimes(1);
    expect(uploadArtifactMock).toHaveBeenCalledWith(
      `${RECEIPT_ARTIFACT_PREFIX}-4321`,
      [RECEIPT_PATH],
      REPORT_DIR,
    );
  });

  it("still produces a unique run name when GITHUB_RUN_ID is absent", async () => {
    uploadArtifactMock.mockResolvedValue({ id: 8, size: 10 });

    const outcome = await uploadReceipt(RECEIPT_PATH);

    const name = uploadArtifactMock.mock.calls[0]?.[0] as string;
    expect(outcome).toEqual({ uploaded: true, name, id: 8 });
    expect(name).toMatch(new RegExp(`^${RECEIPT_ARTIFACT_PREFIX}-[a-z0-9]+(-[a-z0-9]+)?$`));
    expect(name).not.toBe(RECEIPT_ARTIFACT_PREFIX);
  });

  it("retries once under a unique name when the run-scoped name collides (two invocations, one run)", async () => {
    process.env.GITHUB_RUN_ID = "4321";
    uploadArtifactMock.mockRejectedValueOnce(conflictError()).mockResolvedValueOnce({ id: 9, size: 10 });

    const outcome = await uploadReceipt(RECEIPT_PATH);

    const retryName = uploadArtifactMock.mock.calls[1]?.[0] as string;
    expect(outcome).toEqual({ uploaded: true, name: retryName, id: 9 });
    expect(uploadArtifactMock).toHaveBeenCalledTimes(2);
    expect(uploadArtifactMock).toHaveBeenNthCalledWith(1, `${RECEIPT_ARTIFACT_PREFIX}-4321`, [RECEIPT_PATH], REPORT_DIR);
    expect(retryName).toMatch(new RegExp(`^${RECEIPT_ARTIFACT_PREFIX}-4321-[a-z0-9-]+$`));
  });

  it("forwards retentionDays option to uploadArtifact when provided", async () => {
    process.env.GITHUB_RUN_ID = "4321";
    uploadArtifactMock.mockResolvedValue({ id: 10, size: 10 });

    const outcome = await uploadReceipt(RECEIPT_PATH, 7);

    expect(outcome).toEqual({ uploaded: true, name: `${RECEIPT_ARTIFACT_PREFIX}-4321`, id: 10 });
    expect(uploadArtifactMock).toHaveBeenCalledTimes(1);
    expect(uploadArtifactMock).toHaveBeenCalledWith(
      `${RECEIPT_ARTIFACT_PREFIX}-4321`,
      [RECEIPT_PATH],
      REPORT_DIR,
      { retentionDays: 7 },
    );
  });

  it("forwards retentionDays during collision retry", async () => {
    process.env.GITHUB_RUN_ID = "4321";
    uploadArtifactMock.mockRejectedValueOnce(conflictError()).mockResolvedValueOnce({ id: 11, size: 10 });

    const outcome = await uploadReceipt(RECEIPT_PATH, 14);

    const retryName = uploadArtifactMock.mock.calls[1]?.[0] as string;
    expect(outcome).toEqual({ uploaded: true, name: retryName, id: 11 });
    expect(uploadArtifactMock).toHaveBeenCalledTimes(2);
    expect(uploadArtifactMock).toHaveBeenNthCalledWith(
      1,
      `${RECEIPT_ARTIFACT_PREFIX}-4321`,
      [RECEIPT_PATH],
      REPORT_DIR,
      { retentionDays: 14 },
    );
    expect(uploadArtifactMock).toHaveBeenNthCalledWith(
      2,
      retryName,
      [RECEIPT_PATH],
      REPORT_DIR,
      { retentionDays: 14 },
    );
  });

  it("omits id from outcome when client does not return an artifact id", async () => {
    process.env.GITHUB_RUN_ID = "4321";
    uploadArtifactMock.mockResolvedValue({});

    const outcome = await uploadReceipt(RECEIPT_PATH);

    expect(outcome).toEqual({ uploaded: true, name: `${RECEIPT_ARTIFACT_PREFIX}-4321` });
    expect(outcome.id).toBeUndefined();
  });

  it("does not forward options when retentionDays is undefined", async () => {
    process.env.GITHUB_RUN_ID = "4321";
    uploadArtifactMock.mockResolvedValue({ id: 12, size: 10 });

    const outcome = await uploadReceipt(RECEIPT_PATH, undefined);

    expect(outcome).toEqual({ uploaded: true, name: `${RECEIPT_ARTIFACT_PREFIX}-4321`, id: 12 });
    expect(uploadArtifactMock).toHaveBeenCalledTimes(1);
    expect(uploadArtifactMock).toHaveBeenCalledWith(
      `${RECEIPT_ARTIFACT_PREFIX}-4321`,
      [RECEIPT_PATH],
      REPORT_DIR,
    );
  });

  it("reports a non-collision failure through the outcome and never throws", async () => {
    process.env.GITHUB_RUN_ID = "4321";
    uploadArtifactMock.mockRejectedValue(new Error("artifact service down"));

    await expect(uploadReceipt(RECEIPT_PATH)).resolves.toMatchObject({
      uploaded: false,
      reason: expect.stringContaining("artifact service down"),
    });
    expect(uploadArtifactMock).toHaveBeenCalledTimes(1);
  });

  it("never throws when the collision retry also fails", async () => {
    uploadArtifactMock.mockRejectedValue(conflictError());
    const outcome = await uploadReceipt(RECEIPT_PATH);
    expect(outcome.uploaded).toBe(false);
  });

  it("handles a non-Error failure reason when receipt upload fails", async () => {
    uploadArtifactMock.mockRejectedValue("string-receipt-rejection");
    const outcome = await uploadReceipt(RECEIPT_PATH);
    expect(outcome).toEqual({ uploaded: false, reason: "string-receipt-rejection" });
  });
});

describe("receiptArtifactName (#365)", () => {
  it("embeds a well-formed run id verbatim", () => {
    expect(receiptArtifactName("4321")).toBe(`${RECEIPT_ARTIFACT_PREFIX}-4321`);
  });

  it("is deterministic for the same id (a retried step addresses one artifact name)", () => {
    expect(receiptArtifactName("4321")).toBe(receiptArtifactName("4321"));
    expect(receiptArtifactName("feat/363 canary!")).toBe(receiptArtifactName("feat/363 canary!"));
  });

  it("collapses awkward run ids through the same sanitizer as the report differentiator", () => {
    expect(receiptArtifactName("feat/363 canary!")).toBe(`${RECEIPT_ARTIFACT_PREFIX}-feat-363-canary`);
    expect(receiptArtifactName("protocol.28_v2")).toBe(`${RECEIPT_ARTIFACT_PREFIX}-protocol.28_v2`);
  });

  it("falls back to a short unique suffix when the id is absent, empty, or blank", () => {
    for (const id of [undefined, "", "   "]) {
      const name = receiptArtifactName(id);
      expect(name).toMatch(new RegExp(`^${RECEIPT_ARTIFACT_PREFIX}-[a-z0-9]+(-[a-z0-9]+)?$`));
      expect(name).not.toBe(RECEIPT_ARTIFACT_PREFIX);
    }
  });

  it("falls back to a short unique suffix when the run id sanitizes to empty (#848)", () => {
    for (const id of ["!!!", "///", " \t "]) {
      const name = receiptArtifactName(id);
      expect(name).toMatch(new RegExp(`^${RECEIPT_ARTIFACT_PREFIX}-[a-z0-9]+(-[a-z0-9]+)?$`));
      expect(name).not.toBe(`${RECEIPT_ARTIFACT_PREFIX}-`);
    }
  });

  it("trims a padded run id to its documented name", () => {
    expect(receiptArtifactName("  4321  ")).toBe(`${RECEIPT_ARTIFACT_PREFIX}-4321`);
  });
});

