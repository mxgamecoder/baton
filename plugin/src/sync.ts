import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import readline from "node:readline/promises"
import { projectSlug } from "./store.js"
import type { Pair, RelayMessage } from "./types.js"

export const DEFAULT_LUMORA_API = (process.env.LUMORA_API_URL ?? "https://api.lumorapp.app").replace(/\/+$/, "")
export const DEFAULT_BATON_SITE = (process.env.BATON_SITE_URL ?? "https://baton.lumorapp.app").replace(/\/+$/, "")

const MAX_FILE_BYTES = 512 * 1024
const MAX_TOTAL_BYTES = 12 * 1024 * 1024
const MAX_FILES = 400

const IGNORED_DIRS = new Set([".git", "node_modules", ".baton", "dist", "out", "build", ".next", ".turbo", "__pycache__"])
const BLOCKED_EXACT = new Set([".env", ".ds_store", "thumbs.db", "id_rsa", "id_ed25519", "credentials.json", "secrets.json"])
const BLOCKED_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".exe", ".dll", ".so", ".dylib", ".bin", ".zip", ".tar", ".gz"])

export interface LumoraSession {
  readonly token: string
  readonly userId: string
  readonly username: string
  readonly email?: string
  readonly deviceId: string
  readonly batonDeviceId?: string
  readonly apiUrl: string
  readonly siteUrl: string
  readonly rawAiConfigured?: boolean
  readonly rawAiPrefix?: string
  readonly savedAt: string
}

function cliSyncHeaders(session: LumoraSession): Record<string, string> {
  return {
    Authorization: `Bearer ${session.token}`,
    "x-lumora-uid": session.userId,
    "x-baton-machine": os.hostname(),
    ...(session.batonDeviceId ? { "x-baton-device": session.batonDeviceId } : {}),
  }
}

export interface ConflictRecord {
  readonly path: string
  readonly conflictPath: string
  readonly localSha256: string
  readonly cloudSha256: string
  readonly cloudDeleted: boolean
  readonly reason: string
  readonly detectedAt: string
}

export interface SyncState {
  slug: string
  siteUrl: string
  lastSyncAt: string | null
  baseHashes: Record<string, string>
  knownFolders?: string[]
  conflicts: Record<string, ConflictRecord>
}

export interface SyncedFilePayload {
  readonly path: string
  readonly sha256: string
  readonly content: string
  readonly baseSha256: string
  readonly forceOverwrite?: boolean
}

export interface SessionSummaryItem {
  readonly sessionId: string
  readonly agent: string
  readonly role: string
  readonly text: string
  readonly ts: number
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex")
}

export function isConflictArtifact(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/")
  const base = norm.split("/").pop() ?? norm
  return base.endsWith(".cloud-conflict") || /\.cloud-conflict\.[^./]+$/.test(base)
}

export function conflictCopyPath(relPath: string): string {
  const norm = relPath.replace(/\\/g, "/")
  const slash = norm.lastIndexOf("/")
  const dir = slash === -1 ? "" : norm.slice(0, slash + 1)
  const file = slash === -1 ? norm : norm.slice(slash + 1)
  const dot = file.lastIndexOf(".")
  if (dot > 0) return `${dir}${file.slice(0, dot)}.cloud-conflict${file.slice(dot)}`
  return `${dir}${file}.cloud-conflict`
}

export function shouldIgnoreRelPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "")
  if (!norm || norm.length > 260) return true
  const parts = norm.split("/")
  if (parts.some((seg) => !seg || seg === "." || seg === "..")) return true
  if (parts.slice(0, -1).some((d) => IGNORED_DIRS.has(d))) return true
  const base = (parts[parts.length - 1] ?? "").toLowerCase()
  if (IGNORED_DIRS.has(base)) return true
  if (isConflictArtifact(norm)) return true
  if (base.startsWith(".env.") || BLOCKED_EXACT.has(base)) return true
  const dot = base.lastIndexOf(".")
  if (dot !== -1 && BLOCKED_EXTS.has(base.slice(dot))) return true
  return false
}

export function workspaceSlug(directory: string, override?: string): string {
  const raw = override?.trim() ? override.trim() : projectSlug(directory)
  return raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "workspace"
}

export function collectWorkspaceFiles(directory: string): Array<{ path: string; sha256: string; content: string; size: number }> {
  const out: Array<{ path: string; sha256: string; content: string; size: number }> = []
  let totalBytes = 0

  function walk(absDir: string, relPrefix: string) {
    if (out.length >= MAX_FILES) return
    let entries
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= MAX_FILES) break
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      if (entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) walk(path.join(absDir, entry.name), rel)
        continue
      }
      if (!entry.isFile()) continue
      if (shouldIgnoreRelPath(rel)) continue
      const full = path.join(absDir, entry.name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.size > MAX_FILE_BYTES || totalBytes + st.size > MAX_TOTAL_BYTES) continue
      let buf: Buffer
      try {
        buf = readFileSync(full)
      } catch {
        continue
      }
      // Skip binary files containing NUL bytes
      let binary = false
      const limit = Math.min(buf.length, 4096)
      for (let i = 0; i < limit; i++) {
        if (buf[i] === 0) {
          binary = true
          break
        }
      }
      if (binary) continue
      const content = buf.toString("utf8")
      totalBytes += buf.length
      out.push({ path: rel, content, sha256: sha256Hex(content), size: buf.length })
    }
  }

  walk(directory, "")
  return out
}

