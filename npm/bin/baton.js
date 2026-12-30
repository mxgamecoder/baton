#!/usr/bin/env node
// baton's npm launcher.
//
// The real baton is a self-contained folder (compiled launcher + its own OpenCode
// binary + plugin). Shipping ~190 MB per platform through npm is not practical, so
// this package is a thin installer: on first run it downloads the bundle for this
// platform once, caches it under ~/.baton/runtime, then execs the real binary.
//
// Nothing else is needed - no bun, no node after install, no separate opencode.

const { spawn } = require("node:child_process")
const { createHash } = require("node:crypto")
const fs = require("node:fs")
const fsp = require("node:fs/promises")
const os = require("node:os")
const path = require("node:path")

// The bundle this launcher installs. Bump together with the artifacts on the
// download host; the npm version can move independently.
const RUNTIME = "0.4.11"
const BASE =
  process.env.BATON_DOWNLOAD_BASE ||
  `https://github.com/mxgamecoder/baton/releases/download/v${RUNTIME}`

const PLATFORM = (() => {
  const platform = process.platform === "win32" ? "windows" : process.platform
  if (platform === "windows" && process.arch === "x64") return "windows-x64"
  if (platform === "linux" && process.arch === "x64") return "linux-x64"
  if (platform === "linux" && process.arch === "arm64") return "linux-arm64"
  return undefined
})()

async function main() {
  if (!PLATFORM) {
    fail(
      `baton has no build for ${process.platform}-${process.arch} yet.\n` +
        `Builds exist for: windows-x64, linux-x64, linux-arm64.\n` +
        `You can still download a bundle from ${BASE}/`,
    )
  }

  const home = process.env.BATON_RUNTIME_HOME || path.join(os.homedir(), ".baton", "runtime")
  const activeRuntime = resolveRuntimeVersion(home, RUNTIME, PLATFORM)

  const name = `baton-${activeRuntime}-${PLATFORM}`
  const root = path.join(home, activeRuntime)
  const binary = path.join(root, name, process.platform === "win32" ? "baton.exe" : "baton")

  if (!fs.existsSync(binary)) await install(root, name, activeRuntime)

  const child = spawn(binary, process.argv.slice(2), {
    stdio: "inherit",
    cwd: process.cwd(),
    env: process.env,
    windowsHide: false,
  })
  child.on("error", (error) => fail(`could not start baton: ${error.message}`))
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal)
    else process.exit(code ?? 1)
  })
}

function formatErrorCause(error) {
  if (!error) return "unknown error"
  const parts = []
  if (error.message && error.message !== "fetch failed") parts.push(error.message)
  const code = error?.cause?.code || error?.code
  const causeMsg = error?.cause?.message
  if (causeMsg && !parts.includes(causeMsg)) parts.push(causeMsg)
  if (code && !parts.some((p) => p.includes(code))) parts.push(code)
  if (!parts.length && error.message) parts.push(error.message)
  return parts.join(" - ") || "network error"
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function downloadToFileWithResume(url, destFile) {
  const maxAttempts = 5
  const isTty = Boolean(process.stderr.isTTY)

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let existing = 0
    try {
      if (fs.existsSync(destFile)) existing = fs.statSync(destFile).size
    } catch {}

    const headers = existing > 0 ? { Range: `bytes=${existing}-` } : {}
    try {
      const response = await fetch(url, { redirect: "follow", headers })
      if (response.status === 416 && existing > 0) {
        return
      }
      if (!response.ok) {
        throw new Error(`${response.status} ${response.statusText}`)
      }

      const isPartial = response.status === 206 && existing > 0
      const appendMode = isPartial
      if (!appendMode && existing > 0) {
        existing = 0
      }

      let total = 0
      const contentRange = response.headers.get("content-range") || ""
      const crMatch = contentRange.match(/\/(\d+)\s*$/)
      if (crMatch) {
        total = Number(crMatch[1])
      } else {
        const cl = Number(response.headers.get("content-length") || 0)
        if (cl > 0) total = isPartial ? existing + cl : cl
      }

      if (existing > 0 && total > 0 && existing >= total) {
        return
      }

      let loaded = existing
      let lastPrintAt = 0
      let lastPct = -10
      let printedInline = false

      const flags = appendMode ? "a" : "w"
      await new Promise((resolve, reject) => {
        const out = fs.createWriteStream(destFile, { flags })
        let settled = false
        const doneErr = (err) => {
          if (settled) return
          settled = true
          try { out.destroy() } catch {}
          reject(err)
        }
        out.on("error", doneErr)

        const finishStream = () => {
          out.end(() => {
            if (settled) return
            settled = true
            resolve()
          })
        }

        if (!response.body || typeof response.body.getReader !== "function") {
          response.arrayBuffer().then((ab) => {
            out.write(Buffer.from(ab))
            finishStream()
          }).catch(doneErr)
          return
        }

        const reader = response.body.getReader()
        ;(async () => {
          try {
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              const buf = Buffer.from(value)
              if (!out.write(buf)) {
                await new Promise((r) => out.once("drain", r))
              }
              loaded += buf.byteLength
              const now = Date.now()
              const pct = total > 0 ? Math.floor((loaded * 100) / total) : -1
              const shouldPrint = total > 0
                ? (pct >= lastPct + (isTty ? 2 : 10) || now - lastPrintAt >= 2000)
                : now - lastPrintAt >= 2000
              if (shouldPrint) {
                lastPrintAt = now
                lastPct = pct
                const mbLoaded = (loaded / (1024 * 1024)).toFixed(1)
                const line = total > 0
                  ? `baton: downloading ${mbLoaded} / ${(total / (1024 * 1024)).toFixed(1)} MB (${pct}%)`
                  : `baton: downloading ${mbLoaded} MB...`
                if (isTty) {
                  process.stderr.write(`\r${line}   `)
                  printedInline = true
                } else {
                  process.stderr.write(`${line}\n`)
                }
              }
            }
            if (printedInline) process.stderr.write("\n")
            finishStream()
          } catch (err) {
            if (printedInline) process.stderr.write("\n")
            doneErr(err)
          }
        })()
      })

      if (total > 0 && loaded < total) {
        throw new Error(`incomplete download (${loaded}/${total} bytes)`)
      }
      return
    } catch (err) {
      if (attempt >= maxAttempts) throw err
      const reason = formatErrorCause(err)
      process.stderr.write(`baton: connection interrupted (${reason}), retrying (${attempt}/${maxAttempts - 1})...\n`)
      await sleep(1500 * attempt)
    }
  }
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256")
    const stream = fs.createReadStream(filePath)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("end", () => resolve(hash.digest("hex")))
    stream.on("error", reject)
  })
}

