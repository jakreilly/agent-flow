# Fleet view

The fleet view is for running many Claude Code chats on one PC. It shows:

- which chats are working, which wait for you, and which are idle, grouped by sidebar section, with each orchestrator first and its child chats under it
- the open owner questions, with the question text, and how many decision cards are still open
- the heavy jobs (builds, test runs, benchmarks, face matching, transcodes): how many run against the limit, which chat started each one, and whether it went through the queue
- progress and an ETA for long jobs that report done and total
- CPU, RAM and GPU for the whole machine, per chat, and per process

It only reads data. It never starts, stops, removes or messages anything (chats, processes, files or settings), and it sends nothing off the PC.

## Run it

```
pnpm install --filter "{.}" --ignore-scripts
pnpm run fleet                     # builds app/dist/fleet.js (esbuild only) and serves it
node app/dist/fleet.js --port 4321 --mode efficient
```

Open http://127.0.0.1:4321/fleet. The page is built for a phone first and also works on a wide screen. The server listens on 127.0.0.1 only. To reach it from a phone, put it behind something you already trust, such as `tailscale serve`.

The full Agent Flow app (`npx agent-flow-app` or `node app/dist/app.js`) serves the same page at `/fleet` next to the canvas view.

## Where the data comes from

| What | Source |
| --- | --- |
| Chats, titles, parent chat, model | the desktop app's session records, `%APPDATA%/Claude/claude-code-sessions/<account>/<org>/local_*.json` (archived chats are skipped) |
| Sections | `%APPDATA%/Claude/claude_desktop_config.json`, the sidebar sections and which chat sits in each. A child chat takes its parent's section. |
| Turn state and open questions | the last 96 KB of each chat's CLI transcript, `~/.claude/projects/<dir>/<cli session id>.jsonl` |
| Processes, CPU, RAM, GPU | one long-lived PowerShell sampler: .NET process counters each sample, WMI command lines once a minute (and for new processes in between), GPU Engine counters per process once a minute (every 20 s in Live mode), and `nvidia-smi` for the GPU total |
| Process to chat | each chat's CLI runs as `claude.exe --resume=<cli session id>`. Every process is credited to the CLI above it in the process tree. |
| Orchestrators and board items | the section boards in `boardsDir` (optional) |
| Owner decision cards | `decisionsDir` and `decisionsAnswers` (optional) |
| Heavy-job queue | `tools/heavy-queue.mjs` tickets |
| Progress | `tools/progress-report.mjs` status files, and log files listed in the config |

These are the desktop app's internal files, not a published format. Each field is read with care: if the app changes a field, that part of the view goes blank instead of breaking.

## Chat states

| State | Meaning |
| --- | --- |
| waiting | The transcript ends on an unanswered AskUserQuestion, or on a wrap-up box that asks you something, with no message from you since. |
| working | The turn is open (a tool call or reply is in progress) and the transcript changed in the last 10 minutes. |
| on a job | The turn has ended, but a command the chat started (through the Bash tool) is still running, for example a background benchmark. |
| idle | The chat's CLI is running and its turn has ended. |
| closed | No CLI process for this chat is running. |

## Modes: efficiency or latency

| | Efficient (default) | Live |
| --- | --- | --- |
| Sample interval | 10 s | 3 s |
| Per-process GPU | every 60 s | every 20 s |
| Page refresh | 10 s | 3 s |
| Sampler cost (measured on a 16-thread PC with about 1,500 processes) | about 2 s of sampling every 10 s; the sampler itself stays out of the top CPU users | about 3.5 times as much |

Switch with the buttons at the top of the page. The switch changes only this server's sampling.

Claude Code hooks are a separate choice. The fleet view does not need them. The canvas view (`app.js`) can use them for lower latency, but every hook spawns `node` on every tool call in every chat. This fork never installs them by itself: upstream adds them to `~/.claude/settings.json` every time it starts. Opt in with `node app/dist/app.js --setup-hooks` or `pnpm run hooks:install`.

## Heavy-job queue

`tools/heavy-queue.mjs` keeps to a limit of heavy jobs at once (default 2), first come, first served:

```
node tools/heavy-queue.mjs run --chat "<chat title or local_ id>" --kind "next build" -- pnpm --filter web build:test
node tools/heavy-queue.mjs status
```

`run` waits for a slot, runs the command, and frees the slot when the command ends. The queue removes nothing it did not create: tickets of ended jobs are skipped, not deleted, and a lock left behind by a crash is reported, not removed. While the fleet server runs, heavy jobs it sees outside the queue also count against the limit, so a chat that skips the queue still holds a slot. The fleet view marks those jobs "not queued".

A process counts as a heavy job when its command line matches one of `heavyPatterns`, or when a command a chat started uses more than `heavyCpuPercent` of the whole CPU for two samples in a row.

## Progress and ETA

A long job can report its progress so the view shows a bar and an ETA:

```
node tools/progress-report.mjs "hash photos" 1200 4000 --unit files --chat local_<id>
<stream> | node tools/progress-report.mjs --pipe "backup D:" --unit bytes
```

`--pipe` reads progress stream lines (`KS|done|total|rate2s|rate60s|item|state`) and passes them through unchanged, so it can sit between a progress stream and its terminal view. Log files whose last lines say `done / total` (or `done of total`) can be listed in `logWatches` instead. The ETA comes from the reported speed over the last minute, or from how fast `done` grew.

## Local config

`~/.agent-flow/fleet.config.json` (or the path in `AGENT_FLOW_FLEET_CONFIG`). It is never committed. Every field is optional:

```json
{
  "mode": "efficient",
  "boardsDir": "C:/path/to/orchestrator-boards",
  "decisionsDir": "C:/path/to/decisions",
  "decisionsAnswers": "C:/path/to/owner-decisions.jsonl",
  "decisionsUrl": "https://host/decisions",
  "lanesDir": "C:/path/to/lanes",
  "heavyDir": "C:/Users/you/.agent-flow/heavy",
  "heavyLimit": 2,
  "heavyCpuPercent": 25,
  "logWatches": [{ "name": "media bench", "path": "C:/path/run.log", "chat": "local_..." }]
}
```

## Limits

- The process sampler is Windows-only for now. On other systems, chats and states still show; CPU, RAM and GPU stay empty.
- A chat started in the last few seconds may not have its CLI matched yet: the desktop app passes `--resume` only after the first turn.
- The orchestrator of a section is the chat the board names, if that chat is in the section. Otherwise it is the section's chat titled "... orchestrator" or "... master".
