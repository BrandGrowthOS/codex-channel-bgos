import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  browserMcpConfigOverrides,
  browserRelayEnv,
  bundledShimPath,
  resolveBrowserShim,
  HOAI_BROWSER_SERVER,
} from "../src/browser-mcp.js";
import { CodexHost } from "../src/codex-host.js";

const home = join(sep, "home", "kc");
const installed = join(home, ".hoai", "bin", "hoai-browser-mcp.mjs");
const bundled = join(sep, "pkg", "vendor", "hoai-browser-mcp.mjs");
const ENV_KEY = `mcp_servers.${HOAI_BROWSER_SERVER}.env`;
// Shaped like a pairing token but meaningless: nothing here talks to HOAI.
const TOKEN = "pair-test-0123456789abcdefghij";
const ASSISTANT = 4242;
const CREDS = {
  backendUrl: "https://api.example.test",
  pairingToken: TOKEN,
  assistantId: ASSISTANT,
};

describe("managed caller route selection", () => {
  const paired = { ...CREDS, ownerUserId: "user_owner" };
  const context = { HOAI_RELAY_CONTEXT_FILE: "/owned/context.json", HOAI_RELAY_OWNER_USER_ID: "user_owner", HOAI_RELAY_CLIENT_PID: "123", HOAI_RELAY_PROFILE_SYNC: "0" };
  it("selects profile discovery after stale flags only for an authenticated managed pairing", () => {
    expect((browserMcpConfigOverrides(bundled, process.execPath, paired, context)[ENV_KEY] as any).HOAI_RELAY_PROFILE_SYNC).toBe("1");
  });
  it("does not enable unpaired, standalone or mismatched contexts from a supplied flag", () => {
    const stale = { ...context, HOAI_RELAY_PROFILE_SYNC: "1" };
    for (const [relay, env] of [
      [null, stale], [paired, undefined], [paired, { ...stale, HOAI_RELAY_OWNER_USER_ID: "user_other" }],
      [paired, { ...stale, HOAI_RELAY_CLIENT_PID: "" }], [paired, { ...stale, HOAI_RELAY_CONTEXT_FILE: "" }],
      [{ ...paired, pairingToken: "" }, stale], [{ ...paired, assistantId: 0 }, stale],
    ] as const) {
      const result = browserMcpConfigOverrides(bundled, process.execPath, relay, env)[ENV_KEY] as Record<string, string> | undefined;
      expect(result?.HOAI_RELAY_PROFILE_SYNC).toBeUndefined();
    }
  });
});

describe("resolveBrowserShim", () => {
  it("prefers the app-installed shim under ~/.hoai/bin", () => {
    expect(
      resolveBrowserShim({ home, exists: (p) => p === installed, bundled }),
    ).toBe(installed);
  });
  it("falls back to the bundled copy, then to null", () => {
    expect(
      resolveBrowserShim({ home, exists: (p) => p === bundled, bundled }),
    ).toBe(bundled);
    expect(resolveBrowserShim({ home, exists: () => false, bundled })).toBeNull();
  });
});

