#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { cpSync, closeSync, existsSync, openSync, readFileSync, rmSync, writeFileSync, copyFileSync, chmodSync, mkdirSync } from "node:fs"
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { makeStore } from "../src/store.js"
import {
  clearLumoraSession,
  DEFAULT_BATON_SITE,
  DEFAULT_LUMORA_API,
  ensureConnectedOrPrompt,
  provisionRawAiInBatonHome,
  readLumoraSession,
  readSyncState,
  resolveSyncConflict,
  runLumoraLogin,
  syncPullProject,
  syncPushProject,
  workspaceSlug,
} from "../src/sync.js"
import type { Pair } from "../src/types.js"

// Lumora's Raw AI is OpenAI-compatible. Ship it as a built-in custom provider so
// baton works with it out of the box. Credentials come from RAWAI_API_KEY or
// `baton auth rawai <key>` (stored under baton's own data dir).
const RAW_AI_PROVIDER = {
  name: "Lumora Raw AI",
  env: ["RAWAI_API_KEY"],
  package: "@opencode/ai/providers/openai-compatible",
  settings: { baseURL: "https://rawai.lumorapp.app/v1" },
  models: { rawai: { name: "Raw AI" } },
}

// Where this launcher lives. In a bundled install that folder holds the launcher
// binary, its `plugin/` dir and its own opencode; when run from source it is the
// plugin package dir. `import.meta.url` points inside bunfs in a compiled binary
// (`file:///$bunfs/...`), so it cannot be used to find sibling files.
const BATON_HOME = process.env.BATON_HOME ?? path.join(os.homedir(), ".baton")
process.env.BATON_HOME = BATON_HOME

const SELF_DIR = path.dirname(process.execPath)
const BUNDLE_DIR = existsSync(path.join(SELF_DIR, "plugin", "index.ts"))
  ? SELF_DIR
  : existsSync(path.join(BATON_HOME, "bin", "plugin", "index.ts"))
    ? path.join(BATON_HOME, "bin")
    : undefined
const PLUGIN_DIR =
  process.env.BATON_PLUGIN_DIR ??
  (BUNDLE_DIR === undefined
    ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
    : path.join(BUNDLE_DIR, "plugin"))
const AGENTS_DIR = path.join(PLUGIN_DIR, "agents")
const XDG = {
  config: path.join(BATON_HOME, "xdg", "config"),
  data: path.join(BATON_HOME, "xdg", "data"),
  state: path.join(BATON_HOME, "xdg", "state"),
  cache: path.join(BATON_HOME, "xdg", "cache"),
}
const CONFIG_DIR = path.join(XDG.config, "opencode")
const DATA_DIR = path.join(XDG.data, "opencode")
const CONFIG_FILE = path.join(CONFIG_DIR, "opencode.json")
const PORT = Number(process.env.BATON_PORT ?? 49395)
const URL_ = `http://127.0.0.1:${PORT}`
// OpenCode is memory-hungry; cap baton's server so a runaway can never freeze the box.
const MEMORY_HIGH = process.env.BATON_MEMORY_HIGH ?? "700M"
const MEMORY_MAX = process.env.BATON_MEMORY_MAX ?? "900M"
const SERVER_UNIT = "baton-server"

// Prefer baton's own rebranded binary: a bundled one next to the launcher, then
// one installed under ~/.baton/bin; else the opencode on PATH.
const BATON_BIN = path.join(BATON_HOME, "bin", "baton")
const BUNDLED_OPENCODE = BUNDLE_DIR === undefined ? undefined : path.join(BUNDLE_DIR, process.platform === "win32" ? "opencode.exe" : "opencode")
const OPENCODE =
  process.env.OPENCODE_BIN ??
  (BUNDLED_OPENCODE !== undefined && existsSync(BUNDLED_OPENCODE)
    ? BUNDLED_OPENCODE
    : existsSync(BATON_BIN)
      ? BATON_BIN
      : "opencode")
// Fixed names: the two halves are equal, but users cannot rename them.
const BATON_VERSION = "0.4.11"
const LEFT_AGENT = "alex"
const RIGHT_AGENT = "nova"

const batonEnv: Record<string, string> = {
  BATON_HOME,
  BATON_VERSION,
  OPENCODE_CLIENT: "baton",
  OPENCODE_DISABLE_AUTOUPDATE: "1",
  XDG_CONFIG_HOME: XDG.config,
  XDG_DATA_HOME: XDG.data,
  XDG_STATE_HOME: XDG.state,
  XDG_CACHE_HOME: XDG.cache,
  OPENCODE_CONFIG_DIR: CONFIG_DIR,
  OPENCODE_DISABLE_PROJECT_CONFIG: "1",
}