export function collectWorkspaceDirs(directory: string): string[] {
  const dirs: string[] = []
  function walk(absDir: string, relPrefix: string) {
    let entries
    try {
      entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      if (IGNORED_DIRS.has(entry.name)) continue
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name
      dirs.push(rel)
      walk(path.join(absDir, entry.name), rel)
    }
  }
  walk(directory, "")
  return dirs
}

export function lumoraSessionFile(batonHome: string): string {
  return path.join(batonHome, "lumora.json")
}

export async function readLumoraSession(batonHome: string): Promise<LumoraSession | null> {
  try {
    const raw = await readFile(lumoraSessionFile(batonHome), "utf8")
    const data = JSON.parse(raw) as Partial<LumoraSession>
    if (!data?.token || !data?.userId) return null
    return {
      token: String(data.token),
      userId: String(data.userId),
      username: String(data.username || "user"),
      email: data.email ? String(data.email) : undefined,
      deviceId: String(data.deviceId || `baton-cli-${os.hostname()}`),
      batonDeviceId: data.batonDeviceId ? String(data.batonDeviceId) : undefined,
      apiUrl: (data.apiUrl || DEFAULT_LUMORA_API).replace(/\/+$/, ""),
      siteUrl: (data.siteUrl || DEFAULT_BATON_SITE).replace(/\/+$/, ""),
      rawAiConfigured: Boolean(data.rawAiConfigured),
      rawAiPrefix: data.rawAiPrefix ? String(data.rawAiPrefix) : undefined,
      savedAt: String(data.savedAt || new Date().toISOString()),
    }
  } catch {
    return null
  }
}

export async function writeLumoraSession(batonHome: string, session: LumoraSession) {
  await mkdir(batonHome, { recursive: true })
  await writeFile(lumoraSessionFile(batonHome), `${JSON.stringify(session, null, 2)}\n`, { mode: 0o600 })
  await rm(path.join(batonHome, "lumora-skip"), { force: true }).catch(() => undefined)
}

export function browserOpenSpecs(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Array<{ cmd: string; args: string[]; windowsVerbatimArguments?: boolean; windowsHide?: boolean; sync?: boolean }> {
  if (platform === "win32") {
    return [
      {
        cmd: "cmd.exe",
        args: ["/c", "start", "", `"${url.replace(/"/g, "")}"`],
        windowsVerbatimArguments: true,
        windowsHide: true,
        sync: true,
      },
      {
        cmd: "rundll32.exe",
        args: ["url.dll,FileProtocolHandler", url],
        windowsHide: true,
        sync: true,
      },
      {
        cmd: "powershell.exe",
        args: ["-NoProfile", "-Command", `Start-Process '${url.replace(/'/g, "''")}'`],
        windowsHide: false,
        sync: true,
      },
    ]
  }
  if (platform === "darwin") {
    return [{ cmd: "open", args: [url], sync: true }]
  }
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) {
    return [
      { cmd: "wslview", args: [url], sync: true },
      { cmd: "cmd.exe", args: ["/c", "start", "", `"${url.replace(/"/g, "")}"`], windowsVerbatimArguments: true, sync: true },
    ]
  }
  const cmd = env.PREFIX?.includes("com.termux") ? "termux-open-url" : "xdg-open"
  return [{ cmd, args: [url], sync: false }]
}

export function openBrowserUrl(url: string): boolean {
  try {
    const specs = browserOpenSpecs(url)
    for (const spec of specs) {
      if (spec.sync) {
        const res = spawnSync(spec.cmd, spec.args, {
          stdio: "ignore",
          windowsHide: spec.windowsHide ?? false,
          windowsVerbatimArguments: spec.windowsVerbatimArguments ?? false,
          timeout: 4000,
        })
        if (!res.error && res.status === 0) return true
      } else {
        const child = spawn(spec.cmd, spec.args, { detached: true, stdio: "ignore" })
        child.unref()
        return true
      }
    }
    return false
  } catch {
    return false
  }
}

export async function clearLumoraSession(batonHome: string) {
  await rm(lumoraSessionFile(batonHome), { force: true }).catch(() => undefined)
}

export function syncStateFile(batonHome: string, directory: string): string {
  return path.join(batonHome, "projects", projectSlug(directory), "sync.json")
}

export async function readSyncState(batonHome: string, directory: string, slug: string): Promise<SyncState> {
  const file = syncStateFile(batonHome, directory)
  try {
    const raw = await readFile(file, "utf8")
    const parsed = JSON.parse(raw) as Partial<SyncState>
    return {
      slug: parsed.slug || slug,
      siteUrl: parsed.siteUrl || DEFAULT_BATON_SITE,
      lastSyncAt: parsed.lastSyncAt ?? null,
      baseHashes: parsed.baseHashes && typeof parsed.baseHashes === "object" ? parsed.baseHashes : {},
      knownFolders: Array.isArray(parsed.knownFolders) ? parsed.knownFolders.map(String) : [],
      conflicts: parsed.conflicts && typeof parsed.conflicts === "object" ? parsed.conflicts : {},
    }
  } catch {
    return { slug, siteUrl: DEFAULT_BATON_SITE, lastSyncAt: null, baseHashes: {}, knownFolders: [], conflicts: {} }
  }
}

