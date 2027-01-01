/**
 * Whoever ends this process ends Codex first. AppServer.close() needs up to
 * five seconds for a runtime that ignores the first stop
 * (app-server-close.spec.ts), so each caller that exits afterwards has to
 * wait for it, and whoever stops that caller has to leave it the time.
 */
import { EventEmitter } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodexAdapter } from "../src/adapter.js";
import { CLOSE_GRACE_MS } from "../src/app-server.js";
import { CodexHost } from "../src/codex-host.js";
import {
  CHILD_FORCE_STOP_MS,
  CHILD_STOP_DEADLINE_MS,
  SERVICE_STOP_WAIT_MS,
  terminateChild,
} from "../src/setup/background-service.js";
import { setupAgent } from "../src/setup/setup-agent.js";

const posix = process.platform !== "win32";
const tick = () => new Promise((r) => setTimeout(r, 0));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("the daemon's stop", () => {
  const fixture = (started: boolean, over: Record<string, unknown> = {}) => {
    const codex = deferred();
    const adapter = Object.create(CodexAdapter.prototype) as any;
    Object.assign(adapter, {
      started,
      pollTimer: null,
      spoolTimer: null,
      identityRetryTimer: null,
      secretsWatcher: null,
      secretsStatTimer: null,
      secretsDebounce: null,
      nativeCommands: { close: vi.fn() },
      meetings: { stop: vi.fn() },
      voiceTasks: new Map(),
      turnControllers: new Map(),
      host: {
        close: vi.fn(() => codex.promise),
        preflight: vi.fn(async () => {}),
      },
      heartbeat: { stop: vi.fn() },
      ws: { disconnect: vi.fn() },
      toolProgress: { dispose: vi.fn() },
      missionControl: { dispose: vi.fn() },
      goalLane: { dispose: vi.fn() },
      missionLane: { dispose: vi.fn(async () => {}) },
      stepsLane: { dispose: vi.fn(async () => {}) },
      commandsSync: { flushAll: vi.fn(async () => {}) },
      ...over,
    });
    return { adapter, codex };
  };
  const outcome = (work: Promise<unknown>) => {
    const state: { value?: string } = {};
    void work.then(
      () => (state.value = "resolved"),
      (error: Error) => (state.value = error.message),
    );
    return state;
  };

  it("finishes only once Codex is gone, and does the rest meanwhile", async () => {
    const { adapter, codex } = fixture(true);
    const stop = outcome(adapter.stop());
    await tick();
    expect(adapter.host.close).toHaveBeenCalled();
    expect(adapter.commandsSync.flushAll).toHaveBeenCalledTimes(1);
    expect(stop.value).toBeUndefined();
    codex.resolve();
    await tick();
    expect(stop.value).toBe("resolved");
  });

  it("waits for Codex even when another part fails to stop", async () => {
    const { adapter, codex } = fixture(true, {
      missionLane: {
        dispose: vi.fn(async () => {
          throw new Error("mission lane");
        }),
      },
    });
    const stop = outcome(adapter.stop());
    await tick();
    expect(stop.value).toBeUndefined();
    codex.resolve();
    await tick();
    expect(stop.value).toBe("mission lane");
  });

  it("ends Codex when the stop arrives while the daemon still starts", async () => {
    const { adapter, codex } = fixture(false);
    const stop = outcome(adapter.stop());
    await tick();
    expect(adapter.host.close).toHaveBeenCalled();
    expect(stop.value).toBeUndefined();
    codex.resolve();
    await tick();
    expect(stop.value).toBe("resolved");
  });

  it("a start that fails ends Codex before it says so", async () => {
    const { adapter, codex } = fixture(false);
    adapter.host.preflight = vi.fn(async () => {
      throw new Error("sign in first");
    });
    const start = outcome(adapter.start());
    await tick();
    expect(adapter.host.close).toHaveBeenCalledTimes(1);
    expect(start.value).toBeUndefined();
    codex.resolve();
    await tick();
    expect(start.value).toBe("sign in first");
  });

  it("the host hands on the server's close", async () => {
    const codex = deferred();
    const host = Object.create(CodexHost.prototype) as any;
    Object.assign(host, {
      browserContexts: new Map(),
      server: { close: vi.fn(() => codex.promise) },
    });
    const close = outcome(host.close());
    await tick();
    expect(host.server.close).toHaveBeenCalledTimes(1);
    expect(close.value).toBeUndefined();
    codex.resolve();
    await tick();
    expect(close.value).toBe("resolved");
  });
});

