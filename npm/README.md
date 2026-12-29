# @lumorapp/baton

**Two equal coding agents in one terminal** — **Alex** and **Nova** work side by side, review and steer each other live, connect directly to **Lumora Raw AI**, and sync your workspaces with [baton.lumorapp.app](https://baton.lumorapp.app).

This npm package is a **thin launcher**. On first run it downloads the standalone Baton bundle (`v0.4.11`) from [GitHub Releases](https://github.com/mxgamecoder/baton/releases/tag/v0.4.11), caches it under `~/.baton/runtime/0.4.11/`, and runs the native binary. No Bun, tmux, or separate OpenCode install required.

## Quick start

```sh
npm i -g @lumorapp/baton

cd your-project && baton # auto-links Lumora on first launch + starts Alex & Nova
baton login              # link Lumora + auto-configure Raw AI + open Alex & Nova
```

## Key commands

- `baton` — launch the **Alex | Nova** split terminal (auto-pulls cloud edits on start and pushes changes on exit when logged in)
- `baton login` / `baton lumora` — opens `baton.lumorapp.app` in your browser to link your Lumora account and auto-provision a Raw AI key (`rawai/rawai`; use `--manual` for terminal prompt)
- `baton sync` — two-way sync workspace files, relay notes, and Alex/Nova sessions with `baton.lumorapp.app`
- `baton sync resolve <file> <keep-pc|use-cloud|merge>` — safely resolve conflicts without overwriting PC files (`<name>.cloud-conflict.<ext>`)
- `baton link` — print local + `trycloudflare.com` HTTPS URL for phone/browser access
- `baton update` — check and install the latest Baton release from GitHub Releases
- `baton status` — inspect server, Lumora auth, sync state, and active pair

## Supported platforms

| Platform | Architecture | Status |
|---|---|---|
| Windows | x64 (`windows-x64`) | Supported |
| Linux | x64 (`linux-x64`) | Supported |
| Linux / Termux | arm64 (`linux-arm64`) | Supported |

## Manual download

Release bundles (`.zip` + `.sha256`) are published at
[github.com/mxgamecoder/baton/releases/tag/v0.4.11](https://github.com/mxgamecoder/baton/releases/tag/v0.4.11).

Source, docs & cloud workbench: [github.com/mxgamecoder/baton](https://github.com/mxgamecoder/baton) · [baton.lumorapp.app](https://baton.lumorapp.app)
