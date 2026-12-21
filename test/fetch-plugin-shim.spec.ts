import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";

const pin = JSON.parse(readFileSync("vendor/hoai-browser-mcp.vendor.json", "utf8"));
const source = readFileSync(pin.file, "utf8");
const extra = "// plugin addition";
const vendor = extra + "\n" + source;
const path = pin.source.split(": ")[1];
const patch = [
  "--- a/" + path, "+++ b/" + path, "@@ -1 +1,2 @@",
  "+" + extra, " " + source.split("\n")[0], "",
].join("\n");
const ahead = "bin/hoai-browser-mcp.ahead.patch";
const metadata = {
  file: pin.pluginPath,
  source: pin.source,
  sourceCommit: pin.sourceCommit,
  sourceSha256: pin.sha256,
  sha256: createHash("sha256").update(vendor).digest("hex"),
  aheadOfSource: { patch: ahead },
};

const original: Record<string, unknown> = { ...pin, pluginPatchBase: undefined };
const incorporated = {
  ...pin,
  sha256: metadata.sha256,
  sourceCommit: "1".repeat(40),
  pluginPatchBase: { sourceCommit: pin.sourceCommit, sourceSha256: pin.sha256 },
};

// Run the actual CI entry point with only the pinned files available.
function check(
  body: string,
  fields: Record<string, unknown> = {},
  file = vendor,
  { channel = original, bundled = source } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "shim-fetch-"));
  try {
    mkdirSync(join(dir, "scripts"));
    mkdirSync(join(dir, "vendor"));
    const script = "scripts/fetch-plugin-shim.mjs";
    copyFileSync(script, join(dir, script));
    writeFileSync(join(dir, "vendor/hoai-browser-mcp.vendor.json"), JSON.stringify(channel));
    writeFileSync(join(dir, pin.file), bundled);
    const env = join(dir, "env");
    const prefix = `https://raw.githubusercontent.com/${pin.pluginRepository}/${pin.pluginRef}/`;
    const files = {
      [prefix + pin.pluginPath]: file,
      [prefix + "bin/hoai-browser-mcp.vendor.json"]: JSON.stringify({ ...metadata, ...fields }),
      [prefix + ahead]: body,
    };
    const fixture = join(dir, "responses.json");
    writeFileSync(fixture, JSON.stringify(files));
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { readFileSync } from "node:fs";
      const files = JSON.parse(readFileSync(process.env.RESPONSES, "utf8"));
      globalThis.fetch = async url => Object.hasOwn(files, url)
        ? new Response(files[url]) : new Response(null, { status: 404 });
      await import("./scripts/fetch-plugin-shim.mjs");
    `], {
      cwd: dir,
      env: { ...process.env, RESPONSES: fixture, GITHUB_ENV: env, RUNNER_TEMP: dir },
      encoding: "utf8",
    });
    const output = join(dir, "plugin-shim", "hoai-browser-mcp.mjs");
    return {
      status: run.status,
      log: run.stdout + run.stderr,
      exported: existsSync(env) ? readFileSync(env, "utf8").trim() : null,
      bytes: existsSync(output) ? readFileSync(output, "utf8") : null,
      expected: "HOAI_BROWSER_SHIM_SOURCE=" + output,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it("exports only the original source for an ahead plugin", () => {
  const result = check(patch);
  expect(result.status, result.log).toBe(0);
  expect(result.exported).toBe(result.expected);
  expect(result.bytes === source).toBe(true);
});

it("rejects a mismatched patch before writing or exporting a source", () => {
  const result = check(patch.replace(extra, "// wrong addition"));
  expect(result.status).toBe(1);
  expect(result.log).toMatch(/patch does not match/);
  expect(result.exported).toBeNull();
  expect(result.bytes).toBeNull();
});

it("refuses a different source commit even when its hash matches", () => {
  const result = check(patch, { sourceCommit: "0".repeat(40) });
  expect(result.status).toBe(1);
  expect(result.log).toMatch(/source commit/);
  expect(result.exported).toBeNull();
});

it("checks the plugin hash before reversing the patch", () => {
  const result = check(patch, { sha256: "0".repeat(64) });
  expect(result.status).toBe(1);
  expect(result.log).toMatch(/plugin hash/);
  expect(result.exported).toBeNull();
});

it("rejects a patch that reconstructs different source bytes", () => {
  const result = check(patch.replace("+" + extra, "-unexpected\n+" + extra).replace("-1 ", "-1,2 "));
  expect(result.status).toBe(1);
  expect(result.log).toMatch(/source hash/);
  expect(result.exported).toBeNull();
});

it("accepts a plugin at source parity", () => {
  const result = check("", { aheadOfSource: undefined, sha256: pin.sha256 }, source);
  expect(result.status, result.log).toBe(0);
  expect(result.bytes === source).toBe(true);
  expect(result.exported).toBe(result.expected);
});

const updated = { channel: incorporated, bundled: vendor };

it("exports the shipped bytes once the source incorporates the verified patch", () => {
  const result = check(patch, {}, vendor, updated);
  expect(result.status, result.log).toBe(0);
  expect(result.exported).toBe(result.expected);
  expect(result.bytes === vendor).toBe(true);
});

function refused(result: ReturnType<typeof check>, reason: RegExp) {
  expect(result.status).toBe(1);
  expect(result.log).toMatch(reason);
  expect(result.exported).toBeNull();
  expect(result.bytes).toBeNull();
}

it("rejects a different source even with a valid patch and matching plugin pin", () => {
  const other = vendor.replace(extra, "// another addition");
  const sha256 = createHash("sha256").update(other).digest("hex");
  const body = patch.replace(extra, "// another addition");
  refused(check(body, { sha256 }, other, { ...updated, bundled: other }),
    /shipped hash differs from the channel pin/);
});

it("checks the bundled file before exporting an incorporated patch", () => {
  refused(check(patch, {}, vendor, { channel: incorporated }), /bundled shim differs/);
});

it("still verifies the original source behind an incorporated patch", () => {
  const wrong = patch.replace("+" + extra, "-unexpected\n+" + extra).replace("-1 ", "-1,2 ");
  refused(check(wrong, {}, vendor, updated), /recovered source hash/);
});

it("requires the recorded base commit for an incorporated patch", () => {
  refused(check(patch, { sourceCommit: "2".repeat(40) }, vendor, updated),
    /source commit/);
});

it("requires the recorded base hash for an incorporated patch", () => {
  refused(check(patch, { sourceSha256: "0".repeat(64) }, vendor, updated),
    /plugin source hash/);
});

it("requires a declared patch when comparing against a previous base", () => {
  refused(check("", { aheadOfSource: undefined }, vendor, updated),
    /missing ahead patch/);
});

it("rejects an incorporated patch that claims the same source commit as its base", () => {
  const channel = { ...incorporated, sourceCommit: pin.sourceCommit };
  refused(check(patch, {}, vendor, { ...updated, channel }), /invalid plugin patch base/);
});
