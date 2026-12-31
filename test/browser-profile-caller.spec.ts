import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { codexEnvironment } from "../src/app-server.js";
import { BrowserContext } from "../src/browser-context.js";
import { browserMcpConfigOverrides, bundledShimPath } from "../src/browser-mcp.js";

type Mode = "active" | "unmanaged" | "resolve-error" | "rpc-error" | "closed" | "owner-stop";
const profilePath = "/api/v1/browser/profile-sync/rpc";
const envKey = "mcp_servers.hoai_browser.env";
const hostProbe = "/api/v1/integrations/browser/host?assistantId=42";

async function fixture(initial: Mode = "active") {
  let mode = initial;
  const home = mkdtempSync(join(tmpdir(), "codex-managed-caller-"));
  const calls: Array<{ path: string; actor: string; method?: string; body: any; rpcId?: string }> = [];
  const pending = new Map<string, any>();
  const owners = new Map([["user_owner", randomUUID()], ["user_recipient", randomUUID()]]);
  const base = { assistantId: 42, endpointId: randomUUID(), bootId: randomUUID(),
    runtimeId: randomUUID(), sessionId: randomUUID(), writerEpoch: 1, revision: 0, contentKeyEpoch: 1,
    grantVersion: 1, keyFingerprint: "a".repeat(64) };
  const backend = createServer(async (req, res) => {
    let text = ""; for await (const chunk of req) text += chunk;
    const body = text ? JSON.parse(text) : {}, path = req.url!;
    const actor = String(req.headers["x-bgos-acting-user"] || "user_owner");
    const profileId = owners.get(actor);
    calls.push({ path, actor, method: req.method, body });
    res.setHeader("Content-Type", "application/json");
    if (path === profilePath + "/resolve") {
      if (mode === "resolve-error") { res.statusCode = 404; return void res.end("{}"); }
      if (mode === "closed" || mode === "owner-stop") {
        return void res.end(JSON.stringify({ managed: true, actingUserId: actor, assistantId: 42, profileId, state: "stopped" }));
      }
      return void res.end(JSON.stringify(mode === "unmanaged" ? { managed: false, actingUserId: actor, assistantId: 42 } :
        { managed: true, actingUserId: actor, assistantId: 42, profileId, state: "active", authority: { ...base, profileId, actingUserId: actor } }));
    }
    if (path === profilePath + "/open") {
      if (mode === "owner-stop") {
        res.statusCode = 403;
        return void res.end(JSON.stringify({ message: "Your owner stopped this browser; they can open it again from the pane" }));
      }
      mode = "active";
      return void res.end(JSON.stringify({ opened: true }));
    }
    if (path === profilePath + "/call") {
      const message = { jsonrpc: "2.0", id: body.message.id, result: body.message.method === "initialize" ?
        { capabilities: {} } : body.message.method === "tools/list" ? { tools: [{ name: "browser_snapshot" }] } :
        { content: [{ type: "text", text: "managed-page" }] } };
      if (body.message.method === "initialize") return void res.end(JSON.stringify({ status: "done", message }));
      if (mode === "rpc-error") { res.statusCode = 503; return void res.end("{}"); }
      const rpcId = randomUUID(); pending.set(rpcId, message);
      calls.at(-1)!.rpcId = rpcId;
      return void res.end(JSON.stringify({ status: "pending", rpcId, pollAfterMs: 25 }));
    }
    if (path.startsWith(profilePath + "/") && path.endsWith("/poll")) {
      const message = pending.get(path.split("/").at(-2)!);
      return void res.end(JSON.stringify({ status: "done", message }));
    }
    if (path === hostProbe && req.method === "GET") return void res.end(JSON.stringify({ online: true }));
    if (path === "/api/v1/integrations/browser/mcp") return void res.end(JSON.stringify({ status: "done", message: {
      jsonrpc: "2.0", id: body.message.id, result: body.message.method === "initialize" ? { capabilities: {} } :
        body.message.method === "tools/list" ? { tools: [{ name: "hoai_browser_open_session" }] } :
        { content: [{ type: "text", text: "legacy-page" }] },
    } }));
    res.statusCode = 404; res.end("{}");
  });
  await new Promise<void>(resolve => backend.listen(0, "127.0.0.1", resolve));
  const relay = { backendUrl: `http://127.0.0.1:${(backend.address() as any).port}`, pairingToken: "synthetic-caller-pairing", assistantId: 42, ownerUserId: "user_owner" };
  const context = new BrowserContext(home, 9, relay);
  // These are the actual app-server filter and thread configuration functions.
  const config = browserMcpConfigOverrides(bundledShimPath(), process.execPath, relay, context.env);
  const child = spawn(config["mcp_servers.hoai_browser.command"] as string, config["mcp_servers.hoai_browser.args"] as string[], {
    env: { ...codexEnvironment(), HOME: home, USERPROFILE: home, ...config[envKey] as Record<string, string> }, stdio: ["pipe", "pipe", "pipe"],
  });
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  let next = 0, buffer = "", notices = 0;
  const replies = new Map<number, (value: any) => void>();
  child.stdout.on("data", chunk => {
    buffer += chunk; let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      const reply = JSON.parse(line);
      if (reply.method === "notifications/tools/list_changed") notices++;
      replies.get(reply.id)?.(reply); replies.delete(reply.id);
    }
  });
  child.stderr.resume();
  const request = (method: string, params: object = {}) => new Promise<any>((resolve, reject) => {
    const id = ++next, timer = setTimeout(() => { replies.delete(id); reject(Error("managed caller timeout")); }, 5000);
    replies.set(id, value => { clearTimeout(timer); resolve(value); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = (name = "browser_snapshot") => request("tools/call", { name, arguments: {} });
  const list = async () => (await request("tools/list")).result.tools.map((tool: { name: string }) => tool.name);
  const shutdown = async () => {
    child.stdin.end();
    const code = await closed;
    context.dispose();
    const stopped = new Promise<void>(resolve => backend.close(() => resolve()));
    backend.closeAllConnections();
    await stopped;
    rmSync(home, { recursive: true, force: true });
    expect(code).toBe(0);
  };
  try {
    await request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "test", version: "1" }, capabilities: {} });
  } catch (error) {
    await shutdown();
    throw error;
  }
  const authority = (actor: string) => ({ ...base, profileId: owners.get(actor), actingUserId: actor });
  return { calls, context, authority, call, list, notices: () => notices, setMode: (value: Mode) => { mode = value; }, async close() {
    context.end();
    await shutdown();
  } };
}

