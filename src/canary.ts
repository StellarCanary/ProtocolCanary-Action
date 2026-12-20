import * as cache from "@actions/cache";
import * as core from "@actions/core";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as https from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import * as toolCache from "@actions/tool-cache";

import {
  consumeResponse,
  MAX_API_RESPONSE_BYTES,
  MAX_CHECKSUM_MANIFEST_BYTES,
  MAX_RELEASE_ASSET_BYTES,
  readResponseText,
} from "./http-response";
import { isExactGithubApiUrl, parseSafeHttpsUrl } from "./safe-url";

import type { ChildProcessEnvironment } from "./child-env";
import { buildChildEnvironment } from "./child-env";
import {
  CanaryExecutionFailedError,
  CanaryNotFoundError,
  ChecksumMismatchError,
  InstallationFailedError,
  InvalidInputError,
  TimeoutError,
} from "./errors";
import { githubFetch } from "./github";
import { resolveGithubToken } from "./inputs";
import { formatSafeDiagnosticTail, printLogBlock } from "./log-block";
import type { CheckExecutionResult } from "./runner";
import { CARGO_INSTALL_TIMEOUT_FLOOR_MS, runCheck } from "./runner";
import type { ResolvedVersion } from "./version";
import { assessEngineVersion, CANARY_API_REPO_URL, CANARY_REPO_URL } from "./version";

/**
 * Describes the origin of an installed binary.
 * - "source-build": Compiled via `cargo install` from source (git commit/tag) on the runner
 * - "release-asset": Downloaded as a prebuilt release asset
 */
export type BinaryOrigin = "source-build" | "release-asset";

/**
 * Describes a Canary binary that has been located or restored and verified
 * ready for the Action to execute.
 *
 * The reported version is read from the binary itself and has been checked
 * against the resolved requested version; it is not merely the requested
 * input value.
 */
export interface InstalledCanary {
  /** Absolute path to the verified executable on the runner. */
  readonly binaryPath: string;
  /** Version reported by the executable after verification. */
  readonly version: string;
  /** Origin of the binary - affects integrity verification strategy. */
  readonly origin: BinaryOrigin;
}

function installRoot(): string {
  const runnerTemp = process.env.RUNNER_TEMP?.trim();
  return path.join(runnerTemp === undefined || runnerTemp === "" ? os.tmpdir() : runnerTemp, "stellar-canary-action");
}

function installedBinaryPath(root = installRoot()): string {
  return path.join(root, "bin", binaryName());
}

function digestSidecarPath(binaryPath: string): string {
  return path.join(path.dirname(binaryPath), "stellar-canary.sha256");
}

function originSidecarPath(binaryPath: string): string {
  return path.join(path.dirname(binaryPath), "stellar-canary.origin");
}

function readInstalledOrigin(binaryPath: string): BinaryOrigin | undefined {
  try {
    const origin = fs.readFileSync(originSidecarPath(binaryPath), "utf8").trim();
    return origin === "source-build" || origin === "release-asset" ? origin : undefined;
  } catch {
    return undefined;
  }
}

function writeInstalledOrigin(binaryPath: string, origin: BinaryOrigin): void {
  fs.writeFileSync(originSidecarPath(binaryPath), `${origin}\n`, { mode: 0o600 });
}

function ensureInstallRoot(): string {
  const root = installRoot();
  try {
    fs.mkdirSync(path.join(root, "bin"), { recursive: true, mode: 0o700 });
  } catch (error) {
    throw new InstallationFailedError(
      `Could not create the Action-owned Protocol-Canary install root at ${root}: ${String(error)}`,
    );
  }
  return root;
}

function binaryName(): string {
  return process.platform === "win32" ? "stellar-canary.exe" : "stellar-canary";
}

function cargoBinDir(): string {
  const cargoHome = process.env.CARGO_HOME ?? path.join(os.homedir(), ".cargo");
  return path.join(cargoHome, "bin");
}

function isTrustedExecutable(binaryPath: string): boolean {
  if (!path.isAbsolute(binaryPath)) {
    return false;
  }

  try {
    const binary = fs.lstatSync(binaryPath);
    const directory = fs.lstatSync(path.dirname(binaryPath));
    if (!binary.isFile() || binary.isSymbolicLink() || !directory.isDirectory() || directory.isSymbolicLink()) {
      return false;
    }

    if (process.platform !== "win32") {
      const uid = process.getuid?.();
      const trustedOwner = (owner: number): boolean => owner === 0 || (uid !== undefined && owner === uid);
      if (
        uid === undefined ||
        !trustedOwner(binary.uid) ||
        !trustedOwner(directory.uid) ||
        (binary.mode & 0o111) === 0 ||
        (binary.mode & 0o7022) !== 0 ||
        (directory.mode & 0o022) !== 0
      ) {
        return false;
      }
    }

    return true;
  } catch {
    return false;
  }
}

function findInPath(): string[] {
  const candidates: string[] = [];
  const configuredPath = process.env.PATH ?? "";
  if (configuredPath === "") {
    return candidates;
  }

  for (const section of configuredPath.split(path.delimiter)) {
    if (section === "" || !path.isAbsolute(section)) {
      core.warning(`Ignoring invalid PATH entry ${JSON.stringify(section)} while searching for stellar-canary.`);
      continue;
    }

    const candidate = path.join(section, binaryName());
    if (fs.existsSync(candidate)) {
      candidates.push(candidate);
    }
  }
  return candidates;
}

function findInToolCache(version: string): string[] {
  if ((process.env.RUNNER_TOOL_CACHE ?? "").trim() === "") {
    return [];
  }

  try {
    const installDir = toolCache.find("stellar-canary", version, process.arch);
    if (installDir === "") {
      return [];
    }
    return [path.join(installDir, binaryName()), path.join(installDir, "bin", binaryName())].filter((candidate) =>
      fs.existsSync(candidate),
    );
  } catch (error) {
    core.debug(`Could not search the tool cache for stellar-canary ${version}: ${String(error)}`);
    return [];
  }
}

async function expectedPublishedBinaryChecksum(
  binaryPath: string,
  resolved: ResolvedVersion,
  token?: string,
): Promise<string | undefined> {
  const checksums = await lookupPublishedChecksums(resolved.version, token);
  if (checksums === undefined) {
    core.warning(
      `Refusing to execute the pre-installed stellar-canary at ${binaryPath}: no published checksum is available.`,
    );
    return undefined;
  }

  const assetName = getReleaseAssetName();
  const expected = selectExpectedChecksum(checksums, assetName);
  if (expected === undefined) {
    core.warning(
      `Refusing to execute the pre-installed stellar-canary at ${binaryPath}: ` +
        `the published checksum manifest has no exact entry for ${assetName ?? `${process.platform}/${process.arch} (no release asset mapping)`}.`,
    );
  }
  return expected;
}

async function matchesPublishedChecksum(binaryPath: string, expected: string): Promise<boolean> {
  try {
    const actual = await sha256File(binaryPath);
    if (actual === expected) {
      return true;
    }
    core.warning(`Ignoring pre-installed stellar-canary at ${binaryPath}: its published checksum does not match.`);
  } catch (error) {
    core.warning(`Ignoring pre-installed stellar-canary at ${binaryPath}: could not verify its checksum (${String(error)}).`);
  }
  return false;
}

/**
 * Maps Node's `process.platform`/`process.arch` names to the Rust target
 * triples Protocol-Canary builds its prebuilt release binaries for (issue
 * #359). Keys are `${platform}-${arch}`; only the platforms the engine
 * actually ships (Linux x86_64/aarch64, macOS x86_64/aarch64, and Windows
 * x86_64) have an entry.
 */
export const PREBUILT_TARGET_TRIPLES: Readonly<Record<string, string>> = {
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "darwin-x64": "x86_64-apple-darwin",
  "darwin-arm64": "aarch64-apple-darwin",
  "win32-x64": "x86_64-pc-windows-msvc",
};

/** Returns the release target triple for a runner platform/arch pair, or
 * throws an {@link InstallationFailedError} naming the unsupported pair and
 * the supported set when no prebuilt binary exists for it. */
export function prebuiltTargetTriple(platform: string, arch: string): string {
  const key = `${platform}-${arch}`;
  const triple = PREBUILT_TARGET_TRIPLES[key];
  if (triple === undefined) {
    const supported = Object.entries(PREBUILT_TARGET_TRIPLES)
      .map(([pair, target]) => `${pair} (${target})`)
      .join(", ");
    throw new InstallationFailedError(
      `Unsupported platform ${key} for prebuilt Protocol-Canary releases: this Action installs ` +
        `prebuilt binaries only for ${supported}.`,
    );
  }
  return triple;
}

/** Name the Protocol-Canary release uses for its prebuilt archive for a
 * target triple: `stellar-canary-${version}-${target}.tar.gz`, with a `.zip`
 * variant accepted for Windows where release tooling commonly emits one. */
function prebuiltAssetName(version: string, triple: string): string {
  return `stellar-canary-${version}-${triple}.tar.gz`;
}

/** Maximum wall-clock time for one release archive download. */
const PREBUILT_DOWNLOAD_TIMEOUT_MS = 120_000;
const PREBUILT_DOWNLOAD_SOCKET_TIMEOUT_MS = 30_000;
const PREBUILT_DOWNLOAD_MAX_ATTEMPTS = 3;

