// The daemon publishes who a turn belongs to by renaming two small files into place, and the browser shim reads them
// every second. On Windows a rename over a file another process has open fails for that moment, usually with EPERM.
import { EventEmitter } from "node:events";
import { closeSync, existsSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserContext } from "../src/browser-context.js";
import { CodexHost } from "../src/codex-host.js";

/** Answers the error code a rename or a removal of a context file must fail with, or null to let it through. */
const faults = vi.hoisted(() => ({
  rename: null as null | ((file: string, attempt: number) => string | null),
  remove: null as null | (() => string | null),
  renames: [] as string[],
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const contextFile = (path: unknown) => /[\\/](context|marker)\.json$/.test(String(path));
  const failure = (code: string) => Object.assign(new Error(`${code}: synthetic failure`), { code });
  return {
    ...fs,
    renameSync: (from: string, to: string) => {
      if (!contextFile(to)) return fs.renameSync(from, to);
      const file = String(to).split(/[\\/]/).pop()!;
      faults.renames.push(file);
      const code = faults.rename?.(file, faults.renames.filter(name => name === file).length);
      if (code) throw failure(code);
      return fs.renameSync(from, to);
    },
    rmSync: (path: string, options?: object) => {
      const code = contextFile(path) ? faults.remove?.() : null;
      if (code) throw failure(code);
      return fs.rmSync(path, options);
    },
  };
});

const relay = { backendUrl: "http://127.0.0.1:1", pairingToken: "synthetic-context-secret", assistantId: 42, ownerUserId: "user_owner" };
const envKey = "mcp_servers.hoai_browser.env";
const NOT_STARTED = "The agent's browser access could not be prepared, so this turn was not started. Please send your message again.";
const context = (file: string) => JSON.parse(readFileSync(file, "utf8")).context;
/** What the shim does with it: a missing file and a file that is not live are both refused. */
const live = (file: string) => existsSync(file) && context(file).live === true;

let home: string;
let errors: ReturnType<typeof vi.spyOn>;
const errorLines = () => errors.mock.calls.map((call: unknown[]) => call.join(" "));
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "codex-context-write-"));
  errors = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  faults.rename = null; faults.remove = null; faults.renames = [];
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("a context file another process has open", () => {
  function scoped() {
    const scope = new BrowserContext(home, 9, relay);
    faults.renames = [];
    return { scope, file: scope.env.HOAI_RELAY_CONTEXT_FILE };
  }

  it.each(["EPERM", "EACCES", "EBUSY"])("a rename that fails twice with %s and then works publishes the turn", (code) => {
    const { scope, file } = scoped();
    faults.rename = (_file, attempt) => (attempt <= 2 ? code : null);
    const end = scope.begin("user_owner", "x");
    expect(context(file)).toMatchObject({ actingUserId: "user_owner", live: true });
    expect(errorLines()).toEqual([]);
    end();
    expect(live(file)).toBe(false);
  });

  it("a rename that keeps failing with EPERM gives up after a few tries, says so, and leaves no file behind", () => {
    const { scope, file } = scoped();
    faults.rename = () => "EPERM";
    const started = Date.now();
    expect(() => scope.begin("user_owner", "x")).toThrow(NOT_STARTED);
    expect(Date.now() - started).toBeLessThan(1000);
    // Five tries to withdraw each file and five to publish the marker.
    expect(faults.renames.filter(name => name === "context.json").length).toBeLessThanOrEqual(10);
    expect(faults.renames.filter(name => name === "context.json").length).toBeGreaterThanOrEqual(5);
    expect(live(file)).toBe(false);
    expect(readdirSync(dirname(file)).filter(name => name.endsWith(".tmp"))).toEqual([]);
    expect(errorLines().join("\n")).toMatch(/browser access file .*EPERM/);
    expect(errorLines().join("\n")).not.toContain(home);
  });

  it("any other error is not retried", () => {
    const { scope } = scoped();
    scope.begin("user_owner", "x");
    faults.renames = [];
    faults.rename = () => "ENOENT";
    scope.suspend();
    expect(faults.renames.sort()).toEqual(["context.json", "marker.json"]);
  });

  it("ending a turn never throws, and removes a file it cannot replace", () => {
    const { scope, file } = scoped();
    const end = scope.begin("user_guest", "x");
    faults.rename = () => "EPERM";
    expect(() => end()).not.toThrow();
    expect(live(file)).toBe(false);
    expect(() => scope.suspend()).not.toThrow();
    expect(() => scope.end()).not.toThrow();
  });

  it("a turn never starts on top of access that could not be withdrawn", () => {
    const { scope, file } = scoped();
    scope.begin("user_guest", "x");
    faults.rename = () => "EPERM"; faults.remove = () => "EPERM";
    expect(() => scope.suspend()).not.toThrow();
    expect(context(file).actingUserId).toBe("user_guest");
    // Also for a sender who gets no browser at all: the last person's access would still be there.
    expect(() => scope.begin(null, "x")).toThrow(NOT_STARTED);
    faults.rename = null; faults.remove = null;
    scope.begin("user_owner", "x");
    expect(context(file).actingUserId).toBe("user_owner");
    scope.end();
  });
});

