import { describe, expect, it } from "bun:test"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import {
  browserOpenSpecs,
  collectWorkspaceDirs,
  collectWorkspaceFiles,
  conflictCopyPath,
  provisionRawAiInBatonHome,
  resolveSyncConflict,
  runLumoraBrowserLogin,
  sha256Hex,
  shouldIgnoreRelPath,
  syncPullProject,
  syncPushProject,
  writeLumoraSession,
} from "../src/sync.js"

describe("baton sync & Raw AI provisioning", () => {
  it("sanitizes secret/ignored paths and formats cloud-conflict copies", () => {
    expect(shouldIgnoreRelPath(".env")).toBe(true)
    expect(shouldIgnoreRelPath(".env.production")).toBe(true)
    expect(shouldIgnoreRelPath(".git/HEAD")).toBe(true)
    expect(shouldIgnoreRelPath("node_modules/pkg/index.js")).toBe(true)
    expect(shouldIgnoreRelPath("src/app.cloud-conflict.ts")).toBe(true)
    expect(shouldIgnoreRelPath("src/app.ts")).toBe(false)

    expect(conflictCopyPath("src/index.ts")).toBe("src/index.cloud-conflict.ts")
    expect(conflictCopyPath("README")).toBe("README.cloud-conflict")
  })

  it("collects source files cleanly without secrets or binary files", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "baton-collect-"))
    try {
      await mkdir(path.join(dir, "src"), { recursive: true })
      await mkdir(path.join(dir, ".git"), { recursive: true })
      await writeFile(path.join(dir, "src", "main.ts"), "export const ok = true\n")
      await writeFile(path.join(dir, ".env"), "SECRET=123\n")
      await writeFile(path.join(dir, ".git", "config"), "[core]\n")
      await writeFile(path.join(dir, "bin.dat"), Buffer.from([0x00, 0x01, 0x02]))
      await writeFile(path.join(dir, "src", "main.cloud-conflict.ts"), "old conflict\n")

      const files = collectWorkspaceFiles(dir)
      expect(files.map((f) => f.path)).toEqual(["src/main.ts"])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it("auto-provisions Raw AI key into auth.json and opencode.json without overwriting existing model", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "baton-rawai-"))
    try {
      const dataDir = path.join(home, "xdg", "data", "opencode")
      const configFile = path.join(home, "xdg", "config", "opencode", "opencode.json")
      const provider = {
        name: "Lumora Raw AI",
        env: ["RAWAI_API_KEY"],
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL: "https://rawai.lumorapp.app/v1" },
        models: { rawai: { name: "Raw AI" } },
      }

      const first = await provisionRawAiInBatonHome({
        token: "jwt_1",
        apiUrl: "https://api.example.test",
        dataDir,
        configFile,
        rawAiProvider: provider,
        fetchImpl: async () =>
          new Response(JSON.stringify({ ok: true, secret: "lmr_test_secret_1234" }), {
            status: 201,
            headers: { "content-type": "application/json" },
          }),
      })
      expect(first.ok).toBe(true)
      expect(first.prefix).toBe("lmr_test_s...")

      const auth = JSON.parse(await readFile(path.join(dataDir, "auth.json"), "utf8"))
      expect(auth.rawai.key).toBe("lmr_test_secret_1234")
      const cfg = JSON.parse(await readFile(configFile, "utf8"))
      expect(cfg.model).toBe("rawai/rawai")
      expect(cfg.enabled_providers).toEqual(["rawai"])
      expect(cfg.providers.rawai.settings.baseURL).toBe("https://rawai.lumorapp.app/v1")

      // Idempotent second call does not mint another key
      let called = false
      const second = await provisionRawAiInBatonHome({
        token: "jwt_1",
        apiUrl: "https://api.example.test",
        dataDir,
        configFile,
        rawAiProvider: provider,
        fetchImpl: async () => {
          called = true
          return new Response("{}", { status: 500 })
        },
      })
      expect(second.alreadyConfigured).toBe(true)
      expect(called).toBe(false)
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  })

  it("handles push, safe pull, conflict preservation (.cloud-conflict), and keep-pc/use-cloud/merge resolution", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "baton-sync-e2e-"))
    const home = path.join(tmp, "home")
    const proj = path.join(tmp, "demo")
    const dataDir = path.join(home, "xdg", "data", "opencode")
    await mkdir(path.join(proj, "src"), { recursive: true })
    await writeFile(path.join(proj, "src", "app.ts"), "v1 pc\n")
    await writeLumoraSession(home, {
      token: "jwt_demo",
      userId: "u_1",
      username: "mxgamecoder",
      deviceId: "pc1",
      apiUrl: "https://api.example.test",
      siteUrl: "https://baton.example.test",
      rawAiConfigured: true,
      savedAt: new Date().toISOString(),
    })

    // Simulated cloud store keyed by path
    const cloud = new Map<string, { content: string; sha256: string }>()
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (url.endsWith("/push")) {
        const results: any[] = []
        const conflicts: any[] = []
        const pullFiles: any[] = []
        let applied = 0
        for (const f of body.files || []) {
          const cur = cloud.get(f.path)
          if (f.forceOverwrite || !cur || cur.sha256 === f.baseSha256) {
            cloud.set(f.path, { content: f.content, sha256: f.sha256 })
            applied++
            results.push({ path: f.path, status: "applied", sha256: f.sha256 })
          } else if (cur.sha256 === f.sha256) {
            results.push({ path: f.path, status: "unchanged", sha256: f.sha256 })
          } else if (f.sha256 === f.baseSha256) {
            pullFiles.push({ path: f.path, content: cur.content, sha256: cur.sha256 })
            results.push({ path: f.path, status: "pull-cloud", sha256: cur.sha256 })
          } else {
            conflicts.push({
              path: f.path,
              conflictPath: conflictCopyPath(f.path),
              localSha256: f.sha256,
              cloudSha256: cur.sha256,
              cloudDeleted: false,
              cloudContent: cur.content,
              reason: "both-modified",
            })
            results.push({ path: f.path, status: "conflict", cloudSha256: cur.sha256 })
          }
        }
        return new Response(JSON.stringify({ ok: true, applied, results, pullFiles, conflicts }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      if (url.endsWith("/pull")) {
        const files: any[] = []
        for (const [p, v] of cloud.entries()) {
          if (body.knownHashes?.[p] !== v.sha256) files.push({ path: p, content: v.content, sha256: v.sha256 })
        }
        return new Response(JSON.stringify({ ok: true, files, deleted: [], conflicts: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
    }

    try {
      // 1. Initial push succeeds
      const push1 = await syncPushProject({
        batonHome: home,
        dataDir,
        directory: proj,
        quiet: true,
        fetchImpl: mockFetch,
      })
      expect(push1.ok).toBe(true)
      expect(push1.applied).toBe(1)

      // 2. Both cloud & PC edit independently -> conflict preserves PC file untouched & writes cloud-conflict!
      cloud.set("src/app.ts", { content: "v2 cloud\n", sha256: sha256Hex("v2 cloud\n") })
      await writeFile(path.join(proj, "src", "app.ts"), "v2 pc offline\n")
      const push2 = await syncPushProject({
        batonHome: home,
        dataDir,
        directory: proj,
        quiet: true,
        fetchImpl: mockFetch,
      })
      expect(push2.conflicts.length).toBe(1)
      expect(await readFile(path.join(proj, "src", "app.ts"), "utf8")).toBe("v2 pc offline\n")
      expect(await readFile(path.join(proj, "src", "app.cloud-conflict.ts"), "utf8")).toBe("v2 cloud\n")

      // 3. Resolve keep-pc -> force pushes PC copy & deletes .cloud-conflict
      await resolveSyncConflict({
        batonHome: home,
        directory: proj,
        filePath: "src/app.ts",
        choice: "keep-pc",
        fetchImpl: mockFetch,
      })
      expect(existsSync(path.join(proj, "src", "app.cloud-conflict.ts"))).toBe(false)
      expect(cloud.get("src/app.ts")?.content).toBe("v2 pc offline\n")

      // 4. Create new conflict & resolve use-cloud -> adopts cloud copy & cleans conflict file
      cloud.set("src/app.ts", { content: "v3 cloud\n", sha256: sha256Hex("v3 cloud\n") })
      await writeFile(path.join(proj, "src", "app.ts"), "v3 pc\n")
      await syncPushProject({ batonHome: home, dataDir, directory: proj, quiet: true, fetchImpl: mockFetch })
      await resolveSyncConflict({
        batonHome: home,
        directory: proj,
        filePath: "src/app.ts",
        choice: "use-cloud",
        fetchImpl: mockFetch,
      })
      expect(await readFile(path.join(proj, "src", "app.ts"), "utf8")).toBe("v3 cloud\n")
      expect(existsSync(path.join(proj, "src", "app.cloud-conflict.ts"))).toBe(false)

      // 5. Merge conflict resolution writes git-style markers combining both versions
      cloud.set("src/app.ts", { content: "v4 cloud\n", sha256: sha256Hex("v4 cloud\n") })
      await writeFile(path.join(proj, "src", "app.ts"), "v4 pc\n")
      await syncPushProject({ batonHome: home, dataDir, directory: proj, quiet: true, fetchImpl: mockFetch })
      await resolveSyncConflict({
        batonHome: home,
        directory: proj,
        filePath: "src/app.ts",
        choice: "merge",
        fetchImpl: mockFetch,
      })
      const merged = await readFile(path.join(proj, "src", "app.ts"), "utf8")
      expect(merged).toContain("<<<<<<< PC (local)")
      expect(merged).toContain("v4 pc")
      expect(merged).toContain("v4 cloud")
      expect(merged).toContain(">>>>>>> Cloud (baton.lumorapp.app)")

      // 6. Clean pull updates unmodified file from cloud
      await syncPullProject({ batonHome: home, directory: proj, quiet: true, fetchImpl: mockFetch })
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it("links Lumora via browser auth flow and auto-provisions Raw AI", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "baton-browser-auth-"))
    let openedUrl = ""
    let pollCount = 0
    try {
      const session = await runLumoraBrowserLogin({
        batonHome: tmp,
        dataDir: path.join(tmp, "xdg", "data", "opencode"),
        configFile: path.join(tmp, "xdg", "config", "opencode", "opencode.json"),
        rawAiProvider: { name: "Lumora Raw AI" },
        ensureHome: async () => undefined,
        apiUrl: "https://api.example.test",
        siteUrl: "https://baton.example.test",
        pollIntervalMs: 10,
        openBrowser: (u) => {
          openedUrl = u
          return true
        },
        fetchImpl: async (input) => {
          const url = String(input)
          if (url.endsWith("/api/cli-auth/start")) {
            return new Response(
              JSON.stringify({
                ok: true,
                id: "cli_123",
                code: "ABCD-1234",
                pollSecret: "sec_1",
                verifyUrl: "https://baton.example.test/?cli=cli_123&code=ABCD-1234",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }
          if (url.endsWith("/api/cli-auth/poll")) {
            pollCount++
            if (pollCount < 2) {
              return new Response(JSON.stringify({ ok: true, status: "pending" }), {
                status: 200,
                headers: { "content-type": "application/json" },
              })
            }
            return new Response(
              JSON.stringify({
                ok: true,
                status: "approved",
                token: "jwt_browser_99",
                userId: "u_99",
                username: "mxgamecoder",
                batonDeviceId: "dev_browser_77",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }
          if (url.endsWith("/api/rawai/keys")) {
            return new Response(JSON.stringify({ ok: true, secret: "lmr_browser_1234" }), {
              status: 201,
              headers: { "content-type": "application/json" },
            })
          }
          return new Response("{}", { status: 404 })
        },
      })
      expect(openedUrl).toBe("https://baton.example.test/?cli=cli_123&code=ABCD-1234")
      expect(pollCount).toBe(2)
      expect(session.username).toBe("mxgamecoder")
      expect(session.batonDeviceId).toBe("dev_browser_77")
      expect(session.rawAiConfigured).toBe(true)
      const saved = JSON.parse(await readFile(path.join(tmp, "lumora.json"), "utf8"))
      expect(saved.token).toBe("jwt_browser_99")
      expect(saved.batonDeviceId).toBe("dev_browser_77")
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it("collects and syncs nested and empty folders across push and pull", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "baton-dir-sync-"))
    const home = path.join(tmp, "home")
    const proj = path.join(tmp, "app")
    const dataDir = path.join(home, "xdg", "data", "opencode")
    try {
      await mkdir(path.join(proj, "src", "empty-sub"), { recursive: true })
      await mkdir(path.join(proj, ".git"), { recursive: true })
      await writeFile(path.join(proj, "src", "index.ts"), "export {}\n")
      await writeLumoraSession(home, {
        token: "jwt_dir",
        userId: "u_dir",
        username: "mxgamecoder",
        deviceId: "pc1",
        batonDeviceId: "dev_dir_1",
        apiUrl: "https://api.example.test",
        siteUrl: "https://baton.example.test",
        rawAiConfigured: true,
        savedAt: new Date().toISOString(),
      })

      const dirs = collectWorkspaceDirs(proj)
      expect(dirs).toEqual(["src", "src/empty-sub"])

      let pushBody: any = null
      let pushHeaders: any = null
      await syncPushProject({
        batonHome: home,
        dataDir,
        directory: proj,
        quiet: true,
        fetchImpl: async (url, init) => {
          pushBody = JSON.parse(String(init?.body || "{}"))
          pushHeaders = init?.headers || {}
          return new Response(
            JSON.stringify({
              ok: true,
              applied: 1,
              results: [{ path: "src/index.ts", status: "applied", sha256: sha256Hex("export {}\n") }],
              pullFiles: [],
              conflicts: [],
              folders: ["src", "src/empty-sub", "cloud-created/nested"],
              deletedFolders: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          )
        },
      })
      expect(pushHeaders["x-baton-device"]).toBe("dev_dir_1")
      expect(pushBody.folders).toEqual(["src", "src/empty-sub"])
      expect(existsSync(path.join(proj, "cloud-created", "nested"))).toBe(true)

      await syncPullProject({
        batonHome: home,
        directory: proj,
        quiet: true,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              ok: true,
              files: [],
              deleted: [],
              conflicts: [],
              folders: ["src", "cloud-created/nested"],
              deletedFolders: ["src/empty-sub"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      })
      expect(existsSync(path.join(proj, "src", "empty-sub"))).toBe(false)
      expect(existsSync(path.join(proj, "cloud-created", "nested"))).toBe(true)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it("builds cross-platform browser auto-open commands cleanly for Lumora linking", () => {
    const url = "https://baton.lumorapp.app/?cli=abc&code=1234"
    const winSpecs = browserOpenSpecs(url, "win32", {})
    expect(winSpecs[0]).toEqual({
      cmd: "cmd.exe",
      args: ["/c", "start", "", `"${url}"`],
      windowsVerbatimArguments: true,
      windowsHide: true,
      sync: true,
    })
    expect(winSpecs[1]?.cmd).toBe("rundll32.exe")
    expect(winSpecs[2]?.cmd).toBe("powershell.exe")

    expect(browserOpenSpecs(url, "darwin", {})[0]?.cmd).toBe("open")
    expect(browserOpenSpecs(url, "linux", {})[0]?.cmd).toBe("xdg-open")
    expect(browserOpenSpecs(url, "linux", { PREFIX: "/data/data/com.termux/files/usr" })[0]?.cmd).toBe(
      "termux-open-url",
    )
    expect(browserOpenSpecs(url, "linux", { WSL_DISTRO_NAME: "Ubuntu" })[0]?.cmd).toBe("wslview")
  })
})
