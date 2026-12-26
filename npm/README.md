# @lumorapp/baton

**Two equal coding agents in one terminal** — Alex (left) and Nova (right). One
works, the other watches and can steer it mid-task.

This npm package is a **thin launcher**. On first run it downloads the self-contained
baton bundle for your platform once, caches it under `~/.baton/runtime/`,
then starts the real binary. After that, runs are instant.

Nothing else is required: no bun, no separate OpenCode install, no tmux.

## Install

```sh
npm i -g @lumorapp/baton
baton login                # connect Lumora + auto-configure Raw AI
cd your-project && baton   # start Alex + Nova (auto-syncs when logged in)
```

## Platforms

| Platform | Status |
|---|---|
| Linux x64 | supported |
| Windows x64 | supported |
| Linux arm64 (Termux / ARM64) | supported |

## What it does

- `baton` starts a pair: two full agent panes in one window.
- `baton login` connects your Lumora account, provisions a Raw AI key automatically, and enables cloud sync.
- `baton sync` pushes/pulls your workspace & agent session context with `baton.lumorapp.app` safely (never overwriting locally modified files — conflicting cloud copies save beside as `<name>.cloud-conflict.<ext>`).
- `F7` / `F8` or clicking a pane moves the keyboard.
- Tools: `baton.watch`, `baton.steer`, `baton.handoff`, `baton.done`, `baton.fyi`.

The bundle lives in `~/.baton/runtime/0.4.8/`; your config and sessions live in
`~/.baton/`. Delete `~/.baton/runtime` to force a fresh download.

## Manual download

The same bundles are published at
`https://github.com/mxgamecoder/baton/releases/download/v0.4.8/` (`baton-<version>-<platform>.zip` plus `.sha256`).
Unzip anywhere and run `baton` (`baton.exe` on Windows).

Source, patches and build scripts: `https://github.com/mxgamecoder/baton`.