describe("the daemon when a context file cannot be written", () => {
  class Server extends EventEmitter {
    onRequest: unknown;
    file = "";
    start = async () => {};
    close = () => { this.emit("closed", new Error("closed")); };
    request = vi.fn(async (method: string, params: any) => {
      if (method === "thread/start") {
        this.file = params.config[envKey].HOAI_RELAY_CONTEXT_FILE;
        return { thread: { id: "thread-1" } };
      }
      return method === "turn/start" ? { turn: { id: "turn-1" } } : {};
    });
    turns = () => this.request.mock.calls.filter(([method]) => method === "turn/start").length;
    say = (text: string) => this.emit("notification", "item/completed", { threadId: "thread-1", item: { id: "m", type: "agentMessage", text } });
    finish = () => this.emit("notification", "turn/completed", { threadId: "thread-1", turn: { status: "completed" } });
  }
  let server: Server, host: CodexHost;
  const deliver = vi.fn(async () => {});
  const active = () => (host as any).active.size;
  const turn = () => host.runTurn(9, "hello", { browserActor: "user_owner" });
  async function oneTurn(text: string) {
    const before = server.turns(), run = turn();
    await vi.waitFor(() => expect(server.turns()).toBe(before + 1));
    server.say(text); server.finish();
    return run;
  }
  beforeEach(() => {
    vi.stubEnv("CODEX_BGOS_HOME", home); vi.stubEnv("HOAI_HOME", home);
    deliver.mockClear();
    server = new Server();
    host = new CodexHost({ auth: { ok: true, mode: "chatgpt", label: "fixture" }, workdir: home, server: server as any, relay: () => relay,
      onAdoptedTurn: () => ({ callbacks: {}, deliver }) });
  });
  afterEach(() => { faults.rename = null; faults.remove = null; host.close(); });

  it("a turn that completes still ends with its answer, with a line in the log, and the next turn runs", async () => {
    const run = turn();
    await vi.waitFor(() => expect(server.turns()).toBe(1));
    server.say("done");
    faults.rename = () => "EPERM";
    // The app server's output is read in a data handler: a throw here would stop the daemon.
    expect(() => server.finish()).not.toThrow();
    expect(await run).toMatchObject({ turnCompleted: true, replyText: "done", error: null });
    expect(active()).toBe(0);
    expect(live(server.file)).toBe(false);
    expect(errorLines().join("\n")).toMatch(/browser access file .*EPERM/);
    faults.rename = null;
    expect(await oneTurn("again")).toMatchObject({ replyText: "again", error: null });
  });

  it("a turn that cannot get its browser access ends with a clear error, and the next one runs", async () => {
    await oneTurn("first");
    faults.rename = () => "EPERM";
    expect(await turn()).toMatchObject({ turnCompleted: false, error: NOT_STARTED });
    expect(server.turns()).toBe(1);
    expect(active()).toBe(0);
    faults.rename = null;
    expect(await oneTurn("again")).toMatchObject({ replyText: "again", error: null });
  });

  it("the same on a chat's first turn, which leaves no folder behind", async () => {
    faults.rename = () => "EPERM";
    await expect(turn()).rejects.toThrow(NOT_STARTED);
    expect(active()).toBe(0);
    expect(readdirSync(join(home, "browser-context"))).toEqual([]);
    faults.rename = null;
    expect(await oneTurn("again")).toMatchObject({ replyText: "again", error: null });
  });

  it("the same for detached work that may write", async () => {
    faults.rename = () => "EPERM";
    await expect(host.runDetached(9, "task", { browserActor: "user_owner" }, false)).rejects.toThrow(NOT_STARTED);
    expect(readdirSync(join(home, "browser-context"))).toEqual([]);
  });

  it("a turn Codex starts itself goes on without the browser and still delivers", async () => {
    await oneTurn("first");
    faults.rename = () => "EPERM";
    expect(() => server.emit("notification", "turn/started", { threadId: "thread-1", turn: { id: "goal-1" } })).not.toThrow();
    expect(active()).toBe(1);
    expect(live(server.file)).toBe(false);
    server.say("goal answer");
    expect(() => server.finish()).not.toThrow();
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ replyText: "goal answer" })));
    expect(active()).toBe(0);
  });

  it.skipIf(process.platform !== "win32")("a reader that really holds both files open stops neither the end of a turn nor the next one", async () => {
    const run = turn();
    await vi.waitFor(() => expect(server.turns()).toBe(1));
    const held = ["context.json", "marker.json"].map(name => openSync(join(dirname(server.file), name), "r"));
    try {
      server.say("done");
      expect(() => server.finish()).not.toThrow();
      expect(await run).toMatchObject({ replyText: "done", error: null });
      expect(errorLines().join("\n")).toContain("EPERM");
      expect(live(server.file)).toBe(false);
      expect(await oneTurn("again")).toMatchObject({ replyText: "again", error: null });
    } finally { held.forEach(closeSync); }
  });
});
