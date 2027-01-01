/**
 * AppServer.close() ends the runtime it started, always, within about five
 * seconds, and resolves only once that process is gone.
 *
 * The first half runs real processes. The second half uses a fake child and
 * fake timers for what a real process cannot show safely: the exact moment of
 * the hard stop, Windows, and a pid that must never be signalled.
 */
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppServer } from "../src/app-server.js";

const fixture = (name: string) =>
  fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const posix = process.platform !== "win32";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function until(check: () => boolean, ms = 5_000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline)
    await new Promise((r) => setTimeout(r, 20));
  return check();
}

/** What ended the child: its exit code and signal, as the OS reported them. */
function watch(server: AppServer) {
  const child = (server as any).child;
  const seen: { pid: number; exit?: [number | null, string | null] } = {
    pid: child.pid,
  };
  child.once("exit", (code: number | null, signal: string | null) => {
    seen.exit = [code, signal];
  });
  return seen;
}
const stubborn = (mode: string) =>
  new AppServer({
    cwd: process.cwd(),
    command: process.execPath,
    args: [fixture("app-server-stubborn.cjs"), mode],
  });
const cooperative = () =>
  new AppServer({
    cwd: process.cwd(),
    command: process.execPath,
    args: [fixture("app-server.cjs")],
  });

describe("closing a real process", () => {
  it.skipIf(!posix).concurrent(
    "ends a child that ignores the first stop, and leaves a group it does not own alone",
    async ({ expect }) => {
      const s = stubborn("ignore");
      await s.start();
      const child = watch(s);
      const { pid: helper } = await s.request("helper");
      try {
        const t0 = performance.now();
        await s.close();
        const took = performance.now() - t0;
        expect(child.exit).toEqual([null, "SIGKILL"]);
        expect(alive(child.pid)).toBe(false);
        expect(took).toBeGreaterThan(4_900);
        expect(took).toBeLessThan(9_000);
        // The child shares this process's group, so its helper does too: a
        // group stop would have taken the helper, and this test run with it.
        expect(alive(helper)).toBe(true);
      } finally {
        process.kill(helper, "SIGKILL");
      }
    },
    30_000,
  );

  it.skipIf(!posix).concurrent(
    "ends the child's own process group with it",
    async ({ expect }) => {
      const s = new AppServer({
        cwd: process.cwd(),
        // setpgrp makes the child the leader of a new group, then exec keeps
        // its pid. Perl ships with macOS and with the Linux runners.
        command: "perl",
        args: [
          "-e",
          "setpgrp(0, 0); exec @ARGV or die",
          process.execPath,
          fixture("app-server-stubborn.cjs"),
          "ignore",
        ],
      });
      await s.start();
      const child = watch(s);
      const { pid: helper } = await s.request("helper");
      expect(alive(helper)).toBe(true);
      await s.close();
      expect(child.exit).toEqual([null, "SIGKILL"]);
      // The helper is not ours to reap, so give the system a moment to.
      expect(await until(() => !alive(helper))).toBe(true);
    },
    30_000,
  );

  it.concurrent(
    "does not wait for, or end hard, a child that exits at once",
    async ({ expect }) => {
      const s = cooperative();
      await s.start();
      const child = watch(s);
      const t0 = performance.now();
      await s.close();
      expect(performance.now() - t0).toBeLessThan(3_000);
      expect(child.exit).toBeDefined();
      expect(child.exit![1]).not.toBe("SIGKILL");
      expect(alive(child.pid)).toBe(false);
    },
    30_000,
  );

  it.skipIf(!posix).concurrent(
    "lets a child that needs a moment stop by itself",
    async ({ expect }) => {
      const s = stubborn("slow");
      await s.start();
      const child = watch(s);
      await s.close();
      expect(child.exit).toEqual([0, null]);
    },
    30_000,
  );

  it.skipIf(!posix).concurrent(
    "a second close during the first waits for the same child",
    async ({ expect }) => {
      const s = stubborn("ignore");
      await s.start();
      const child = watch(s);
      const t0 = performance.now();
      const first = s.close();
      await new Promise((r) => setTimeout(r, 1_000));
      await s.close();
      expect(child.exit).toEqual([null, "SIGKILL"]);
      await first;
      // One wait for both, not one each.
      expect(performance.now() - t0).toBeLessThan(9_000);
    },
    30_000,
  );

  it.concurrent(
    "has nothing to wait for when the child is already gone",
    async ({ expect }) => {
      const s = cooperative();
      await s.start();
      const child = watch(s);
      const closed = new Promise((r) => s.once("closed", r));
      void s.request("crash").catch(() => {});
      await closed;
      expect(child.exit).toEqual([3, null]);
      const t0 = performance.now();
      await s.close();
      await s.close();
      expect(performance.now() - t0).toBeLessThan(1_000);
    },
    30_000,
  );

  it.concurrent(
    "has nothing to wait for when the child never started",
    async ({ expect }) => {
      const s = new AppServer({
        cwd: process.cwd(),
        command: fixture("no-such-runtime"),
        args: [],
      });
      await expect(s.close()).resolves.toBeUndefined();
      const t0 = performance.now();
      await expect(s.start()).rejects.toThrow("ENOENT");
      await s.close();
      expect(performance.now() - t0).toBeLessThan(3_000);
    },
    30_000,
  );

  it.skipIf(!posix).concurrent(
    "a start that fails is reported only once its child is gone",
    async ({ expect }) => {
      // The caller may exit this process on that error, and nothing would be
      // left to end a child that ignored the first stop.
      const s = stubborn("refuse-init");
      const starting = s.start();
      const child = watch(s);
      await expect(starting).rejects.toThrow("not today");
      expect(child.exit).toEqual([null, "SIGKILL"]);
    },
    30_000,
  );
});

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: string | null = null;
  stdin = { end: vi.fn(), write: vi.fn(), destroyed: false };
  kill = vi.fn((_signal?: string) => true);
  constructor(public pid: number | undefined) {
    super();
  }
  exit(signal: string) {
    this.signalCode = signal;
    this.emit("exit", null, signal);
  }
}