/**
 * Time bounds for the three small helper child processes the install chain
 * supervises (#521): the `<binary> version` probe, the `cargo --version`
 * probe, and the `tar -xf` extraction of a prebuilt archive. A candidate
 * binary, the toolchain, or an archive extractor that spawns but never
 * exits is a state the Action must handle, not assume away: each process is
 * terminated through the bounded runner (`runCheck` in src/runner.ts) when
 * it exceeds its bound, so a stuck helper can never keep the job alive
 * until GitHub's much longer job-level timeout. Exported (and injectable
 * per call) so tests can exercise the timeout path with a short bound.
 */
export const VERSION_PROBE_TIMEOUT_MS = 30_000;
export const CARGO_PROBE_TIMEOUT_MS = 30_000;
export const TAR_EXTRACTION_TIMEOUT_MS = 5 * 60_000;

/** GETs one HTTPS GitHub release URL and writes its binary response to
 * `destPath`. Redirects are rejected while D-11 remains blocked; this path
 * never parses or requests a Location target. The download has a 120-second
 * wall-clock budget, an asset-size limit, and partial files are removed on
 * every failure. */
export async function httpsGetFile(url: string, destPath: string): Promise<void> {
  const deadline = Date.now() + PREBUILT_DOWNLOAD_TIMEOUT_MS;
  for (let attempt = 1; attempt <= PREBUILT_DOWNLOAD_MAX_ATTEMPTS; attempt++) {
    const remainingTimeMs = deadline - Date.now();
    if (remainingTimeMs <= 0) {
      throw new InstallationFailedError(
        `Release asset download exceeded its ${PREBUILT_DOWNLOAD_TIMEOUT_MS} ms total time budget.`,
      );
    }
    try {
      await httpsGetFileAttempt(url, destPath, remainingTimeMs);
      return;
    } catch (error) {
      const timedOut =
        error instanceof Error &&
        (/^timed out downloading release asset$/.test(error.message) ||
          /^release asset download exceeded its \d+ ms total time budget$/.test(error.message));
      if (!timedOut) throw error;
      if (Date.now() >= deadline) {
        throw new InstallationFailedError(
          `Release asset download exceeded its ${PREBUILT_DOWNLOAD_TIMEOUT_MS} ms total time budget: ${error.message}`,
        );
      }
      if (attempt === PREBUILT_DOWNLOAD_MAX_ATTEMPTS) {
        throw new InstallationFailedError(
          `Release asset download exhausted its retry limit after ${PREBUILT_DOWNLOAD_MAX_ATTEMPTS} attempts: ${error.message}`,
        );
      }
    }
  }
}

function httpsGetFileAttempt(url: string, destPath: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let request: ClientRequest | undefined = undefined;
    let file: fs.WriteStream | undefined;
    let responseBody: IncomingMessage | undefined;
    const totalTimeout: { handle?: ReturnType<typeof setTimeout> } = {};
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      if (totalTimeout.handle !== undefined) clearTimeout(totalTimeout.handle);
      responseBody?.destroy();
      request?.destroy();
      const removePartial = (): void => {
        fs.rm(destPath, { force: true }, (cleanupError) => {
          if (cleanupError !== undefined) {
            core.debug(
              `Could not remove partial download ${destPath}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
            );
          }
          reject(error);
        });
      };
      if (file !== undefined && !file.closed) {
        file.once("close", removePartial);
        file.destroy();
      } else {
        removePartial();
      }
    };
    const succeed = (): void => {
      if (!settled) {
        settled = true;
        if (totalTimeout.handle !== undefined) clearTimeout(totalTimeout.handle);
        resolve();
      }
    };

    const parsed = parseSafeHttpsUrl(url);
    if (parsed.url === undefined) {
      fail(new Error(`release asset URL rejected: ${parsed.reason}`));
      return;
    }
    if (parsed.url.hostname.toLowerCase() !== "github.com") {
      fail(new Error("release asset URL host is not the observed github.com source host"));
      return;
    }

    totalTimeout.handle = setTimeout(
      () => fail(new Error(`release asset download exceeded its ${timeoutMs} ms total time budget`)),
      timeoutMs,
    );
    try {
      request = https.get(url, { headers: { "User-Agent": "ProtocolCanary-Action" } }, (response) => {
        const status = response.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          response.resume();
          fail(new Error(`release asset returned HTTP ${String(status)}; redirects are disabled while D-11 remains blocked`));
          return;
        }
        if (status !== 200) {
          response.resume();
          fail(new Error(`GitHub returned status ${String(status)} for release asset URL`));
          return;
        }
        responseBody = response;
        file = fs.createWriteStream(destPath);
        const destination = file;
        destination.on("error", fail);
        // Wait until the file descriptor is closed, not merely until writes finish.
        // downloadVerifiedPack removes the containing staging directory as soon as
        // this promise resolves; on Windows, removing it while the handle is still
        // open can fail with ENOTEMPTY/permission errors.
        destination.once("close", succeed);
        destination.on("drain", () => response.resume());
        consumeResponse(response, url, MAX_RELEASE_ASSET_BYTES, (chunk) => {
          if (!destination.write(chunk)) response.pause();
        }).then(() => {
          if (!settled) destination.end();
        }).catch(fail);
      });
      request.on("timeout", () => {
        request?.destroy(new Error(`timed out downloading release asset`));
      });
      request.setTimeout?.(Math.min(timeoutMs, PREBUILT_DOWNLOAD_SOCKET_TIMEOUT_MS));
      request.on("error", fail);
    } catch {
      fail(new Error("could not start HTTPS release asset download"));
    }
  });
}

/** Asset names a Protocol-Canary release is expected to use for its
 * checksum manifest (for example `SHA256SUMS` or `checksums.txt`). */
const CHECKSUM_ASSET_PATTERN = /(sha-?256|sha-?512|checksums?|shasums?)/i;
const CHECKSUM_REQUEST_TIMEOUT_MS = 10_000;

interface ReleaseAsset {
  readonly name?: unknown;
  readonly browser_download_url?: unknown;
}

/** Returns the configured release binary name for a platform and architecture.
 * A mapping is not evidence that a release publishes that asset. Unknown
 * targets have no mapping and must never use a generic binary checksum. */
export function getReleaseAssetName(platform: string = process.platform, arch: string = process.arch): string | undefined {
  if (platform === "linux" && arch === "x64") {
    return "stellar-canary-linux-x86_64";
  }
  if (platform === "linux" && arch === "arm64") {
    return "stellar-canary-linux-aarch64";
  }
  if (platform === "darwin" && arch === "x64") {
    return "stellar-canary-macos-x86_64";
  }
  if (platform === "darwin" && arch === "arm64") {
    return "stellar-canary-macos-aarch64";
  }
  if (platform === "win32" && arch === "x64") {
    return "stellar-canary-windows-x86_64.exe";
  }
  return undefined;
}

/** GETs a URL as text, authenticating when a token is available and the host is api.github.com.
 * Rejects on any non-200 response, timeout, transport error, or oversized/
 * incomplete body. Manifest callers supply their smaller dedicated limit. */
export function httpsGetText(url: string, token: string | undefined, maxBytes: number = MAX_API_RESPONSE_BYTES): Promise<string> {
  return new Promise((resolve, reject) => {
    const parsed = parseSafeHttpsUrl(url);
    if (parsed.url === undefined) {
      reject(new Error(`text request URL rejected: ${parsed.reason}`));
      return;
    }

    const headers: Record<string, string> = {
      "User-Agent": "ProtocolCanary-Action",
      Accept: "application/vnd.github+json",
    };
    if (token !== undefined && isExactGithubApiUrl(url)) {
      headers.Authorization = `Bearer ${token}`;
    }

    const request = https.get(url, { headers, timeout: CHECKSUM_REQUEST_TIMEOUT_MS }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`GitHub returned status ${String(response.statusCode)} for ${url}`));
        return;
      }
      readResponseText(response, url, maxBytes).then(resolve).catch((error: unknown) => {
        request.destroy();
        reject(error);
      });
    });
    request.on("timeout", () => {
      request.destroy(new Error(`timed out fetching ${url}`));
    });
    request.on("error", reject);
  });
}

/** Parses a `sha256sum`-style manifest (`<hex digest>  <filename>` lines,
 * with `*` binary-mode markers and `#` comments tolerated) into a map of
 * exact file name to lower-case hex digest. */
function parseChecksumManifest(text: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    if (line === "" || line.startsWith("#")) {
      continue;
    }
    // sha256sum uses one separator space and one mode marker (space or *).
    // Any remaining whitespace belongs to the filename and must stay exact.
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/.exec(line);
    const digest = match?.[1];
    const file = match?.[2];
    if (digest === undefined || file === undefined) {
      continue;
    }
    entries.set(file, digest.toLowerCase());
  }
  return entries;
}

/**
 * Looks up the checksum manifest Protocol-Canary publishes alongside a
 * release, if any. Returns `undefined` — never throws — when no release,
 * no checksum asset, or no parseable manifest is available. Callers reject
 * unverifiable release binaries; source builds do not use this lookup.
 */
async function lookupPublishedChecksums(version: string, explicitToken?: string): Promise<Map<string, string> | undefined> {
  const token = resolveGithubToken(explicitToken);
  try {
    const { body: releaseBody } = await githubFetch(`${CANARY_API_REPO_URL}/releases/tags/v${version}`, token);
    const parsed = JSON.parse(releaseBody) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const assets = (parsed as { assets?: unknown }).assets;
    if (!Array.isArray(assets)) {
      return undefined;
    }
    const checksumAsset = (assets as ReleaseAsset[]).find(
      (asset) =>
        typeof asset.name === "string" &&
        CHECKSUM_ASSET_PATTERN.test(asset.name) &&
        typeof asset.browser_download_url === "string",
    );
    if (checksumAsset === undefined) {
      return undefined;
    }
    const { body: manifest } = await githubFetch(checksumAsset.browser_download_url as string, token, MAX_CHECKSUM_MANIFEST_BYTES);
    const entries = parseChecksumManifest(manifest);
    return entries.size > 0 ? entries : undefined;
  } catch (error) {
    core.debug(`Could not look up a published checksum for Protocol-Canary ${version}: ${String(error)}`);
    return undefined;
  }
}

/** Selects only the exact requested release asset name. An unmapped target
 * or a manifest without that name is unverifiable. */
export function selectExpectedChecksum(entries: Map<string, string>, assetName: string | undefined): string | undefined {
  return assetName === undefined ? undefined : entries.get(assetName);
}

/** Fetches the asset list of the Protocol-Canary GitHub release for a bare
 * version. Rejects on a non-200 response, malformed JSON, or an unexpected
 * shape; callers decide how to degrade. */
async function fetchReleaseAssets(version: string, token?: string): Promise<ReleaseAsset[]> {
  const { body: releaseBody } = await githubFetch(`${CANARY_API_REPO_URL}/releases/tags/v${version}`, resolveGithubToken(token));
  const parsed = JSON.parse(releaseBody) as unknown;
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`unexpected release response shape for v${version}`);
  }
  const assets = (parsed as { assets?: unknown }).assets;
  if (!Array.isArray(assets)) {
    throw new Error(`release v${version} carries no asset list`);
  }
  return assets as ReleaseAsset[];
}

/** Finds the prebuilt archive asset for a target triple in a release's asset
 * list: the canonical `stellar-canary-${version}-${target}.tar.gz` name
 * first, then any `stellar-canary-`-prefixed archive that embeds the triple
 * (release tooling occasionally emits `.zip` for Windows). */
function findPrebuiltAsset(assets: ReleaseAsset[], version: string, triple: string): ReleaseAsset | undefined {
  const canonical = prebuiltAssetName(version, triple);
  const isDownloadable = (asset: ReleaseAsset): boolean =>
    typeof asset.name === "string" && typeof asset.browser_download_url === "string";
  const exact = assets.find((asset) => isDownloadable(asset) && asset.name === canonical);
  if (exact !== undefined) {
    return exact;
  }
  return assets.find(
    (asset) =>
      isDownloadable(asset) &&
      typeof asset.name === "string" &&
      asset.name.startsWith(`stellar-canary-${version}-`) &&
      asset.name.includes(triple) &&
      (asset.name.endsWith(".tar.gz") || asset.name.endsWith(".zip")),
  );
}

/** Hashes a file with SHA-256, streaming so a large binary never has to be
 * read into memory all at once. Exported for the Provenance & Trust summary
 * section (issue #373), which reports the digest of the binary this run
 * actually executed; decision D-07 bounds what that digest may be claimed
 * to prove (data integrity, not authorship). */
export async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.on("data", (chunk) => {
      hash.update(chunk);
    });
    stream.on("end", () => {
      const digest = hash.digest("hex");
      // Do not report completion until the descriptor has closed. Callers may
      // remove a temporary file or its parent directory immediately afterward;
      // Windows can reject that cleanup while the read handle remains open.
      stream.once("close", () => {
        resolve(digest);
      });
    });
  });
}

