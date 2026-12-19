# Jobs page

The Jobs page (`/fleet/jobs`) shows what runs on each machine: this PC, and any other host in the local config. It is part of the fleet view, so it has the same port, token and phone link ([FLEET.md](FLEET.md)).

It only reads. The page has no control that changes anything, and nothing is installed or left on a remote host.

## What the states mean

| State | Meaning |
| --- | --- |
| Running, Waiting, Paused | The job is live. Paused: inside its daily quiet window. |
| Scheduled, Finished, Idle, Off | Nothing to do now. |
| Failed | The job or task ended with an error. |
| Stopped early | The status says running, but its process or scheduled task is gone. |
| No change seen | It says running, but its count or its file has not changed for too long. |
| Not known | The last read failed. The state in brackets is what was seen before. |

A host that cannot be read shows as **Unreachable**. Its rows stay, marked "Not known", with the time they were last read. It is never shown as idle. If only some reads fail, the host is **Partly read**, and the page names the parts.

Every row shows when it was read. Counts come from the job's own output. An ETA appears only after three minutes of measured change. It uses the speed over the last half hour and leaves out the job's quiet window.

## Hosts

Hosts live in `~/.agent-flow/fleet.config.json` under `"hosts"`, outside the repository: names, addresses and paths must never be committed. [hosts.example.json](hosts.example.json) is a full example with invented names. Restart the fleet view after a change.

| Field | Meaning |
| --- | --- |
| `id`, `name` | A short id, and the name on the page. |
| `reach` | `{"type":"local"}`, `{"type":"ssh","target":"user@host","keyFile":"...","port":22}`, or `{"type":"http"}` for a host with only a service API. |
| `pollSeconds` | Time between reads while the page is open. The default is 60, which is also the minimum for a remote host. With nobody on the page, hosts are read every 5 minutes. |
| `enabled` | `false` lists the host as "Not connected yet" and never contacts it. |
| `collectors` | What to read. See below. |

An SSH host needs key login and Windows PowerShell as its login shell. All shell collectors of a host share one SSH call. The script goes in on stdin, runs below normal priority, and writes no file. The page shows how much CPU time each read cost there.

## Collectors

| Type | Reads | Options |
| --- | --- | --- |
| `status-dir` | A folder of status files (see below) | `dir`, `pausedIn` |
| `event-log` | One text log of job steps | `name`, `path`, `task` or `taskMatch`, `parts`, `detail`, `countPattern`, `unit`, `pausedIn`, `silentMinutes` (45) |
| `step-log` | One text log with its own words for its steps | `name`, `path`, `taskMatch`, `words`, `gapMinutes` (20) |
| `scheduled-tasks` | Windows tasks in the root folder: state, last run, result, next run | `include`, `exclude`, `services` (regular expressions; a service is always on and not counted as a job) |
| `window` | A daily window, and whether its program runs | `name`, `from`, `to`, `process` |
| `processes` | Whether programs run | `names` (without `.exe`) |
| `machine` | CPU, RAM, GPU, free space per drive, start time | |
| `graphql-queue` | A server's own job queue, over GraphQL. The list items need `id` and `status`, and can have `description`, `progress` (0 to 1), `startTime` and `error`. | `name`, `url`, `query`, `field` (the list in the answer), `keyFile` (read for each call, never shown), `keyHeader` |
| `heavy-queue` | Heavy-job slots, running and waiting jobs (this PC only) | |
| `test-lanes` | Held test lanes (this PC only) | `count`, `sitePort`, `browserPort` |
| `supabase-stack` | Local Supabase containers (this PC only) | |
| `release-console` | The release queue | `url` |
| `pihole`, `ugreen` | Stubs, not built yet | |

A host needs no code. A new kind of source is one entry in `COLLECTORS` in `app/src/jobs/collectors.ts`. A collector that cannot read must throw an error, never return an empty list: an empty list means "nothing runs".

### To connect a Pi-hole

Pi-hole 6 has a REST API under `/api`. The stub needs:
1. An application password in a file under `~/.secrets`. `POST /api/auth` with it gives a session id. Keep that id in memory and use it again, because Pi-hole limits the number of open sessions.
2. Reads of `/api/stats/summary` (queries, blocked), `/api/dns/blocking` (on or off) and `/api/info/version`.
3. Facts for blocking state and version, and a warning when blocking is off.

Check the paths against the API page that your own Pi-hole serves at `/api/docs`.

### To connect a UGREEN NAS

Check first what the NAS offers. Two ways are likely:
- **SSH.** UGOS is based on Linux. The shell collectors use PowerShell today, so this needs a POSIX version of the script in `powershell.ts`: `df`, `/proc/loadavg`, `/proc/meminfo`, `/proc/mdstat` (RAID rebuild progress) and `docker ps`. That version would then also serve a Raspberry Pi and any other Linux host.
- **A service API**, if your UGOS version documents one, with `reach.type` `http`.

