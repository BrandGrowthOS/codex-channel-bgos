#!/usr/bin/env node
// Recover the pinned source from the public plugin for the cross-tree test.
// When the plugin leads, verify its pin and reverse its patch in memory.
// If the channel incorporated that patch, check its base and keep the shipped bytes.
// All plugin inputs come from the same immutable pluginRef. No fetched code runs.
//
// Usage:
//   node scripts/fetch-plugin-shim.mjs            # when GITHUB_ENV is set (Actions), also exports HOAI_BROWSER_SHIM_SOURCE through it
//   node scripts/fetch-plugin-shim.mjs --out DIR   # choose where the file goes
// Locally it prints the path; export HOAI_BROWSER_SHIM_SOURCE=<that path> to arm the spec.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const pin = JSON.parse(
  readFileSync(join(ROOT, "vendor", "hoai-browser-mcp.vendor.json"), "utf8"),
);

function fail(message) {
  console.error(`::error::${message}`);
  process.exit(1);
}

const { pluginRepository: repo, pluginRef: ref, pluginPath: path } = pin;
if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? ""))
  fail(`vendor json pluginRepository is not owner/name: ${repo}`);
if (!/^[0-9a-f]{40}$/.test(ref ?? ""))
  fail(`vendor json pluginRef must be a full 40 character commit sha: ${ref}`);
if (!/^[A-Za-z0-9_./-]+$/.test(path ?? "") || path.split("/").includes(".."))
  fail(`vendor json pluginPath is not a plain relative path: ${path}`);

const outFlag = process.argv.indexOf("--out");
if (outFlag >= 0 && !process.argv[outFlag + 1]) fail("--out needs a directory");
const outDir = resolve(
  outFlag >= 0
    ? process.argv[outFlag + 1]
    : join(process.env.RUNNER_TEMP || tmpdir(), "plugin-shim"),
);
const dest = join(outDir, "hoai-browser-mcp.mjs");
async function download(file) {
  const url = `https://raw.githubusercontent.com/${repo}/${ref}/${file}`;
  let bytes;
  let lastError = "";
  for (let attempt = 1; attempt <= 3 && !bytes; attempt++) {
    let retry = true;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
      if (res.ok) bytes = Buffer.from(await res.arrayBuffer());
      else {
        lastError = `HTTP ${res.status}`;
        // A 4xx other than 429 (a ref or path that does not exist) never heals.
        retry = res.status === 429 || res.status >= 500;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (!bytes && !retry) break;
    if (!bytes && attempt < 3) await new Promise((r) => setTimeout(r, 5000 * attempt));
  }
  if (!bytes)
    fail(
      `could not fetch the plugin shim from ${url} (${lastError}). The cross-tree comparison cannot run, and in CI that fails the suite on purpose.`,
    );
  return bytes;
}

const hash = (data) => createHash("sha256").update(data).digest("hex");

function lines(bytes) {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text).equals(bytes) || text.includes("\r") || !text.endsWith("\n"))
    fail("expected LF UTF-8 text with a final newline");
  return text.slice(0, -1).split("\n");
}

// Reverse one unified diff. Context and additions must match the plugin
// exactly at the recorded positions, including both sides of every hunk.
function recoverSource(vendor, patch) {
  const input = lines(vendor);
  const rows = lines(patch);
  const file = "frontend/electron-app/agent-browser/shim/hoai-browser-mcp.mjs";
  if (rows[0] !== "--- a/" + file || rows[1] !== "+++ b/" + file || rows.length < 3)
    fail("expected a single shim patch");
  const output = [];
  let pos = 0;
  for (let i = 2; i < rows.length; ) {
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(rows[i++]);
    if (!hunk) fail("invalid patch header");
    const oldCount = Number(hunk[2] ?? 1);
    const newCount = Number(hunk[4] ?? 1);
    const start = Number(hunk[3]) - (newCount ? 1 : 0);
    if (start < pos || start > input.length) fail("invalid patch position");
    output.push(...input.slice(pos, start));
    pos = start;
    const before = output.length;
    if (before !== Number(hunk[1]) - (oldCount ? 1 : 0))
      fail("invalid source position");
    while (i < rows.length && !rows[i].startsWith("@@")) {
      const row = rows[i++];
      if (!/^[ +\-]/.test(row)) fail("invalid patch line");
      const line = row.slice(1);
      if (row[0] !== "-" && input[pos++] !== line)
        fail("patch does not match the plugin shim");
      if (row[0] !== "+") output.push(line);
    }
    if (pos - start !== newCount || output.length - before !== oldCount)
      fail("incorrect patch line counts");
  }
  return Buffer.from([...output, ...input.slice(pos)].join("\n") + "\n");
}

const metadata = JSON.parse((await download("bin/hoai-browser-mcp.vendor.json")).toString("utf8"));
const base = pin.pluginPatchBase;
if (base !== undefined) {
  if (!/^[0-9a-f]{40}$/.test(base?.sourceCommit) || base.sourceCommit === pin.sourceCommit ||
      !/^[0-9a-f]{64}$/.test(base.sourceSha256))
    fail("invalid plugin patch base");
  if (!metadata.aheadOfSource) fail("missing ahead patch for the recorded base");
}
const sourceCommit = base ? base.sourceCommit : pin.sourceCommit;
const sourceHash = base ? base.sourceSha256 : pin.sha256;
if (metadata.file !== path || metadata.source !== pin.source || metadata.sourceCommit !== sourceCommit)
  fail("plugin file or source commit differs from the channel pin");
if (metadata.sourceSha256 !== sourceHash)
  fail("plugin source hash differs from the channel pin");
const vendor = await download(path);
if (hash(vendor) !== metadata.sha256) fail("plugin hash differs from its pin");
let bytes = vendor;
if (metadata.aheadOfSource !== undefined) {
  const ahead = "bin/hoai-browser-mcp.ahead.patch";
  if (metadata.aheadOfSource?.patch !== ahead || metadata.sha256 === metadata.sourceSha256)
    fail("invalid ahead patch declaration");
  bytes = recoverSource(vendor, await download(ahead));
}
if (hash(bytes) !== sourceHash) fail("recovered source hash differs from the channel pin");
if (base) {
  if (metadata.sha256 !== pin.sha256) fail("plugin shipped hash differs from the channel pin");
  if (!vendor.equals(readFileSync(join(ROOT, "vendor/hoai-browser-mcp.mjs"))))
    fail("bundled shim differs from the plugin file");
  bytes = vendor;
}

mkdirSync(outDir, { recursive: true });
writeFileSync(dest, bytes);
const sha = hash(bytes);
console.log(`source from plugin shim ${repo}@${ref}:${path}`);
console.log(`  saved to ${dest}`);
console.log(`  sha256   ${sha}`);

if (process.env.GITHUB_ENV) {
  appendFileSync(process.env.GITHUB_ENV, `HOAI_BROWSER_SHIM_SOURCE=${dest}\n`);
  console.log("  exported HOAI_BROWSER_SHIM_SOURCE for the following steps");
} else {
  console.log(`  arm the spec with: HOAI_BROWSER_SHIM_SOURCE=${dest}`);
}