async function install(root, name, version = RUNTIME) {
  const host = process.env.BATON_DOWNLOAD_BASE || `https://github.com/mxgamecoder/baton/releases/download/v${version}`
  const url = `${host}/${name}.zip`
  const part = path.join(os.tmpdir(), `${name}.part.zip`)
  const tmp = path.join(os.tmpdir(), `${name}-${process.pid}.zip`)

  process.stderr.write(`baton: first run - downloading ${name} (about 190 MB)\n`)

  try {
    await downloadToFileWithResume(url, part)

    const expected = await fetch(`${url}.sha256`)
      .then((res) => (res.ok ? res.text() : undefined))
      .catch(() => undefined)
    if (expected) {
      const actual = await sha256File(part)
      if (!actual.startsWith(expected.trim().split(/\s+/)[0])) {
        await fsp.rm(part, { force: true }).catch(() => {})
        throw new Error("checksum mismatch - download again")
      }
    }

    await fsp.rename(part, tmp)

    // adm-zip handles both platforms; no unzip/tar binary is required.
    const AdmZip = require("adm-zip")
    await fsp.mkdir(root, { recursive: true })
    new AdmZip(tmp).extractAllTo(root, true)

    if (process.platform !== "win32") {
      await fsp.chmod(path.join(root, name, "baton"), 0o755).catch(() => {})
      await fsp.chmod(path.join(root, name, "opencode"), 0o755).catch(() => {})
    }
    process.stderr.write("baton: ready\n")
  } catch (error) {
    fail(
      `could not install baton: ${formatErrorCause(error)}\n` +
        `Download it manually from ${BASE}/${name}.zip and unzip it anywhere.`,
    )
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {})
  }
}

function compareSemver(a, b) {
  const pa = String(a || "").replace(/^v/i, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0)
  const pb = String(b || "").replace(/^v/i, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d !== 0) return d
  }
  return 0
}

function resolveRuntimeVersion(home, fallbackVersion, platform) {
  try {
    const raw = fs.readFileSync(path.join(home, "current.txt"), "utf8").trim().replace(/^v/i, "")
    if (raw && compareSemver(raw, fallbackVersion) > 0) {
      const candidate = path.join(home, raw, `baton-${raw}-${platform}`, process.platform === "win32" ? "baton.exe" : "baton")
      if (fs.existsSync(candidate)) return raw
    }
  } catch {}
  return fallbackVersion
}

function fail(message) {
  process.stderr.write(`baton: ${message}\n`)
  process.exit(1)
}

main()