describe("browserRelayEnv", () => {
  it("needs all three parts: any one missing means no relay env at all", () => {
    expect(browserRelayEnv()).toEqual({});
    expect(browserRelayEnv(null)).toEqual({});
    expect(browserRelayEnv({ ...CREDS, pairingToken: "" })).toEqual({});
    expect(browserRelayEnv({ ...CREDS, backendUrl: "  " })).toEqual({});
  });
  // The backend's RelayMcpDto requires assistantId on BOTH lanes, so relay env
  // without it is a 400 the shim can only report as "the owner's desktop app
  // is not there". Sending nothing is the honest answer; this is the case that
  // shipped broken and was caught in review.
  it("refuses to hand over a relay lane it cannot authenticate: no assistant id, no env", () => {
    expect(
      browserRelayEnv({ backendUrl: CREDS.backendUrl, pairingToken: TOKEN } as never),
    ).toEqual({});
    for (const assistantId of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(browserRelayEnv({ ...CREDS, assistantId })).toEqual({});
  });
  it("trims trailing slashes off the backend url, whitespace off the token, and sends the id as a string", () => {
    expect(
      browserRelayEnv({
        backendUrl: "  https://api.example.test///  ",
        pairingToken: `  ${TOKEN}  `,
        assistantId: ASSISTANT,
      }),
    ).toEqual({
      HOAI_RELAY_BACKEND_URL: "https://api.example.test",
      HOAI_RELAY_PAIRING_TOKEN: TOKEN,
      HOAI_RELAY_ASSISTANT_ID: "4242",
    });
  });
});

describe("browserMcpConfigOverrides", () => {
  it("emits dotted mcp_servers overrides for the shim and nothing without one", () => {
    expect(browserMcpConfigOverrides(null)).toEqual({});
    expect(browserMcpConfigOverrides(null, "/usr/bin/node", CREDS)).toEqual({});
    const o = browserMcpConfigOverrides(installed, "/usr/bin/node");
    expect(o[`mcp_servers.${HOAI_BROWSER_SERVER}.command`]).toBe("/usr/bin/node");
    expect(o[`mcp_servers.${HOAI_BROWSER_SERVER}.args`]).toEqual([installed]);
    expect(o[`mcp_servers.${HOAI_BROWSER_SERVER}.startup_timeout_sec`]).toBe(20);
  });
  it("carries no env key at all without complete relay credentials", () => {
    expect(browserMcpConfigOverrides(installed, "/usr/bin/node")).not.toHaveProperty(
      ENV_KEY,
    );
    expect(
      browserMcpConfigOverrides(installed, "/usr/bin/node", null),
    ).not.toHaveProperty(ENV_KEY);
    expect(
      browserMcpConfigOverrides(installed, "/usr/bin/node", {
        ...CREDS,
        pairingToken: "",
      }),
    ).not.toHaveProperty(ENV_KEY);
    expect(
      browserMcpConfigOverrides(installed, "/usr/bin/node", {
        ...CREDS,
        assistantId: 0,
      }),
    ).not.toHaveProperty(ENV_KEY);
  });
  it("hands the shim the relay env, trailing slash trimmed, and the token under exactly one key", () => {
    const o = browserMcpConfigOverrides(installed, "/usr/bin/node", {
      backendUrl: "https://api.brandgrowthos.test/",
      pairingToken: TOKEN,
      assistantId: ASSISTANT,
    });
    expect(o[ENV_KEY]).toEqual({
      HOAI_RELAY_BACKEND_URL: "https://api.brandgrowthos.test",
      HOAI_RELAY_PAIRING_TOKEN: TOKEN,
      HOAI_RELAY_ASSISTANT_ID: "4242",
    });
    const env = o[ENV_KEY] as Record<string, string>;
    expect(Object.keys(env).filter((k) => env[k] === TOKEN)).toEqual([
      "HOAI_RELAY_PAIRING_TOKEN",
    ]);
    const elsewhere = Object.entries(o).filter(
      ([key, value]) => key !== ENV_KEY && JSON.stringify(value).includes(TOKEN),
    );
    expect(elsewhere).toEqual([]);
  });
});

/** Same mock shape as codex-host.spec.ts, plus an answer for thread/fork. */
class Server extends EventEmitter {
  next = 0;
  start = vi.fn(async () => {});
  close = vi.fn(() => this.emit("closed", new Error("closed")));
  request = vi.fn(async (method: string, p: any) => {
    if (method === "thread/start")
      return { thread: { id: `thread-${++this.next}` } };
    if (method === "thread/fork") return { thread: { id: `fork-${++this.next}` } };
    if (method === "thread/resume") return { thread: { id: p.threadId } };
    if (method === "turn/start") return { turn: { id: `turn-${p.threadId}` } };
    return {};
  });
  finish(id: string, text: string) {
    this.emit("notification", "item/completed", {
      threadId: id,
      item: { id: "message", type: "agentMessage", text },
    });
    this.emit("notification", "turn/completed", {
      threadId: id,
      turn: { status: "completed" },
    });
  }
  paramsFor(method: string): any {
    const call = this.request.mock.calls.find(([m]) => m === method);
    return call?.[1];
  }
}

describe("the relay env reaches every thread Codex starts", () => {
  let workdir: string, server: Server, host: CodexHost;
  beforeEach(() => {
    workdir = mkdtempSync(join(tmpdir(), "hoai-browser-"));
    // No ~/.hoai/bin copy in this temp home, so the bundled vendor/ shim wins
    // and the resolved path does not depend on the developer's machine.
    vi.stubEnv("HOAI_HOME", workdir);
    vi.stubEnv("CODEX_BGOS_HOME", workdir);
    server = new Server();
    host = new CodexHost({
      auth: { ok: true, mode: "chatgpt", label: "test" },
      workdir,
      server: server as any,
      // Per chat, because the relayed call must name the agent: chat 7 is
      // assistant 4242's, chat 8 belongs to another agent on this daemon.
      relay: (chatId: number) =>
        chatId === 8
          ? {
              backendUrl: "https://api.brandgrowthos.test/",
              pairingToken: TOKEN,
              assistantId: 99,
            }
          : {
              backendUrl: "https://api.brandgrowthos.test/",
              pairingToken: TOKEN,
              assistantId: ASSISTANT,
            },
    });
  });
  afterEach(() => {
    host.close();
    vi.unstubAllEnvs();
    rmSync(workdir, { recursive: true, force: true });
  });

  it("puts it on thread/start and on the thread/fork a consult rides", async () => {
    const turn = host.runTurn(7, "hello");
    await vi.waitFor(() =>
      expect(server.request).toHaveBeenCalledWith(
        "turn/start",
        expect.objectContaining({ threadId: "thread-1" }),
      ),
    );
    expect(server.paramsFor("thread/start").config[ENV_KEY]).toMatchObject({
      HOAI_RELAY_BACKEND_URL: "https://api.brandgrowthos.test",
      HOAI_RELAY_PAIRING_TOKEN: TOKEN,
      HOAI_RELAY_ASSISTANT_ID: "4242",
    });
    server.finish("thread-1", "hi");
    await turn;

    const consult = host.runDetached(7, "consult");
    await vi.waitFor(() =>
      expect(server.request).toHaveBeenCalledWith(
        "turn/start",
        expect.objectContaining({ threadId: "fork-2" }),
      ),
    );
    const forked = server.paramsFor("thread/fork").config;
    expect(forked[ENV_KEY]).toMatchObject({
      HOAI_RELAY_BACKEND_URL: "https://api.brandgrowthos.test",
      HOAI_RELAY_PAIRING_TOKEN: TOKEN,
      HOAI_RELAY_ASSISTANT_ID: "4242",
    });
    expect(forked[`mcp_servers.${HOAI_BROWSER_SERVER}.args`]).toEqual([
      bundledShimPath(),
    ]);
    server.finish("fork-2", "consulted");
    await consult;
  });

  it("names the chat's own agent, so a second chat carries a different assistant id", async () => {
    const turn = host.runTurn(8, "hello");
    await vi.waitFor(() =>
      expect(server.request).toHaveBeenCalledWith(
        "turn/start",
        expect.objectContaining({ threadId: "thread-1" }),
      ),
    );
    const started = server.request.mock.calls
      .filter(([method]) => method === "thread/start")
      .at(-1)![1] as any;
    expect(started.config[ENV_KEY].HOAI_RELAY_ASSISTANT_ID).toBe("99");
    server.finish("thread-1", "hi");
    await turn;
  });

  it("survives a resolver that throws, and refuses unverified private browsing", async () => {
    host.close();
    server = new Server();
    host = new CodexHost({
      auth: { ok: true, mode: "chatgpt", label: "test" },
      workdir,
      server: server as any,
      relay: () => {
        throw new Error("secrets unreadable");
      },
    });
    const turn = host.runTurn(9, "hello");
    await vi.waitFor(() =>
      expect(server.request).toHaveBeenCalledWith(
        "turn/start",
        expect.objectContaining({ threadId: "thread-1" }),
      ),
    );
    const config = server.paramsFor("thread/start").config;
    expect(config[ENV_KEY].HOAI_RELAY_CONTEXT_FILE).toEqual(expect.any(String));
    expect(config[ENV_KEY].HOAI_RELAY_OWNER_USER_ID).toBe("");
    expect(config[`mcp_servers.${HOAI_BROWSER_SERVER}.command`]).toBe(
      process.execPath,
    );
    server.finish("thread-1", "hi");
    await turn;
  });
});

/** A loopback port nothing is listening on, so the relay probe fails at once. */
async function deadPort(): Promise<number> {
  const server = createServer();
  const port = await new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    }),
  );
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** Minimal stdio MCP client over the vendored shim; one request at a time. */
function shimClient(env: Record<string, string>) {
  const child = spawn(process.execPath, [bundledShimPath()], {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let stderr = "";
  const pending = new Map<number, (msg: any) => void>();
  child.stderr.on("data", (d) => (stderr += String(d)));
  child.stdout.on("data", (d) => {
    buffer += String(d);
    let cut: number;
    while ((cut = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, cut);
      buffer = buffer.slice(cut + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)!(msg);
        pending.delete(msg.id);
      }
    }
  });
  let id = 0;
  const request = (method: string, params: unknown = {}) =>
    new Promise<any>((resolve, reject) => {
      const msgId = ++id;
      pending.set(msgId, resolve);
      const timer = setTimeout(
        () => reject(new Error(`no reply to ${method} in 10 s; stderr: ${stderr}`)),
        10_000,
      );
      timer.unref();
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id: msgId, method, params }) + "\n",
      );
    });
  return { request, close: () => child.kill(), stderr: () => stderr };
}