const directory = process.cwd()
const command = process.argv[2] ?? "up"

async function up() {
  guardDirectory()
  await applyPendingBinUpdate({ relaunch: false })
  const store = makeStore(directory)
  await store.ensure()
  await ensureHome()
  await ensureConnectedOrPrompt({
    batonHome: BATON_HOME,
    dataDir: DATA_DIR,
    configFile: CONFIG_FILE,
    rawAiProvider: RAW_AI_PROVIDER,
    ensureHome,
  })
  await autoSyncOnStart(store)
  const password = await ensurePassword()
  await ensureServer(password)

  // Reuse the pair only if it is ours and both sessions still exist. An old pair
  // (from a previous version's agent names, or after a server wipe) is recreated.
  const existing = await store.readPair()
  if (existing && existing.leftAgent === LEFT_AGENT && existing.rightAgent === RIGHT_AGENT) {
    const [leftAlive, rightAlive] = await Promise.all([
      sessionExists(password, existing.left),
      sessionExists(password, existing.right),
    ])
    if (leftAlive && rightAlive) {
      console.log(`paired  left=${existing.left}  right=${existing.right} (existing)`)
      await launch(password, existing.left, existing.right, store.root, await configuredModel())
      await autoSyncOnExit(store)
      return
    }
  }
  if (existing) {
    console.log("pair is stale (old agent names or missing sessions) — creating a fresh pair")
    await store.clearPair()
  }

  const left = await createSession(password, LEFT_AGENT, formatSessionTitle("Alex", directory))
  const right = await createSession(password, RIGHT_AGENT, formatSessionTitle("Nova", directory))
  await store.writePair({ left, right, leftAgent: LEFT_AGENT, rightAgent: RIGHT_AGENT, created: Date.now() } satisfies Pair)
  await store.reset()
  console.log(`paired  left=${left}  right=${right}`)
  if (!existsSync(path.join(DATA_DIR, "auth.json"))) {
    console.log("tip: run `baton login` to connect Lumora & Raw AI (rawai/rawai)")
  }
  await launch(password, left, right, store.root, await configuredModel())
  await autoSyncOnExit(store)
}

async function kill() {
  const store = makeStore(directory)
  const pair = await store.readPair()
  if (pair) {
    const password = await readPassword()
    if (password) {
      await removeSession(password, pair.left)
      await removeSession(password, pair.right)
    }
    await store.clearPair()
    await store.reset()
  }
  console.log("baton stopped")
}

async function status() {
  const store = makeStore(directory)
  const slug = workspaceSlug(directory)
  const [pair, log, lumora, syncState] = await Promise.all([
    store.readPair(),
    store.read(),
    readLumoraSession(BATON_HOME),
    readSyncState(BATON_HOME, directory, slug),
  ])
  console.log(`home    ${BATON_HOME}`)
  console.log(`server  ${URL_} ${(await serverUp()) ? "(up)" : "(down)"}`)
  console.log(
    lumora
      ? `lumora  @${lumora.username} (${lumora.siteUrl}, rawai=${lumora.rawAiConfigured ? "ok" : "manual"})`
      : "lumora  not linked (run `baton login`)",
  )
  const conflictCount = Object.keys(syncState.conflicts).length
  console.log(
    `sync    ${syncState.slug} · ${Object.keys(syncState.baseHashes).length} tracked · ${conflictCount} conflict(s)` +
      (syncState.lastSyncAt ? ` · last ${syncState.lastSyncAt}` : ""),
  )
  if (!pair) {
    console.log("pair    none")
    return
  }
  console.log(`pair    left=${pair.left}  right=${pair.right}`)
  console.log(`log     ${log.length} message(s)`)
  for (const m of log.slice(-5)) console.log(`  [${m.seq}] ${m.type} ${m.from} → ${m.to}: ${m.summary}`)
}