export async function writeSyncState(batonHome: string, directory: string, state: SyncState) {
  const file = syncStateFile(batonHome, directory)
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(state, null, 2)}\n`)
}

export async function readOpenCodeSessions(dataDir: string, pair?: Pair): Promise<SessionSummaryItem[]> {
  const dbPath = path.join(dataDir, "opencode.db")
  if (!existsSync(dbPath) || !pair) return []
  try {
    // Load bun:sqlite dynamically when executing inside the compiled Bun binary
    const modName = "bun:sqlite"
    const mod = (await import(modName)) as { Database: new (path: string, opts?: { readonly?: boolean }) => any }
    const db = new mod.Database(dbPath, { readonly: true })
    try {
      const items: SessionSummaryItem[] = []
      for (const [sid, agent] of [
        [pair.left, "Alex"],
        [pair.right, "Nova"],
      ] as const) {
        if (!sid) continue
        const rows = db
          .query(
            "SELECT type, time_created, data FROM session_message WHERE session_id = ? AND type IN ('user','assistant') ORDER BY seq DESC LIMIT 12",
          )
          .all(sid) as Array<{ type: string; time_created: number; data: string }>
        for (const r of rows.reverse()) {
          try {
            const d = JSON.parse(r.data) as Record<string, unknown>
            let text = ""
            if (r.type === "user") text = String(d.text ?? "")
            else if (typeof d.content === "string") text = d.content
            else if (Array.isArray(d.content)) {
              text = d.content
                .map((b: any) => (typeof b === "string" ? b : b?.text || b?.content || ""))
                .filter(Boolean)
                .join("\n")
            }
            if (!text.trim() && d.error) text = `[error] ${JSON.stringify(d.error)}`
            if (!text.trim()) continue
            items.push({
              sessionId: sid,
              agent,
              role: r.type,
              text: text.trim().slice(0, 1200),
              ts: Number(r.time_created || Date.now()),
            })
          } catch {}
        }
      }
      return items.slice(-24)
    } finally {
      db.close()
    }
  } catch {
    return []
  }
}

async function httpJson(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: unknown; timeoutMs?: number } = {},
  fetchImpl: typeof fetch = fetch,
) {
  const res = await fetchImpl(url, {
    method: options.method || "GET",
    headers: {
      ...(options.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(options.headers || {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(options.timeoutMs ?? 20000),
  })
  const data = (await res.json().catch(() => ({}))) as Record<string, any>
  return { ok: res.ok, status: res.status, data }
}

export async function provisionRawAiInBatonHome(opts: {
  token: string
  apiUrl: string
  dataDir: string
  configFile: string
  rawAiProvider: Record<string, unknown>
  presetSecret?: string
  fetchImpl?: typeof fetch
}): Promise<{ ok: boolean; prefix?: string; alreadyConfigured?: boolean; message?: string }> {
  const authFile = path.join(opts.dataDir, "auth.json")
  await mkdir(opts.dataDir, { recursive: true })
  const existingAuth = JSON.parse(await readFile(authFile, "utf8").catch(() => "{}")) as Record<string, any>
  const currentKey = existingAuth?.rawai?.key
  if (typeof currentKey === "string" && currentKey.startsWith("lmr_")) {
    await ensureRawAiProviderInConfig(opts.configFile, opts.rawAiProvider)
    return { ok: true, alreadyConfigured: true, prefix: currentKey.slice(0, 10) + "..." }
  }

  if (typeof opts.presetSecret === "string" && opts.presetSecret.startsWith("lmr_")) {
    existingAuth.rawai = { type: "api", key: opts.presetSecret }
    await writeFile(authFile, `${JSON.stringify(existingAuth, null, 2)}\n`, { mode: 0o600 })
    await ensureRawAiProviderInConfig(opts.configFile, opts.rawAiProvider)
    return { ok: true, prefix: opts.presetSecret.slice(0, 10) + "..." }
  }

  const label = `baton-${os.hostname().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "cli"}`
  const r = await httpJson(
    `${opts.apiUrl}/api/rawai/keys`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${opts.token}` },
      body: { name: label },
      timeoutMs: 30000,
    },
    opts.fetchImpl,
  )
  if (!r.ok || !r.data?.secret) {
    return {
      ok: false,
      message: String(r.data?.message || r.data?.error || `Raw AI returned ${r.status}`),
    }
  }

  const secret = String(r.data.secret)
  existingAuth.rawai = { type: "api", key: secret }
  await writeFile(authFile, `${JSON.stringify(existingAuth, null, 2)}\n`, { mode: 0o600 })
  await ensureRawAiProviderInConfig(opts.configFile, opts.rawAiProvider)
  return { ok: true, prefix: secret.slice(0, 10) + "..." }
}

