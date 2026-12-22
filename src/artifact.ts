import { DefaultArtifactClient } from "@actions/artifact";
import * as core from "@actions/core";
import * as fs from "node:fs";
import * as path from "node:path";

/**
 * The stable, documented artifact name used by the common case of a single
 * Action invocation per workflow run. It is always tried first, so existing
 * consumers are never silently renamed.
 */
export const ARTIFACT_NAME = "stellar-protocol-canary-report";

/**
 * Stable prefix of the Execution Receipt artifact (#362). The full name is
 * run-scoped (`stellar-canary-receipt-<run-id>`) so the receipt never
 * collides with the report artifact and downstream consumers can fetch it
 * by a predictable name.
 */
export const RECEIPT_ARTIFACT_PREFIX = "stellar-canary-receipt";

/**
 * Describes the result of an artifact upload attempt.
 *
 * `reason` is present only when `uploaded` is `false`; a successful upload
 * returns `true` without a reason. Upload failures are reported through this
 * outcome and are not thrown.
 */
export interface ArtifactUploadOutcome {
  /** Whether the report artifact was uploaded successfully. */
  readonly uploaded: boolean;
  /** The failure reason, present only when `uploaded` is `false`. */
  readonly reason?: string | undefined;
  /** The name of the artifact, present when `uploaded` is `true`. */
  readonly name?: string | undefined;
  /** The artifact ID, present when `uploaded` is `true` and returned by the client. */
  readonly id?: number | undefined;
}

/**
 * Maximum length of a sanitized differentiator suffix. Bounds the final
 * artifact name while keeping the value readable.
 */
export const MAX_DIFFERENTIATOR_LENGTH = 64;

/**
 * Reduces a caller-supplied differentiator (for example the resolved
 * protocol/network) to a value that is valid inside a GitHub artifact
 * name. GitHub permits alphanumerics, `-`, `_`, and `.`; everything else
 * collapses to `-`. Dot-only segments (`.`, `..`) and overlong values are
 * normalized to a safe bounded form.
 */
function sanitizeDifferentiator(value: string): string {
  const sanitized = value
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (sanitized === "" || /^\.+$/.test(sanitized)) {
    return "";
  }
  const bounded = sanitized.slice(0, MAX_DIFFERENTIATOR_LENGTH).replace(/-+$/g, "");
  if (/^\.+$/.test(bounded)) {
    return "";
  }
  return bounded;
}

/**
 * Builds the name used when the stable {@link ARTIFACT_NAME} is already
 * taken in the current workflow run. A `differentiator` keeps the name
 * stable and predictable (e.g. `stellar-protocol-canary-report-protocol-28`);
 * without one, a short unique suffix is used so nothing collides.
 */
export function fallbackArtifactName(differentiator?: string): string {
  const suffix = differentiator === undefined ? "" : sanitizeDifferentiator(differentiator);
  if (suffix !== "") {
    return `${ARTIFACT_NAME}-${suffix}`;
  }
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return `${ARTIFACT_NAME}-${unique}`;
}

/**
 * True when `error` is the artifact API rejecting a name that already
 * exists in the current workflow run (a 409 Conflict), as opposed to any
 * other upload failure. `@actions/artifact` surfaces this as
 * `Received non-retryable error: Failed request: (409) Conflict: ...`.
 */
export function isArtifactNameCollision(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  if (/\(409\)/.test(message) || /conflict/i.test(message)) {
    return true;
  }
  return /already exists/i.test(message) && /artifact/i.test(message);
}

/**
 * Maximum attempts to upload a report artifact before giving up on collisions (#494).
 */
export const MAX_REPORT_UPLOAD_ATTEMPTS = 3;

/**
 * Builds candidate artifact names across successive attempts.
 * Attempt 1: stable name {@link ARTIFACT_NAME}.
 * Attempt 2: readable differentiator name when available, else a unique name.
 * Attempt 3+: unique name with short random suffix to guarantee distinct names.
 */