async function lumoraCmd() {
  const sub = process.argv[3]
  if (sub === "status") {
    const s = await readLumoraSession(BATON_HOME)
    if (!s) {
      console.log("Not connected to Lumora. Run `baton login`.")
      return
    }
    console.log(`account @${s.username} (${s.userId})`)
    console.log(`api     ${s.apiUrl}`)
    console.log(`site    ${s.siteUrl}`)
    console.log(`rawai   ${s.rawAiConfigured ? `configured (${s.rawAiPrefix || "lmr_"})` : "not configured"}`)
    return
  }
  if (sub === "logout") {
    await clearLumoraSession(BATON_HOME)
    console.log("Disconnected Lumora account from baton.")
    return
  }
  if (sub === "rawai") {
    const s = await readLumoraSession(BATON_HOME)
    if (!s) {
      console.error("Not connected to Lumora. Run `baton login` first.")
      process.exit(1)
    }
    const r = await provisionRawAiInBatonHome({
      token: s.token,
      apiUrl: s.apiUrl,
      dataDir: DATA_DIR,
      configFile: CONFIG_FILE,
      rawAiProvider: RAW_AI_PROVIDER,
    })
    if (!r.ok) {
      console.error(`baton: ${r.message}`)
      process.exit(1)
    }
    console.log(`baton: Raw AI ready (${r.prefix})`)
    return
  }
  await runLumoraLogin({
    batonHome: BATON_HOME,
    dataDir: DATA_DIR,
    configFile: CONFIG_FILE,
    rawAiProvider: RAW_AI_PROVIDER,
    ensureHome,
    apiUrl: DEFAULT_LUMORA_API,
    siteUrl: DEFAULT_BATON_SITE,
    manual: process.argv.includes("--manual") || process.argv.includes("-m"),
  })
  if (!process.argv.includes("--no-launch") && !process.env.BATON_NO_ATTACH && process.stdin.isTTY && directory !== "/") {
    console.log("")
    console.log("baton: opening workspace (Alex + Nova)...")
    await up()
  }
}

async function syncCmd() {
  const sub = process.argv[3] ?? "sync"
  const store = makeStore(directory)
  if (sub === "status" || sub === "conflicts") {
    const st = await readSyncState(BATON_HOME, directory, workspaceSlug(directory))
    const conflicts = Object.values(st.conflicts)
    console.log(`workspace ${st.slug}`)
    console.log(`lastSync  ${st.lastSyncAt ?? "never"}`)
    console.log(`tracked   ${Object.keys(st.baseHashes).length} file(s)`)
    console.log(`conflicts ${conflicts.length}`)
    for (const c of conflicts) {
      console.log(`  - ${c.path} -> cloud saved beside at ${c.conflictPath} (${c.reason})`)
    }
    return
  }
  if (sub === "resolve") {
    const file = process.argv[4]
    const choice = process.argv[5] as "keep-pc" | "use-cloud" | "merge" | undefined
    if (!file || !choice || !["keep-pc", "use-cloud", "merge"].includes(choice)) {
      console.error("usage: baton sync resolve <file> <keep-pc|use-cloud|merge>")
      process.exit(1)
    }
    const r = await resolveSyncConflict({ batonHome: BATON_HOME, directory, filePath: file, choice })
    console.log(`resolved ${r.path} (${r.resolved})`)
    if (choice === "merge") {
      console.log(`edit ${r.path} to remove conflict markers, then run \`baton sync push\``)
    }
    return
  }
  if (sub === "pull") {
    const slugArg = process.argv[4]
    const r = await syncPullProject({ batonHome: BATON_HOME, directory, slugOverride: slugArg })
    if (!r.ok) {
      console.error(`baton: ${r.message}`)
      process.exit(1)
    }
    return
  }
  const slugArg = sub === "push" ? process.argv[4] : sub === "sync" ? undefined : sub
  const [pair, relayLog] = await Promise.all([store.readPair(), store.read()])
  const r = await syncPushProject({
    batonHome: BATON_HOME,
    dataDir: DATA_DIR,
    directory,
    pair,
    relayLog,
    slugOverride: slugArg,
  })
  if (!r.ok) {
    console.error(`baton: ${r.message}`)
    process.exit(1)
  }
}

async function autoSyncOnStart(store: ReturnType<typeof makeStore>) {
  if (process.env.BATON_NO_ATTACH || process.env.BATON_NO_AUTO_SYNC) return
  const lumora = await readLumoraSession(BATON_HOME)
  if (!lumora) return
  await autoEnsureRawAiKey()
  const res = await syncPullProject({
    batonHome: BATON_HOME,
    directory,
    silentMissing: true,
    timeoutMs: 4000,
    quiet: true,
  }).catch(() => undefined)
  if (res?.ok && (res.pulled > 0 || res.conflicts.length > 0)) {
    console.log(`sync    pulled ${res.pulled} cloud update(s), ${res.conflicts.length} conflict(s)`)
    for (const c of res.conflicts) {
      console.log(`  CONFLICT ${c.path}: PC kept untouched; cloud saved as ${c.conflictPath}`)
    }
  }
  void store
}

async function autoSyncOnExit(store: ReturnType<typeof makeStore>) {
  if (process.env.BATON_NO_ATTACH || process.env.BATON_NO_AUTO_SYNC) return
  const lumora = await readLumoraSession(BATON_HOME)
  if (!lumora) return
  const [pair, relayLog] = await Promise.all([store.readPair(), store.read()])
  await syncPushProject({
    batonHome: BATON_HOME,
    dataDir: DATA_DIR,
    directory,
    pair,
    relayLog,
    timeoutMs: 6000,
    quiet: true,
  }).catch(() => undefined)
}

