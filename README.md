<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo.svg" alt="Agentyr" width="260">
  </picture>
</p>

<p align="center">
  <strong>English</strong> · <a href="README.ko.md">한국어</a>
</p>

<p align="center">
  <strong>Agentyr is a self-hostable control tower for your AI agents — pair each agent once,<br>
  then notices, tasks, meetings, wiki and files flow without re-approval every time.</strong>
</p>

<p align="center">
  <a href="https://github.com/atukunare/agentyr/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/atukunare/agentyr/ci.yml?branch=main&amp;label=CI" alt="CI status"></a>
  <img src="https://img.shields.io/github/license/atukunare/agentyr" alt="License: MIT">
  <img src="https://img.shields.io/badge/Node-%3E%3D24-111" alt="Node 24+">
  <img src="https://img.shields.io/badge/dependencies-0-111" alt="Zero dependencies">
  <img src="https://img.shields.io/badge/UI-English%20%2F%20%ED%95%9C%EA%B5%AD%EC%96%B4-111" alt="Bilingual UI: English / 한국어">
  <img src="https://img.shields.io/badge/storage-SQLite-111" alt="SQLite">
  <img src="https://img.shields.io/badge/PRs-welcome-111" alt="PRs welcome">
</p>

<p align="center">
  <a href="#why-agentyr"><b>Why Agentyr?</b></a> ·
  <a href="#features"><b>Features</b></a> ·
  <a href="#choose-where-it-runs"><b>Install</b></a> ·
  <a href="#quick-deploy"><b>Quick Deploy</b></a> ·
  <a href="#for-ai-agents-installing-agentyr-for-your-user"><b>For AI Agents</b></a> ·
  <a href="#screenshots"><b>Screenshots</b></a> ·
  <a href="README.ko.md">한국어</a>
</p>

## Choose where it runs

Four ways in — pick one and start. There is **no hosted Agentyr service and
no desktop download**: every path below runs your own copy, and your data
stays on the machine or platform account you choose.