describe("closing, step by step", () => {
  const platform = process.platform;
  const on = (value: string) =>
    Object.defineProperty(process, "platform", { value });
  let groupKill: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    vi.useFakeTimers();
    groupKill = vi.fn(() => true);
    vi.spyOn(process, "kill").mockImplementation(groupKill as any);
  });
  afterEach(() => {
    on(platform);
    vi.useRealTimers();
    vi.restoreAllMocks();
  });
  const attach = (child: FakeChild, server = new AppServer({ cwd: "." })) => {
    (server as any).child = child;
    return server;
  };
  const settled = (work: Promise<unknown>) => {
    const state = { done: false };
    void Promise.resolve(work).then(() => {
      state.done = true;
    });
    return state;
  };

  it("ends the child and its own group hard after five seconds, not sooner", async () => {
    on("linux");
    const child = new FakeChild(4242);
    const closing = settled(attach(child).close());
    expect(child.stdin.end).toHaveBeenCalledTimes(1);
    expect(child.kill.mock.calls).toEqual([[]]);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(groupKill).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    // -4242 is the group whose leader is this child. When the child leads
    // none, no such group exists and the call reaches nobody.
    expect(groupKill.mock.calls).toEqual([[-4242, "SIGKILL"]]);
    expect(child.kill.mock.calls).toEqual([[], ["SIGKILL"]]);
    // Told to end is not gone yet.
    expect(closing.done).toBe(false);
    child.exit("SIGKILL");
    await vi.advanceTimersByTimeAsync(0);
    expect(closing.done).toBe(true);
  });

  it("still ends the child when it leads no group of its own", async () => {
    on("linux");
    groupKill.mockImplementation(() => {
      throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    });
    const child = new FakeChild(4242);
    void attach(child).close();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(child.kill.mock.calls).toEqual([[], ["SIGKILL"]]);
  });

  it("sends nothing more once the child exited", async () => {
    on("linux");
    const child = new FakeChild(4242);
    const closing = settled(attach(child).close());
    child.exit("SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    expect(closing.done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(child.kill).toHaveBeenCalledTimes(1);
    expect(groupKill).not.toHaveBeenCalled();
  });

  it("on Windows ends the child only: the first stop already ends it there, and there are no groups", async () => {
    on("win32");
    const child = new FakeChild(4242);
    const closing = settled(attach(child).close());
    expect(child.kill.mock.calls).toEqual([[]]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(child.kill.mock.calls).toEqual([[], ["SIGKILL"]]);
    expect(groupKill).not.toHaveBeenCalled();
    child.exit("SIGKILL");
    await vi.advanceTimersByTimeAsync(0);
    expect(closing.done).toBe(true);
  });

  it.each([undefined, 0, 1, -1])(
    "never signals anything for a pid of %s",
    async (pid) => {
      on("linux");
      const child = new FakeChild(pid);
      const closing = settled(attach(child).close());
      await vi.advanceTimersByTimeAsync(10_000);
      expect(closing.done).toBe(true);
      expect(child.kill).not.toHaveBeenCalled();
      expect(groupKill).not.toHaveBeenCalled();
    },
  );

  it("never signals a child that exited before its exit was announced", async () => {
    on("linux");
    const child = new FakeChild(4242);
    child.exitCode = 0;
    const closing = settled(attach(child).close());
    await vi.advanceTimersByTimeAsync(10_000);
    expect(closing.done).toBe(true);
    expect(child.kill).not.toHaveBeenCalled();
    expect(groupKill).not.toHaveBeenCalled();
  });

  it("waits for an earlier child too when a restarted one is closed", async () => {
    on("linux");
    const before = new FakeChild(4242);
    const after = new FakeChild(4243);
    const server = attach(before);
    void server.close();
    attach(after, server);
    const closing = settled(server.close());
    after.exit("SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    expect(closing.done).toBe(false);
    before.exit("SIGTERM");
    await vi.advanceTimersByTimeAsync(0);
    expect(closing.done).toBe(true);
  });
});