/**
 * A fake HOAI backend that enforces what the real one enforces: `RelayMcpDto`
 * requires a positive integer `assistantId` on every relayed call, whichever
 * auth header is used, and the global ValidationPipe answers 400 without it.
 * This is the endpoint the shipped branch could not authenticate against.
 */
async function fakeRelayBackend({ hostOnline = true }: { hostOnline?: boolean } = {}) {
  const seen: { assistantId: unknown; pairing: unknown; method?: string }[] = [];
  // Every host probe, as the query it carried: the probe names the agent, so an
  // agent placed on its own machine is not read as offline while the owner's
  // desktop app is closed.
  const hostProbes: string[] = [];
  let rpcSeq = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += String(chunk)));
    req.on("end", () => {
      const json = (status: number, obj: unknown) => {
        res.statusCode = status;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(obj));
      };
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.endsWith("/browser/host")) {
        hostProbes.push(url.search);
        return hostOnline
          ? json(200, { online: true, hostLabel: "Kc's MacBook Pro" })
          : json(200, { online: false, hostLabel: null });
      }
      if (!url.pathname.endsWith("/browser/mcp"))
        return json(404, { message: "unknown route" });
      const parsed = body ? JSON.parse(body) : {};
      const message = parsed.message ?? {};
      seen.push({
        assistantId: parsed.assistantId ?? null,
        pairing: req.headers["x-bgos-pairing"] ?? null,
        method: message.method,
      });
      const assistantId = Number(parsed.assistantId);
      if (!Number.isSafeInteger(assistantId) || assistantId <= 0)
        return json(400, {
          statusCode: 400,
          message: ["assistantId must be a positive number"],
          error: "Bad Request",
        });
      const rpcId = `r${++rpcSeq}`;
      // A NestJS POST answers 201; the answer is the body's status.
      if (message.id === undefined)
        return json(201, { status: "done", rpcId, message: {} });
      const result =
        message.method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "hoai-agent-browser", version: "test" },
              instructions: "Relay: this is your DEFAULT browser.",
            }
          : message.method === "tools/list"
            ? {
                tools: [
                  { name: "hoai_browser_open_session", inputSchema: { type: "object" } },
                  { name: "browser_navigate", inputSchema: { type: "object" } },
                ],
              }
            : { content: [{ type: "text", text: "ok" }], isError: false };
      json(201, {
        status: "done",
        rpcId,
        message: { jsonrpc: "2.0", id: message.id, result },
      });
    });
  });
  const port = await new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    }),
  );
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    hostProbes,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("the vendored shim against a backend that enforces the assistant id", () => {
  let temp: string, backend: Awaited<ReturnType<typeof fakeRelayBackend>>;
  beforeEach(async () => {
    temp = mkdtempSync(join(tmpdir(), "hoai-relay-"));
    backend = await fakeRelayBackend();
  });
  afterEach(async () => {
    await backend.close();
    rmSync(temp, { recursive: true, force: true });
  });

  // End to end over the real chain: the env is whatever we actually put in
  // `mcp_servers.hoai_browser.env`, so dropping a variable from
  // browserRelayEnv fails here, not just in a unit assertion.
  it("comes up in relay mode with the real tools when the env names the assistant", async () => {
    const relayEnv = browserMcpConfigOverrides(bundledShimPath(), process.execPath, {
      backendUrl: backend.url,
      pairingToken: TOKEN,
      assistantId: ASSISTANT,
    })[ENV_KEY] as Record<string, string>;
    const client = shimClient({
      HOAI_HOME: temp, // no local door, so relay is the only way through
      ...relayEnv,
      HOAI_RELAY_PROBE_MS: "60000",
    });
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "codex", version: "test" },
      });
      expect(init.result.instructions).toMatch(/Relay: this is your DEFAULT browser/);
      const list = await client.request("tools/list");
      expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([
        "hoai_browser_open_session",
        "browser_navigate",
      ]);
      expect(backend.seen.length).toBeGreaterThan(0);
      expect(
        backend.seen.every(
          (call) => Number(call.assistantId) === ASSISTANT && call.pairing === TOKEN,
        ),
      ).toBe(true);
      expect(client.stderr()).not.toContain(TOKEN);
    } finally {
      client.close();
    }
  }, 20_000);

  it("is refused and falls back to offline when the env omits it (the shipped defect)", async () => {
    const client = shimClient({
      HOAI_HOME: temp,
      HOAI_RELAY_BACKEND_URL: backend.url,
      HOAI_RELAY_PAIRING_TOKEN: TOKEN,
      HOAI_RELAY_PROBE_MS: "60000",
    });
    try {
      await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "codex", version: "test" },
      });
      const list = await client.request("tools/list");
      expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([
        "hoai_browser_status",
      ]);
      expect(backend.seen.some((call) => !call.assistantId)).toBe(true);
    } finally {
      client.close();
    }
  }, 20_000);
});