async function autoEnsureRawAiKey() {
  const lumora = await readLumoraSession(BATON_HOME)
  if (!lumora) return
  const authFile = path.join(DATA_DIR, "auth.json")
  const existing = await readFile(authFile, "utf8").catch(() => undefined)
  if (existing) {
    try {
      const parsed = JSON.parse(existing) as Record<string, any>
      if (typeof parsed?.rawai?.key === "string" && parsed.rawai.key.startsWith("lmr_")) return
    } catch {}
  }
  const r = await provisionRawAiInBatonHome({
    token: lumora.token,
    apiUrl: lumora.apiUrl,
    dataDir: DATA_DIR,
    configFile: CONFIG_FILE,
    rawAiProvider: RAW_AI_PROVIDER,
  }).catch(() => undefined)
  if (r && !r.ok && /revoked|expired|unauthorized/i.test(String(r.message || ""))) {
    console.log("baton: your saved Lumora session was revoked — run `baton login` to reconnect Raw AI.")
  }
}

async function auth() {
  if (process.argv[3] === "lumora") {
    await lumoraCmd()
    return
  }
  await ensureHome()
  if (process.argv[3] === "rawai") {
    const key = process.argv[4]
    if (!key || !key.startsWith("lmr_")) {
      console.log("usage: baton auth rawai <lmr_...>")
      console.log("or run `baton login` to connect Lumora and auto-provision a Raw AI key")
      process.exit(1)
    }
    const authFile = path.join(DATA_DIR, "auth.json")
    await mkdir(DATA_DIR, { recursive: true })
    const auth = JSON.parse(await readFile(authFile, "utf8").catch(() => "{}")) as Record<string, unknown>
    auth.rawai = { type: "api", key }
    await writeFile(authFile, `${JSON.stringify(auth, null, 2)}\n`, { mode: 0o600 })
    console.log("Raw AI (Lumora) key saved in baton's own auth.json")
    console.log("next: run `baton` to start Alex + Nova with rawai/rawai")
    return
  }
  console.log("baton uses Lumora Raw AI models only (`rawai/rawai`).")
  console.log("  baton login                 # connect Lumora + auto-provision Raw AI (recommended)")
  console.log("  baton auth rawai <lmr_...>  # set an existing Raw AI key manually")
  process.exit(0)
}

/** Show or set the Lumora Raw AI model baton uses. */
async function model() {
  await ensureHome()
  const raw = await readFile(CONFIG_FILE, "utf8").catch(() => "{}")
  const config = parseConfig(raw, CONFIG_FILE) ?? {}
  const wanted = process.argv[3]
  if (!wanted) {
    console.log(`model   ${typeof config.model === "string" && config.model.startsWith("rawai/") ? config.model : "rawai/rawai"}`)
    console.log(`config  ${CONFIG_FILE}`)
    console.log("")
    console.log("only Lumora models (rawai/*) are enabled in baton.")
    console.log("list models:  baton models")
    console.log("set a model:  baton model rawai/rawai")
    return
  }
  if (!wanted.startsWith("rawai/")) {
    console.error(`baton: only Lumora Raw AI models are allowed (got "${wanted}", use "rawai/rawai").`)
    process.exit(1)
  }
  config.model = wanted
  config.enabled_providers = ["rawai"]
  await writeFile(CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`)
  await ensureHome()
  console.log(`baton will use ${wanted}`)
  console.log("relaunch the pair (or `baton restart`) to pick it up")
}

/**
 * Phone / browser access: print the local URL of baton's own server and, when
 * cloudflared is available, open a quick HTTPS tunnel so a phone browser (or the
 * baton.lumorapp.app workspace UI) can reach it without mixed-content issues.
 */
async function link() {
  const password = await ensurePassword()
  await ensureServer(password)
  const local = `http://127.0.0.1:${PORT}`
  console.log(`baton local:    ${local}`)
  console.log(`password:       (baton's own server password, stored in ${BATON_HOME}/server-password)`)
  if (!has("cloudflared")) {
    console.log("")
    console.log("for phone access, install cloudflared (Termux: pkg install cloudflared) then run `baton link` again")
    return
  }
  console.log("starting HTTPS tunnel (Ctrl+C to stop)...")
  const child = spawn("cloudflared", ["tunnel", "--url", local], { stdio: ["ignore", "pipe", "pipe"] })
  const scan = (chunk: Buffer) => {
    const text = chunk.toString()
    const url = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i)
    if (url) console.log(`baton phone:    ${url[0]}`)
  }
  child.stdout.on("data", scan)
  child.stderr.on("data", scan)
}