/** Canonical fixture-pack digest (CF-02): the `sha256:` scheme prefix
 * followed by exactly 64 lowercase hexadecimal characters — the registry's
 * canonical spelling of a pack digest. Anything else is not canonical and
 * cannot be compared. */
const PACK_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

/**
 * True when `value` is a canonical CF-02 pack digest (`sha256:<64 lowercase
 * hex>`). The scheme prefix and the lowercase hex body are both required, so
 * a bare hex string or an uppercase-hex digest is rejected rather than guessed
 * at.
 */
export function isCanonicalPackDigest(value: unknown): value is string {
  return typeof value === "string" && PACK_DIGEST_PATTERN.test(value);
}

/**
 * Computes the CF-02 canonical pack digest of an extracted fixture pack:
 * SHA-256 over one `sha256:<file-content-digest>  <relative-path>` line per
 * regular file below `rootDir`, in sorted path order — a pure function of the
 * pack's contents, independent of directory iteration order.
 */
export function computePackDigest(rootDir: string): string {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files.push(path.relative(rootDir, full).split(path.sep).join("/"));
      }
    }
  };
  walk(rootDir);
  files.sort();
  const hash = crypto.createHash("sha256");
  for (const relativePath of files) {
    const contentDigest = crypto.createHash("sha256").update(fs.readFileSync(path.join(rootDir, relativePath))).digest("hex");
    hash.update(`sha256:${contentDigest}  ${relativePath}\n`);
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Verifies the canonical pack digest of an extracted fixture pack against the
 * expected registry digest, throwing {@link ChecksumMismatchError} when the
 * expected value is not canonical or when the computed digest diverges — so a
 * tampered or truncated pack is never used.
 *
 * Returns the computed digest when it matches.
 */
export function verifyPackDigest(rootDir: string, expectedDigest: string): string {
  const computed = computePackDigest(rootDir);
  if (!isCanonicalPackDigest(expectedDigest)) {
    throw new ChecksumMismatchError(
      `The expected fixture-pack digest ${JSON.stringify(expectedDigest)} is not a canonical CF-02 pack digest ` +
        `(sha256:<64 lowercase hex>); refusing to compare it.`,
    );
  }
  if (computed !== expectedDigest) {
    throw new ChecksumMismatchError(
      `Checksum verification failed for the fixture pack at ${rootDir}: expected pack digest ${expectedDigest}, ` +
        `but the extracted pack hashes to ${computed}. Refusing to use it.`,
    );
  }
  return computed;
}

/**
 * Verifies a downloaded fixture pack archive against its published SHA-256
 * checksum *before* the archive is ever handed to the extractor: a corrupted
 * or truncated download fails here, before extraction, so no partial artifact
 * is ever unpacked. Returns the verified digest.
 */
export async function verifyDownloadedArchive(archivePath: string, expectedChecksum: string): Promise<string> {
  const actual = await sha256File(archivePath);
  if (actual !== expectedChecksum) {
    throw new ChecksumMismatchError(
      `Checksum verification failed for the downloaded pack archive ${path.basename(archivePath)}: expected ` +
        `SHA-256 ${expectedChecksum}, but the download hashes to ${actual}. Refusing to extract it.`,
    );
  }
  return actual;
}

/**
 * Checks the published checksum of a downloaded archive and computes the
 * canonical digest of an already-extracted tree. This helper does not run the
 * extractor. Callers that control extraction must call
 * {@link verifyDownloadedArchive} before extraction, then compute or verify
 * the extracted pack digest afterward. `downloadVerifiedPack` performs those
 * steps separately to keep the order explicit and avoid hashing the archive
 * twice.
 */
export async function downloadAndVerifyPack(
  archivePath: string,
  expectedChecksum: string,
  extractedDir: string,
  expectedPackDigest?: string,
): Promise<string> {
  // Archive checksum first: a corrupted or truncated download throws here,
  // before the archive is ever handed to the extractor.
  await verifyDownloadedArchive(archivePath, expectedChecksum);
  // Then the canonical pack digest of the extracted tree, if one was provided.
  if (expectedPackDigest !== undefined) {
    return verifyPackDigest(extractedDir, expectedPackDigest);
  }
  return computePackDigest(extractedDir);
}

/** GitHub API repository that publishes the canonical fixture packs
 * (ProtocolCanary-Fixtures), as opposed to the engine repository that
 * publishes the prebuilt binaries this Action installs from. */
const FIXTURE_PACKS_API_REPO = "StellarCanary/ProtocolCanary-Fixtures";

/**
 * GitHub REST API base URL for a repository, e.g.
 * `https://api.github.com/repos/StellarCanary/Protocol-Canary`. Derived from
 * the `owner/name` form so the engine and the fixtures registry share one
 * helper.
 */
function githubApiBase(repo: string): string {
  const separator = repo.indexOf("/");
  const owner = separator === -1 ? repo : repo.slice(0, separator);
  const name = separator === -1 ? "" : repo.slice(separator + 1);
  return `https://api.github.com/repos/${owner}/${name}`;
}

/**
 * Fetches the release assets of any published release (the engine releases
 * this Action installs binaries from, the fixture-pack releases whose
 * archives are verified here) over the authenticated GitHub API.
 */
async function fetchReleaseAssetsFor(repo: string, version: string, token?: string): Promise<ReleaseAsset[]> {
  const { body: releaseBody } = await githubFetch(`${githubApiBase(repo)}/releases/tags/v${version}`, resolveGithubToken(token));
  const parsed = JSON.parse(releaseBody) as unknown;
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error(`unexpected release response shape for v${version}`);
  }
  const assets = (parsed as { assets?: unknown }).assets;
  if (!Array.isArray(assets)) {
    throw new Error(`release v${version} carries no asset list`);
  }
  return assets as ReleaseAsset[];
}