describe("production Codex context selects the managed browser caller", () => {
  it.each(["closed", "unmanaged"] as const)("offers Open on the first signed turn, then reads the newly opened profile (%s)", async mode => {
    const f = await fixture(mode);
    try {
      expect(await f.list()).toEqual(["hoai_browser_status"]);
      expect(f.calls).toHaveLength(0);
      f.context.begin("user_owner", "read the report");
      await vi.waitFor(() => expect(f.notices()).toBeGreaterThan(0), { timeout: 6000 });
      expect(await f.list()).toContain("hoai_browser_open_session");
      const opens = () => f.calls.filter(c => c.path === profilePath + "/open");
      expect(opens()).toHaveLength(0);
      const prior = f.notices();
      const opened = await f.call("hoai_browser_open_session");
      expect(opened.result.isError).not.toBe(true);
      expect(opens().map(c => [c.actor, c.body])).toEqual([["user_owner", { assistantId: 42 }]]);
      await vi.waitFor(() => expect(f.notices()).toBeGreaterThan(prior), { timeout: 6000 });
      expect(await f.list()).toContain("browser_snapshot");
      expect((await f.call()).result.content[0].text).toBe("managed-page");
      expect(opens()).toHaveLength(1);
      expect(f.calls.some(c => c.path.endsWith("/browser/mcp") && c.body.message.method === "tools/call")).toBe(false);
      // A client can retain a tool name after its turn. The connector must refuse it locally.
      f.context.end();
      const before = f.calls.length;
      expect((await f.call()).result.isError).toBe(true);
      expect(f.calls).toHaveLength(before);
    } finally { await f.close(); }
  }, 20_000);

  it("a shared recipient never starts the owner's closed browser", async () => {
    const f = await fixture("closed");
    try {
      f.context.begin("user_recipient", "read the report");
      expect(await f.list()).not.toContain("hoai_browser_open_session");
      expect((await f.call("hoai_browser_open_session")).result.isError).toBe(true);
      expect(f.calls.some(c => c.path === profilePath + "/resolve")).toBe(true);
      expect(f.calls.every(c => c.actor === "user_recipient" &&
        (c.path === profilePath + "/resolve" || c.method === "GET" && c.path === hostProbe))).toBe(true);
    } finally { await f.close(); }
  }, 10_000);

  it("keeps owner Stop and never retries a refused open during status", async () => {
    const f = await fixture("owner-stop");
    try {
      f.context.begin("user_owner", "open the browser");
      const refusal = await f.call("hoai_browser_open_session");
      expect(refusal.result.isError).toBe(true);
      expect(refusal.result.content[0].text).toBe("Your owner stopped this browser; they can open it again from the pane");
      await f.call("hoai_browser_status");
      expect(f.calls.filter(c => c.path === profilePath + "/open")).toHaveLength(1);
      expect(f.calls.every(c => c.actor === "user_owner" && (c.path === profilePath + "/resolve" ||
        c.path === profilePath + "/open" || c.method === "GET" && c.path === hostProbe))).toBe(true);
    } finally { await f.close(); }
  }, 10_000);

  it("routes owner and recipient calls and pending results through exact protected authority", async () => {
    const f = await fixture();
    try {
      for (const actor of ["user_owner", "user_recipient"]) {
        f.context.begin(actor, "read the page");
        expect((await f.call()).result.content[0].text).toBe("managed-page");
      }
      const requests = f.calls.filter(c => c.path === profilePath + "/call" && c.body.message.method === "tools/call");
      expect(requests.map(c => c.actor)).toEqual(["user_owner", "user_recipient"]);
      expect(requests[0].body.clientId).not.toBe(requests[1].body.clientId);
      for (const request of requests) {
        const poll = f.calls.find(c => c.path === `${profilePath}/${request.rpcId}/poll`);
        expect(request.body.authority).toEqual(f.authority(request.actor));
        expect(poll?.actor).toBe(request.actor);
        expect(poll?.body.clientId).toBe(request.body.clientId);
        expect(poll?.body.authority).toEqual(f.authority(request.actor));
      }
      expect(f.calls.some(c => c.path.startsWith("/api/v1/integrations/"))).toBe(false);
      const count = f.calls.length; f.context.end(); expect((await f.call()).result.isError).toBe(true); expect(f.calls).toHaveLength(count);
    } finally { await f.close(); }
  });

  it.each(["resolve-error", "rpc-error", "downgrade"] as const)("refuses %s without selecting a legacy browser", async kind => {
    const f = await fixture(kind === "downgrade" ? "active" : kind);
    try {
      f.context.begin("user_recipient", "read the page");
      if (kind === "downgrade") { expect((await f.call()).result.content[0].text).toBe("managed-page"); f.setMode("unmanaged"); }
      expect((await f.call()).result.isError).toBe(true);
      expect(f.calls.some(c => c.path.startsWith("/api/v1/integrations/"))).toBe(false);
    } finally { await f.close(); }
  });

  it("keeps the legacy route only when discovery explicitly reports no managed profile", async () => {
    const f = await fixture("unmanaged");
    try { f.context.begin("user_recipient", "read the page"); expect((await f.call()).result.content[0].text).toBe("legacy-page");
      expect(f.calls.some(c => c.path === profilePath + "/resolve")).toBe(true);
      expect(f.calls.some(c => c.path === "/api/v1/integrations/browser/mcp")).toBe(true);
    } finally { await f.close(); }
  });
});