describe("the vendored shim, offline but with relay credentials", () => {
  let temp: string;
  beforeEach(() => {
    temp = mkdtempSync(join(tmpdir(), "hoai-shim-"));
  });
  afterEach(() => {
    rmSync(temp, { recursive: true, force: true });
  });

  // The relay is up and answers the probe for THIS agent: no host is online.
  // That, and only that, is the owner's desktop app being the missing thing.
  it("says the owner's desktop app is the thing that is missing, not this machine's", async () => {
    const backend = await fakeRelayBackend({ hostOnline: false });
    const client = shimClient({
      // A home with no ~/.hoai/agent-browser.json, so there is no local door.
      HOAI_HOME: temp,
      HOAI_RELAY_BACKEND_URL: backend.url,
      HOAI_RELAY_PAIRING_TOKEN: TOKEN,
      HOAI_RELAY_ASSISTANT_ID: String(ASSISTANT),
      HOAI_RELAY_PROBE_MS: "60000",
    });
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "codex", version: "test" },
      });
      expect(init.result.serverInfo.name).toBe("hoai-agent-browser");
      expect(init.result.instructions).toMatch(
        /owner's Home of Agents desktop app is not running or not signed in/,
      );
      const list = await client.request("tools/list");
      expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([
        "hoai_browser_status",
      ]);
      const status = await client.request("tools/call", {
        name: "hoai_browser_status",
        arguments: {},
      });
      expect(status.result.isError).toBe(false);
      expect(status.result.content[0].text).toMatch(
        /owner's Home of Agents desktop app/,
      );
      // Offline is not a reason to invent a browser: a real call is an error.
      const nav = await client.request("tools/call", {
        name: "browser_navigate",
        arguments: { url: "https://example.test/" },
      });
      expect(nav.result.isError).toBe(true);
      // The probe asked for this agent's host, not the owner's desktop alone.
      expect(backend.hostProbes.length).toBeGreaterThan(0);
      expect(
        backend.hostProbes.every((q) => q === `?assistantId=${ASSISTANT}`),
      ).toBe(true);
      // Nothing was relayed: the shim never initializes against no host.
      expect(backend.seen).toEqual([]);
      expect(client.stderr()).not.toContain(TOKEN);
    } finally {
      client.close();
      await backend.close();
    }
  }, 20_000);

  // A relay that cannot be reached says NOTHING about the desktop app, so the
  // agent must not be told the app "is not running or not signed in".
  it("says the relay is unreachable, never that the desktop app is down, when the relay itself cannot be reached", async () => {
    const port = await deadPort();
    const client = shimClient({
      HOAI_HOME: temp,
      HOAI_RELAY_BACKEND_URL: `http://127.0.0.1:${port}`,
      HOAI_RELAY_PAIRING_TOKEN: TOKEN,
      HOAI_RELAY_ASSISTANT_ID: String(ASSISTANT),
      HOAI_RELAY_PROBE_MS: "60000",
    });
    try {
      const init = await client.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "codex", version: "test" },
      });
      expect(init.result.serverInfo.name).toBe("hoai-agent-browser");
      expect(init.result.instructions).toMatch(/HOAI relay is unreachable/);
      expect(init.result.instructions).not.toMatch(/not running or not signed in/);
      const list = await client.request("tools/list");
      expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([
        "hoai_browser_status",
      ]);
      const status = await client.request("tools/call", {
        name: "hoai_browser_status",
        arguments: {},
      });
      expect(status.result.isError).toBe(false);
      expect(status.result.content[0].text).toMatch(/HOAI relay is unreachable/);
      expect(status.result.content[0].text).not.toMatch(/not running or not signed in/);
      const nav = await client.request("tools/call", {
        name: "browser_navigate",
        arguments: { url: "https://example.test/" },
      });
      expect(nav.result.isError).toBe(true);
      expect(client.stderr()).not.toContain(TOKEN);
    } finally {
      client.close();
    }
  }, 20_000);
});