Jobs on the NAS can write status files in both cases.

## Status files: how a job reports itself

A long job writes one small JSON file and rewrites it as it goes. Put it in a folder that a `status-dir` collector reads. On this PC that is `~/.agent-flow/progress`.

```json
{
  "v": 1,
  "name": "hash photos",
  "state": "running",
  "done": 1200,
  "total": 4000,
  "unit": "files",
  "item": "2019/trip",
  "startedAt": "2026-01-10T12:00:00Z",
  "updatedAt": "2026-01-10T12:20:00Z",
  "heartbeatS": 300,
  "pid": 4312,
  "task": "Hash photos (one-off)"
}
```

| Field | Rule |
| --- | --- |
| `v`, `name`, `state`, `updatedAt` | Always write these. |
| `state` | `waiting`, `running`, `paused`, `done` or `failed`. |
| `done`, `total` | Exact counts of finished items and all items, in `unit`. Leave both out when the total is not known. Never write a guess. |
| `startedAt`, `updatedAt`, `endedAt` | Epoch milliseconds, or ISO time **with a zone** (`Z` or `-06:00`). A time without a zone is ignored. |
| `heartbeatS` | The longest normal time between two writes (default 300). After three times this, the page shows "No change seen". |
| `pid` | The job's process id. If that process ends with no final state, the page shows "Stopped early". |
| `task` | The scheduled task that runs the job, so the page shows one row for both. |
| `error` | Why it failed, with `state` `failed`. |
| `item`, `chat`, `kind` | Optional: the current item, the chat that owns the job, and a word for the kind of job. |

Rules for the writer:
1. Write to `<file>.tmp`, then rename it over the file, so a reader never sees half a file.
2. Write at the start, every few seconds to a minute, and at the end. Always write `done` or `failed`, also from an error handler.
3. Write no secrets, and no names from private data.
4. Do not write an ETA. The page works it out from measured speed.

### Writers

PowerShell 5.1, on any Windows host (copy `tools/job-status.ps1` next to the job script):

```powershell
. .\job-status.ps1
$job = Start-JobStatus -Name 'hash photos' -Total $files.Count -Unit files -Dir 'D:\jobs\status' -Task 'Hash photos (one-off)'
try {
  foreach ($f in $files) { Get-FileHash $f.FullName; $n++; Update-JobStatus $job -Done $n -Item $f.Name }
  Complete-JobStatus $job
} catch { Stop-JobStatus $job -ErrorText $_.Exception.Message; throw }
```

Anything else on this PC:

```
node tools/progress-report.mjs "hash photos" --start --total 4000 --unit files --pid 4312
node tools/progress-report.mjs "hash photos" 1200 4000
node tools/progress-report.mjs "hash photos" --finish
node tools/progress-report.mjs "hash photos" --fail "disk full"
```

## Event logs: jobs that already write text

The `event-log` collector reads a text file with one step per line: `<local time> <EVENT> <text>`, for example `2026-01-10T12:00:00 STARTED part 3`.

| Event | Meaning |
| --- | --- |
| `RUNNER UP parts A to B` | A new run with that many parts. The counts start again. |
| `STARTED`, `STARTED part K` | The job, or a part, started. |
| `FINISHED part K ...` | A part ended. The run then waits for the next part. |
| `FINISHED ...`, `ALL DONE` | The run ended well. |
| `FAILED ...` | The run ended with an error. |
| `PAUSED ...` | The run is paused. It stays paused while its task does not run. |
| `STOPPED ...` | Someone stopped the run. It shows as paused when the text says so ("pause" or "paused"), else as stopped. |
| `RESUMED ...` | The run goes on. |
| `TASK REMOVED` | The one-off task removed itself. |

`detail` is a file pattern for the count logs of the parts. The newest file counts only if the number in its name is the part that runs now. `countPattern` is a regular expression with two groups, done and total. The default matches `1,470 of 2,000 items`.

A job that is paused and resumed under another task needs two more options:

- `taskMatch`: a regular expression for all its tasks, in place of `task`. The task that runs now speaks for the job, else the one that ran last.
- `parts`: the first and last part of the whole job, for example `[1, 10]`. A resumed run then keeps the parts that were finished before it.

## Step logs

`step-log` reads a log that uses its own words. `words` has regular expressions for `start`, `end` and `fail`, and a list of `steps`, each with `match` and `label`. `fail` is tested first, so an end line that reports failed checks counts as failed. A step with `"gap": true` expects the task to be gone for a while, for example over a restart; after `gapMinutes` with no new line, the job shows as stopped. A step line after a failed end reopens the job at that step.

Use status files for new jobs. Event logs exist so that older runners show up without a change.