async function version() {
  const base = spawnSync(OPENCODE, ["--version"], { encoding: "utf8" })
  const opencode = (base.stdout ?? "").trim() || "unknown"
  console.log(`baton ${BATON_VERSION} (${opencode})`)
}

async function models() {
  await ensureHome()
  const result = spawnSync(OPENCODE, ["models"], { stdio: "inherit", env: { ...process.env, ...batonEnv } })
  process.exit(result.status ?? 0)
}

// --- baton home: its own config + agents, never the user's ---

async function ensureHome() {
  await mkdir(path.join(CONFIG_DIR, "agent"), { recursive: true })
  const existing = await readFile(CONFIG_FILE, "utf8").catch(() => undefined)
  const config = existing === undefined ? {} : parseConfig(existing, CONFIG_FILE)
  if (config === undefined) return
  const plugins = Array.isArray(config.plugins) ? config.plugins : []
  // Exactly one baton plugin: drop stale versioned runtime/checkout paths, keep everything else.
  const kept = plugins.filter((entry) => !isStaleBatonEntry(entry))
  const next = Array.from(new Set(kept.includes(PLUGIN_DIR) ? kept : [...kept, PLUGIN_DIR]))
  const currentEnabled = Array.isArray(config.enabled_providers) ? config.enabled_providers : []
  const needsProviderLock = currentEnabled.length !== 1 || currentEnabled[0] !== "rawai"
  const currentModel = typeof config.model === "string" ? config.model : ""
  const needsModelLock = !currentModel.startsWith("rawai/")
  const providers =
    config.providers && typeof config.providers === "object" && !Array.isArray(config.providers)
      ? (config.providers as Record<string, unknown>)
      : {}
  const needsRawAI = providers.rawai === undefined
  const needsWrite =
    existing === undefined ||
    config.autoupdate !== false ||
    config.$schema === undefined ||
    next.length !== plugins.length ||
    !plugins.includes(PLUGIN_DIR) ||
    needsProviderLock ||
    needsModelLock ||
    needsRawAI
  config.plugins = next
  config.enabled_providers = ["rawai"]
  config.providers = { rawai: RAW_AI_PROVIDER }
  if (needsModelLock) config.model = "rawai/rawai"
  // Never check opencode's updater: baton is its own build, not an opencode install.
  config.autoupdate = false
  if (config.$schema === undefined) config.$schema = "https://opencode.ai/config.json"
  if (needsWrite) await writeFile(CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`)
  // Two fixed peers. Always refreshed from the package so users cannot rename them.
  for (const file of ["alex.md", "nova.md"]) {
    await copyFile(path.join(AGENTS_DIR, file), path.join(CONFIG_DIR, "agent", file)).catch(() => undefined)
  }
  // Retire agent files from earlier versions.
  for (const stale of ["baton.md", "baton-left.md", "baton-right.md"]) {
    await rm(path.join(CONFIG_DIR, "agent", stale), { force: true }).catch(() => undefined)
  }
}

/** Any other version or checkout of the baton plugin package — baton must load exactly one. */
function isStaleBatonEntry(entry: unknown): boolean {
  if (typeof entry !== "string" || entry === PLUGIN_DIR) return false
  const clean = entry.replace(/\\/g, "/").replace(/\/+$/, "")
  return (
    clean.endsWith("/plugins/baton") ||
    clean.endsWith("/baton/plugin") ||
    /\/\.baton\/(?:runtime|bin)\/.*\/plugin$/i.test(clean) ||
    /\/baton-[^/]+\/plugin$/i.test(clean)
  )
}

function parseConfig(raw: string, file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(raw) as Record<string, unknown>
  } catch {
    console.warn(`could not parse ${file} — leaving it alone`)
    return undefined
  }
}

async function ensurePassword(): Promise<string> {
  const existing = await readPassword()
  if (existing) return existing
  const password = randomBytes(24).toString("base64url")
  await writeFile(path.join(BATON_HOME, "server-password"), password, { mode: 0o600 })
  return password
}

async function readPassword(): Promise<string | undefined> {
  const raw = await readFile(path.join(BATON_HOME, "server-password"), "utf8").catch(() => undefined)
  return raw?.trim() || undefined
}

// --- baton's own private server ---

async function serverUp(): Promise<boolean> {
  const password = await readPassword()
  if (!password) return false
  try {
    const response = await fetch(`${URL_}/api/info`, {
      headers: authHeaders(password),
      signal: AbortSignal.timeout(1500),
    })
    return response.ok
  } catch {
    return false
  }
}

async function ensureServer(password: string) {
  if (await serverUp()) return
  startCappedServer(password) || startPlainServer(password)
  for (let attempt = 0; attempt < 40; attempt++) {
    await wait(500)
    if (await serverUp()) return
  }
  throw new Error(`baton server did not start — see ${path.join(BATON_HOME, "server.log")}`)
}

/** Preferred: a transient systemd user service with a memory cap and auto-restart. */
function startCappedServer(password: string): boolean {
  if (process.env.BATON_NO_CAP || !has("systemd-run")) return false
  spawnSync("systemctl", ["--user", "reset-failed", SERVER_UNIT], { stdio: "ignore" })
  const result = spawnSync(
    "systemd-run",
    [
      "--user",
      `--unit=${SERVER_UNIT}`,
      "--collect",
      "-p",
      `MemoryHigh=${MEMORY_HIGH}`,
      "-p",
      `MemoryMax=${MEMORY_MAX}`,
      "-p",
      "MemorySwapMax=256M",
      "-p",
      "Restart=on-failure",
      ...Object.entries({ ...batonEnv, OPENCODE_PASSWORD: password }).flatMap(([key, value]) => ["-E", `${key}=${value}`]),
      OPENCODE,
      "serve",
      "--port",
      String(PORT),
    ],
    { encoding: "utf8" },
  )
  if (result.status === 0) return true
  console.warn("[baton] capped server failed to start, falling back:", (result.stderr ?? "").trim())
  return false
}

function startPlainServer(password: string): boolean {
  const log = openSync(path.join(BATON_HOME, "server.log"), "a")
  const child = spawn(OPENCODE, ["serve", "--port", String(PORT)], {
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, ...batonEnv, OPENCODE_PASSWORD: password },
  })
  if (child.pid) {
    try {
      writeFileSync(path.join(BATON_HOME, "server.pid"), `${child.pid}\n`)
    } catch {}
  }
  child.unref()
  closeSync(log)
  return true
}

function stopServer() {
  spawnSync("systemctl", ["--user", "stop", SERVER_UNIT], { stdio: "ignore" })
  spawnSync("systemctl", ["--user", "reset-failed", SERVER_UNIT], { stdio: "ignore" })
  const pidFile = path.join(BATON_HOME, "server.pid")
  try {
    const pid = Number.parseInt(readFileSync(pidFile, "utf8").trim(), 10)
    if (Number.isFinite(pid) && pid > 0) {
      if (process.platform === "win32") {
        spawnSync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      } else {
        try {
          process.kill(pid, "SIGTERM")
        } catch {}
      }
    }
  } catch {}
  try {
    rmSync(pidFile, { force: true })
  } catch {}
}

async function restart() {
  stopServer()
  await wait(300)
  await ensureServer(await ensurePassword())
  console.log("baton server restarted")
}

async function configuredModel(): Promise<string> {
  const raw = await readFile(CONFIG_FILE, "utf8").catch(() => undefined)
  if (raw === undefined) return "rawai/rawai"
  const config = parseConfig(raw, CONFIG_FILE)
  return typeof config?.model === "string" && config.model.startsWith("rawai/") ? config.model : "rawai/rawai"
}

async function sessionExists(password: string, sessionID: string): Promise<boolean> {
  try {
    const response = await fetch(`${URL_}/api/session/${encodeURIComponent(sessionID)}`, {
      headers: authHeaders(password),
      signal: AbortSignal.timeout(2000),
    })
    return response.ok
  } catch {
    return false
  }
}

async function createSession(password: string, agent: string, title: string): Promise<string> {
  const response = await fetch(`${URL_}/api/session`, {
    method: "POST",
    headers: authHeaders(password),
    body: JSON.stringify({ location: { directory }, agent, title }),
  })
  if (!response.ok) throw new Error(`create session failed: ${response.status} ${await response.text()}`)
  const body = (await response.json()) as { data?: { id?: string } }
  if (!body.data?.id) throw new Error("create session returned no id")
  return body.data.id
}

async function removeSession(password: string, sessionID: string) {
  await fetch(`${URL_}/api/session/${encodeURIComponent(sessionID)}`, {
    method: "DELETE",
    headers: authHeaders(password),
  }).catch(() => undefined)
}

const authHeaders = (password: string) => ({
  "content-type": "application/json",
  authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`,
})