function candidateReportArtifactName(attempt: number, differentiator?: string): string {
  if (attempt === 1) {
    return ARTIFACT_NAME;
  }
  const hasDifferentiator = differentiator !== undefined && sanitizeDifferentiator(differentiator) !== "";
  if (attempt === 2 && hasDifferentiator) {
    return fallbackArtifactName(differentiator);
  }
  const base = hasDifferentiator ? fallbackArtifactName(differentiator) : ARTIFACT_NAME;
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return `${base}-${unique}`;
}

const MAX_SYMLINK_DEPTH = 16;

/**
 * Resolves `targetPath` to a canonical path for containment checks and
 * deduplication. Resolves symlinks on existing files (including dangling
 * symlinks, by following `readlinkSync` up to {@link MAX_SYMLINK_DEPTH} hops)
 * and falls back to resolving the deepest existing ancestor when a path does
 * not exist on disk yet.
 */
function resolveRealPathBestEffort(targetPath: string, depth: number = 0): string {
  const resolved = path.resolve(targetPath);
  if (depth > MAX_SYMLINK_DEPTH) {
    throw new Error(`Exceeded maximum symlink depth (${MAX_SYMLINK_DEPTH}) while resolving "${targetPath}".`);
  }
  try {
    return fs.realpathSync(resolved);
  } catch {
    try {
      if (fs.lstatSync(resolved).isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(resolved);
        const nextTarget = path.resolve(path.dirname(resolved), linkTarget);
        return resolveRealPathBestEffort(nextTarget, depth + 1);
      }
    } catch {
      // Not a symlink (or inaccessible); resolve deepest existing ancestor below.
    }
    const suffixParts: string[] = [];
    let current = resolved;
    while (true) {
      const parent = path.dirname(current);
      if (parent === current) {
        return resolved;
      }
      suffixParts.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync(current), ...suffixParts);
      } catch {
        // Keep walking up to the nearest existing ancestor.
      }
    }
  }
}