async function ensureRawAiProviderInConfig(configFile: string, rawAiProvider: Record<string, unknown>) {
  await mkdir(path.dirname(configFile), { recursive: true })
  const raw = await readFile(configFile, "utf8").catch(() => "{}")
  let config: Record<string, any>
  try {
    config = JSON.parse(raw) as Record<string, any>
  } catch {
    return
  }
  config.enabled_providers = ["rawai"]
  config.providers = { rawai: rawAiProvider }
  if (typeof config.model !== "string" || !config.model.startsWith("rawai/")) {
    config.model = "rawai/rawai"
  }
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`)
}

async function writeSafeFile(directory: string, relPath: string, content: string) {
  const safe = relPath.replace(/\\/g, "/").replace(/^\/+/, "")
  const abs = path.resolve(directory, safe)
  const rootResolved = path.resolve(directory)
  if (abs !== rootResolved && !abs.startsWith(rootResolved + path.sep)) {
    throw new Error(`Refusing to write outside project root: ${relPath}`)
  }
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, content, "utf8")
}

async function applyConflictEntry(
  directory: string,
  state: SyncState,
  c: {
    path: string
    conflictPath?: string
    localSha256?: string
    cloudSha256?: string
    cloudDeleted?: boolean
    cloudContent?: string
    reason?: string
  },
) {
  const conflictRel = c.conflictPath || conflictCopyPath(c.path)
  if (c.cloudDeleted) {
    await writeSafeFile(
      directory,
      conflictRel,
      `// Baton sync conflict: "${c.path}" was deleted on baton.lumorapp.app while modified locally.\n// Run: baton sync resolve "${c.path}" keep-pc | use-cloud\n`,
    )
  } else {
    await writeSafeFile(directory, conflictRel, String(c.cloudContent ?? ""))
  }
  state.conflicts[c.path] = {
    path: c.path,
    conflictPath: conflictRel,
    localSha256: String(c.localSha256 || ""),
    cloudSha256: String(c.cloudSha256 || ""),
    cloudDeleted: Boolean(c.cloudDeleted),
    reason: String(c.reason || "both-modified"),
    detectedAt: new Date().toISOString(),
  }
}

export async function runLumoraBrowserLogin(opts: {
  batonHome: string
  dataDir: string
  configFile: string
  rawAiProvider: Record<string, unknown>
  ensureHome: () => Promise<void>
  apiUrl?: string
  siteUrl?: string
  openBrowser?: (url: string) => boolean
  fetchImpl?: typeof fetch
  pollIntervalMs?: number
  timeoutMs?: number
}): Promise<LumoraSession> {
  await opts.ensureHome()
  const apiUrl = (opts.apiUrl || DEFAULT_LUMORA_API).replace(/\/+$/, "")
  const siteUrl = (opts.siteUrl || DEFAULT_BATON_SITE).replace(/\/+$/, "")
  const existing = await readLumoraSession(opts.batonHome)
  const deviceId = existing?.deviceId || `baton-cli-${os.hostname().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "pc"}`
  const deviceName = os.hostname() || process.platform

  const startRes = await httpJson(
    `${siteUrl}/api/cli-auth/start`,
    { method: "POST", body: { deviceName }, timeoutMs: 15000 },
    opts.fetchImpl,
  )
  if (!startRes.ok || !startRes.data?.id || !startRes.data?.pollSecret) {
    throw new Error(String(startRes.data?.message || `Could not start browser login (${startRes.status})`))
  }

  const verifyUrl = String(
    startRes.data.verifyUrl ||
      `${siteUrl}/?cli=${encodeURIComponent(String(startRes.data.id))}&code=${encodeURIComponent(String(startRes.data.code))}`,
  )
  const code = String(startRes.data.code || "")
  const opened = (opts.openBrowser ?? openBrowserUrl)(verifyUrl)

  console.log("")
  console.log(`baton: ${opened ? "opening your browser to connect Lumora..." : "open this URL in your browser to connect Lumora:"}`)
  console.log(`  URL:  ${verifyUrl}`)
  if (code) console.log(`  Code: ${code}`)
  console.log('Sign in (if needed) and click "Authorize Baton CLI". Waiting for approval...')

  const deadline = Date.now() + (opts.timeoutMs ?? 5 * 60 * 1000)
  const interval = opts.pollIntervalMs ?? 1500
  let approved: { token: string; userId: string; username: string; email?: string; batonDeviceId?: string; rawAiSecret?: string } | null = null

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval))
    const pollRes = await httpJson(
      `${siteUrl}/api/cli-auth/poll`,
      {
        method: "POST",
        body: { id: startRes.data.id, pollSecret: startRes.data.pollSecret },
        timeoutMs: 15000,
      },
      opts.fetchImpl,
    ).catch(() => ({ ok: false, status: 0, data: {} as Record<string, any> }))

    if (pollRes.status === 410 || pollRes.data?.status === "expired") {
      throw new Error("Login session expired. Run `baton login` again.")
    }
    if (pollRes.ok && pollRes.data?.status === "approved" && pollRes.data?.token) {
      approved = {
        token: String(pollRes.data.token),
        userId: String(pollRes.data.userId || ""),
        username: String(pollRes.data.username || "user"),
        email: pollRes.data.email ? String(pollRes.data.email) : undefined,
        batonDeviceId: pollRes.data.batonDeviceId ? String(pollRes.data.batonDeviceId) : undefined,
        rawAiSecret: typeof pollRes.data.rawAiSecret === "string" ? pollRes.data.rawAiSecret : undefined,
      }
      break
    }
  }

  if (!approved) throw new Error("Timed out waiting for browser authorization.")

  const rawAi = await provisionRawAiInBatonHome({
    token: approved.token,
    apiUrl,
    dataDir: opts.dataDir,
    configFile: opts.configFile,
    rawAiProvider: opts.rawAiProvider,
    presetSecret: approved.rawAiSecret,
    fetchImpl: opts.fetchImpl,
  })

  const session: LumoraSession = {
    token: approved.token,
    userId: approved.userId,
    username: approved.username,
    email: approved.email,
    deviceId,
    ...(approved.batonDeviceId ? { batonDeviceId: approved.batonDeviceId } : {}),
    apiUrl,
    siteUrl,
    rawAiConfigured: rawAi.ok,
    rawAiPrefix: rawAi.prefix,
    savedAt: new Date().toISOString(),
  }
  await writeLumoraSession(opts.batonHome, session)

  console.log(`baton: connected Lumora account @${session.username}`)
  if (rawAi.ok) {
    console.log(`baton: Raw AI auto-configured (${rawAi.prefix})`)
  } else {
    console.log(`baton: note — could not auto-create Raw AI key (${rawAi.message})`)
    console.log("baton: attach one with: baton auth rawai lmr_YOUR_KEY")
  }
  console.log(`baton: cloud sync ready with ${siteUrl}`)
  return session
}