/**
 * Fetches the published checksum manifest entries of any release (engine
 * releases or fixture packs) over the authenticated GitHub API, keyed by file
 * name. Returns `undefined` — never throws — when the release carries no
 * checksum asset or the lookup cannot complete, so callers degrade exactly as
 * the engine-side lookup does.
 */
async function lookupPublishedChecksumsFor(
  repo: string,
  version: string,
  explicitToken?: string,
): Promise<Map<string, string> | undefined> {
  const token = resolveGithubToken(explicitToken);
  try {
    const { body: releaseBody } = await githubFetch(`${githubApiBase(repo)}/releases/tags/v${version}`, token);
    const parsed = JSON.parse(releaseBody) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const assets = (parsed as { assets?: unknown }).assets;
    if (!Array.isArray(assets)) {
      return undefined;
    }
    const checksumAsset = (assets as ReleaseAsset[]).find(
      (asset) =>
        typeof asset.name === "string" &&
        CHECKSUM_ASSET_PATTERN.test(asset.name) &&
        typeof asset.browser_download_url === "string",
    );
    if (checksumAsset === undefined) {
      return undefined;
    }
    const { body: manifest } = await githubFetch(
      checksumAsset.browser_download_url as string,
      token,
      MAX_CHECKSUM_MANIFEST_BYTES,
    );
    const entries = parseChecksumManifest(manifest);
    return entries.size > 0 ? entries : undefined;
  } catch (error) {
    core.debug(`Could not look up a published checksum for release v${version}: ${String(error)}`);
    return undefined;
  }
}

/** Looks up the published checksum entries of the engine repository. */

/**
 * Downloads the canonical fixture pack archive for a pack release tag,
 * verifies it against the published checksum manifest before extraction,
 * then computes the canonical registry pack digest over the extracted files
 * (#339, #346). The archive uses a separate temporary directory so it is not
 * included in that pack digest.
 *
 * The archive checksum is verified *before* extraction, so a corrupted or
 * truncated download aborts with a {@link ChecksumMismatchError} and never
 * reaches the extractor; the extracted tree is then checked against the
 * canonical pack digest. Any divergence throws {@link ChecksumMismatchError}.
 *
 * Returns the retained directory containing the verified extracted pack. The
 * archive's temporary directory is always removed, and the pack staging
 * directory is removed on every failure path.
 */