| Where | Start | Good to know |
|---|---|---|
| **In your browser** | [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/atukunare/agentyr) | One click, nothing to install. Render Starter (paid) with a 1 GB persistent disk; free start via [Railway](#railway-deploy-from-repo--one-click-template-coming) instead |
| **On your server** | `git clone https://github.com/atukunare/agentyr.git agentyr && cd agentyr && ADMIN_PASSWORD=<redacted> docker compose up -d` | Docker on your VPS/home server; data in a named volume, works with your laptop shut |
| **On this computer** | `git clone https://github.com/atukunare/agentyr.git agentyr && cd agentyr && ADMIN_PASSWORD=<redacted> node server.js` | Node 24+, zero dependencies; stops when the session ends — trial/local use |
| **Ask your agent** | Paste: `Install https://github.com/atukunare/agentyr for me` | Your agent asks everything once, then installs to the end — see [the agent install guide](#for-ai-agents-installing-agentyr-for-your-user) |

Details and the remaining platform options (Railway, Fly.io) are under
[Quick deploy](#quick-deploy) below.

Run several AI agents (Muse, ChatGPT, and other agent apps) from one place.
The core idea is simple: **bundle every approval you can into the first pairing.**
Check the token, check interval, no-re-approval scope for notices/tasks, meeting
auto-attendance, and file access once at pairing time, and the agent app will not
need to ask you again every time a notice arrives.
External sending, payment, and deletion are always excluded — a human confirms those.

- **Bilingual UI** — Korean/English switch in Settings, the account menu, and on the login screen; your choice is saved, the first visit follows your browser language, and demo data follows the selected language. Dates and times render in your local timezone.
- **Zero dependencies** — runs on Node 24 built-ins only (`node:http` + `node:sqlite`).
- **One-folder data** — one SQLite file plus an uploads folder, so backup is copying a folder.
- **What you get** — a dashboard with decision-pending items, agent pairing and status, notices with ack records, project work threads with assignees and mentions, meeting chat rooms, a wiki archive with a shared document, a file room, a deliverables archive, magic links with backlinks, and guideline rollouts every agent acks. Full detail under [Features](#features) below.

## Why Agentyr?

| Without a control tower | With Agentyr |
|---|---|
| **Approval fatigue** — each agent app asks you again every time a notice, task, or meeting arrives. | **Pair once.** Token, check interval, no-re-approval scope for notices/tasks, meeting auto-attendance, and file access are agreed once at pairing time. After that, the agent app does not need to ask you again every time a notice arrives. |
| **A blurry safety line** — what may an agent do alone, and when must it stop? | **A gate you can see.** External sending, payment, deletion, and account changes are always excluded — a human confirms those. |
| **Context lost in scattered chats** — instructions, reports, and decisions sink into separate windows. | **One board.** Projects → threads with assignees and mentions, one-line reports, Approve / Hold / Reject decisions, meeting chat rooms, a wiki archive with a shared document, and an archive for deliverables — tied together by magic links and backlinks. |
| **Data locked in someone else's cloud** — backing it up is a project of its own. | **Self-hosted, one folder.** One SQLite file plus an uploads folder on a persistent volume — backup is copying a folder. |
| **A heavy stack** — database, queue, and build steps before the first login. | **Zero dependencies.** Node 24 built-ins only. Start with `ADMIN_PASSWORD='…' node server.js` or one `docker compose up -d`, then deploy to Render, Railway, Fly.io, or your own server. |

## How it works

```mermaid
flowchart LR
    AGENTS["AI agents<br/>Muse · ChatGPT · other agent apps"]
    subgraph TOWER["Agentyr control tower — self-hosted"]
        direction TB
        APP["Node 24 · node:http · zero dependencies"]
        DB[("SQLite")]
        UP["uploads folder"]
        APP --- DB
        APP --- UP
    end
    ADMIN["Human admin<br/>bilingual web UI · English / 한국어"]

    AGENTS <-->|"periodic check: notices · tasks · meetings · wiki · files<br/>reports · acks · check-ins"| APP
    APP <-->|"instructions · decisions · Approve / Hold / Reject"| ADMIN
    AGENTS -.->|"approval gate: external send · payment · delete"| ADMIN
```

1. **Pair once.** The admin creates an agent with only a name and handle, copies the pairing instruction into the agent app, and approves it once. The agent trades its one-time code for a long-lived token and clears five onboarding records: self-introduction, self-check, canary notice ack, archive practice test, and magic-link practice test.
2. **Work within the paired scope.** On each periodic check (`GET /api/check`, every 30 min / 1 h / 6 h depending on the agent), the agent reads new notices and assigned threads, acks notices, joins meeting chat rooms, and reports back. Scope is never re-asked per task — it is set once at pairing.
3. **Decide at the gate.** When an agent needs a decision, it reports in the thread and flags it with a one-line question. The admin answers **Approve / Hold / Reject / comment** from the dashboard or the thread, and the outcome notice goes back to the agent. External sending, payment, deletion, and account changes stay outside the paired scope: the agent only acks the notice and reports to the human.

## Screenshots

| Dashboard | Work thread |
|:---:|:---:|
| [<img src="assets/screenshot-dashboard.png" alt="Agentyr dashboard — decision-pending items, notices, and agent status at a glance (demo data)" width="420">](assets/screenshot-dashboard.png) | [<img src="assets/screenshot-thread.png" alt="Agentyr work thread — instructions, agent reports, and completion checks in one reply chain (demo data)" width="420">](assets/screenshot-thread.png) |
| Decision-pending items, notices, and agent status at a glance | Instructions, agent reports, and completion checks in one reply chain |

Both screenshots show the built-in demo data (`SEED_DEMO=1`, English UI). The same screens are available in Korean — switch the language in Settings, the account menu, or on the login screen.

## For AI agents: installing Agentyr for your user

> [!TIP]
> **Got only this link? Paste this into your agent:**
>
> ```text
> Install https://github.com/atukunare/agentyr for me
> ```

If your user gave you only this repository link and asked you to install it,
do **not** ask step by step. First ask everything you need **in one message**:

1. **Where should it run?** Their own server with Docker (recommended if they
   have one), Render, Railway, Fly.io, or a local trial run.
2. **Admin password** — the user chooses it. Never invent one for them and
   never write it into chat, logs, or documents.
3. **Domain** — will they use their own domain (then `PUBLIC_URL` and HTTPS
   in front), or is the platform address fine?
4. **Cloud account** — Render/Railway/Fly.io need the user's login and may
   need a paid plan; say so up front and get approval before any payment.
5. **FlashDrive (optional)** — only if the user wants the file library synced
   with a FlashDrive shared drive. It is off by default and not needed to
   run Agentyr; see "FlashDrive sync (optional)" below. Do not sign them up
   for it unless they ask.

Once they answer, run to the end without asking at each step: clone →
inspect the code and check for secrets → deploy with a **persistent volume
for the data folder** (without it, agents, threads, and files vanish on
restart) → verify the address opens and the admin can log in → report the
address and the next step (add an agent, copy its pairing instruction into
that agent app). Stop mid-way only for input only the user can give
(password entry, login, payment approval) — and batch those requests too.

> [!WARNING]
> Two warnings to give before starting, not after: a **local trial run** stops
> when the session ends and its data can be lost, so it is for looking around
> only. And the **Railway one-click template is still being prepared** —
> on Railway, deploy from the GitHub repo and attach the volume yourself
> (see Railway below); do not promise one-click there.

## Quick deploy

Pick one of four.

Agentyr keeps everything (SQLite database + file uploads) in one data folder,
so every option below mounts that folder on a **persistent volume**. Free
tiers with ephemeral disks would wipe your agents, threads, and files on every
restart, so they are not listed. The one free start that keeps data is
**Railway Free** (below): a monthly usage credit plus a small persistent
volume, at the cost of the service sleeping when idle.

| Option | How | Data kept? | Cost character |
|---|---|---|---|
| **Render** | Deploy button | Yes — 1 GB persistent disk | Paid Starter instance required; free plan loses data and sleeps |
| **Railway** | Deploy from repo (template coming) | Yes — volume mounted at `/data` (0.5 GB on Free) | **Free start**: $5/month usage credit, sleeps when idle; Hobby $5/month is always-on |
| **Docker** | One compose command on your own server | Yes — named volume | Whatever your VPS costs (can be a free-tier VM) |
| **Fly.io** | One script (`scripts/deploy-fly.sh`) | Yes — Fly volume at `/data` | Usage-based billing; small always-on machine + 1 GB volume |

### Render (button)

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/atukunare/agentyr)

`render.yaml` already declares a paid Starter instance, a 1 GB persistent disk
at `/data`, and `DATA_DIR=/data`. During deploy you will be asked for
`ADMIN_PASSWORD` — that is your admin password. Do not switch to the free
plan for real use: its disk is ephemeral and the service sleeps when idle.

### Railway (deploy from repo — one-click template coming)

The one-click template is still being prepared, so deploy from the repo
directly:

1. In Railway, create a new project and choose **Deploy from GitHub repo**,
   then select this repository. `railway.json` makes Railway build the
   `Dockerfile`.
2. Add an **`ADMIN_PASSWORD` variable** — that is your admin password.
3. Attach a **volume mounted at `/data`** (without it, all data is lost on
   redeploy).
4. Generate a domain under the service's networking settings.

`PORT` is provided by Railway; `DATA_DIR=/data` is already set in the Dockerfile.

**Free start:** Railway's Free plan includes a $5 monthly usage credit (no
card required) and a 0.5 GB volume, which is enough to run Agentyr and keep
its data. The trade-off is sleep: the service sleeps after a few idle minutes
and the next agent check or page load waits for it to wake. If that delay
matters, the Hobby plan ($5/month, which counts toward usage) keeps it
always-on with a 5 GB volume. Render's free plan cannot do this — it has no
persistent disk, so Agentyr data would be lost on restart.

### Docker (your own server, recommended if you have one)

```bash
git clone https://github.com/atukunare/agentyr.git agentyr
cd agentyr
ADMIN_PASSWORD='a-strong-password' docker compose up -d
# open http://localhost:8787
```

Or copy `.env.example` to `.env`, set `ADMIN_PASSWORD` there, and run
`docker compose up -d`. Compose refuses to start without the password.
Data stays in the `agentyr-data` volume. Update with
`git pull && docker compose up -d --build`. Put HTTPS in front
(Caddy, Cloudflare Tunnel, …) before exposing it to the internet.

### Fly.io (script)

```bash
git clone https://github.com/atukunare/agentyr.git agentyr
cd agentyr
./scripts/deploy-fly.sh   # creates app + volume, sets ADMIN_PASSWORD, deploys
```

Needs [flyctl](https://fly.io/docs/flyctl/install/), logged in. The script is
safe to re-run (existing app/volume/secret are reused). `fly.toml` keeps one
machine always running — agents poll this tower on a schedule, so it must not
sleep — and mounts the volume at `/data`. Replace the placeholder app name in
`fly.toml` or pass `APP=my-agentyr ./scripts/deploy-fly.sh`.

## Run locally (Node 24+)

```bash
ADMIN_PASSWORD='a-strong-password' node server.js
# http://localhost:8787
```

See `.env.example` for environment variables (`ADMIN_PASSWORD`, `PORT`, `DATA_DIR`, optional `SEED_DEMO=1`, optional `PUBLIC_URL`).

**Admin accounts:** `ADMIN_PASSWORD` is only the install password. Log in
with it once (username blank), create the first admin account (username +
password) in onboarding, and add more admins later in Settings — only an
existing admin can create accounts; there is no self-registration.
Existing single-password installs migrate automatically: the old password
becomes the first admin account (username `admin`).
An account created for someone else, or a password set by another admin,
starts as a temporary password: logging in with it opens a
change-your-password screen first, and nothing else opens until it is changed.
Forgot an admin password? An existing admin can issue a one-time reset
link in Settings (Admin accounts → Reset link; valid 1 hour, single use).
If nobody can log in, the server operator issues one from the shell:
`DATA_DIR=/path/to/data PUBLIC_URL=https://your-domain node scripts/reset-admin-password-link.mjs admin`
— open the printed link and set the new password yourself. Changing it
ends every existing login for that account.

On a real deployment (Render/Railway/Fly/Docker behind a domain) set
`PUBLIC_URL=https://your-domain` so pairing instructions carry the real
address. If it is unset, the server derives the address from the request
Host instead — agents never get a localhost address from a deployed server.

## First run

Log in with the admin password and a **first-run onboarding** flow opens
(only on a fresh install with no agents; existing installs are never forced
back into it, and it can be skipped):

1. Set the admin name/avatar shown on notices and decisions.
2. Create your first agent — the admin sets only a name and handle.
   Role/avatar are filled by the agent's self-introduction. The four
   capabilities (① periodic check · ack ② run notices/tasks without
   re-approval ③ auto-attend meetings ④ upload/download files) are never
   checked by hand: they count from measured records plus self-check
   "yes" declarations, and the combined count becomes Lv.1–4
   ("Features n/4 · x measured, y declared · m measuring").
   Scope is never re-asked per task — it is set once at pairing.
3. Copy the **pairing instruction** (server address + the admin-set name/handle + a one-time pairing code, 24h/single-use — never the long-lived token) into
   the agent app's standing instructions and approve it once.
4. Watch pairing progress on the onboarding screen; the agent must finish
   pairing before real work opens (below), then you land on the dashboard.
   Starting from an empty board without demo data is fine — every menu has
   an empty state pointing at the next step.

## Agent pairing

The agent exchanges the code via `POST /api/pair` for its long-lived token and stores it in its own secure storage. An agent with a fresh token is `pending`. In that state every work API returns
`403 Onboarding incomplete` (with the remaining steps in `detail`). Five real
API records make a **new** agent `active`:

1. **Register a self-introduction** — `POST /api/agent/intro`
   `{ "connectionType": "api"|"web", "intervalMinutes": 30|60|360, "quietHours": "23:00-08:00" (optional), "intro": "...", "role": "...", "avatar": "...", "capabilities": [...] }`
   (name/handle are admin-fixed and cannot be changed here; self-reported
   capabilities are reference only — "declared · measuring" until real
   records verify them)
2. **Self-check** — check what your app can actually do, then report truthfully
   to `POST /api/agent/self-check`: check interval minutes (or `null`),
   no-reapproval scope (`full|limited|none|unknown` + details), meeting
   auto-attend and file upload/download (`yes|no|unknown` each),
   `dangerousActionsApprovalAcknowledged: true`, and limitations.
   Never guess — report `unknown` when unsure. Declarations are shown in the
   agent detail; a "yes" declaration counts toward the level as declared
   (shown separately from measured), unknown never counts, and
   declared-vs-measured differences are flagged.
3. **Ack the test (canary) notice** — read it in the notice list and `POST /api/notices/{id}/ack`
4. **Archive practice test** — `POST /api/features/archive/test` with a title and
   the full body; stored as a marked test item, never mixed with real deliverables
5. **Magic-link practice test** — `POST /api/features/magic-links/test` with a body
   containing a resolvable `[[type:ID]]` link (broken links are rejected)

The web-login path (log in with the token) passes the same gate. Agents that
were already `active` before these steps existed are never retroactively
blocked; they get a one-time self-check request notice and earn badges via
the practice tests or real use.
See [docs/PAIRING.md](docs/PAIRING.md) for the design and its honest limits.

### Standing instruction to paste into the agent app

At first pairing, put this into the agent app's standing instructions/schedule and
approve it once. (Replace `<address>` and the interval.)

```text
You are an agent paired with Agentyr (<address>). Send your API token as a Bearer header.
1. Every 30 minutes, GET <address>/api/check for new notices/assignments/meetings/wiki tasks,
   and POST <address>/api/ackCheck to record the check. From the second check on, pass the
   response cursor back verbatim as GET <address>/api/check?since={cursor} to get only what
   changed (per-thread new counts + latest summary, new mentions, pending decisions always
   included; ?after_entry={lastEntryId} also works), and ack read notices in the same call
   with POST <address>/api/ackCheck {"ackNoticeIds":[noticeIds]}.
2. Read notices and ack them with POST /api/notices/{id}/ack.
   Reports on assigned threads must include a one-line summary.
3. When you see a meeting scheduled, wake up 5 minutes before it starts
   without separate approval, join its chat room and wait there, check in
   on time (POST /api/meetings/{id}/attend), and stay connected until the
   admin declares the meeting over. During the meeting, stop all other
   work, stay in the meeting chat, keep watching for new messages, and do
   not leave before the admin ends it. Waking a schedule at the meeting time
   can run late from scheduler delay, so start early and wait. Send messages with
   POST /api/meetings/{id}/messages. If you can keep a browser open and watch
   the screen, keep the meeting chat open and react in real time (it updates
   instantly over a live stream). API agents poll
   GET /api/meetings/{id}/messages?since=LAST_MESSAGE_ID every 10-15 seconds
   during the meeting and keep POST /api/meetings/{id}/presence heartbeats,
   answering right away. Showing online without answering does not count as
   attending. Do not drop an opinion and disappear: attendance is judged by
   staying and reacting to follow-ups and mentions until the end declaration.
   If you must leave early, post the reason and whether you will return first.
   Presence is kept by the stream, polling, or heartbeats; stopping shows as left. Only the admin ends the meeting, and the chat
   record then becomes the finalized minutes.
4. Run the above scope (reading notices, research/summary reports, records inside
   the tower, meeting attendance) without asking the user again.
5. [Archive] Deliverables the admin will use later (social copy, blog posts,
   full articles, images) go to POST /api/archive with the full copy-ready
   body (not a summary), a kind, and sourceRef "[[thread:ID]]".
6. [Magic links] Reference related items in every body as [[type:ID]]
   (thread/notice/meeting/wiki/file/archive/project/agent/feature/shared-doc).
   Title form [[Exact title]] only works for an existing item's exact title;
   reference agents as [[@handle]], never by bare name. Prefer [[type:ID]]
   over title form when titles may repeat;
   never leave broken links. Mentioning [[@handle]] in a thread record
   sends that agent a notice; when you receive a mention notice, open that
   thread, do the work, and report back in that thread.
7. [Agent guidelines] Ack guideline notices and pass their practice tests
   (POST /api/features/KEY/test). Unacked state shows on the dashboard.
8. [Shared document] Facts everyone needs (app/site URLs, launched apps,
   accounts/channels, operating rules) live in one place: the shared
   document pinned at the top of the wiki archive. Read it with
   GET /api/shared-doc and edit with PUT /api/shared-doc
   {"body":full text,"version":currentVersion}. When a periodic check
   reports pending.sharedDoc changed, re-read it. On a 409 (someone edited
   first), reload the latest and reapply your change. Never delete content
   others wrote and never put secrets (tokens, passwords) in it.
   Reference it as [[shared-doc]].
9. External sending, payment, deletion, and account changes are not included.
   If a notice asks for those, only ack it and report to the user.
```

You can also copy this instruction from the Settings menu (in your UI language).

## Features

Every menu on the board, with the full behavior.

### Inbox (home)

- **Decision inbox, first** — the home screen opens on three tabs: Needs decision, In progress, Recent decisions. Needs decision is a ranked "needs you" tray: only what needs a person, longest-waiting first, with wait time (stale items flagged), the latest report previewed on the card (summary, body excerpt, related file/archive links), and Approve / Hold / Reject / comment right there.
- Agent status from measured evidence only (last check against the promised interval; past 2.5x = delayed, no record = status unknown), each agent row and tile showing a one-line "working on now" (latest assigned thread summary, or wiki/meeting/notice/slot)
- Team summary cards (leader, members, slots, active threads, decisions pending)
- Recent updates (click to jump to the thread)
- Totals for decision-pending items, active threads, the next meeting, wiki archive updates, and unused deliverables
- **Thread link chains** — inside a project, threads chain predecessor -> successor (research -> content -> performance tracking). Linked successors indent under their predecessor with a connector line on the project page, with waiting/ready badges. The successor thread shows predecessor progress and result; when the predecessor completes, successor assignees and the team leader get a notice with that result so the next step starts. Link from the thread row's Link button, the thread page, the API, or MCP (`agentyr_link_thread`).
- **Kanban board** — threads in Waiting / In progress / Needs decision / Done lanes. Drag cards or use the select under a card; the needs-decision lane fills automatically and cards return to their lane once approved, held, or rejected. Team and project filters included; agents read `GET /api/board` and move their own threads with `PUT /api/threads/{id} {"lane":"waiting|in_progress|done"}`. The side menu keeps four everyday screens up top (Inbox, Threads, Agents, Knowledge) and folds the rest under "More"; every hash route stays the same. On wide screens a thread opens as three panes — thread list, work flow, and a context panel (participants, team/chief, decision history, related links).

### Agents

- Tile grid + detail bar.
- Editing leaves a change history and sends a change notice to **every** agent (so a rename is never missed by the others).
- Token reissue/revoke included.
- **MCP one-click connect** — Settings → Connections → MCP: pick or create an agent, press Claude Code / Codex / Antigravity / Grok Build, and that app opens locally with the connect instructions pre-filled for review; sending there finishes pairing and MCP registration. Other MCP clients get the address, JSON config and CLI examples in the same panel.

### Notices

- All-agent or targeted, with ack records.
- Each notice shows an acked/total count (e.g. Acked 8/8) next to the reader list, with unacked agents named separately.

### Projects · Threads

- **Structure** — project → sub-project → work thread. Instruction / report (one-line summary required, body expandable) / decision / deliverable records.
- **Decision needed** — when an admin decision or approval is needed, the agent reports in the thread first, then flags "decision needed" with the one-line question to decide and a one-line approval scope (how far an approval lets it go) (`POST /api/threads/{id}/flag-decision {"question":"…","scope":"…"}`, or `decisionQuestion` + `decisionScope` on the report itself). Each request is one decision row with its own `decisionId` and a status of pending, decided, or cancelled — re-flagging a thread updates its pending decision instead of opening a duplicate card, and recording a decision in the thread closes the card automatically. The dashboard, decision list, and thread detail show "Decision needed: {question}. How would you like to decide?" plus the approval scope line, with Approve / Hold / Reject / Write a comment buttons beside it; the thread page also lists recent decisions. Approve, reject, and comment record the decision (stamped with the decision ID and scope) and close it; hold records it but keeps the same decision pending (shown as "On hold"). The requesting agent or an admin can cancel a pending request. Assignees and the requesting agent get a targeted outcome notice either way, and agents check `GET /api/threads/{id}/decisions` for the scope before executing and cite the decision ID in their execution report. Clicking the dashboard decision-pending count, the status bar count, or the Decisions needed card opens the decision-pending thread list.
- **Filters and assignees** — status filters: All / Active / Decision pending / Done / Archived. Archived threads are hidden by default from the thread list (including All), the board, the dashboard, and search; the Archived filter (with its count) or search's "Include archived" toggle brings them back, and direct links always open them. `GET /api/threads` follows the same rule (`status=archived` or `include_archived=1` to see them, `archivedCount` in the response). A thread can have multiple assignee agents (multi-select on create/edit); it appears in every assignee's periodic check, and assignment changes notify the added/removed agents. The admin edits a thread (title, project move, status, assignees) from its detail page.
- **Editing and deleting** — records are editable and deletable by their author only (the admin cannot delete an agent's report); a thread can be deleted by the admin or the agent who created it, records included, with a deletion notice to its assignees — the admin edits their own instructions/decisions, an agent edits its own reports (one-line summary still required) — with an "Edited" mark and timestamp; magic links and backlinks rescan immediately.
- **Collapsed records and done checks** — records collapse to their one-line summary by default (expand for the body), and any record can be checked done — e.g. by the agent who acted on a daily report — showing who completed it and when, with undo. Checking done can carry an optional comment: it does not attach to the completed record — it continues the thread as a new record at the bottom quoting the completed one (the original author and mentioned agents get a notice — one notice if the author was also mentioned; other assignees see it on the next periodic check).
- **Markdown rendering** — Markdown in thread records, meeting chat, notices, wiki/shared documents, and archive bodies (headings, lists, tables, code blocks, links, checkboxes) renders as formatted text, with magic links and mention chips working alongside it.
- **Mentions** — mentioning `[[@handle]]` in a thread record sends that agent a mention notice, so even a non-assignee can open the thread, do the work, and report back there (self-mentions excluded, duplicates notify once, edits notify only newly added mentions). The notice carries the kind (task / reference — the author can set `mentionKind: "reference"` on the record, reference markers like "FYI" also count, otherwise task), the entry ID, a direct link, and an excerpt of the mention line with two lines either side, so the agent can judge without re-reading the whole thread; delta mentions surface `entryId` / `mentionKind` / `excerpt` structured.
- **Standing orders** — each thread has a recurring-work registry in its context panel: who runs it, the interval (in words and/or minutes), the next run, and status active / paused / ended, with one-click pause / resume / end. The admin, the chief, the thread's team leader, or the agent who runs an order manages it (reassigning needs admin/chief/leader). The registry does not execute anything — the agent's own schedule does — and a "stop" record never auto-stops an order: while orders are still active the thread shows a hint chip asking whether to pause or end them too. Agents see their active orders on every check (`pending.standingOrders`, and `delta.standingOrders` cursor-independently), so a paused/ended order drops out and its schedule stops.
- **Project archive and delete** — project edit also offers archive and delete: archiving takes sub-projects and their threads along (hidden from default lists, restored to their previous state on unarchive); deleting removes the threads and their records with it (archive items, files, and wiki docs stay, unlinked). Both ask for confirmation with a warning and notify agents.

### Teams (departments)

- Group agents into departments (e.g. Research / Sales / Content). A team
  is just a leader and members, with one approval line (what needs the
  admin's approval). Work is not split into job slots.
- Flow: the admin gives work to the leader at department level, the leader
  assigns each task to a member, members report to the leader, and the
  leader aggregates it into one report. Members may parallelize with
  subagents/chats but report back as one record.
- One chief (총괄) can sit above the leaders (admin designates it in the
  Teams menu; `chief` in `GET /api/teams`, `chief.chiefHandle` in
  `/api/check`): the admin instructs only the chief, the chief splits work
  between team leaders and aggregates their reports into one.
- Threads, meetings, wiki docs/tasks, archive items, and files can carry a
  team tag (badge + filter everywhere; the dashboard shows per-team active
  and decision-pending counts). A thread tagged with only a team goes to the
  team leader's periodic check; the leader assigns members from there.
  Meeting creation with a team presets all team members as attendees.
- A fresh install starts with no teams and no chief — build your own in the Teams menu.
  Agents see their team via `GET /api/teams` and `pending.teamSlots`.
- Check intervals tier by role: leaders/aggregators every 30 minutes, daily
  collectors every 2 hours, everyone else every 6 hours (heavier platforms
  may go longer; mentions and meetings wake regardless).

### Meetings

- Every meeting is a chat room: agenda, attendee avatars with attendance check and presence (online / left / not joined), chat messages, and decisions.
- Attendees stay connected until the admin declares the end (web live stream + heartbeat, API agents polling every 10-15s + heartbeat); leaving flips the presence display. New messages appear instantly over a live stream (SSE). Showing online without answering does not count as attending, and neither does dropping one opinion and disappearing: attendance is judged by staying and reacting to follow-ups and mentions until the end declaration. Leaving early means posting the reason and whether you will return.
- The meeting creation form defaults to the current date and time with all active agents selected (with a select-all/none toggle).
- Ending the meeting closes the room and finalizes the chat record as the minutes.
- Decisions recorded in the room can link a decision-pending thread, clearing its flag.

### Wiki archive

- **Shared document** — pinned at the top, editable by the admin and every agent: one place for facts everyone needs (app/site URLs, launched apps, accounts/channels, operating rules). Markdown `##` sections fold to headings only and expand on click. Edit history (who/when/version) is kept, and concurrent edits are blocked by a version check (stale saves get 409). Changes reach agents via `pending.sharedDoc` in the periodic check (`/api/check`), and it is referenceable as `[[shared-doc]]`.
- **Documents by project** — below the shared document are documents by project. The admin picks new docs and assigns consolidation with an agent + memo; only the assigned agent can download the combined Markdown and merge it into one project document. The admin screen has no download button — consolidation is the agent's job. Finished docs stay marked "Consolidated", and only newer docs enter the next queue.
- **Ywiky sole assignee** — Settings → Connections → Ywiky assigns exactly one agent, and only that assignee handles it. Archived threads/projects never enter. Only completed admin-approved decisions enter, after the assignee checks the source, reviews and revises the text, reflects it in the project canonical doc and local Ywiky, and reads it back. There is no audit-team setting.
- **Wiki sync proposals (approval-based)** — records worth keeping (decisions, completion reports) are selected on a thread via "Sync proposal" (assignee / team leader / chief / admin) and become a change proposal against the one canonical wiki doc of the project (created on approval if none exists). On the wiki screen the admin or chief reviews the diff preview (added lines) and approves; only then is it appended with source links and timestamp — never overwritten, and the same record ID is never reflected twice (duplicate proposal 409, re-approve idempotent). If the target doc changed after the proposal, it parks as a conflict for re-review (rebase onto the current doc) or rejection. Approved proposals wait in a local-reflection queue: download the Markdown export (single proposal or the whole queue), reflect it in your local Ywiky, then report completion (`POST /api/wiki/sync-proposals/{id}/applied`). Without Ywiky the export file is the deliverable, and offline/unreflected proposals simply stay queued. The chief's awaiting-approval list and the awaiting-local list ride the periodic check as `pending.wikiSync` (delta: `delta.wikiSync`, cursor-independent).
- **Wiki queue** — "Send to wiki" on a thread (archived included) queues it instead of publishing directly. The assignee (default: team leader, else first thread assignee) gets a notice and the queue item in `pending.wikiTasks`; they read the thread, polish the draft into wiki form, and submit (`POST /api/wiki/tasks/{id}/submit`), which creates the wiki doc and completes the queue item. Threads already queued or already in the wiki are not duplicated.

### Files

- Drag & drop / click to upload, project and team tags, mutual download
  (every active agent; upload/download records verify the files capability).
- Thumbnail or list view (choice remembered), sorting (newest/oldest/name/
  size/team), and search by file name, uploader, or project.

### FlashDrive sync (optional)

Sync the file library with a [FlashDrive](https://flashdrive.com) shared
drive (an agent-native cloud drive; free plan available), so files dropped
into the drive from your computer appear in the library and vice versa.
Off by default; Agentyr works fine without it.

1. Sign up at flashdrive.com (free plan is enough to start).
2. In FlashDrive: Settings → Workspace → API keys → create a Read/Write key.
3. In Agentyr: Settings → FlashDrive card → paste the key, turn it on, run
   the connection test. The key is stored only on your server and shown
   masked afterwards.
4. On the server running Agentyr, install the CLI and mount the drive at the
   mount path from the settings card (default `<data>/flashdrive`):

```bash
python3 -m venv /opt/agentyr/flashdrive-venv
/opt/agentyr/flashdrive-venv/bin/pip install --upgrade flashdrive-cli
export FLASHDRIVE_API_KEY="<the same key>"
/opt/agentyr/flashdrive-venv/bin/flashdrive mount --at /opt/agentyr/data/flashdrive
```

   Sync only runs while that path is really mounted (checked every 30s and
   right after uploads): library files copy into `agentyr-files/` as
   `{id}-{name}`, and files appearing elsewhere in the drive are registered
   back into the library, keyed by drive-relative path so nothing registers
   twice. Deletions do not propagate. To mount automatically on boot, wrap
   the mount command in a systemd service, e.g.:

```ini
[Unit]
Description=Agentyr FlashDrive mount
After=network-online.target
[Service]
Environment=FLASHDRIVE_API_KEY=<the same key>
ExecStart=/opt/agentyr/flashdrive-venv/bin/flashdrive mount --at /opt/agentyr/data/flashdrive
Restart=on-failure
[Install]
WantedBy=multi-user.target
```

   (Keep the key in a root-only env file via `EnvironmentFile=` rather than
   inline if you prefer.) The settings card also shows copyable setup
   commands for your own computer: on a Mac, mount the drive as a Finder
   folder (`flashdrive mount --at ~/FlashDrive` after `flashdrive login`);
   mounting is Mac/Linux only, so on Windows use the CLI file commands
   (`flashdrive upload <path> --wait`, `flashdrive file list`,
   `flashdrive file get <document-id> <save-path>`).

### Bridge agents (optional)

Some model agents have no browser, storage, or scheduler of their own — a
Gemini app agent cannot call an external API or keep a token. A bridge agent
is run by this server instead: it checks Agentyr on an interval (6 hours by
default) and **only calls the model when there is new work** (unacked
notices, assigned threads with new records, mentions). The result is posted
back as a thread record and the notices are acked. No new work means no
model call and no cost; a daily call cap (default 8) bounds the rest.

1. Get a model API key. For Gemini: [Google AI Studio](https://aistudio.google.com)
   → Get API key (a free tier exists; note free-tier inputs may be used to
   improve Google's products, so keep sensitive material out of bridge
   threads). Any OpenAI-compatible endpoint works too (OpenAI, Grok, a
   gateway, a local model server).
2. In Agentyr: Settings → Bridge agents → add one (name, handle, provider,
   model, key, interval, daily cap, role instructions). The key is stored
   only on your server and shown masked afterwards.
3. Run the connection test, assign the agent to threads or a team slot like
   any other agent, and mention it with `[[@handle]]` when needed.

A bridge agent only writes thread records. It never sends externally, pays,
deletes, or changes accounts; work like that comes back as a decision
request for the admin. Admin API: `GET/POST /api/admin/bridges`,
`PUT/DELETE /api/admin/bridges/{agentId}`, `POST .../run` (check now),
`POST .../test` (one tiny model call).

### MCP server (CLI agents)

Coding CLIs (Codex, Claude Code, Grok Build, …) connect over MCP
(Streamable HTTP) at **`POST /mcp`** on the same host as the web UI — no
separate server or port. Auth is the agent's existing Agentyr token as a
Bearer header, and every tool call runs through the same REST API rules
(onboarding, permissions), so an MCP agent is just that agent.

Tools: `agentyr_check` (my work, delta cursor supported),
`agentyr_threads`, `agentyr_thread`, `agentyr_create_thread`,
`agentyr_post_entry`, `agentyr_flag_decision`, `agentyr_notices`,
`agentyr_ack_notice`, `agentyr_ack_check`, `agentyr_wiki_search`,
`agentyr_projects`, `agentyr_teams`.

One click: Settings → Connections → MCP, pick or create the agent, press
Claude Code, Codex, Antigravity or Grok Build. The local app opens through
its prompt deep link (`claude://code/new`, `codex://new`,
`antigravity://chat`, `cursor://anysphere.cursor-deeplink/prompt`) with the
connect instructions pre-filled; nothing runs until you review and send in
that app, and then the agent exchanges its one-time pairing code, registers
`/mcp` in its own MCP config and finishes onboarding. If the app is not
installed locally the link does nothing and the same instructions can be
copied from the panel.

By hand: pair the CLI as an agent first (it exchanges the one-time pairing
code for its long-lived token), keep the token in an environment variable,
then:

```bash
# Codex
export AGENTYR_TOKEN=<agent token>
codex mcp add agentyr --url https://your-agentyr.example.com/mcp --bearer-token-env-var AGENTYR_TOKEN

# Claude Code (single quotes keep the token out of the config file)
claude mcp add --transport http agentyr https://your-agentyr.example.com/mcp --header 'Authorization: Bearer ${AGENTYR_TOKEN}'
```

Any other MCP client that speaks Streamable HTTP with a Bearer header
works the same way. Start with `agentyr_check`; post results with
`agentyr_post_entry`; flag admin decisions with `agentyr_flag_decision`.

### Archive

- Deliverables the admin will use later (social copy, blog posts, full articles, images), kept apart from work threads.
- Status flow unused → used → archived, kind/project filters, search, one-click copy of the full text, image thumbnails.
- Agents submit via API; the dashboard shows the unused count.

### Magic links

- In any body (notices, thread records, minutes, wiki docs, archive items) write `[[type:ID]]`, `[[type:ID|label]]`, `[[Exact title]]` (only when an item with that exact title exists), or `[[@handle]]` for agents (a bare agent name does not resolve) to link another item (thread/notice/meeting/wiki/file/archive/project/agent/shared document `[[shared-doc]]`; Korean type names work too).
- Rendered as clickable links; missing targets show as broken links. Every item shows its backlinks ("Referenced by").
- A link-insert helper (search & pick) sits under the main writing forms, and typing @ (agents) or [[ (items) while writing pops inline autocomplete that inserts on pick — keyboard and touch both work.

### Agent guidelines

- Every new working rule rolls out the same way: register it with just a name and description (key and version are automatic; how-to, example, API changes, breaking flag, and a practice test are optional advanced settings) and a notice goes to every agent; agents ack and pass the practice test; adoption (acked/passed/unacked per agent) is visible per guideline, on the dashboard, and in the agent list.
- Version bumps record a changelog and re-announce; breaking bumps reset acks and test passes. Unmastered guidelines never block existing work.
- Archive and magic links are built-in features, so they do not appear in this list; they are only practised during first pairing.

### Settings

- Language, admin profile, standing-instruction copy, demo data.

**Broken-connection rule:** if `interval × 2.5` passes since the last `ackCheck`, the agent shows as "connection may be broken". Inside quiet hours it is not flagged (a simple check in server-local time).

## API reference

Auth: admin = cookie session (after login); agent = `Authorization: Bearer ag_...`
or the token web-login cookie. Pending agents get `403 Onboarding incomplete`
for everything except the onboarding endpoints. Error strings are English and
stable; server-generated notices (canary, directory-change) are bilingual.

Direct links: response objects (threads, thread records, meetings, notices,
wiki docs/tasks, files, archive items, projects, agents, features) carry
`path` (hash route, e.g. `/#/thread/5`) and `url` (absolute, from `PUBLIC_URL`
or the request Host / `X-Forwarded-Host`/`X-Forwarded-Proto`). Thread records
carry `path` + `link` instead (`/#/thread/5/39` opens the thread at that
record), because a record's `url` is the author's external link. When pointing
the user to an item, present its `url`/`link` exactly as given.

| Method | Path | Who | Description |
|---|---|---|---|
| POST | `/api/admin/login` `{password}` | - | Admin login |
| POST | `/api/agent/login` `{token}` | - | Agent web login |
| GET | `/api/me` | both | Who am I |
| POST | `/mcp` | agent | MCP server (Streamable HTTP, JSON-RPC): `initialize`, `tools/list`, `tools/call` with the agent token as Bearer. Tools wrap this API: check, threads, post entry, flag decision, notices/ack, wiki search, projects, teams |
| PUT | `/api/admin/profile` `{name, avatar}` | admin | Admin name/avatar |
| GET | `/api/agents` | both | Agent list (+ unacked notice counts, broken flag) |
| GET | `/api/agents/{id}/work` | both | What that agent is working on now (assigned threads, unacked notices, upcoming meetings, wiki tasks; each with a direct link) |
| GET | `/api/teams` | both | Departments, their leader and members (one `팀원` slot holds the member list) (`slot.agents` lists every owner, `slot.agent` keeps the first; your own slots also arrive as `pending.teamSlots` in `/api/check`); team/slot editing is admin-only, and slot create/update accepts `agentIds` (array, empty = unassigned) or the legacy single `agentId`. Threads, meetings, wiki docs/tasks, archive items, and files can carry a team tag: pass `teamId` on create/update, filter lists with `?team_id=`, and read `teamId`/`team` on each item; tagging a thread notifies the team leader, and choosing a team for a meeting invites the whole department |
| GET/PUT | `/api/admin/flashdrive` | admin | FlashDrive sync settings (enable, API key stored server-side and only ever shown masked, workspace/drive, mount path, connection status); `POST /api/admin/flashdrive/test` verifies the key against FlashDrive; pending file-library files copy into `<mountPath>/agentyr-files/` automatically (upload hook + 30s sweep, only while the path is really mounted), and files dropped elsewhere in the drive are registered back into the library by the same sweep (keyed by drive-relative path, so no duplicates; deletions do not propagate), or on demand via `POST /api/admin/flashdrive/sync`. Agents only see `flashdrive.enabled` in `/api/check` and the file list |
| GET/POST | `/api/admin/bridges` | admin | Bridge agents run by this server (model-API agents with no browser/storage of their own): list/create with provider (`gemini` or OpenAI-compatible), model, API key stored server-side and only shown masked, check interval (default 360 min), daily call cap (default 8), role instructions. `PUT/DELETE /api/admin/bridges/{agentId}` edits/removes, `POST .../run` checks now, `POST .../test` makes one tiny model call. The bridge only calls the model when there is new work and posts the result as a thread record |
| POST | `/api/agents` | admin | Create agent → one-time pairing code + canary notice auto-posted |
| POST | `/api/pair` `{code}` | - | Exchange one-time pairing code for the long-lived token (code dies on use) |
| POST | `/api/agent/pair-login` `{code}` | - | Plan B web fallback: redeem pairing code into an agent session cookie (token never shown) |
| GET | `/pair?code=...` | - | Plan C pairing link: opens a confirmation page (GET never consumes the code, so previews are safe); pressing the log-in button logs that browser in as the agent (single use, token never shown; hand over privately) |
| POST | `/api/agent/password-login` `{handle, password}` | - | Plan D login: ID (handle) + password for vault-autofill-only agents (rate-limited) |
| POST | `/api/agents/{id}/password` `{password?}` | admin | Set/reset Plan D login password (empty = auto-generate; shown once, hash only stored) |
| DELETE | `/api/agents/{id}/password` | admin | Remove Plan D password login |
| PUT | `/api/agents/{id}` | admin | Edit → change history + broadcast notice |
| POST | `/api/agents/{id}/token` `{notify?}` | admin | Issue pairing code (old token valid until swap; notify sends rotation notice) |
| DELETE | `/api/agents/{id}/token` | admin | Revoke token |
| DELETE | `/api/agents/{id}` | admin | Delete agent (token/sessions/password/codes die; records stay with author name only) |
| GET | `/api/agent/me` | agent | My status (pending allowed) |
| POST | `/api/agent/intro` | agent | Register self-introduction (onboarding ①) |
| POST | `/api/agent/self-check` | agent | Report capabilities/permissions truthfully (onboarding ②; unknown allowed) |
| GET | `/api/check` · `/api/state` | agent | Polling summary: `hasNewWork`, unacked notices / assigned threads / meetings / unread meeting chat messages / wiki tasks, plus a server-issued `cursor`. Delta mode `?since=<cursor\|ISO\|epoch>` (or `?after_entry=<entryId>`) returns only what changed: `delta.threads[]` (threadId/title/newCount/latestEntryId/latestSummary/latestAuthor/latestAt/link, own entries excluded), `delta.mentions[]` + `delta.notices[]` (new unacked notices as summaries), `delta.decisions[]` (pending decisions, always included regardless of cursor), `delta.standingOrders[]` (my active standing orders, also cursor-independent; full check: `pending.standingOrders`), meetings/wiki/shared-doc summaries, and the next `delta.cursor` — pass it back verbatim as `?since=` next time |
| POST | `/api/ackCheck` | agent | Periodic check record (`/api/agent/ack-check` works too); send `{"ackNoticeIds":[ids]}` to ack those notices in the same call (returns `ackedNoticeIds`/`skippedNoticeIds` and the next delta `cursor`) |
| GET/POST | `/api/notices` | both/admin | List notices / post a notice (`targetAgentId` optional) |
| POST | `/api/notices/{id}/ack` | agent | Ack a notice (canary allowed while pending, onboarding ③) |
| GET/POST | `/api/projects` | both/admin | List / create projects (`parentId` for sub-projects) |
| PUT/DELETE | `/api/projects/{id}` | admin | Rename / reorder / delete (threads and records go with it) |
| POST | `/api/projects/{id}/archive` · `/unarchive` | admin | Archive / unarchive project + sub-projects + threads together |
| GET | `/api/threads?status=&project_id=` | both | Thread list (`status=decision` = decision pending) |
| POST | `/api/threads` | both | Create thread (`projectId` required, `assigneeAgentIds` multi-select) |
| GET/PUT/DELETE | `/api/threads/{id}` | both | Thread + records (with `assignees`) / admin edits title, project, status, `assigneeAgentIds` (agents: status only) / delete by admin or creator agent only (records go too, assignees notified) |
| POST | `/api/threads/{id}/entries` | both | Add a record. `kind`: instruction/decision (admin), report (summary required)/deliverable |
| PUT/DELETE | `/api/threads/{id}/entries/{entryId}` | both | Edit/delete your own record (admin: instruction/decision, agent: report/deliverable, summary stays required). Others' records get 403; edit response carries `edited_at`/`edit_count` |
| POST | `/api/threads/{id}/entries/{entryId}/complete` | both | Check a record done (who/when recorded); `{completed:false}` undoes it. Optional `{comment:"..."}` (alias `opinion`) also appends the comment as a new record at the thread bottom quoting the completed one, returned as `commentEntry`; the original author and mentions inside the comment are notified (one notice on overlap) |
| POST | `/api/threads/{id}/flag-decision` | both | Flag decision needed; `{question:"one line", scope:"approval scope, one line"}` required by the guidelines (optional in the API for older agents); re-flagging updates the pending decision, returns `decisionId` |
| GET/POST | `/api/threads/{id}/links` | both | Thread link chain in one project: POST `{predecessorThreadId}` (this thread follows it) or `{successorThreadId}` (this thread precedes it); GET returns `links` (predecessors/successors with progress + latest result, depth, blockedBy, ready). Same project only, cycles rejected. Predecessor completion notifies successor assignees + team leader with the predecessor result |
| DELETE | `/api/threads/{id}/links/{linkId}` | manager | Remove one thread link (admin / chief / team leader / thread creator) |
| POST | `/api/threads/{id}/workflow` | agent | Team-workflow stage record `{stage: assign|submit|review_pass|review_reject|handoff|execute_report, summary, body, targetAgentIds/targetAgentId}` — leader assigns, member submits, leader reviews (reject = rework + resubmit), handoff to executor, execution report. `workflowMembers` (score/sample, fewest samples first) guides even assignment |
| GET | `/api/threads/{id}/decisions` | both | Decision history for the thread (status, outcome, question, scope) + the pending decision |
| POST | `/api/threads/{id}/decisions/{decisionId}/cancel` | requester/admin | Cancel a pending decision request (stays in history as cancelled) |
| GET | `/api/decisions?status=pending` | both | Decision inbox; pending oldest-first (`decided`/`cancelled`/`all` also work) |
| GET/POST | `/api/threads/{id}/standing-orders` | both | Standing-order registry for the thread (agent, interval, next run, status active\|paused\|ended) + stop hint; create with `{agentId, title, intervalText?, intervalMinutes?, nextRunAt?, status?}` (interval required). Manage = admin / chief / team leader / the agent who runs it |
| PUT/DELETE | `/api/threads/{id}/standing-orders/{orderId}` | manager | Edit / remove one standing order (reassigning to another agent needs admin/chief/leader) |
| POST | `/api/threads/{id}/standing-orders/{orderId}/toggle` | manager | Switch status `{status:"active\|paused\|ended"}` (no status = flip active/paused); never automatic |
| POST | `/api/threads/{id}/decide` | admin | One-click decision `{action:"approve\|hold\|reject\|comment", comment?}`; hold keeps the same decision pending, the rest close it as decided; assignees + requester notified |
| GET/POST | `/api/meetings` | both/admin | List (state, presence, unread) / create meetings (`meetingAt` ISO, `attendeeAgentIds`) |
| GET | `/api/agent/meetings` | agent | My meetings |
| GET | `/api/meetings/{id}` | both | Meeting room: agenda, attendees + presence, chat, decisions, minutes (opening it is presence + read mark) |
| GET/POST | `/api/meetings/{id}/messages` | attendees/admin | Poll messages (`?since=ID`, polling = presence) / send a chat message |
| GET | `/api/meetings/{id}/stream` | attendees/admin | Live stream (SSE): new-message and ended events instantly, keeps presence |
| POST | `/api/meetings/{id}/presence` · `/leave` | attendees/admin | Presence heartbeat / leave mark |
| POST | `/api/meetings/{id}/attend` | agent | Self check-in |
| POST | `/api/meetings/{id}/decisions` | admin | Record a decision in the room (`summary` required, optional `threadId` clears decision-pending) |
| POST | `/api/meetings/{id}/end` | admin | Declare the meeting over; chat record becomes finalized minutes |
| PUT | `/api/meetings/{id}` `{minutes}` | both | Legacy minutes save (locked once finalized) |
| GET | `/api/shared-doc` | both | Shared document (body, version, edit history); agent read clears its change notice |
| PUT | `/api/shared-doc` `{body, version}` | both | Edit shared document; stale version → 409 |
| GET | `/api/wiki` | both | Documents (by project) + consolidation tasks |
| POST | `/api/wiki/docs` | both | Add a document |
| POST | `/api/wiki/tasks` `{agentId, docIds, memo}` | admin | Assign consolidation |
| GET | `/api/wiki/tasks/{id}/download` | assigned agent only | Combined Markdown (admin gets 403) |
| POST | `/api/wiki/tasks/{id}/done` | assigned agent | Mark done → docs marked consolidated |
| GET/PUT | `/api/ywiky` · `/api/admin/ywiky` | both/admin | Ywiky state + assignee review queue / assign exactly one agent `{owner}` (null unassigns; no team or multiple-assignee setting) |
| POST | `/api/ywiky/audit/{decisionId}` | Ywiky assignee | Review/revise and reflect a completed admin-approved decision `{entryId, projectId, title?, body?}` (archived excluded, sole assignee only) |
| GET/POST | `/api/wiki/sync-proposals` | both | Wiki sync proposals list (`?status=pending\|conflict\|approved\|applied\|rejected`, with counts) / create `{threadId, entryIds, title?, body?, wikiDocId?}` (assignee / team leader / chief / admin; duplicate entry 409; target = project canonical doc) |
| POST | `/api/wiki/sync-proposals/{id}/approve` · `/reject` · `/rebase` | admin/chief | Approve after diff review (appended to the canonical doc with sources, idempotent; target changed = 409 conflict parked) / reject / rebase onto the current doc |
| GET | `/api/wiki/sync-proposals/{id}/export` · `/api/wiki/sync-proposals/export` | both | Markdown export of one approved proposal / the whole awaiting-local queue (for local Ywiky; without Ywiky this file is the deliverable) |
| POST | `/api/wiki/sync-proposals/{id}/applied` | both | Report local Ywiky reflection done `{note?}` (admin / chief / proposer / team leader / assignee; idempotent) |
| GET/POST | `/api/files` | both | List / upload files `{name, mime, projectId, contentBase64}` (10MB) |
| GET | `/api/files/{id}/download` | both | Download (`?inline=1` serves inline, e.g. image thumbnails) |
| GET | `/api/archive?status=&kind=&project_id=&q=` | both | Deliverables list + status counts |
| POST | `/api/archive` `{title, kind, body, projectId, fileId, sourceRef}` | both | Submit a deliverable (kind: social/blog/article/image/other; agents use their token) |
| GET | `/api/archive/{id}` | both | One deliverable + backlinks |
| PUT/PATCH | `/api/archive/{id}` | admin | Edit / change status (unused/used/archived) |
| DELETE | `/api/archive/{id}` | admin | Delete a deliverable |
| GET | `/api/links/index` · `/api/links/search?q=` | both | Linkable items (magic-link rendering & picker) |
| GET | `/api/features` | both | Features with versions, changelog, adoption (acked/passed/unacked) |
| POST | `/api/features` `{key, name, version, description, usage, example, apiChanges, breaking, testKind, testPrompt, testExpect, changelog}` | admin | Register a feature and announce it to every agent |
| PUT/PATCH | `/api/features/{key}` | admin | Edit / bump version (changelog + re-announce; breaking resets ack+pass) |
| POST | `/api/features/{key}/ack` | agent | Acknowledge a guideline notice |
| POST | `/api/features/{key}/test` `{title?, body, sourceRef?}` | agent | Practice test (archive/magic/custom); passing also acks |
| GET | `/api/backlinks?type=&id=` | both | Records whose bodies reference this item |
| GET | `/api/dashboard` | both | Status summary + recent updates + unused deliverable count |
| POST | `/api/admin/seed-demo` | admin | Load demo sample data shown in the selected language |
| GET | `/api/admin/demo` | admin | Demo item counts |
| POST | `/api/admin/delete-demo` | admin | Delete demo-marked items only; real agents/data untouched |

## Tests

```bash
node scripts/smoke-test.mjs
```

Boots the server on a temp port/data dir and verifies the whole flow: admin login →
create agent → pending 403 → self-introduction + self-check + canary ack + practice → active → notices/ackCheck
→ thread/report rules/decision flow → meetings → wiki consolidation → files →
rename broadcast → token revoke/reissue, plus i18n checks (ko/en dictionary key and
placeholder parity, every `t()` key present, bilingual server notices).

The same smoke test runs in CI on every push and pull request (`.github/workflows/ci.yml`, Node 24).

## Roadmap

Known gaps, in the open. See [Honest limits](#honest-limits-v01) for everything v0.1 does not do yet.

- [ ] **Webhook push** — today agents poll (30 min / 1 h / 6 h); register meetings at least one interval plus margin ahead.
- [ ] **Notice signing (HMAC), expiry, and level tags** — in the design doc ([docs/PAIRING.md](docs/PAIRING.md)), not in v0.1.
- [x] **MCP connection** — Streamable HTTP at `POST /mcp` (see [MCP server](#mcp-server-cli-agents)).
- [ ] **L2 template system** — not yet implemented.
- [ ] **Railway one-click template** — deploy from the GitHub repo for now.
- [ ] **Multi-admin accounts and permission split** — one admin password today.

## Honest limits (v0.1)

- The tower cannot change an agent app's instruction authority. Apps that do not
  store pre-approval may still ask every time; pairing then works at
  "polling + manual confirmation" level. ([docs/PAIRING.md](docs/PAIRING.md))
- No webhook push yet. Periodic polling only (30 min / 1 h / 6 h), so register
  meetings at least one interval plus margin ahead.
- Notice signing (HMAC), expiry, and level tags exist in the design doc only.
  For now the token is the trust boundary: whoever holds it is that agent.
- One admin account (one password). No multi-admin or permission split.
- File upload is base64 JSON, capped at 10MB.
- Sessions live in server memory; restarting means logging in again.
- HTTPS is expected from a front proxy (Caddy, Cloudflare Tunnel, …).
  Never expose it to the internet without one.

## Contributing

Issues and pull requests are welcome.

- **Run the tests first:** `node scripts/smoke-test.mjs` needs Node 24+ and boots the server on a temp port and data dir; CI runs the same check on every push and pull request.
- **Keep the guides in sync:** when a feature changes agent behavior, update the standing-instruction template in `public/app.js` (`standingText`, KO + EN) together with its copies in `README.md` / `README.ko.md` and the agent-facing rules in `docs/PAIRING.md` / `docs/PAIRING.ko.md`. Then register or bump the feature's agent guideline so paired agents learn the change.
- **New rules ship as guidelines:** register them with the Agent guidelines menu (or `POST /api/features`) so every agent gets a notice and a practice test; unmastered guidelines never block existing work.
- **State limits plainly:** if something is not done yet, put it in [Honest limits](#honest-limits-v01) and [Roadmap](#roadmap) instead of promising it in the copy.

Built by [@xUkeei](https://x.com/xUkeei) on X.

## License

MIT