// --- terminal ---

/**
 * One client process, two agents: the left session is the one we attach to, the
 * right session is mirrored in baton's own pane. No tmux, no second install.
 */
async function launch(password: string, left: string, right: string, root: string, model?: string) {
  const feed = path.join(root, "feed")
  const argv = ["--server", URL_, "-s", left, "--peer", right, "--peer-home", left, "--peer-feed", feed]
  // Preselect the configured model so the client does not fall back to a free one.
  if (model) argv.push("--model", model)
  if (process.env.BATON_NO_ATTACH) {
    console.log(`run in a terminal: ${OPENCODE} ${argv.join(" ")}`)
    return
  }
  const result = spawnSync(OPENCODE, argv, {
    stdio: "inherit",
    env: { ...process.env, ...batonEnv, OPENCODE_PASSWORD: password, OPENCODE_TUI_CHANNEL: "baton" },
  })
  if (await applyPendingBinUpdate({ relaunch: true })) return
  if (result.status !== 0 && result.status !== null) {
    console.error(`baton: the agent window exited with status ${result.status}`)
  }
}

function formatSessionTitle(agentLabel: string, dir: string, now = new Date()): string {
  const folder = path.basename(dir) || "workspace"
  const mm = String(now.getMonth() + 1).padStart(2, "0")
  const dd = String(now.getDate()).padStart(2, "0")
  const hh = String(now.getHours()).padStart(2, "0")
  const min = String(now.getMinutes()).padStart(2, "0")
  return `${agentLabel} · ${folder} (${mm}-${dd} ${hh}:${min})`
}

