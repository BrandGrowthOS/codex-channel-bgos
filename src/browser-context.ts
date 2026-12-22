import { createHash, createHmac, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { BrowserRelayCredentials } from "./browser-mcp.js";

const validUser = (value: unknown): value is string =>
  typeof value === "string" && /^user_[A-Za-z0-9_-]+$/.test(value);

/** Read authenticated delivery metadata only. The envelope owner is not a sender. */
export function browserActorFromDelivery(raw: Record<string, any>): string | null {
  if (raw.peerConversationId || raw.peer_conversation_id || raw.agentOrigin || raw.agent_origin) return null;
  const kind = raw.chatKind ?? raw.chat_kind ?? raw.groupContext?.chatKind;
  if (kind && !["main", "side", "agent", "dm"].includes(kind)) return null;
  const type = raw.senderType ?? raw.sender_type;
  if (type === "agent") return null;
  if (type === "system") {
    const event = raw.eventMeta ?? raw.event_meta;
    const actor = event?.source === "scheduler" ? event.payload?.actingUserId : null;
    return validUser(actor) ? actor : null;
  }
  // BGOS sends no senderType on an ordinary human turn (agent and peer
  // deliveries were refused above), so absent means the authored human.
  if (type != null && type !== "user") return null;
  const actor = raw.senderUserId ?? raw.sender_user_id ?? raw.sender?.userId;
  return validUser(actor) ? actor : null;
}

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Remove the `<pid>-<session>` scope directories of daemons that are gone. */
export function sweepStaleBrowserContexts(root: string): void {
  let names: string[];
  try { names = readdirSync(root); } catch { return; }
  for (const name of names) {
    const pid = Number(/^(\d+)-/.exec(name)?.[1]);
    if (!pid || pid === process.pid || processAlive(pid)) continue;
    try { rmSync(join(root, name), { recursive: true, force: true }); } catch {}
  }
}

const LOG = "[codex-channel-bgos]";
const errorCode = (error: unknown): string => (error as NodeJS.ErrnoException | null)?.code ?? "unknown error";

// On Windows a rename over a file another process has open fails, and the
// browser shim opens these files every second, for well under a millisecond.
const RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_TRIES = 5;
const RENAME_WAIT_MS = 5;

/**
 * A rename tried again for a few milliseconds while a reader has the target
 * open. It blocks on purpose: a turn's authority must be in place, or gone,
 * before the next line runs. Any other error fails at once.
 */
function renameOver(from: string, to: string): void {
  for (let tries = 1; ; tries++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (tries >= RENAME_TRIES || !RENAME_RETRY_CODES.has(errorCode(error))) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_WAIT_MS);
    }
  }
}

function writeJson(path: string, value: unknown): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameOver(temp, path);
  } catch (error) {
    console.error(`${LOG} browser access file ${basename(path)} could not be written: ${errorCode(error)}`);
    try { rmSync(temp, { force: true }); } catch {}
    throw error;
  }
}

/** One MCP process scope. Never share its files with detached or forked work. */
export class BrowserContext {
  readonly env: Record<string, string>;
  readonly sessionId = randomUUID();
  private readonly dir: string;
  private readonly path: string;
  private readonly markerPath: string;
  private disposed = false;
  private timer?: ReturnType<typeof setInterval>;
  private generation = 0;
  private lastActor: string | null = null;

  constructor(root: string, private readonly chatId: number, readonly relay: BrowserRelayCredentials | null) {
    this.dir = join(root, `${process.pid}-${this.sessionId}`);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.path = join(this.dir, "context.json");
    this.markerPath = join(this.dir, "marker.json");
    this.env = {
      HOAI_RELAY_CONTEXT_FILE: this.path,
      HOAI_RELAY_OWNER_USER_ID: relay?.ownerUserId ?? "",
      HOAI_RELAY_CLIENT_PID: String(process.pid),
    };
    this.invalidate();
  }

  /**
   * Withdraw the current turn's authority. Never throws, because it runs while
   * the app server's output is being read. A file that cannot be replaced is
   * removed, which the shim refuses the same way, and either file is enough.
   * False when both are still in place.
   */
  private invalidate(): boolean {
    clearInterval(this.timer);
    this.timer = undefined;
    if (this.disposed) return true;
    let withdrawn = false;
    for (const [path, value] of [
      [this.markerPath, { schemaVersion: 1, live: false }],
      [this.path, { context: { live: false } }],
    ] as const) {
      try {
        try { writeJson(path, value); } catch { rmSync(path, { force: true }); }
        withdrawn = true;
      } catch (error) {
        console.error(`${LOG} browser access file ${basename(path)} could not be removed: ${errorCode(error)}`);
      }
    }
    return withdrawn;
  }

  /** Throws one plain line, fit for the owner, when the turn's files cannot be written. */
  begin(actor: string | null | undefined, input: unknown): (forgetActor?: boolean) => void {
    const generation = ++this.generation;
    if (!this.invalidate()) throw this.notStarted();
    this.lastActor = validUser(actor) ? actor : null;
    if (this.disposed || !this.lastActor || !validUser(this.relay?.ownerUserId) || !this.relay?.pairingToken) return () => {};
    const turnId = randomUUID();
    const promptHash = createHash("sha256").update(JSON.stringify(input) ?? "").digest("hex");
    const marker = { schemaVersion: 1, turnId, sessionId: this.sessionId, promptHash, live: true };
    const publish = () => {
      const context = {
        schemaVersion: 1, assistantId: String(this.relay!.assistantId),
        ownerUserId: this.relay!.ownerUserId, actingUserId: this.lastActor,
        chatId: String(this.chatId), turnId, sessionId: this.sessionId,
        claudePid: process.pid, pid: process.pid, updatedAt: Date.now(), live: true,
        markerPath: this.markerPath, promptHash,
      };
      const signature = createHmac("sha256", this.relay!.pairingToken).update(JSON.stringify(context)).digest("hex");
      writeJson(this.path, { context, signature });
    };
    try {
      writeJson(this.markerPath, marker);
      publish();
    } catch {
      throw this.notStarted();
    }
    this.timer = setInterval(() => { try { publish(); } catch { this.end(); } }, 20_000);
    this.timer.unref();
    return (forgetActor = false) => {
      if (this.generation !== generation) return;
      if (forgetActor) this.lastActor = null;
      this.invalidate();
    };
  }

  private notStarted(): Error {
    this.end();
    return new Error("The agent's browser access could not be prepared, so this turn was not started. Please send your message again.");
  }

  /** A continuation inherits only this process's last admitted thread actor. */
  continue(): () => void { return this.begin(this.lastActor, "Goal continuation"); }

  suspend(): void { ++this.generation; this.invalidate(); }

  continuationActor(): string | null { return this.lastActor; }

  end(): void { ++this.generation; this.lastActor = null; this.invalidate(); }

  /** End and delete this scope's files once no MCP process will read them. */
  dispose(): void {
    this.end();
    this.disposed = true;
    try { rmSync(this.dir, { recursive: true, force: true }); } catch {}
  }
}