function normalizeForComparison(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function isPathInsideRoot(candidateRealPath: string, rootRealPath: string): boolean {
  const candidate = normalizeForComparison(candidateRealPath);
  const root = normalizeForComparison(rootRealPath);
  const rel = path.relative(root, candidate);
  if (rel === "" || rel === "." || rel === "..") {
    return false;
  }
  return !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Builds the validated, deduplicated upload file list scoped strictly to
 * `path.dirname(reportPath)`. Any path that resolves outside the report
 * directory (via `..` traversal, a different drive/root, or a symlink escape)
 * throws an error so the caller can fail closed without calling the artifact
 * upload API.
 */
function scopeAndDeduplicateReportFiles(
  reportPath: string,
  additionalFiles: readonly string[],
): { readonly files: string[]; readonly rootDirectory: string } {
  const rootDirectory = path.dirname(reportPath);
  const rootRealPath = resolveRealPathBestEffort(rootDirectory);
  const seen = new Set<string>();
  const files: string[] = [];

  const reportRealPath = resolveRealPathBestEffort(reportPath);
  if (!isPathInsideRoot(reportRealPath, rootRealPath)) {
    throw new Error(
      `Report path "${reportPath}" resolves outside the allowed upload root "${rootDirectory}".`,
    );
  }
  seen.add(normalizeForComparison(reportRealPath));
  files.push(reportPath);

  for (const candidate of additionalFiles) {
    if (candidate.trim() === "") {
      throw new Error("Additional artifact file path must not be empty.");
    }
    const resolvedCandidate = path.isAbsolute(candidate)
      ? candidate
      : path.resolve(rootDirectory, candidate);
    const candidateRealPath = resolveRealPathBestEffort(resolvedCandidate);
    if (!isPathInsideRoot(candidateRealPath, rootRealPath)) {
      throw new Error(
        `Additional artifact file "${candidate}" resolves outside the allowed upload root "${rootDirectory}".`,
      );
    }
    const key = normalizeForComparison(candidateRealPath);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const rel = path.relative(rootRealPath, candidateRealPath);
    const matchesRaw =
      path.isAbsolute(candidate) &&
      normalizeForComparison(path.normalize(candidate)) ===
        normalizeForComparison(path.join(rootDirectory, rel));
    files.push(matchesRaw ? candidate : candidateRealPath);
  }

  return { files, rootDirectory };
}

/**
 * Uploads the JSON report as a workflow artifact. Artifact upload is
 * always auxiliary (section 30/62 of the product spec): a failure here is
 * logged as a warning and reflected in the returned outcome, but it never
 * throws and never changes the underlying compatibility result.
 *
 * All uploaded files are deduplicated and strictly scoped to
 * `path.dirname(reportPath)`: additional files resolving outside the report
 * directory (via traversal or symlinks) are rejected without invoking the
 * artifact client.
 *
 * GitHub requires artifact names to be unique within a workflow run, so a
 * second invocation (a matrix leg, or a second Action step) would
 * otherwise fail to upload. The stable {@link ARTIFACT_NAME} is tried
 * first; only if the service reports that name as taken does the upload
 * retry under a name derived from `differentiator` (falling back to a
 * short unique suffix when none was provided or when multiple invocations
 * share the same differentiator, #494).
 */
export async function uploadReport(
  reportPath: string,
  differentiator?: string,
  retentionDays?: number,
  additionalFiles?: readonly string[],
): Promise<ArtifactUploadOutcome>;
export async function uploadReport(
  reportPath: string,
  differentiator?: string,
  additionalFiles?: readonly string[],
  retentionDays?: number,
): Promise<ArtifactUploadOutcome>;
export async function uploadReport(
  reportPath: string,
  differentiator?: string,
  arg3?: number | readonly string[],
  arg4?: readonly string[] | number,
): Promise<ArtifactUploadOutcome> {
  const retentionDays =
    typeof arg3 === "number" ? arg3 : typeof arg4 === "number" ? arg4 : undefined;
  const additionalFiles: readonly string[] =
    Array.isArray(arg3) ? arg3 : Array.isArray(arg4) ? arg4 : [];
  let files: string[];
  let rootDirectory: string;
  try {
    ({ files, rootDirectory } = scopeAndDeduplicateReportFiles(reportPath, additionalFiles));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    core.warning(`Failed to upload ${ARTIFACT_NAME} artifact: ${reason}`);
    return { uploaded: false, reason };
  }
  const options = retentionDays !== undefined ? { retentionDays } : undefined;
  const client = new DefaultArtifactClient();
  let previousName = ARTIFACT_NAME;
  let currentName = ARTIFACT_NAME;

  for (let attempt = 1; attempt <= MAX_REPORT_UPLOAD_ATTEMPTS; attempt += 1) {
    currentName = candidateReportArtifactName(attempt, differentiator);
    try {
      if (attempt > 1) {
        core.info(
          `Artifact name "${previousName}" is already used in this workflow run; ` +
            `uploading this report as "${currentName}" instead.`,
        );
      }
      const response = await client.uploadArtifact(
        currentName,
        files,
        rootDirectory,
        ...(options !== undefined ? [options] : []),
      );
      core.info(`Uploaded ${currentName} artifact.`);
      return {
        uploaded: true,
        name: currentName,
        ...(response?.id !== undefined ? { id: response.id } : {}),
      };
    } catch (error) {
      if (!isArtifactNameCollision(error) || attempt === MAX_REPORT_UPLOAD_ATTEMPTS) {
        const reason = error instanceof Error ? error.message : String(error);
        core.warning(`Failed to upload ${currentName} artifact: ${reason}`);
        return { uploaded: false, reason };
      }
      previousName = currentName;
    }
  }

  return { uploaded: false, reason: `Failed to upload artifact after ${MAX_REPORT_UPLOAD_ATTEMPTS} attempts.` };
}

/**
 * The artifact name for the Execution Receipt of the current workflow run:
 * `stellar-canary-receipt-<run-id>`, falling back to a short unique suffix
 * when `GITHUB_RUN_ID` is unavailable (outside a workflow) or when the
 * run ID sanitizes to an empty string, so the name is never empty or
 * colliding with itself.
 */
export function receiptArtifactName(runId: string | undefined): string {
  const sanitized = sanitizeDifferentiator(runId ?? "");
  if (sanitized !== "") {
    return `${RECEIPT_ARTIFACT_PREFIX}-${sanitized}`;
  }
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return `${RECEIPT_ARTIFACT_PREFIX}-${unique}`;
}

/**
 * Uploads the Execution Receipt JSON (#362) as a run-scoped workflow
 * artifact. Like {@link uploadReport}, this is auxiliary: failures are
 * logged and reflected in the returned outcome, never thrown, and never
 * change the compatibility result. Because the name embeds the run id it is
 * unique per run already; if a second Action invocation in the *same* run
 * collides on it (409), the upload retries with a bounded unique suffix,
 * mirroring the report artifact's collision behavior.
 */
export async function uploadReceipt(
  receiptPath: string,
  retentionDays?: number,
): Promise<ArtifactUploadOutcome> {
  let name = receiptArtifactName(process.env.GITHUB_RUN_ID);
  const preferredName = name;
  const options = retentionDays !== undefined ? { retentionDays } : undefined;
  const client = new DefaultArtifactClient();
  let previousName = preferredName;

  for (let attempt = 1; attempt <= MAX_REPORT_UPLOAD_ATTEMPTS; attempt += 1) {
    if (attempt > 1) {
      const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      name = `${preferredName}-${unique}`;
      core.info(
        `Artifact name "${previousName}" is already used in this workflow run; ` +
          `uploading this receipt as "${name}" instead.`,
      );
    }

    try {
      const response = await client.uploadArtifact(
        name,
        [receiptPath],
        path.dirname(receiptPath),
        ...(options !== undefined ? [options] : []),
      );
      core.info(`Uploaded ${name} artifact.`);
      return {
        uploaded: true,
        name,
        ...(response?.id !== undefined ? { id: response.id } : {}),
      };
    } catch (error) {
      if (!isArtifactNameCollision(error) || attempt === MAX_REPORT_UPLOAD_ATTEMPTS) {
        const reason = error instanceof Error ? error.message : String(error);
        core.warning(`Failed to upload ${name} artifact: ${reason}`);
        return { uploaded: false, reason };
      }
      previousName = name;
    }
  }

  return { uploaded: false, reason: `Failed to upload artifact after ${MAX_REPORT_UPLOAD_ATTEMPTS} attempts.` };
}

/** Stable prefix of the opt-in redacted diagnostics artifact (#331). */
export const DIAGNOSTICS_ARTIFACT_PREFIX = "stellar-canary-diagnostics";

/**
 * Artifact name for the diagnostics bundle: run-scoped when a run ID exists,
 * otherwise a short unique suffix. Never includes user inputs or secrets.
 */
export function diagnosticsArtifactName(runId: string | undefined): string {
  const id = runId?.trim() ?? "";
  if (id !== "") {
    return `${DIAGNOSTICS_ARTIFACT_PREFIX}-${sanitizeDifferentiator(id)}`;
  }
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  return `${DIAGNOSTICS_ARTIFACT_PREFIX}-${unique}`;
}

/**
 * Uploads the opt-in redacted diagnostics bundle. Like the report and receipt
 * uploads this is auxiliary: failures are logged and returned, never thrown,
 * and never replace the original execution failure.
 */
export async function uploadDiagnostics(
  diagnosticsPath: string,
  retentionDays?: number,
): Promise<ArtifactUploadOutcome> {
  const preferredName = diagnosticsArtifactName(process.env.GITHUB_RUN_ID);
  let name = preferredName;
  const options = retentionDays !== undefined ? { retentionDays } : undefined;
  try {
    const client = new DefaultArtifactClient();
    let response;
    try {
      response = await client.uploadArtifact(
        name,
        [diagnosticsPath],
        path.dirname(diagnosticsPath),
        ...(options !== undefined ? [options] : []),
      );
    } catch (error) {
      if (!isArtifactNameCollision(error)) {
        throw error;
      }
      const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      name = `${preferredName}-${unique}`;
      response = await client.uploadArtifact(
        name,
        [diagnosticsPath],
        path.dirname(diagnosticsPath),
        ...(options !== undefined ? [options] : []),
      );
    }
    core.info(`Uploaded ${name} artifact.`);
    return {
      uploaded: true,
      name,
      ...(response?.id !== undefined ? { id: response.id } : {}),
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    core.warning(`Failed to upload ${name} artifact: ${reason}`);
    return { uploaded: false, reason };
  }
}