export async function downloadVerifiedPack(version: string, protocol: number, token?: string): Promise<string> {
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "protocolcanary-pack-"));
  const archiveName = `protocol-${protocol}-${version}.tar.gz`;
  let archiveStagingDir: string | undefined;
  let keepStaging = false;
  try {
    archiveStagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "protocolcanary-pack-archive-"));
    const archivePath = path.join(archiveStagingDir, archiveName);
    const assets = await fetchReleaseAssetsFor(FIXTURE_PACKS_API_REPO, version, token);
    const archive = assets.find(
      (asset) =>
        typeof asset.name === "string" &&
        (asset.name.endsWith(".tar.gz") || asset.name.endsWith(".zip")) &&
        asset.name.includes(`protocol-${String(protocol)}`),
    );
    if (archive === undefined || typeof archive.name !== "string" || typeof archive.browser_download_url !== "string") {
      throw new Error(`Release v${version} publishes no fixture pack archive for protocol ${String(protocol)}.`);
    }
    const checksums = await lookupPublishedChecksumsFor(FIXTURE_PACKS_API_REPO, version, token);
    const expectedChecksum = checksums?.get(archive.name);
    if (expectedChecksum === undefined) {
      throw new Error(
        `The release v${version} publishes no usable checksum entry for the fixture pack archive ${archive.name}; refusing to extract it.`,
      );
    }
    await httpsGetFile(archive.browser_download_url, archivePath);
    const archiveDigest = await verifyDownloadedArchive(archivePath, expectedChecksum);
    await extractPrebuiltArchive(archivePath, stagingDir);
    const digest = computePackDigest(stagingDir);
    core.info(
      `Verified fixture pack archive ${archive.name} (SHA-256 ${archiveDigest}) before extraction; ` +
        `computed extracted pack digest ${digest}.`,
    );
    keepStaging = true;
    return stagingDir;
  } finally {
    // Windows runners can briefly keep downloaded archive files busy after the
    // stream closes (for example, during antivirus inspection). Retry transient
    // ENOTEMPTY/EPERM failures so cleanup does not replace the original checksum
    // or extraction error.
    if (archiveStagingDir !== undefined) {
      fs.rmSync(archiveStagingDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
    if (!keepStaging) {
      fs.rmSync(stagingDir, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  }
}


async function hasValidInstallDigest(binaryPath: string): Promise<boolean> {
  try {
    const expected = fs.readFileSync(digestSidecarPath(binaryPath), "utf8").trim();
    return /^[0-9a-fA-F]{64}$/.test(expected) && (await sha256File(binaryPath)) === expected.toLowerCase();
  } catch {
    return false;
  }
}
/**
 * Verifies an installed or cached binary against the checksum published with
 * its release, when applicable.
 *
 * - For binaries built from source (origin "source-build"), release checksums
 *   do NOT apply: the integrity anchor is the immutable commit/tag pin, so no
 *   manifest lookup is performed and the outcome is logged at info level.
 * - For binaries downloaded as release assets (origin "release-asset"),
 *   compares the SHA-256 of the binary against the exact per-platform entry
 *   in the published manifest. A missing manifest or missing entry throws an
 *   {@link InstallationFailedError} (fail closed); a digest mismatch always
 *   throws, so a tampered binary is never trusted.
 *
 * With `strictIntegrity` (issue #372) the source-build case is also made
 * fatal: the run fails closed whenever integrity cannot be *proven*, not only
 * when it is disproven. Redirected and unencrypted manifest lookups surface
 * through {@link lookupPublishedChecksums} as "no manifest", so the strict
 * branch below also implements the D-11 boundary: no redirect is ever
 * followed. The digest itself surfaces in the job summary through the
 * Provenance & Trust section (issue #373), which hashes the executed binary
 * directly.
 *
 * Every verification outcome that runs is visible at info or warning level,
 * not only debug. See SECURITY.md.
 */
async function verifyInstalledBinary(
  binaryPath: string,
  resolved: ResolvedVersion,
  token: string | undefined,
  origin: BinaryOrigin = "source-build",
  strictIntegrity = false,
): Promise<void> {
  if (origin === "source-build") {
    if (strictIntegrity) {
      throw new InstallationFailedError(
        `strict-integrity is enabled, but stellar-canary ${resolved.version} was built from source ` +
          "and has no published release checksum to prove integrity against. Integrity cannot be " +
          "proven, so the run fails closed.",
      );
    }
    core.info(
      `Built from source at ${resolved.commitSha ?? resolved.tag} (Protocol-Canary ${resolved.version}); ` +
        "integrity rests on the commit/tag pin — release checksums do not apply to source builds.",
    );
    return;
  }

  const checksums = await lookupPublishedChecksums(resolved.version, token);
  if (checksums === undefined) {
    if (strictIntegrity) {
      throw new InstallationFailedError(
        `strict-integrity is enabled, but there is no published checksum manifest for ` +
          `Protocol-Canary ${resolved.version} (or its lookup could not complete over an ` +
          "authenticated HTTPS channel). Integrity cannot be proven, so the run fails closed.",
      );
    }
    throw new InstallationFailedError(
      `No published checksum manifest found for Protocol-Canary ${resolved.version} (release asset install). Refusing to use an unverified release asset.`,
    );
  }
  const assetName = getReleaseAssetName();
  const expected = selectExpectedChecksum(checksums, assetName);
  if (expected === undefined) {
    throw new InstallationFailedError(
      `Published checksum manifest for Protocol-Canary ${resolved.version} has no exact entry for ${assetName ?? `${process.platform}/${process.arch} (no release asset mapping)`}; refusing to use an unverified release asset.`,
    );
  }
  let actual: string;
  try {
    actual = await sha256File(binaryPath);
  } catch (error) {
    throw new InstallationFailedError(
      `Could not hash the release-asset stellar-canary at ${binaryPath}; refusing to use an unverifiable binary: ${String(error)}`,
    );
  }
  if (actual !== expected) {
    throw new InstallationFailedError(
      `Checksum verification failed for stellar-canary ${resolved.version} (release asset): expected SHA-256 ${expected}, but the binary at ${binaryPath} hashes to ${actual}. Refusing to use it (see SECURITY.md).`,
    );
  }
  core.info(`Verified stellar-canary ${resolved.version} (release asset) against the published SHA-256 checksum.`);
}

/**
 * Runs `<binaryPath> version` and extracts the reported version string.
 * This is the single source of truth for every "does an existing or cached
 * binary actually match the request?" decision in the install chain.
 * Returns `undefined` when the binary cannot be executed, exits non-zero,
 * or does not finish within `timeoutMs` (#521), which callers treat as
 * "not usable" and fall through to the next step. The probe runs through
 * the bounded runner so a binary that spawns but never exits is terminated
 * (with a warning naming it) instead of hanging the job.
 *
 * `leadArgs` mirrors `renderJUnitReport` in src/runner.ts: it carries
 * leading argv elements (the Windows test fixture runs the Node stand-in
 * through `node`); production callers pass nothing and the probe always
 * runs `<binaryPath> version`.
 *
 * `env` is the filtered child environment (see src/child-env.ts): the probe
 * executes the engine binary, so it must not inherit the job's secrets
 * either. Omitted, `runCheck` falls back to the default allow-list.
 */
export async function getInstalledVersion(
  binaryPath: string,
  timeoutMs: number = VERSION_PROBE_TIMEOUT_MS,
  leadArgs: readonly string[] = [],
  env?: ChildProcessEnvironment,
): Promise<string | undefined> {
  try {
    const execution = await runCheck(binaryPath, [...leadArgs, "version"], timeoutMs, { env });
    if (execution.exitCode !== 0) {
      return undefined;
    }
    // "stellar-canary 0.1.0"
    const match = /stellar-canary\s+(\S+)/.exec(execution.stdout);
    return match?.[1];
  } catch (error) {
    if (error instanceof TimeoutError) {
      core.warning(
        `The version probe \`${binaryPath} version\` did not finish within ` +
          `${String(Math.round(timeoutMs / 1000))}s and was terminated; treating the binary as not usable.`,
      );
    }
    return undefined;
  }
}

/**
 * Derives the cache key for a resolved version. The immutable commit SHA is
 * preferred over the tag so a re-pointed tag can never alias a cached build
 * produced from a different commit.
 */
function cacheKeyFor(resolved: ResolvedVersion): string {
  const pin = resolved.commitSha ?? resolved.tag;
  return `stellar-canary-${process.platform}-${process.arch}-${pin}`;
}

/**
 * Attempts to restore a previously built binary from the Actions cache.
 * Returns `undefined` — always falling through to a fresh install — when the
 * cache is unavailable, there is no hit, the restored binary's version does
 * not match, or the restore throws. Caching is a pure optimization, so a
 * failure here is never surfaced as an error.
 */
function candidateDedupKey(candidatePath: string, platform: NodeJS.Platform = process.platform): string {
  const normalized = platform === "win32"
    ? path.win32.normalize(candidatePath)
    : path.normalize(candidatePath);
  return platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function dedupeCandidatePaths(
  candidates: readonly string[],
  exists: (candidate: string) => boolean = (candidate) => fs.existsSync(candidate),
  platform: NodeJS.Platform = process.platform,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidate of candidates) {
    if (!exists(candidate)) continue;
    const key = candidateDedupKey(candidate, platform);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}

async function findExisting(
  resolved: ResolvedVersion,
  token?: string,
  env?: ChildProcessEnvironment,
): Promise<InstalledCanary | undefined> {
  const childEnv = env ?? buildChildEnvironment(process.env, process.platform).env;
  const candidates = dedupeCandidatePaths([
    path.join(cargoBinDir(), binaryName()),
    ...findInToolCache(resolved.version),
    ...findInPath(),
  ]);

  let expectedChecksum: string | undefined;
  let checksumLookedUp = false;
  for (const candidatePath of candidates) {
    if (!isTrustedExecutable(candidatePath)) {
      core.warning(`Ignoring untrusted stellar-canary candidate at ${candidatePath}.`);
      continue;
    }

    if (!checksumLookedUp) {
      expectedChecksum = await expectedPublishedBinaryChecksum(candidatePath, resolved, token);
      checksumLookedUp = true;
    }
    if (expectedChecksum === undefined || !(await matchesPublishedChecksum(candidatePath, expectedChecksum))) {
      continue;
    }

    const version = await getInstalledVersion(candidatePath, VERSION_PROBE_TIMEOUT_MS, [], childEnv);
    if (version === resolved.version) {
      core.info(`Found checksum-verified stellar-canary ${version} at ${candidatePath}.`);
      return { binaryPath: candidatePath, version, origin: "release-asset" };
    }
    core.warning(
      `Ignoring pre-installed stellar-canary at ${candidatePath}: it reports version ${String(version)}, ` +
        `but ${resolved.version} was requested.`,
    );
  }
  return undefined;
}

async function restoreFromCache(
  resolved: ResolvedVersion,
  env: ChildProcessEnvironment,
  token?: string,
  strictIntegrity = false,
): Promise<InstalledCanary | undefined> {
  if (!cache.isFeatureAvailable()) {
    return undefined;
  }
  const binaryPath = installedBinaryPath();
  const sidecarPath = digestSidecarPath(binaryPath);
  const key = cacheKeyFor(resolved);
  try {
    const hit = await cache.restoreCache([binaryPath, sidecarPath], key);
    if (hit === undefined) {
      return undefined;
    }
    let expectedDigest = "<missing>";
    try {
      expectedDigest = fs.readFileSync(sidecarPath, "utf8").trim() || "<empty>";
    } catch {
      // A cache entry without an install-time digest is not trusted.
    }
    let actualDigest = "<unavailable>";
    try {
      actualDigest = await sha256File(binaryPath);
    } catch {
      // Missing or unreadable cached binaries are rejected below.
    }
    if (!/^[0-9a-fA-F]{64}$/.test(expectedDigest) || actualDigest !== expectedDigest.toLowerCase()) {
      core.warning(
        `Discarding cached stellar-canary because its SHA-256 does not match the install-time digest ` +
          `(sidecar: ${expectedDigest}; binary: ${actualDigest}); installing a fresh copy.`,
      );
      // Windows can briefly hold a just-restored executable open (for example,
      // while endpoint protection scans it). Retry removal before falling back
      // to a fresh install so the subsequent installer does not hit EPERM.
      fs.rmSync(binaryPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      fs.rmSync(sidecarPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      return undefined;
    }
    await verifyInstalledBinary(binaryPath, resolved, token, "source-build", strictIntegrity);
    const version = await getInstalledVersion(binaryPath, VERSION_PROBE_TIMEOUT_MS, [], env);
    if (version !== resolved.version) {
      core.debug(`Cache hit for ${key} did not produce a matching stellar-canary version; ignoring.`);
      fs.rmSync(binaryPath, { force: true });
      fs.rmSync(sidecarPath, { force: true });
      return undefined;
    }
    core.info(`Restored stellar-canary ${resolved.version} from cache (key: ${key}).`);
    return { binaryPath, version, origin: "source-build" };
  } catch (error) {
    if (error instanceof InstallationFailedError) {
      core.warning(`Cached stellar-canary failed integrity verification; continuing without it: ${error.message}`);
    } else {
      core.debug(`Cache restore failed, continuing without it: ${String(error)}`);
    }
    return undefined;
  }
}

/**
 * Saves a freshly built `stellar-canary` binary to the Actions cache so a
 * later run pinned to the same commit (or tag) can skip `cargo install`.
 *
 * The cache key comes from {@link cacheKeyFor}, which embeds the platform,
 * architecture and immutable pin. This is strictly a performance
 * optimization and never fails the run: every error — including
 * `@actions/cache` throwing when a save conflicts with an existing entry — is
 * swallowed after a `core.warning` log, so a cache outage never turns a
 * successful install into a failed run. Restored binaries are still
 * re-verified by {@link verifyInstalledBinary} in
 * {@link restoreFromCache}'s caller, so a bad cache entry cannot be trusted.
 *
 * No-ops when {@link cache.isFeatureAvailable} reports the cache service is
 * not reachable from this workflow (for example a fork PR without a
 * `GITHUB_TOKEN` with cache access).
 *
 * @param resolved - The version pin the binary was installed for; used to
 * derive the cache key.
 * @param binaryPath - Absolute path to the verified `stellar-canary` binary
 * to store.
 */
async function saveToCache(resolved: ResolvedVersion, binaryPath: string): Promise<void> {
  if (!cache.isFeatureAvailable()) {
    return;
  }
  try {
    await cache.saveCache([binaryPath, digestSidecarPath(binaryPath)], cacheKeyFor(resolved));
  } catch (error) {
    // Caching is a pure optimization; correctness never depends on it.
    core.warning(`Cache save failed, ignoring: ${String(error)}`);
  }
}

/** Provenance marker written inside a cached pack directory. */
const PACK_MARKER_FILE = ".stellar-canary-pack.json";

export interface PackMarker {
  readonly protocol: number;
  readonly packDigest: string;
}

/**
 * Deterministic Actions-cache key for a verified fixture pack (#345). The
 * protocol number scopes the key and the canonical digest makes it
 * content-addressed, so a republished or mutated pack can never alias a
 * cached one.
 *
 * @throws {InvalidInputError} When `protocol` is not a non-negative integer
 * or `packDigest` is not a `sha256:<64 lowercase hex>` digest.
 */
export function packCacheKey(protocol: number, packDigest: string): string {
  if (!Number.isInteger(protocol) || protocol < 0) {
    throw new InvalidInputError(
      `Invalid fixture-pack protocol ${String(protocol)}: expected a non-negative integer.`,
    );
  }
  if (!PACK_DIGEST_PATTERN.test(packDigest)) {
    throw new InvalidInputError(
      `Invalid fixture-pack digest ${JSON.stringify(packDigest)}: expected the canonical form ` +
        '"sha256:<64 lowercase hex characters>".',
    );
  }
  return `stellar-canary-pack-${String(protocol)}-${packDigest}`;
}

/** Reads the provenance marker from a restored pack directory, if any. */
function readPackMarker(directory: string): PackMarker | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(directory, PACK_MARKER_FILE), "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null) {
      return undefined;
    }
    const marker = parsed as Partial<PackMarker>;
    if (typeof marker.protocol !== "number" || typeof marker.packDigest !== "string") {
      return undefined;
    }
    return { protocol: marker.protocol, packDigest: marker.packDigest };
  } catch {
    return undefined;
  }
}

/** Writes the provenance marker that makes a cached pack self-describing. */
function writePackMarker(directory: string, protocol: number, packDigest: string): void {
  // Deterministic serialization: a fixed key order and no insignificant
  // whitespace, so a cached marker is byte-identical for the same pack.
  fs.writeFileSync(
    path.join(directory, PACK_MARKER_FILE),
    `${JSON.stringify({ protocol, packDigest })}\n`,
    "utf8",
  );
}

/**
 * Attempts to restore a previously verified fixture pack from the Actions
 * cache. Returns `true` only when the restored directory carries a provenance
 * marker matching the requested protocol and digest; a missing marker, a
 * mismatched one, a cache miss, an unavailable cache service, or a restore
 * error all return `false` (and remove a corrupt restored directory) so the
 * caller downloads a fresh, verified pack.
 *
 * Caching is a pure optimization: no failure here is ever surfaced as an
 * error.
 */
export async function restoreVerifiedPack(
  protocol: number,
  packDigest: string,
  directory: string,
): Promise<boolean> {
  const key = packCacheKey(protocol, packDigest);
  if (!cache.isFeatureAvailable()) {
    return false;
  }
  let hit: string | undefined;
  try {
    hit = await cache.restoreCache([directory], key);
  } catch (error) {
    core.debug(`Fixture-pack cache restore failed, continuing without it: ${String(error)}`);
    return false;
  }
  if (hit === undefined) {
    return false;
  }

  const marker = readPackMarker(directory);
  if (marker === undefined || marker.protocol !== protocol || marker.packDigest !== packDigest) {
    core.debug(
      `Cached fixture pack at ${directory} (key: ${key}) failed provenance validation; ` +
        "discarding it and downloading a fresh copy.",
    );
    fs.rmSync(directory, { recursive: true, force: true });
    return false;
  }

  core.info(`Restored verified fixture pack for protocol ${String(protocol)} from cache (key: ${key}).`);
  return true;
}

/**
 * Saves a verified fixture pack directory to the Actions cache, writing the
 * provenance marker first. Failures are swallowed after a `core.debug` log:
 * a cache outage must never fail a run that already has a verified pack.
 */
export async function saveVerifiedPack(
  protocol: number,
  packDigest: string,
  directory: string,
): Promise<void> {
  const key = packCacheKey(protocol, packDigest);
  try {
    writePackMarker(directory, protocol, packDigest);
  } catch (error) {
    core.debug(`Could not write the fixture-pack provenance marker, skipping cache save: ${String(error)}`);
    return;
  }
  if (!cache.isFeatureAvailable()) {
    return;
  }
  try {
    await cache.saveCache([directory], key);
  } catch (error) {
    // A cache save conflict or service outage is not a run failure.
    core.debug(`Fixture-pack cache save failed, ignoring: ${String(error)}`);
  }
}

export type PackCacheOutcome = "cache-hit" | "downloaded";

export interface VerifiedPackRequest {
  /** Protocol version the pack is pinned to. */
  readonly protocol: number;
  /** Canonical `sha256:<64 hex>` digest of the verified pack. */
  readonly packDigest: string;
  /** Directory the caller owns; it is restored into or downloaded into. */
  readonly directory: string;
  /** Downloads, verifies, and extracts the pack into `directory`. */
  readonly download: (directory: string) => Promise<void>;
}

/**
 * Makes a verified fixture pack available in `request.directory`, restoring
 * it from the Actions cache when a valid entry exists and otherwise invoking
 * `request.download` (the checksum/digest-verifying downloader) and saving
 * the result for later runs.
 *
 * A cache hit skips both download and extraction entirely. A cache miss,
 * restore failure, or cached entry whose provenance marker does not match the
 * requested protocol/digest all fall through to a fresh download.
 */
export async function ensureVerifiedPack(request: VerifiedPackRequest): Promise<PackCacheOutcome> {
  if (await restoreVerifiedPack(request.protocol, request.packDigest, request.directory)) {
    return "cache-hit";
  }

  // Start from a clean directory: a restore that was rejected (or a partial
  // one) must not leave stale fixtures mixed into the fresh download.
  fs.rmSync(request.directory, { recursive: true, force: true });
  fs.mkdirSync(request.directory, { recursive: true });
  await request.download(request.directory);
  await saveVerifiedPack(request.protocol, request.packDigest, request.directory);
  return "downloaded";
}

/**
 * Extracts a prebuilt archive into `destDir` with the runner's system `tar`
 * (GNU tar on Linux; bsdtar on macOS and Windows runners, which also handles
 * `.zip`). Throws {@link InstallationFailedError} when `tar` cannot start,
 * exits non-zero, or does not finish within `timeoutMs` (#521) — in the
 * timeout case the process is terminated and the partially extracted
 * directory is never used, so the caller falls back exactly as it does for
 * any other extraction failure.
 */
export async function extractPrebuiltArchive(
  archivePath: string,
  destDir: string,
  timeoutMs: number = TAR_EXTRACTION_TIMEOUT_MS,
  env?: ChildProcessEnvironment,
): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });
  const archiveName = path.basename(archivePath);
  if (/\.zip$/i.test(archivePath) && process.platform !== "win32") {
    // GNU tar on Linux and bsdtar on macOS runners are not a reliable ZIP
    // extractor. Reject before spawning any command; Windows runners ship a
    // bsdtar that handles ZIP archives (its `tar` is the same tool below).
    throw new InstallationFailedError(
      `The prebuilt archive ${archiveName} is a ZIP archive, which is not supported on ${process.platform}; ` +
        "refusing to invoke an incompatible extraction command. Publish a .tar.gz archive for this platform or install from source.",
    );
  }
  let exitCode: number;
  try {
    // `tar` is a child process too: `TAR_OPTIONS` (or any other exported
    // variable) must not be able to change how a verified archive is
    // extracted, so it gets the filtered child environment.
    const execution = await runCheck("tar", ["-xf", archivePath, "-C", destDir], timeoutMs, { env });
    exitCode = execution.exitCode ?? 1;
  } catch (error) {
    if (error instanceof TimeoutError) {
      throw new InstallationFailedError(
        `\`tar -xf\` did not finish within ${String(Math.round(timeoutMs / 1000))}s while extracting ` +
          `${path.basename(archivePath)} into ${destDir} and was terminated; refusing to use a ` +
          "partially extracted directory.",
      );
    }
    throw new InstallationFailedError(
      `Failed to start \`tar\` while extracting the prebuilt Protocol-Canary archive ` +
        `${path.basename(archivePath)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (exitCode !== 0) {
    throw new InstallationFailedError(
      `\`tar -xf\` exited with code ${String(exitCode)} while extracting ${archivePath} into ${destDir}.`,
    );
  }
}