function compareSemver(a: string, b: string): number {
  const pa = a.replace(/^v/i, "").split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0)
  const pb = b.replace(/^v/i, "").split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function platformSlug(): string {
  const p = process.platform === "win32" ? "windows" : process.platform
  const a = process.arch === "arm64" ? "arm64" : "x64"
  return `${p}-${a}`
}

async function fetchLatestBatonVersion(): Promise<string> {
  const headers = { "user-agent": "baton-cli", accept: "application/json" }
  try {
    const res = await fetch("https://api.github.com/repos/mxgamecoder/baton/releases/latest", {
      headers,
      signal: AbortSignal.timeout(10000),
    })
    if (res.ok) {
      const data = (await res.json()) as { tag_name?: string }
      const ver = String(data.tag_name ?? "").replace(/^v/i, "").trim()
      if (/^\d+\.\d+\.\d+/.test(ver)) return ver
    }
  } catch {}
  const cat = await fetch(`${DEFAULT_BATON_SITE}/api/catalog`, { headers, signal: AbortSignal.timeout(10000) })
  if (!cat.ok) throw new Error(`Could not check updates (${cat.status})`)
  const body = (await cat.json()) as { version?: string; cli?: { version?: string } }
  const ver = String(body?.version ?? body?.cli?.version ?? "").replace(/^v/i, "").trim()
  if (!/^\d+\.\d+\.\d+/.test(ver)) throw new Error("Could not parse latest baton version")
  return ver
}

async function updateCmd() {
  console.log(`baton: current version ${BATON_VERSION}`)
  const latest = await fetchLatestBatonVersion()
  if (compareSemver(latest, BATON_VERSION) <= 0) {
    console.log(`baton is already up to date (v${BATON_VERSION}).`)
    return
  }
  const slug = platformSlug()
  if (!["windows-x64", "linux-x64", "linux-arm64"].includes(slug)) {
    console.error(`baton: no prebuilt release bundle for ${slug}.`)
    process.exit(1)
  }
  console.log(`baton: updating ${BATON_VERSION} -> ${latest} (${slug})...`)
  const pkgName = `baton-${latest}-${slug}`
  const asset = `${pkgName}.zip`
  const url = `https://github.com/mxgamecoder/baton/releases/download/v${latest}/${asset}`
  const runtimeDir = path.join(BATON_HOME, "runtime", latest)
  const tmpZip = path.join(os.tmpdir(), `${pkgName}-${process.pid}.zip`)
  try {
    const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(120000) })
    if (!res.ok) throw new Error(`download failed (${res.status} ${res.statusText})`)
    const buf = Buffer.from(await res.arrayBuffer())
    writeFileSync(tmpZip, buf)
    mkdirSync(runtimeDir, { recursive: true })
    if (process.platform === "win32") {
      const ps = `Expand-Archive -LiteralPath '${tmpZip.replace(/'/g, "''")}' -DestinationPath '${runtimeDir.replace(/'/g, "''")}' -Force`
      const ext = spawnSync("powershell.exe", ["-NoProfile", "-Command", ps], { encoding: "utf8", windowsHide: true })
      if (ext.status !== 0) throw new Error(ext.stderr || "Expand-Archive failed")
    } else {
      const unz = spawnSync("unzip", ["-oq", tmpZip, "-d", runtimeDir], { encoding: "utf8" })
      if (unz.status !== 0) {
        const py = spawnSync("python3", ["-m", "zipfile", "-e", tmpZip, runtimeDir], { encoding: "utf8" })
        if (py.status !== 0) throw new Error(unz.stderr || py.stderr || "unzip failed")
      }
    }
    const pkgDir = existsSync(path.join(runtimeDir, pkgName)) ? path.join(runtimeDir, pkgName) : runtimeDir
    writeFileSync(path.join(BATON_HOME, "runtime", "current.txt"), `${latest}\n`, "utf8")
    writeFileSync(
      path.join(BATON_HOME, "pending-bin-update.json"),
      JSON.stringify({ version: latest, packageDir: pkgDir, createdAt: new Date().toISOString() }, null, 2) + "\n",
      "utf8",
    )
    await applyPendingBinUpdate({ relaunch: false })
    console.log(`baton updated to v${latest}`)
  } finally {
    try {
      rmSync(tmpZip, { force: true })
    } catch {}
  }
}

