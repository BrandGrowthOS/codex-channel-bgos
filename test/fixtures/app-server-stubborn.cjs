// A stand-in runtime that does not stop when it is told to: it ignores
// SIGTERM and stays up after its stdin closes. First argument:
//   "ignore"       never stops by itself
//   "slow"         stops by itself, half a second after SIGTERM, with code 0
//   "refuse-init"  like "ignore", and refuses `initialize`
// The `helper` request starts a process of its own (in this process's group)
// and answers its pid. Every process here ends after a minute whatever
// happens, so a failing test leaves nothing behind.
const { spawn } = require("node:child_process");
const readline = require("node:readline");

const mode = process.argv[2] ?? "ignore";
const LIFETIME_MS = 60_000;
const send = (x) => process.stdout.write(JSON.stringify(x) + "\n");

process.on("SIGTERM", () => {
  if (mode === "slow") setTimeout(() => process.exit(0), 500);
});
// The other side may be gone; that is no reason to stop here.
process.stdout.on("error", () => {});
setTimeout(() => process.exit(9), LIFETIME_MS);

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const m = JSON.parse(line);
  if (m.method === "initialize")
    send(
      mode === "refuse-init"
        ? { id: m.id, error: { code: -32600, message: "not today" } }
        : { id: m.id, result: {} },
    );
  if (m.method === "helper") {
    const helper = spawn(
      process.execPath,
      ["-e", `setTimeout(() => {}, ${LIFETIME_MS})`],
      { stdio: "ignore" },
    );
    send({ id: m.id, result: { pid: helper.pid } });
  }
  // Anything else is left unanswered.
});
