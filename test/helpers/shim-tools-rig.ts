// The fixture behind the shim's tool list suite (test/browser-open-after-restart.spec.ts): a real stdio child of the
// shim and a disposable HTTP wire standing in for the HOAI backend. No native browser.
// Port of the canonical HOAI agent-browser/__tests__/helpers/shim-tools-rig.js at BGOS
// f275ace39cbf81ac016db55f4ac7a7b881709f29, to TypeScript and vitest. The shim is the bundled one, run with
// process.execPath; HOAI_SHIM_TEST_PATH runs the same tests against another copy of it.
//
// The client is modelled as an MCP client that keeps its list: it lists tools once, then again only after the shim sends
// notifications/tools/list_changed. It never lists on its own at the start of a turn.
import assert from 'node:assert/strict'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHmac, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import type { ExtendedContext, RunnerTestCase } from 'vitest'
import { bundledShimPath } from '../../src/browser-mcp.js'

const SHIM = process.env.HOAI_SHIM_TEST_PATH || bundledShimPath()
const secret = 'synthetic-close-pairing'
// profileFetch times out at min(30 s, the probe interval), so a very short interval aborts every call and reads as
// browser_profile_unavailable, the same symptom for the wrong reason. 1.5 s keeps both honest.
export const PROBE_MS = 1500
export const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
export async function until(check: () => boolean, ms = 8000) {
  const end = Date.now() + ms
  while (Date.now() < end) { if (check()) return; await wait(10) }
  assert.fail('Close fixture did not settle')
}

export interface Tool { name: string; description?: string; [key: string]: unknown }
export const BROWSER_TOOLS: Tool[] = [{ name: 'hoai_browser_open_session' }, { name: 'hoai_browser_close_session' }, { name: 'browser_snapshot' }, { name: 'hoai_browser_status' }]
export const ALL_NAMES = BROWSER_TOOLS.map(tool => tool.name)
// A recipient of the shared agent (a person who is not its owner) is answered a list of their own, so a list that
// crosses people is visible.
export const GUEST = 'user_guest'
const GUEST_TOOLS: Tool[] = [{ name: 'hoai_browser_open_session' }, { name: 'guest_only_tool' }, { name: 'hoai_browser_status' }]
export const GUEST_NAMES = GUEST_TOOLS.map(tool => tool.name)

type RpcId = string | number
interface Message { id?: RpcId; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } }
interface RequestBody { message?: Message; assistantId?: number; [key: string]: unknown }
export interface Frame { path: string; method?: string; actor: string; body: RequestBody | null; at: number }
export interface Response {
  id?: RpcId
  method?: string
  at: number
  result?: { content?: { type: string; text: string }[]; isError?: boolean; tools?: Tool[] }
  error?: { code: number; message: string }
}

// writer: what /rpc/resolve answers (the server's writerState); writers[person] overrides it for one person.
// closeAnswer: how the close call itself is answered. resolveFail: an HTTP status /rpc/resolve answers instead.
// initAnswer: a code the managed browser refuses the shim's initialize with (409), as a browser that was reached.
// hostFail: an HTTP status the desktop's host probe answers instead of its online answer.
// tools: what the desktop lists for the owner (an updated app lists other tools). listFail: it answers no list.
// guestTools: what a share recipient's own browser lists, with words of its own if a test gives them.
// writers[person] "new": that person has no managed browser, so their route is the plain relay to their own desktop.
// guestListDelayMs: how long a recipient's own browser takes to answer a listing (the managed route polls for it).
// guestResolveDelayMs: how long /rpc/resolve takes for a recipient alone (resolveDelayMs: for everyone).
// canOpen: /rpc/open answers at all. freshDenied, lateDenial, late, stopped, joined: how it answers.
// peerStop: the browser refuses browser_snapshot with the owner's Stop.
export interface FixtureState {
  writer: string
  writers: Record<string, string>
  online: boolean
  closeAnswer: string
  resolveFail: number
  resolveDelayMs?: number
  initAnswer: string | null
  hostFail: number
  tools: Tool[]
  guestTools: Tool[]
  listFail: boolean
  guestListDelayMs: number
  guestResolveDelayMs: number
  canOpen?: boolean
  freshDenied?: boolean
  lateDenial?: string
  late?: string
  stopped?: boolean
  joined?: string
  peerStop?: boolean
}

// live false: the shim starts, and answers its first listing, between turns, as after a computer or session restart.
// probeMs: the host probe's interval; a long one leaves only the shim's own look at each new turn.
// watchMs: the interval of that look (the shim's own default when not given); a long one turns it off.
// watchFiles false: the shim does not watch the turn's own files either, as on a file system that reports nothing.
export interface RigOptions { live?: boolean; probeMs?: number; watchMs?: number; watchFiles?: boolean }
export interface TurnOptions { actingUserId?: string; chatId?: string }

export type TestContext = ExtendedContext<RunnerTestCase>