async function applyPendingBinUpdate(opts: { relaunch: boolean }): Promise<boolean> {
  const marker = path.join(BATON_HOME, "pending-bin-update.json")
  if (!existsSync(marker)) return false
  let pending: { version?: string; packageDir?: string } | undefined
  try {
    pending = JSON.parse(readFileSync(marker, "utf8")) as { version?: string; packageDir?: string }
  } catch {
    return false
  }
  const pkgDir = pending?.packageDir
  const ver = pending?.version
  if (!pkgDir || !existsSync(pkgDir)) {
    try { rmSync(marker, { force: true }) } catch {}
    return false
  }
  stopServer()
  await wait(300)
  const binDir = path.join(BATON_HOME, "bin")
  mkdirSync(binDir, { recursive: true })
  const pluginSrc = path.join(pkgDir, "plugin")
  const pluginDst = path.join(binDir, "plugin")
  if (existsSync(pluginSrc)) {
    rmSync(pluginDst, { recursive: true, force: true })
    cpSync(pluginSrc, pluginDst, { recursive: true, force: true })
  }
  const exeSuffix = process.platform === "win32" ? ".exe" : ""
  for (const name of [`opencode${exeSuffix}`, `baton${exeSuffix}`]) {
    const src = path.join(pkgDir, name)
    const dst = path.join(binDir, name)
    if (!existsSync(src)) continue
    try {
      copyFileSync(src, dst)
      if (process.platform !== "win32") chmodSync(dst, 0o755)
    } catch {
      if (process.platform === "win32") {
        // Fallback when overwriting currently-running baton.exe on Windows: swap right after exit
        const psCmd = `Start-Sleep -Milliseconds 600; Copy-Item -LiteralPath '${src.replace(/'/g, "''")}' -Destination '${dst.replace(/'/g, "''")}' -Force`
        spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", psCmd], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        }).unref()
      }
    }
  }
  try { rmSync(marker, { force: true }) } catch {}
  if (opts.relaunch && !process.env.BATON_NO_ATTACH) {
    const nextBin = path.join(pkgDir, `baton${exeSuffix}`)
    if (existsSync(nextBin)) {
      console.log(`baton: restarting into v${ver}...`)
      const r = spawnSync(nextBin, process.argv.slice(2), { stdio: "inherit", env: process.env })
      process.exit(r.status ?? 0)
    }
  }
  return true
}

/**
 * baton keeps all its state under its own home, so the current directory is only the
 * agents' working scope. Only "/" is refused: it is the machine root, not a project.
 */
function guardDirectory() {
  if (directory !== "/") return
  console.error(
    [
      "baton: refusing to run at / (the machine root).",
      "Pick a folder to pair — e.g. cd ~/your-project, then run `baton` again.",
    ].join("\n"),
  )
  process.exit(1)
}

const has = (cmd: string) => spawnSync("which", [cmd], { stdio: "ignore" }).status === 0
const powerShellQuote = (value: string) => `'${value.replace(/'/g, "''")}'`
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function usage() {
  console.log(
    "usage: baton [up|kill|status|login|lumora|sync|update|auth|auth rawai <key>|model|models|link|restart|version]",
  )
  process.exit(1)
}

// Dispatch last: every const helper above must be initialized before the command runs.
if (command === "version" || command === "--version" || command === "-v") await version()
else if (command === "kill" || command === "down") await kill()
else if (command === "status") await status()
else if (command === "login" || command === "lumora") await lumoraCmd()
else if (command === "sync") await syncCmd()
else if (command === "update" || command === "upgrade") await updateCmd()
else if (command === "auth") await auth()
else if (command === "model") await model()
else if (command === "models") await models()
else if (command === "link") await link()
else if (command === "restart") await restart()
else if (command === "up" || command === "start") await up()
else usage()