describe.skipIf(!posix)("the supervisor's stop", () => {
  afterEach(() => vi.useRealTimers());
  const daemon = () =>
    Object.assign(new EventEmitter(), {
      pid: 4242,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(),
    }) as any;

  it("leaves the daemon the time it needs to end Codex hard", async () => {
    vi.useFakeTimers();
    const child = daemon();
    const ending = terminateChild(child);
    // The daemon ends Codex at CLOSE_GRACE_MS. Ended before that itself, it
    // would leave a Codex that ignored the first stop running.
    await vi.advanceTimersByTimeAsync(CLOSE_GRACE_MS + 2_000);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    child.emit("exit", 0, null);
    await ending;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still ends a daemon that never stops", async () => {
    vi.useFakeTimers();
    const child = daemon();
    const ending = terminateChild(child);
    await vi.advanceTimersByTimeAsync(CHILD_FORCE_STOP_MS);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
    await vi.advanceTimersByTimeAsync(
      CHILD_STOP_DEADLINE_MS - CHILD_FORCE_STOP_MS,
    );
    await ending;
  });

  it("a repair waits longer than the supervisor may take", () => {
    expect(CHILD_FORCE_STOP_MS).toBeGreaterThan(CLOSE_GRACE_MS);
    expect(CHILD_STOP_DEADLINE_MS).toBeGreaterThan(CHILD_FORCE_STOP_MS);
    expect(SERVICE_STOP_WAIT_MS).toBeGreaterThan(CHILD_STOP_DEADLINE_MS);
  });
});

describe.skipIf(!posix)("cancelling setup", () => {
  let home = "";
  const before = { ...process.env };
  afterEach(() => {
    process.env = { ...before };
    vi.restoreAllMocks();
    if (home) rmSync(home, { recursive: true, force: true });
  });

  /** A runtime folder whose Codex is the stand-in that ignores a stop. */
  function stubbornRuntime(pidFile: string): void {
    const modules = join(home, "runtime", "node_modules", "@openai");
    const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
    const target =
      process.platform === "darwin"
        ? `${arch}-apple-darwin`
        : `${arch}-unknown-linux-musl`;
    const binary = `codex-${process.platform}-${process.arch}`;
    const codex = join(modules, binary, "vendor", target, "bin", "codex");
    mkdirSync(join(modules, "codex"), { recursive: true });
    mkdirSync(dirname(codex), { recursive: true });
    writeFileSync(join(modules, "codex", "package.json"), "{}");
    writeFileSync(join(modules, binary, "package.json"), "{}");
    const standIn = fileURLToPath(
      new URL("./fixtures/app-server-stubborn.cjs", import.meta.url),
    );
    writeFileSync(
      codex,
      `#!${process.execPath}\n` +
        `process.argv[2] = "ignore";\n` +
        `require(${JSON.stringify(standIn)});\n` +
        `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));\n`,
    );
    chmodSync(codex, 0o755);
  }

  it("exits only once Codex is gone, also when asked twice", async () => {
    home = mkdtempSync(join(tmpdir(), "codex-setup-cancel-"));
    const pidFile = join(home, "codex.pid");
    stubbornRuntime(pidFile);
    process.env.CODEX_BGOS_HOME = home;
    process.env.BGOS_CODEX_SETUP_PHASE = "prepare";
    process.env.BGOS_CODEX_SETUP = JSON.stringify({
      assistantId: 9,
      name: "Agent",
      workdir: home,
      baseUrl: "https://api.example.com",
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let pid = 0;
    const exits: Array<[unknown, boolean]> = [];
    vi.spyOn(process, "exit").mockImplementation(((code: unknown) => {
      exits.push([code, alive(pid)]);
    }) as any);

    const others = process.listeners("SIGTERM");
    const setup = setupAgent().catch((error: Error) => error.message);
    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), 10_000);
    await vi.waitFor(() => {
      pid = Number(readFileSync(pidFile, "utf8"));
      expect(pid).toBeGreaterThan(1);
    });
    // Setup's own handler only, never the test runner's.
    const signal = () =>
      process
        .listeners("SIGTERM")
        .filter((listener) => !others.includes(listener))
        .forEach((listener) => listener("SIGTERM"));
    signal();
    await tick();
    expect(exits).toEqual([]);
    signal();
    expect(await setup).toBe("Codex connection closed.");
    expect(exits).toEqual([
      [130, false],
      [130, false],
    ]);
    expect(process.listeners("SIGTERM")).toEqual(others);
  }, 30_000);
});