export async function ensureConnectedOrPrompt(opts: {
  batonHome: string
  dataDir: string
  configFile: string
  rawAiProvider: Record<string, unknown>
  ensureHome: () => Promise<void>
}): Promise<boolean> {
  if (process.env.BATON_NO_ATTACH || process.env.BATON_SKIP_LUMORA || process.argv.includes("--offline")) return false
  const existing = await readLumoraSession(opts.batonHome)
  if (existing) return true
  const skipFile = path.join(opts.batonHome, "lumora-skip")
  if (existsSync(skipFile)) return false
  if (!process.stdin.isTTY) return false

  console.log("baton: no Lumora account connected yet — opening browser to link Lumora (Raw AI + cloud sync)...")
  console.log("       (press Ctrl+C to cancel, or run with BATON_SKIP_LUMORA=1 for offline mode)")
  try {
    await runLumoraBrowserLogin(opts)
    return true
  } catch (err: any) {
    console.warn(`baton: browser login skipped (${err?.message || err}) — run \`baton login\` anytime.`)
    return false
  }
}

export async function runLumoraLogin(opts: {
  batonHome: string
  dataDir: string
  configFile: string
  rawAiProvider: Record<string, unknown>
  ensureHome: () => Promise<void>
  apiUrl?: string
  siteUrl?: string
  manual?: boolean
}) {
  if (!opts.manual) {
    await runLumoraBrowserLogin(opts)
    return
  }
  await opts.ensureHome()
  const apiUrl = (opts.apiUrl || DEFAULT_LUMORA_API).replace(/\/+$/, "")
  const siteUrl = (opts.siteUrl || DEFAULT_BATON_SITE).replace(/\/+$/, "")
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  try {
    console.log(`Sign in to Lumora (${apiUrl})`)
    const identifier = (await rl.question("Username, email, or phone: ")).trim()
    const password = await rl.question("Password: ")
    if (!identifier || !password) {
      console.error("baton: username and password are required")
      process.exit(1)
    }
    const existing = await readLumoraSession(opts.batonHome)
    const deviceId = existing?.deviceId || `baton-cli-${os.hostname().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "pc"}`

    let loginRes = await httpJson(`${apiUrl}/api/auth/meka/login`, {
      method: "POST",
      body: { identifier, password, deviceId },
    })

    if (loginRes.status === 429 && loginRes.data?.code === "DEVICE_LIMIT_REACHED") {
      console.log("baton: Lumora device limit reached. Active sessions:")
      const sessions = Array.isArray(loginRes.data.sessions) ? loginRes.data.sessions : []
      sessions.forEach((s: any, idx: number) => {
        console.log(`  [${idx + 1}] ${(s.user_agent || s.userAgent || "Device").slice(0, 48)} (${s.ip_address || s.ipAddress || ""})`)
      })
      const sendRes = await httpJson(`${apiUrl}/api/auth/meka/session-limit/send-code`, {
        method: "POST",
        body: { userId: loginRes.data.userId, email: loginRes.data.email },
      })
      if (!sendRes.ok) throw new Error(sendRes.data?.message || "Could not send verification code")
      console.log("Verification code sent to your Lumora email.")
      const choice = (await rl.question("Session number to remove (e.g. 1): ")).trim()
      const idx = Math.max(0, Number(choice) - 1)
      const pick = sessions[idx] || sessions[0]
      const code = (await rl.question("6-digit email code: ")).trim()
      const clearRes = await httpJson(`${apiUrl}/api/auth/meka/session-limit/verify`, {
        method: "POST",
        body: {
          userId: loginRes.data.userId,
          email: loginRes.data.email,
          code,
          sessionIds: [pick?.id || pick?.device_id].filter(Boolean),
          currentDeviceId: deviceId,
        },
      })
      if (!clearRes.ok) throw new Error(clearRes.data?.message || "Could not clear device session")
      loginRes = await httpJson(`${apiUrl}/api/auth/meka/login`, {
        method: "POST",
        body: { identifier, password, deviceId },
      })
    }

    if (loginRes.ok && loginRes.data?.requires2FA) {
      const pin = (await rl.question("2FA PIN (or leave empty to use recovery email): ")).trim()
      const body: Record<string, unknown> = { userId: loginRes.data.userId, deviceId }
      if (pin) body.pin = pin
      else body.email = (await rl.question("Recovery email: ")).trim()
      loginRes = await httpJson(`${apiUrl}/api/auth/meka/verify-2fa-login`, {
        method: "POST",
        body,
      })
    }

    if (!loginRes.ok || !loginRes.data?.token || !loginRes.data?.user) {
      throw new Error(loginRes.data?.message || `Login failed (${loginRes.status})`)
    }

    const user = loginRes.data.user
    const uid = String(user.internalId || user.id_two || user.id || "")
    const token = String(loginRes.data.token)
    const rawAi = await provisionRawAiInBatonHome({
      token,
      apiUrl,
      dataDir: opts.dataDir,
      configFile: opts.configFile,
      rawAiProvider: opts.rawAiProvider,
    })

    const session: LumoraSession = {
      token,
      userId: uid,
      username: String(user.username || identifier),
      email: user.email ? String(user.email) : undefined,
      deviceId,
      apiUrl,
      siteUrl,
      rawAiConfigured: rawAi.ok,
      rawAiPrefix: rawAi.prefix,
      savedAt: new Date().toISOString(),
    }
    await writeLumoraSession(opts.batonHome, session)

    console.log(`baton: connected Lumora account @${session.username}`)
    if (rawAi.ok) {
      console.log(`baton: Raw AI auto-configured (${rawAi.prefix}) and set in ${opts.configFile}`)
    } else {
      console.log(`baton: note — could not auto-create Raw AI key (${rawAi.message})`)
      console.log("baton: you can attach an existing key with: baton auth rawai lmr_YOUR_KEY")
    }
    console.log(`baton: cloud sync ready with ${siteUrl} — run 'baton sync' in any project`)
  } finally {
    rl.close()
  }
}