export async function rig(t: TestContext, initial = 'active', { live = true, probeMs = PROBE_MS, watchMs, watchFiles = true }: RigOptions = {}) {
  const home = mkdtempSync(join(tmpdir(), 'hoai-close-shim-'))
  const contextFile = join(home, 'context.json'), markerPath = join(home, 'marker.json')
  const frames: Frame[] = []
  const state: FixtureState = { writer: initial, writers: {}, online: true, closeAnswer: 'done', resolveFail: 0, initAnswer: null, hostFail: 0, tools: BROWSER_TOOLS, guestTools: GUEST_TOOLS, listFail: false, guestListDelayMs: 0, guestResolveDelayMs: 0 }
  const endpointId = randomUUID(), profileId = randomUUID()
  const writerOf = (actor: string) => state.writers[actor] || state.writer
  // Each person has a browser of their own, as in HOAI: a recipient browses on their own computer.
  const profileIds: Record<string, string> = {}
  const profileOf = (actor: string) => actor === 'user_owner' ? profileId : (profileIds[actor] ||= randomUUID())
  const authority = (actor: string) => ({ profileId: profileOf(actor), actingUserId: actor, assistantId: 42, endpointId, bootId: 'fixture-boot', runtimeId: 'fixture-runtime', sessionId: 'fixture-session', writerEpoch: 1, revision: 0, contentKeyEpoch: 1, grantVersion: 1, keyFingerprint: 'a'.repeat(64) })
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const part of req) chunks.push(Buffer.isBuffer(part) ? part : Buffer.from(part))
    const body: RequestBody | null = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as RequestBody : null
    const actorHeader = req.headers['x-bgos-acting-user']
    const actor = typeof actorHeader === 'string' ? actorHeader : 'user_owner', pathname = req.url || ''
    frames.push({ path: pathname, method: req.method, actor, body, at: Date.now() })
    const answer = (value: unknown, code = 200) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (state.canOpen && pathname === '/api/v1/browser/profile-sync/rpc/open') {
      if (state.freshDenied) return answer({ message: 'Early open refusal' }, 403)
      if (state.lateDenial) return answer({ message: state.lateDenial }, 403)
      if (state.late) return answer({ opened: false, refusal: state.late })
      if (state.stopped) return answer({ message: 'Your owner stopped this browser; they can open it again from the pane' }, 403)
      if (state.joined) return answer({ opened: true, profileId, preview: state.joined })
      state.writer = 'active'
      return answer({ opened: true })
    }
    if (pathname === '/api/v1/browser/profile-sync/rpc/resolve') {
      if (state.resolveDelayMs) await wait(state.resolveDelayMs)
      if (state.guestResolveDelayMs && actor !== 'user_owner') await wait(state.guestResolveDelayMs)
      if (writerOf(actor) === 'new') return answer({ managed: false, actingUserId: actor, assistantId: 42 })
      if (state.resolveFail) return answer({ message: 'fixture resolve failure' }, state.resolveFail)
      return answer({ managed: true, actingUserId: actor, assistantId: 42, profileId: profileOf(actor), state: writerOf(actor), ...(writerOf(actor) === 'active' ? { authority: authority(actor) } : {}) })
    }
    if (pathname.startsWith('/api/v1/integrations/browser/host')) {
      if (state.hostFail) return answer({ message: 'fixture probe failure' }, state.hostFail)
      return answer({ online: state.online, hostLabel: 'Owner desktop fixture' })
    }
    const message = body?.message
    if (state.peerStop && message?.params?.name === 'browser_snapshot') {
      return answer({ message: 'Your owner stopped this browser; they can open it again from the pane' }, 403)
    }
    if (state.stopped && message?.params?.name === 'hoai_browser_open_session') {
      return answer({ status: 'done', message: { jsonrpc: '2.0', id: message.id, result: {
        isError: true, content: [{ type: 'text', text: '### Error\nowner_stopped: The page is paused.' }],
      } } })
    }
    if (message?.method === 'tools/call' && message.params?.name === 'hoai_browser_close_session') {
      // The desktop closes the browser and retires its managed runtime: the server's writer leaves active (the save
      // runs as quiescing, then the commit leaves it stopped).
      state.writer = 'stopped'
      if (state.closeAnswer !== 'done') return answer({ code: state.closeAnswer, message: 'fixture close refusal' }, 409)
      return answer({ status: 'done', message: { jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'Session closed after 3 steps.' }] } } })
    }
    if (message?.method === 'tools/list' && actor !== 'user_owner' && state.guestListDelayMs) await wait(state.guestListDelayMs)
    if (message?.method === 'tools/list' && state.listFail) return answer({ status: 'done', message: { jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'fixture list failure' } } })
    if (message?.method === 'initialize' && state.initAnswer) return answer({ code: state.initAnswer, message: 'fixture initialize refusal' }, 409)
    return answer({ status: 'done', message: { jsonrpc: '2.0', id: message?.id, result: message?.method === 'initialize' ? { instructions: 'Managed profile fixture' } : message?.method === 'tools/list' ? { tools: actor === GUEST ? state.guestTools : state.tools } : { content: [{ type: 'text', text: 'exact profile result' }] } } })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address(); assert.ok(address && typeof address !== 'string')
  const origin = `http://127.0.0.1:${address.port}`
  // The owner's own turn by default; a recipient's turn (actingUserId not the owner) or another chat when asked.
  // live false on the marker is what the daemon writes when a turn ends.
  function turn(live: boolean, { actingUserId = 'user_owner', chatId = '11' }: TurnOptions = {}) {
    const context = { schemaVersion: 1, assistantId: '42', ownerUserId: 'user_owner', actingUserId, chatId, turnId: randomUUID(), sessionId: 'claude-fixture', claudePid: process.pid, pid: process.pid, updatedAt: Date.now(), live: true, markerPath, promptHash: 'b'.repeat(64) }
    writeFileSync(markerPath, JSON.stringify({ schemaVersion: 1, turnId: context.turnId, sessionId: context.sessionId, promptHash: context.promptHash, live }))
    writeFileSync(contextFile, JSON.stringify({ context, signature: createHmac('sha256', secret).update(JSON.stringify(context)).digest('hex') }))
  }
  turn(live)
  let child: ChildProcessWithoutNullStreams | null = null
  let buffer = '', stderr = '', next = 1, held: Tool[] | null = null, seen = 0
  let responses: Response[] = []
  const request = async (method: string, params: Record<string, unknown> = {}): Promise<Response> => {
    assert.ok(child, 'the shim is running')
    const id = next++
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    await until(() => responses.some(value => value.id === id))
    const response = responses.find(value => value.id === id); assert.ok(response); return response
  }
  // One stdio child of the shim, as one agent session starts it: a fresh process that has listed nothing.
  async function start() {
    buffer = ''; held = null; seen = 0; responses = []
    const mine = responses
    child = spawn(process.execPath, [SHIM], { env: { ...process.env, HOAI_HOME: home, HOAI_RELAY_BACKEND_URL: origin, HOAI_RELAY_ASSISTANT_ID: '42', HOAI_RELAY_PAIRING_TOKEN: secret, HOAI_RELAY_API_KEY: '', HOAI_RELAY_PROFILE_SYNC: '1', HOAI_RELAY_CONTEXT_FILE: contextFile, HOAI_RELAY_OWNER_USER_ID: 'user_owner', HOAI_RELAY_CLIENT_PID: String(process.pid), HOAI_RELAY_PROBE_MS: String(probeMs), ...(watchMs ? { HOAI_RELAY_CONTEXT_WATCH_MS: String(watchMs) } : {}), ...(watchFiles ? {} : { HOAI_RELAY_CONTEXT_WATCH_FILES: '0' }), HOAI_BUSY_RETRY_MS: '0' }, stdio: ['pipe', 'pipe', 'pipe'] })
    child.stdout.on('data', (data: Buffer) => {
      if (mine !== responses) return
      buffer += data.toString(); const lines = buffer.split('\n'); buffer = lines.pop() || ''
      for (const line of lines.filter(Boolean)) responses.push({ ...JSON.parse(line) as Omit<Response, 'at'>, at: Date.now() })
    })
    child.stderr.on('data', (data: Buffer) => { stderr += data.toString() })
    await request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'claude-code-fixture', version: '1' }, capabilities: {} })
  }
  const stop = async () => {
    const running = child
    if (running && running.exitCode === null) { const exited = new Promise<void>(resolve => running.once('exit', () => resolve())); running.kill(); await exited }
  }
  // The agent's session restarts: the old shim is gone, a new one starts (between turns unless told otherwise).
  const restart = async (liveNow = false) => { await stop(); turn(liveNow); await start() }
  const listChanged = () => responses.filter(value => value.method === 'notifications/tools/list_changed').length
  // What the client holds: its last listing, refreshed only after a list_changed it has not answered yet.
  // clientList holds the whole tools, words included; clientTools their names.
  const clientList = async (): Promise<Tool[]> => {
    if (held === null || listChanged() > seen) { seen = listChanged(); held = (await request('tools/list')).result?.tools ?? [] }
    return held
  }
  const clientTools = async () => (await clientList()).map(tool => tool.name)
  // One listing now, whatever the client last held: what the shim answers the current turn's person and chat.
  const listNow = async () => ((await request('tools/list')).result?.tools ?? []).map(tool => tool.name)
  t.onTestFinished(async () => {
    await stop()
    server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    rmSync(home, { recursive: true, force: true })
  })
  await start()
  return { state, frames, request, turn, restart, listChanged, clientList, clientTools, listNow, messages: () => [...responses], stderr: () => stderr }
}
export type Rig = Awaited<ReturnType<typeof rig>>

export const resolves = (frames: Frame[], since: number) => frames.filter(frame => frame.path.endsWith('/resolve') && frame.at >= since).length
// Calls of a tool that reached the browser (the managed /call route) since a moment.
export const browserCalls = (frames: Frame[], name: string, since: number) => frames.filter(frame => frame.path.endsWith('/call') && frame.at >= since && frame.body?.message?.params?.name === name).length
// Every tool call that reached the browser since a moment, whatever its name.
export const anyBrowserCalls = (frames: Frame[], since: number) => frames.filter(frame => frame.path.endsWith('/call') && frame.at >= since && frame.body?.message?.method === 'tools/call').length
