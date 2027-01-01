# dsh-whale-notify — DSH Whale Notify Plugin

**What it does**: When a task requests permission approval or finishes, the plugin first checks whether DSH is in the foreground. **Only when DSH is NOT in the foreground** (unfocused / minimized / covered by other windows all count as background) does it pop a non-blocking dialog at the bottom-right corner of the screen and play a whale moan. While DSH is focused, both scenarios stay silent.

## How it works

```
┌────────────────────────────────────────────────────────────┐
│ DSH desktop host (Electron main process)                   │
│   └─ spawns a plain Node child process (ELECTRON_RUN_AS_NODE=1) │
│        └─ cordis plugin (this plugin runs here)           │
│             ├─ listens to approval/request (permission waterfall) │
│             ├─ listens to agent/status (task completion running→idle) │
│             └─ spawns a PowerShell helper process           │
│                  ├─ Win32 foreground check (GetForegroundWindow) │
│                  ├─ WPF bottom-right dialog                │
│                  └─ SoundPlayer whale moan                 │
└────────────────────────────────────────────────────────────┘
The plugin and helper talk over a JSON-lines protocol on stdin/stdout.
```

**Why a helper process**: The DSH host runs cordis plugins in a plain Node child process (`ELECTRON_RUN_AS_NODE=1`), so plugins cannot use Electron APIs directly; and the host Electron executable refuses to run any other GUI app (single-instance lock), so it cannot host a custom GUI either. The helper is therefore PowerShell + WPF — always present on Windows.

## Files

```
dsh-whale-notify/
├── package.json            # bundle declaration (dsh.bundle.patch)
├── cordis.patch.yml        # compose-tree insert row + config
├── plugin.mjs              # plugin entry (event listeners + queue + foreground gating)
├── lib/
│   ├── desktop-bridge.mjs  # bridge to the helper (spawn + JSON-lines protocol)
│   └── whale-sound.mjs     # whale sound resolution (auto-synthesizes fallback)
├── helper/
│   └── helper.ps1          # helper: foreground check + WPF dialog + whale moan
├── assets/
│   └── whale.wav           # whale moan resource (bundled)
├── locale/zh.json          # plugin meta (Chinese)
├── locale/en.json          # plugin meta (English)
├── tests/test-core.mjs     # pure-logic unit tests
└── scripts/gen-whale.mjs   # whale sound generator
```

## Config (cordis.patch.yml)

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch; `false` = fully silent (same behavior as "DSH focused") |
| `soundEnabled` | `true` | Whale moan switch |
| `debounceMs` | `800` | Task-completion merge window (multiple sessions finishing together merge into one dialog) |
| `queueSize` | `5` | Dialog queue cap; oldest dropped with a warning when exceeded (no duplicate dialogs) |

## Dialog content

- **Permission request**: shows the reason (`reason` / `displayReason`) and the permission name (`toolName`), with Agree / Cancel / Close buttons.
  - Agree → the task flow receives `allowed-once`
  - Cancel → the task flow receives `rejected`
  - Close dialog (or the window X) → treated as Cancel (`cancelled`) — never auto-approves
- **Task completion**: shows the completion report (session title + completion time); a Close button dismisses it.

## Edge cases

- **DSH minimized / covered / unfocused**: the foreground window belongs to another process → treated as background → dialog shows.
- **Duplicate dialogs**: only one dialog at a time; later notifications queue (cap `queueSize`) and show one by one.
- **Foreground check fails**: logs the error and applies the default policy — treated as "DSH focused" (no dialog), never a false alarm.
- **Whale sound missing**: `whale-sound.mjs` synthesizes an equivalent moan WAV on the fly; if synthesis also fails, degrades silently — dialogs are unaffected.
- **Helper unavailable** (e.g. non-Windows): dialogs are skipped silently; the task flow is unaffected.

## Install (desktop profile)

```powershell
tar -czf "E:\deepseek work\dsh-plugins\dsh-whale-notify-1.0.0.tgz" package
& 'D:\TOOL\DSH\resources\runtime\cli\bin\dsh.cmd' plugin --profile desktop add "file:E:/deepseek work/dsh-plugins/dsh-whale-notify-1.0.0.tgz"
```

**Restart the DSH desktop client** after install for it to take effect.

## Tests

```powershell
node tests/test-core.mjs        # pure-logic unit tests (WAV synthesis, protocol codec, plugin registration)
```

## Known limitations

- The completion report is a summary of "session title + completion time" (the host exposes no dedicated report service); full details stay in DSH.
- The whale moan is algorithmically synthesized (a single continuous 170→70Hz descending moan, ~2.5s) — an equivalent moan rather than a recording. To replace it, drop any WAV at `assets/whale.wav` (the helper re-reads it on every dialog, so a replacement takes effect without a restart; a missing file falls back to synthesis).
- The helper is PowerShell + WPF and requires Windows (the desktop profile is Windows).