export async function syncPushProject(opts: {
  batonHome: string
  dataDir: string
  directory: string
  pair?: Pair
  relayLog?: RelayMessage[]
  slugOverride?: string
  timeoutMs?: number
  quiet?: boolean
  fetchImpl?: typeof fetch
}): Promise<{ ok: boolean; applied: number; pulled: number; conflicts: ConflictRecord[]; slug: string; message?: string }> {
  const session = await readLumoraSession(opts.batonHome)
  if (!session) {
    return { ok: false, applied: 0, pulled: 0, conflicts: [], slug: "", message: "Not logged in to Lumora. Run `baton login` first." }
  }
  const slug = workspaceSlug(opts.directory, opts.slugOverride)
  const state = await readSyncState(opts.batonHome, opts.directory, slug)
  const localFiles = collectWorkspaceFiles(opts.directory)
  const localDirs = collectWorkspaceDirs(opts.directory)
  const localDirSet = new Set(localDirs)
  const prevDirs = Array.isArray(state.knownFolders) ? state.knownFolders : []
  const deletedDirs = prevDirs.filter((d) => !localDirSet.has(d))
  const localMap = new Map(localFiles.map((f) => [f.path, f]))

  const payloadFiles: Array<Record<string, unknown>> = localFiles.map((f) => ({
    path: f.path,
    sha256: f.sha256,
    content: f.content,
    baseSha256: state.baseHashes[f.path] || "",
  }))

  // Include locally deleted files that used to be synced
  for (const prevPath of Object.keys(state.baseHashes)) {
    if (!localMap.has(prevPath) && !shouldIgnoreRelPath(prevPath)) {
      payloadFiles.push({
        path: prevPath,
        deleted: true,
        baseSha256: state.baseHashes[prevPath],
      })
    }
  }

  const sessions = await readOpenCodeSessions(opts.dataDir, opts.pair)
  const res = await httpJson(
    `${session.siteUrl}/api/sync/workspaces/${encodeURIComponent(slug)}/push`,
    {
      method: "POST",
      headers: cliSyncHeaders(session),
      body: {
        name: path.basename(opts.directory) || slug,
        source: "sync",
        localPath: opts.directory,
        machineName: os.hostname(),
        pair: opts.pair ?? null,
        relayLog: opts.relayLog ?? [],
        sessions,
        knownPaths: localFiles.map((f) => f.path),
        folders: localDirs,
        deletedFolders: deletedDirs,
        files: payloadFiles,
      },
      timeoutMs: opts.timeoutMs ?? 25000,
    },
    opts.fetchImpl,
  )

  if (!res.ok) {
    return {
      ok: false,
      applied: 0,
      pulled: 0,
      conflicts: [],
      slug,
      message: String(res.data?.message || `Sync failed (${res.status})`),
    }
  }

  const results = Array.isArray(res.data?.results) ? res.data.results : []
  for (const r of results) {
    if (r.status === "applied" || r.status === "unchanged") {
      if (r.sha256) state.baseHashes[r.path] = String(r.sha256)
      delete state.conflicts[r.path]
    } else if (r.status === "deleted") {
      delete state.baseHashes[r.path]
      delete state.conflicts[r.path]
    }
  }

  let pulled = 0
  const pullFiles = Array.isArray(res.data?.pullFiles) ? res.data.pullFiles : []
  for (const pf of pullFiles) {
    const local = localMap.get(pf.path)
    const base = state.baseHashes[pf.path] || ""
    if (!local || (base && local.sha256 === base)) {
      await writeSafeFile(opts.directory, pf.path, String(pf.content ?? ""))
      state.baseHashes[pf.path] = String(pf.sha256 || sha256Hex(String(pf.content ?? "")))
      delete state.conflicts[pf.path]
      pulled++
    } else if (local.sha256 !== pf.sha256) {
      await applyConflictEntry(opts.directory, state, {
        path: pf.path,
        conflictPath: conflictCopyPath(pf.path),
        localSha256: local.sha256,
        cloudSha256: pf.sha256,
        cloudContent: pf.content,
        reason: "both-modified",
      })
    }
  }

  const newConflicts: ConflictRecord[] = []
  const serverConflicts = Array.isArray(res.data?.conflicts) ? res.data.conflicts : []
  for (const c of serverConflicts) {
    await applyConflictEntry(opts.directory, state, c)
    const rec = state.conflicts[c.path]
    if (rec) newConflicts.push(rec)
  }

  for (const df of Array.isArray(res.data?.deletedFolders) ? res.data.deletedFolders : []) {
    const cleanDf = String(df || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    if (!cleanDf || shouldIgnoreRelPath(`${cleanDf}/_probe`)) continue
    const absDf = path.resolve(opts.directory, cleanDf)
    try {
      const entries = readdirSync(absDf)
      if (entries.length === 0) await rm(absDf, { recursive: true, force: true })
    } catch {}
  }
  for (const cf of Array.isArray(res.data?.folders) ? res.data.folders : []) {
    const cleanCf = String(cf || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    if (!cleanCf || shouldIgnoreRelPath(`${cleanCf}/_probe`)) continue
    await mkdir(path.resolve(opts.directory, cleanCf), { recursive: true }).catch(() => undefined)
  }

  state.slug = slug
  state.siteUrl = session.siteUrl
  state.knownFolders = collectWorkspaceDirs(opts.directory)
  state.lastSyncAt = new Date().toISOString()
  await writeSyncState(opts.batonHome, opts.directory, state)

  if (!opts.quiet) {
    console.log(
      `baton sync: ${slug} — pushed ${Number(res.data?.applied || 0)}, pulled ${pulled}, conflicts ${newConflicts.length}`,
    )
    for (const c of newConflicts) {
      console.log(`  CONFLICT ${c.path}: PC kept safe; cloud saved to ${c.conflictPath}`)
      console.log(`    resolve: baton sync resolve "${c.path}" keep-pc | use-cloud | merge`)
    }
  }

  return {
    ok: true,
    applied: Number(res.data?.applied || 0),
    pulled,
    conflicts: newConflicts,
    slug,
  }
}

export async function syncPullProject(opts: {
  batonHome: string
  directory: string
  slugOverride?: string
  silentMissing?: boolean
  timeoutMs?: number
  quiet?: boolean
  fetchImpl?: typeof fetch
}): Promise<{ ok: boolean; pulled: number; deleted: number; conflicts: ConflictRecord[]; slug: string; message?: string }> {
  const session = await readLumoraSession(opts.batonHome)
  if (!session) {
    return { ok: false, pulled: 0, deleted: 0, conflicts: [], slug: "", message: "Not logged in to Lumora. Run `baton login` first." }
  }
  const slug = workspaceSlug(opts.directory, opts.slugOverride)
  const state = await readSyncState(opts.batonHome, opts.directory, slug)
  const localFiles = collectWorkspaceFiles(opts.directory)
  const knownHashes: Record<string, string> = {}
  for (const f of localFiles) knownHashes[f.path] = f.sha256

  const res = await httpJson(
    `${session.siteUrl}/api/sync/workspaces/${encodeURIComponent(slug)}/pull`,
    {
      method: "POST",
      headers: cliSyncHeaders(session),
      body: { knownHashes, baseHashes: state.baseHashes },
      timeoutMs: opts.timeoutMs ?? 20000,
    },
    opts.fetchImpl,
  )

  if (res.status === 404 && opts.silentMissing) {
    return { ok: true, pulled: 0, deleted: 0, conflicts: [], slug }
  }
  if (!res.ok) {
    return {
      ok: false,
      pulled: 0,
      deleted: 0,
      conflicts: [],
      slug,
      message: String(res.data?.message || `Pull failed (${res.status})`),
    }
  }

  let pulled = 0
  let deleted = 0
  for (const f of Array.isArray(res.data?.files) ? res.data.files : []) {
    const localSha = knownHashes[f.path] || ""
    const baseSha = state.baseHashes[f.path] || ""
    if (!localSha || (baseSha && localSha === baseSha)) {
      await writeSafeFile(opts.directory, f.path, String(f.content ?? ""))
      state.baseHashes[f.path] = String(f.sha256 || sha256Hex(String(f.content ?? "")))
      delete state.conflicts[f.path]
      pulled++
    } else if (localSha !== f.sha256) {
      await applyConflictEntry(opts.directory, state, {
        path: f.path,
        conflictPath: conflictCopyPath(f.path),
        localSha256: localSha,
        cloudSha256: f.sha256,
        cloudContent: f.content,
        reason: "both-modified",
      })
    }
  }

  for (const d of Array.isArray(res.data?.deleted) ? res.data.deleted : []) {
    const localSha = knownHashes[d.path] || ""
    const baseSha = state.baseHashes[d.path] || ""
    if (localSha && (!baseSha || localSha === baseSha)) {
      await rm(path.resolve(opts.directory, d.path), { force: true }).catch(() => undefined)
      delete state.baseHashes[d.path]
      delete state.conflicts[d.path]
      deleted++
    }
  }

  const newConflicts: ConflictRecord[] = []
  for (const c of Array.isArray(res.data?.conflicts) ? res.data.conflicts : []) {
    await applyConflictEntry(opts.directory, state, c)
    const rec = state.conflicts[c.path]
    if (rec) newConflicts.push(rec)
  }

  for (const cf of Array.isArray(res.data?.folders) ? res.data.folders : []) {
    const cleanCf = String(cf || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    if (!cleanCf || shouldIgnoreRelPath(`${cleanCf}/_probe`)) continue
    await mkdir(path.resolve(opts.directory, cleanCf), { recursive: true }).catch(() => undefined)
  }
  for (const df of Array.isArray(res.data?.deletedFolders) ? res.data.deletedFolders : []) {
    const cleanDf = String(df || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "")
    if (!cleanDf || shouldIgnoreRelPath(`${cleanDf}/_probe`)) continue
    const absDf = path.resolve(opts.directory, cleanDf)
    try {
      const entries = readdirSync(absDf)
      if (entries.length === 0) await rm(absDf, { recursive: true, force: true })
    } catch {}
  }

  state.slug = slug
  state.siteUrl = session.siteUrl
  state.knownFolders = collectWorkspaceDirs(opts.directory)
  state.lastSyncAt = new Date().toISOString()
  await writeSyncState(opts.batonHome, opts.directory, state)

  if (!opts.quiet && (pulled || deleted || newConflicts.length || !opts.silentMissing)) {
    console.log(`baton pull: ${slug} — updated ${pulled}, removed ${deleted}, conflicts ${newConflicts.length}`)
    for (const c of newConflicts) {
      console.log(`  CONFLICT ${c.path}: PC kept safe; cloud saved to ${c.conflictPath}`)
    }
  }

  return { ok: true, pulled, deleted, conflicts: newConflicts, slug }
}

export async function resolveSyncConflict(opts: {
  batonHome: string
  directory: string
  filePath: string
  choice: "keep-pc" | "use-cloud" | "merge"
  slugOverride?: string
  fetchImpl?: typeof fetch
}) {
  const rel = opts.filePath.replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/^\/+/, "")
  const slug = workspaceSlug(opts.directory, opts.slugOverride)
  const state = await readSyncState(opts.batonHome, opts.directory, slug)
  const conflict = state.conflicts[rel]
  const conflictRel = conflict?.conflictPath || conflictCopyPath(rel)
  const absFile = path.resolve(opts.directory, rel)
  const absConflict = path.resolve(opts.directory, conflictRel)
  const session = await readLumoraSession(opts.batonHome)

  if (opts.choice === "keep-pc") {
    const exists = existsSync(absFile)
    const content = exists ? await readFile(absFile, "utf8") : ""
    const sha = exists ? sha256Hex(content) : ""
    if (session) {
      const r = await httpJson(
        `${session.siteUrl}/api/sync/workspaces/${encodeURIComponent(slug)}/push`,
        {
          method: "POST",
          headers: cliSyncHeaders(session),
          body: {
            files: [{ path: rel, content, sha256: sha, deleted: !exists, forceOverwrite: true }],
          },
        },
        opts.fetchImpl,
      )
      if (!r.ok) throw new Error(String(r.data?.message || `Failed to push keep-pc (${r.status})`))
    }
    if (exists) state.baseHashes[rel] = sha
    else delete state.baseHashes[rel]
    await rm(absConflict, { force: true }).catch(() => undefined)
    delete state.conflicts[rel]
    await writeSyncState(opts.batonHome, opts.directory, state)
    return { resolved: "keep-pc", path: rel }
  }

  if (opts.choice === "use-cloud") {
    if (conflict?.cloudDeleted) {
      await rm(absFile, { force: true }).catch(() => undefined)
      delete state.baseHashes[rel]
    } else {
      if (!existsSync(absConflict)) throw new Error(`Missing cloud conflict file: ${conflictRel}`)
      const cloudContent = await readFile(absConflict, "utf8")
      await writeSafeFile(opts.directory, rel, cloudContent)
      state.baseHashes[rel] = conflict?.cloudSha256 || sha256Hex(cloudContent)
    }
    if (session) {
      await httpJson(
        `${session.siteUrl}/api/sync/workspaces/${encodeURIComponent(slug)}/resolve`,
        {
          method: "POST",
          headers: cliSyncHeaders(session),
          body: { path: rel, choice: "use-cloud" },
        },
        opts.fetchImpl,
      ).catch(() => undefined)
    }
    await rm(absConflict, { force: true }).catch(() => undefined)
    delete state.conflicts[rel]
    await writeSyncState(opts.batonHome, opts.directory, state)
    return { resolved: "use-cloud", path: rel }
  }

  if (opts.choice === "merge") {
    const pcText = existsSync(absFile) ? await readFile(absFile, "utf8") : ""
    const cloudText = existsSync(absConflict) ? await readFile(absConflict, "utf8") : ""
    if (pcText !== cloudText && cloudText) {
      const merged = [
        "<<<<<<< PC (local)",
        pcText.replace(/\n$/, ""),
        "=======",
        cloudText.replace(/\n$/, ""),
        ">>>>>>> Cloud (baton.lumorapp.app)",
        "",
      ].join("\n")
      await writeSafeFile(opts.directory, rel, merged)
    }
    await rm(absConflict, { force: true }).catch(() => undefined)
    delete state.conflicts[rel]
    await writeSyncState(opts.batonHome, opts.directory, state)
    return { resolved: "merge", path: rel }
  }

  throw new Error(`Unknown resolve choice "${opts.choice}" — use keep-pc, use-cloud, or merge`)
}