interface DiscoveryResult {
  binaryPath?: string | undefined;
  errorReason?: string | undefined;
}

/**
 * Discovers the target executable inside an extracted directory. Accepts
 * exactly one regular file matching `targetName`. Rejects symlinks,
 * directories, path escapes, missing binaries, and duplicate binaries.
 */
const MAX_EXTRACTED_DISCOVERY_DEPTH = 32;

function discoverExtractedBinary(extractDir: string, targetName: string): DiscoveryResult {
  const canonicalExtractDir = path.resolve(extractDir);
  const platformPath = process.platform === "win32" ? path.win32 : path;
  const canonicalPlatformRoot = platformPath.resolve(canonicalExtractDir);
  const foundBinaries: string[] = [];
  let hasUnsafeEntry = false;

  function isContained(candidate: string): boolean {
    const resolved = platformPath.resolve(candidate);
    const relative = platformPath.relative(canonicalPlatformRoot, resolved);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${platformPath.sep}`) && !platformPath.isAbsolute(relative))
    );
  }

  function traverse(currentDir: string, depth: number): void {
    if (depth > MAX_EXTRACTED_DISCOVERY_DEPTH) {
      hasUnsafeEntry = true;
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      hasUnsafeEntry = true;
      return;
    }

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const resolvedPath = path.resolve(fullPath);
      if (!isContained(resolvedPath)) {
        hasUnsafeEntry = true;
        continue;
      }

      let lstat: fs.Stats;
      try {
        lstat = fs.lstatSync(fullPath);
      } catch {
        hasUnsafeEntry = true;
        continue;
      }

      if (lstat.isSymbolicLink()) {
        hasUnsafeEntry = true;
        continue;
      }

      if (lstat.isDirectory()) {
        if (entry.name === targetName) {
          hasUnsafeEntry = true;
        } else {
          traverse(fullPath, depth + 1);
        }
      } else if (lstat.isFile()) {
        if (entry.name === targetName) {
          foundBinaries.push(fullPath);
        }
      } else if (entry.name === targetName) {
        hasUnsafeEntry = true;
      }
    }
  }

  traverse(canonicalExtractDir, 0);

  if (hasUnsafeEntry) {
    return { errorReason: "contains invalid or unsafe entries (symlinks, directories, or path escapes)" };
  }
  if (foundBinaries.length === 0) {
    return { errorReason: `contains no ${targetName} executable` };
  }
  if (foundBinaries.length > 1) {
    return { errorReason: `contains multiple ${targetName} executables` };
  }
  return { binaryPath: foundBinaries[0] };
}

/**
 * Installs `stellar-canary` from the official prebuilt release asset for this
 * runner's platform/arch (issue #359), which turns startup from a minutes-
 * long `cargo install` compile into a seconds-long download.
 *
 * Returns `undefined` — never failing the run — when a prebuilt is unavailable
 * or cannot be downloaded, extracted, or matched to the requested version.
 * Those cases fall back to the pinned source build. Once a release asset is
 * extracted, its executable is checksum-verified before its version probe;
 * a missing/unavailable manifest, missing exact entry, or digest mismatch
 * throws {@link InstallationFailedError} instead of executing an unverified
 * release binary (see SECURITY.md).
 *
 * On success the verified binary is copied into the Action-owned install
 * root under `RUNNER_TEMP`, without changing the runner's PATH.
 */
export async function installPrebuiltRelease(
  resolved: ResolvedVersion,
  token?: string,
  env?: ChildProcessEnvironment,
  strictIntegrity = false,
): Promise<InstalledCanary | undefined> {
  const failureSuffix = strictIntegrity
    ? "strict-integrity is enabled, so the prebuilt binary could not be obtained and installation will fail closed."
    : "falling back to a source install.";

  let triple: string;
  try {
    triple = prebuiltTargetTriple(process.platform, process.arch);
  } catch (error) {
    core.debug(`Skipping the prebuilt release install: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }

  let assets: ReleaseAsset[];
  try {
    assets = await fetchReleaseAssets(resolved.version, token);
  } catch (error) {
    core.debug(
      `Could not look up prebuilt release assets for Protocol-Canary ${resolved.version}: ${String(error)}`,
    );
    return undefined;
  }

  const binaryAsset = findPrebuiltAsset(assets, resolved.version, triple);
  if (binaryAsset === undefined || typeof binaryAsset.name !== "string" || typeof binaryAsset.browser_download_url !== "string") {
    core.debug(
      `Release v${resolved.version} publishes no prebuilt stellar-canary asset for target ${triple}; ` +
        "falling back to a source install.",
    );
    return undefined;
  }
  const assetName = binaryAsset.name;
  const downloadUrl = binaryAsset.browser_download_url;

  // Presence check only: require a published checksum manifest that names this
  // binary (e.g. stellar-canary-linux-x86_64), so a release with no manifest
  // falls back to a source install rather than downloading an unverifiable
  // asset. The digest comparison itself happens once, in
  // `verifyInstalledBinary` (origin "release-asset"), after extraction.
  const checksumAsset = assets.find(
    (asset) =>
      typeof asset.name === "string" &&
      CHECKSUM_ASSET_PATTERN.test(asset.name) &&
      typeof asset.browser_download_url === "string",
  );
  if (checksumAsset === undefined) {
    core.warning(
      `The prebuilt release asset ${assetName} has no published checksum manifest; ` +
        (strictIntegrity
          ? "strict-integrity is enabled, so the prebuilt binary could not be obtained and installation will fail closed."
          : "falling back to a source install so commit/tag pinning stays the integrity mechanism (see SECURITY.md)."),
    );
    return undefined;
  }
  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "protocolcanary-prebuilt-"));
  const archivePath = path.join(stagingDir, assetName);
  const extractTmpDir = path.join(stagingDir, "extracted");
  try {
    try {
      await httpsGetFile(downloadUrl, archivePath);
    } catch (error) {
      core.warning(
        `Failed to download the prebuilt Protocol-Canary asset ${assetName}: ${String(error)}; ${failureSuffix}`,
      );
      return undefined;
    }

    try {
      await extractPrebuiltArchive(archivePath, extractTmpDir, TAR_EXTRACTION_TIMEOUT_MS, env);
    } catch (error) {
      core.warning(
        `Could not extract the prebuilt Protocol-Canary asset ${assetName}: ` +
          `${error instanceof Error ? error.message : String(error)}; ${failureSuffix}`,
      );
      return undefined;
    }

    const discovery = discoverExtractedBinary(extractTmpDir, binaryName());
    if (discovery.binaryPath === undefined) {
      core.warning(
        `The extracted prebuilt archive ${assetName} ${discovery.errorReason ?? "is invalid"}; ${failureSuffix}`,
      );
      return undefined;
    }
    const extracted = discovery.binaryPath;

    if (process.platform !== "win32") {
      try {
        fs.chmodSync(extracted, 0o755);
      } catch {
        core.warning(`Could not set executable permissions on ${extracted}; ${failureSuffix}`);
        return undefined;
      }
    }

    const binaryPath = installedBinaryPath(ensureInstallRoot());
    try {
      fs.rmSync(originSidecarPath(binaryPath), { force: true });
      fs.copyFileSync(extracted, binaryPath);
      if (process.platform !== "win32") {
        fs.chmodSync(binaryPath, 0o755);
      }
      const digest = await sha256File(binaryPath);
      fs.writeFileSync(digestSidecarPath(binaryPath), `${digest}\n`, { mode: 0o600 });
    } catch (error) {
      fs.rmSync(binaryPath, { force: true });
      fs.rmSync(digestSidecarPath(binaryPath), { force: true });
      fs.rmSync(originSidecarPath(binaryPath), { force: true });
      throw new InstallationFailedError(
        `Could not install the verified prebuilt stellar-canary binary into the Action-owned install root: ${String(error)}`,
      );
    }

    // Verify the copied executable before launching even its harmless
    // `version` probe. The release manifest names this binary (not the
    // archive), so perform the one published-checksum lookup here.
    try {
      await verifyInstalledBinary(binaryPath, resolved, token, "release-asset");
    } catch (error) {
      fs.rmSync(binaryPath, { force: true });
      fs.rmSync(digestSidecarPath(binaryPath), { force: true });
      throw error;
    }

    const version = await getInstalledVersion(binaryPath, VERSION_PROBE_TIMEOUT_MS, [], env);
    if (version !== resolved.version) {
      fs.rmSync(binaryPath, { force: true });
      fs.rmSync(digestSidecarPath(binaryPath), { force: true });
      core.warning(
        `The prebuilt stellar-canary asset ${assetName} reports version ${String(version)}, but ` +
          `${resolved.version} was requested; ${failureSuffix}`,
      );
      return undefined;
    }

    core.info(
      `Installed stellar-canary ${version} from prebuilt release asset ${assetName} into ${path.dirname(binaryPath)}.`,
    );
    writeInstalledOrigin(binaryPath, "release-asset");
    await saveToCache(resolved, binaryPath);
    return { binaryPath, version, origin: "release-asset" };
  } finally {
    // Retry transient Windows file-lock errors (ENOTEMPTY/EPERM) so cleanup
    // never hides the original download or extraction failure.
    fs.rmSync(extractTmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(stagingDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

/**
 * Verifies the `cargo` toolchain is on the PATH before attempting a source
 * install. Throws an {@link InstallationFailedError} with remediation
 * guidance (rather than a generic error) when it is missing, so the failure
 * is reported as an install problem the user can act on. The probe runs
 * through the bounded runner and is terminated (#521) when it does not
 * finish within `timeoutMs`, with the same error naming the missed bound.
 */
export async function ensureCargoAvailable(
  timeoutMs: number = CARGO_PROBE_TIMEOUT_MS,
  env?: ChildProcessEnvironment,
): Promise<void> {
  let failureDetail: string;
  try {
    const execution = await runCheck("cargo", ["--version"], timeoutMs, { env });
    if (execution.exitCode === 0) {
      return;
    }
    failureDetail = `Underlying error: \`cargo --version\` exited with code ${String(execution.exitCode)}.`;
  } catch (error) {
    failureDetail =
      error instanceof TimeoutError
        ? `The \`cargo --version\` probe did not finish within ` +
          `${String(Math.round(timeoutMs / 1000))}s and was terminated.`
        : `Underlying error: ${error instanceof Error ? error.message : String(error)}`;
  }
  throw new InstallationFailedError(
    "The `cargo` command was not found on this runner. This Action installs a prebuilt " +
      "Protocol-Canary release binary when one exists for this platform and version, and falls " +
      "back to building from source with `cargo install` otherwise; this run had no usable " +
      "prebuilt asset and no Rust toolchain. " +
      "GitHub-hosted Ubuntu runners include a Rust toolchain by default; on a self-hosted or " +
      "non-Ubuntu runner, install one first (for example with `dtolnay/rust-toolchain`).\n" +
      failureDetail,
  );
}

/** Builds the `cargo install` argument array for the resolved version. */
function buildInstallArgs(resolved: ResolvedVersion, root: string): string[] {
  const args = ["install", "--git", CANARY_REPO_URL, "--locked"];
  args.push("--root", root);
  if (resolved.commitSha !== undefined) {
    args.push("--rev", resolved.commitSha);
  } else {
    core.warning(
      `Could not resolve tag ${resolved.tag} to an immutable commit; installing from the tag directly. ` +
        "This is weaker integrity pinning than usual (see SECURITY.md).",
    );
    args.push("--tag", resolved.tag);
  }
  args.push("canary-cli");
  return args;
}

/**
 * Appended to `cargo install` build failures: a custom toolchain variable
 * that the default allow-list does not include now stops reaching cargo, and
 * cargo's own error will not say why. Point the user at the opt-in.
 */
export const ENGINE_ENV_PASSTHROUGH_HINT =
  "If the build needs an environment variable that the Action does not pass to child processes " +
  "by default (for example a custom toolchain or private-mirror setting), list its name in the " +
  "`engine-env-passthrough` input. See SECURITY.md for the default allow-list and its trade-offs.";

/** Maps a `runCheck` rejection onto the install-failure error taxonomy. */
function describeInstallFailure(error: unknown, timeoutMs: number, resolved: ResolvedVersion): Error {
  if (error instanceof TimeoutError) {
    if (error.stdout.trim() !== "") {
      printLogBlock("Cargo stdout", error.stdout);
    }
    if (error.stderr.trim() !== "") {
      printLogBlock("Cargo stderr", error.stderr);
    }
    const diagnosticTail = formatSafeDiagnosticTail(error.stderr, 40, 8 * 1024);
    const baseMessage =
      `\`cargo install\` for Protocol-Canary ${resolved.version} timed out after ` +
      `${String(Math.round(timeoutMs / 1000))}s and was terminated. ` +
      "This is usually a stalled network connection or an extremely slow build on the runner. " +
      "Re-run the job, or raise the Action's `timeout-minutes` input if a build of this size " +
      "legitimately needs longer.";
    const message = diagnosticTail !== "" ? `${baseMessage}\n\n${diagnosticTail}` : baseMessage;
    return new InstallationFailedError(message, diagnosticTail !== "" ? diagnosticTail : undefined);
  }
  if (error instanceof CanaryExecutionFailedError) {
    return new InstallationFailedError(
      `Failed to start \`cargo install\` for Protocol-Canary ${resolved.version}: ${error.message}`,
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Time bound for the `cargo install` process: the Action's own
 * `timeout-minutes` input, floored at one minute so a check-only timeout
 * set below it cannot break installation. `cargo install` clones a git
 * repository and builds it from source, so a hung network fetch or a stuck
 * build must be terminated by this Action's own timeout path (which
 * reports a clear, Canary-specific error) rather than burning runner
 * minutes until GitHub's much longer job-level timeout steps in.
 */
export function cargoInstallTimeoutMs(timeoutMinutes: number): number {
  return Math.max(timeoutMinutes * 60_000, CARGO_INSTALL_TIMEOUT_FLOOR_MS);
}

/**
 * Installs Canary from source with `cargo install --git --locked`, pinned to
 * the resolved commit when available and otherwise to the tag (with a
 * visible warning about the weaker integrity pinning). The process is
 * bounded by `timeoutMs` so a hung clone or build is terminated instead of
 * blocking the job. Throws an {@link InstallationFailedError} on a non-zero
 * exit code, a timeout, or a `cargo` that cannot be started.
 */
async function cargoInstall(
  resolved: ResolvedVersion,
  timeoutMs: number,
  root: string,
  env: ChildProcessEnvironment,
): Promise<void> {
  const args = buildInstallArgs(resolved, root);

  core.info(`Installing stellar-canary ${resolved.version} with: cargo ${args.join(" ")}`);
  // The install is executed through the same bounded runner as
  // `stellar-canary check` so it can never hang indefinitely: the timeout
  // terminates a hung process (SIGTERM, then SIGKILL after the grace
  // period) instead of leaving the job blocked until GitHub's job-level
  // timeout (see issue #65). The environment is the filtered child
  // environment, never the job's own (see SECURITY.md).
  let execution: CheckExecutionResult;
  try {
    execution = await runCheck("cargo", args, timeoutMs, { env });
  } catch (error) {
    throw describeInstallFailure(error, timeoutMs, resolved);
  }
  if (execution.exitCode !== 0) {
    if (execution.stdout.trim() !== "") {
      printLogBlock("Cargo stdout", execution.stdout);
    }
    if (execution.stderr.trim() !== "") {
      printLogBlock("Cargo stderr", execution.stderr);
    }
    const diagnosticTail = formatSafeDiagnosticTail(execution.stderr, 40, 8 * 1024);
    const baseMessage =
      `\`cargo install\` exited with code ${String(execution.exitCode)} while installing ` +
      `Protocol-Canary ${resolved.version}. ${ENGINE_ENV_PASSTHROUGH_HINT}`;
    const message = diagnosticTail !== "" ? `${baseMessage}\n\n${diagnosticTail}` : baseMessage;
    throw new InstallationFailedError(message, diagnosticTail !== "" ? diagnosticTail : undefined);
  }
}

/**
 * Ensures a `stellar-canary` binary matching `resolved.version` is
 * available, in order: a digest-verified cached build, an official prebuilt
 * release asset downloaded and checksum-verified into the Action-owned
 * install root, or — only when none of those produced a usable binary — a
 * fresh `cargo install` pinned to the resolved commit
 * (falling back to the tag if the commit could not be resolved). Never
 * silently falls back to a different version.
 *
 * The install step is bounded by `installTimeoutMs` and terminated when it
 * exceeds it.
 *
 * `strictIntegrity` (issue #372, default `false`) rejects source builds,
 * including cached source builds. When enabled, failure to obtain a usable
 * verified prebuilt release binary fails closed immediately with an
 * {@link InstallationFailedError} without falling back to `cargo install` (issue #625).
 * Release binaries require published
 * checksum verification in either mode; see {@link verifyInstalledBinary}.
 *
 * `env` is the filtered child environment every install step and probe runs
 * with; see `src/child-env.ts`.
 */
export async function ensureCanaryInstalled(
  resolved: ResolvedVersion,
  installTimeoutMs: number = cargoInstallTimeoutMs(15),
  token?: string,
  strictIntegrity = false,
  env?: ChildProcessEnvironment,
): Promise<InstalledCanary> {
  // Warn once, before any install work, when the requested engine release is
  // deprecated or from an unvalidated future major line. The default 0.1.1
  // and every other supported 0.x release produce no warning.
  const compatibility = assessEngineVersion(resolved.version);
  if (compatibility.warning !== undefined) {
    core.warning(compatibility.warning);
  }

  const childEnv = env ?? buildChildEnvironment(process.env, process.platform).env;

  const preInstalled = await findExisting(resolved, token, childEnv);
  if (preInstalled !== undefined) {
    return preInstalled;
  }

  const root = ensureInstallRoot();
  const existingPath = installedBinaryPath(root);
  if (fs.existsSync(existingPath)) {
    const origin = await hasValidInstallDigest(existingPath) ? readInstalledOrigin(existingPath) : undefined;
    if (origin !== undefined) {
      try {
        await verifyInstalledBinary(existingPath, resolved, token, origin, strictIntegrity);
      } catch (error) {
        fs.rmSync(existingPath, { force: true, maxRetries: 5, retryDelay: 100 });
        fs.rmSync(digestSidecarPath(existingPath), { force: true, maxRetries: 5, retryDelay: 100 });
        fs.rmSync(originSidecarPath(existingPath), { force: true, maxRetries: 5, retryDelay: 100 });
        throw error;
      }
      const version = await getInstalledVersion(existingPath, VERSION_PROBE_TIMEOUT_MS, [], childEnv);
      if (version === resolved.version) {
        core.info(`Found stellar-canary ${version} already installed in the Action-owned root.`);
        return { binaryPath: existingPath, version, origin };
      }
    }
    core.warning(
      `Ignoring the existing Action-owned stellar-canary at ${existingPath}: its install-time digest or version ` +
        "does not match; installing a fresh copy.",
    );
    fs.rmSync(existingPath, { force: true });
    fs.rmSync(digestSidecarPath(existingPath), { force: true });
    fs.rmSync(originSidecarPath(existingPath), { force: true });
  }
  fs.rmSync(originSidecarPath(existingPath), { force: true });

  const cached = await restoreFromCache(resolved, childEnv, token, strictIntegrity);
  if (cached !== undefined) {
    writeInstalledOrigin(cached.binaryPath, cached.origin);
    return cached;
  }

  const prebuilt = await installPrebuiltRelease(resolved, token, childEnv, strictIntegrity);
  if (prebuilt !== undefined) {
    writeInstalledOrigin(prebuilt.binaryPath, prebuilt.origin);
    return prebuilt;
  }

  if (strictIntegrity) {
    throw new InstallationFailedError(
      `strict-integrity is enabled, but a usable verified prebuilt binary for Protocol-Canary ` +
        `${resolved.version} could not be obtained. Source-build fallback via Cargo is disabled ` +
        "under strict-integrity, so the run fails closed.",
    );
  }

  await ensureCargoAvailable(CARGO_PROBE_TIMEOUT_MS, childEnv);
  await cargoInstall(resolved, installTimeoutMs, root, childEnv);

  const binaryPath = installedBinaryPath(root);
  await verifyInstalledBinary(binaryPath, resolved, token, "source-build", strictIntegrity);
  const version = await getInstalledVersion(binaryPath, VERSION_PROBE_TIMEOUT_MS, [], childEnv);
  if (version === undefined) {
    throw new CanaryNotFoundError(
      `cargo install reported success, but no working stellar-canary binary was found at ${binaryPath}.`,
    );
  }
  if (version !== resolved.version) {
    throw new InstallationFailedError(
      `Installed stellar-canary reports version ${version}, but ${resolved.version} was requested.`,
    );
  }

  try {
    const digest = await sha256File(binaryPath);
    fs.writeFileSync(digestSidecarPath(binaryPath), `${digest}\n`, { mode: 0o600 });
  } catch (error) {
    throw new InstallationFailedError(
      `Could not write the install-time SHA-256 sidecar for stellar-canary at ${digestSidecarPath(binaryPath)}: ` +
        String(error),
    );
  }
  writeInstalledOrigin(binaryPath, "source-build");
  await saveToCache(resolved, binaryPath);
  return { binaryPath, version, origin: "source-build" };
}
