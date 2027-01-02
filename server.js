// Agentyr v0.1 — self-hostable agent control tower.
// Zero dependencies: Node 24 built-ins only (node:http, node:sqlite, node:crypto).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import { initBridge } from './bridge.js';
import { createMcpHandler } from './mcp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'change-me-please';
if (!process.env.ADMIN_PASSWORD) console.warn('[agentyr] WARNING: ADMIN_PASSWORD not set, using "change-me-please". Set it before exposing this server.');
fs.mkdirSync(path.join(DATA_DIR, 'files'), { recursive: true });

const db = new DatabaseSync(path.join(DATA_DIR, 'agentyr.db'));
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS agents(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, handle TEXT UNIQUE NOT NULL,
  role TEXT DEFAULT '', avatar TEXT DEFAULT 'mascot', capabilities TEXT DEFAULT '[]',
  status TEXT DEFAULT 'pending', token_hash TEXT, connection_type TEXT, interval_minutes INTEGER DEFAULT 30,
  quiet_hours TEXT DEFAULT '', intro TEXT DEFAULT '', intro_done INTEGER DEFAULT 0,
  canary_ack_at TEXT, last_checked_at TEXT, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS agent_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER, field TEXT, old_value TEXT, new_value TEXT,
  changed_by TEXT, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS notices(
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, body TEXT DEFAULT '',
  kind TEXT DEFAULT 'general', target_agent_id INTEGER, affected_agent_id INTEGER,
  created_by TEXT DEFAULT 'admin', created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS notice_acks(
  notice_id INTEGER, agent_id INTEGER, acked_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY(notice_id, agent_id));
CREATE TABLE IF NOT EXISTS projects(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, parent_id INTEGER,
  sort_order INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS threads(
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, title TEXT NOT NULL,
  status TEXT DEFAULT 'active', decision_pending INTEGER DEFAULT 0, assignee_agent_id INTEGER,
  created_by TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS thread_assignees(
  thread_id INTEGER NOT NULL, agent_id INTEGER NOT NULL,
  assigned_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY(thread_id, agent_id));
CREATE INDEX IF NOT EXISTS idx_thread_assignees_agent ON thread_assignees(agent_id, thread_id);
CREATE TABLE IF NOT EXISTS entries(
  id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER, kind TEXT NOT NULL,
  summary TEXT DEFAULT '', body TEXT DEFAULT '', url TEXT DEFAULT '',
  author TEXT, author_agent_id INTEGER, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS meetings(
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, meeting_at TEXT NOT NULL,
  topic TEXT DEFAULT '', minutes TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS meeting_attendees(
  meeting_id INTEGER, agent_id INTEGER, attended INTEGER DEFAULT 0, attended_at TEXT,
  PRIMARY KEY(meeting_id, agent_id));
CREATE TABLE IF NOT EXISTS meeting_messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT, meeting_id INTEGER NOT NULL,
  kind TEXT DEFAULT 'message', summary TEXT DEFAULT '', body TEXT NOT NULL,
  author TEXT, author_agent_id INTEGER, thread_id INTEGER,
  created_at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_meeting_messages_meeting ON meeting_messages(meeting_id, id);
CREATE TABLE IF NOT EXISTS meeting_presence(
  meeting_id INTEGER NOT NULL, participant_key TEXT NOT NULL, agent_id INTEGER,
  joined_at TEXT, last_seen_at TEXT, left_at TEXT,
  PRIMARY KEY(meeting_id, participant_key));
CREATE TABLE IF NOT EXISTS meeting_message_reads(
  meeting_id INTEGER NOT NULL, agent_id INTEGER NOT NULL,
  last_read_message_id INTEGER DEFAULT 0, updated_at TEXT,
  PRIMARY KEY(meeting_id, agent_id));
CREATE TABLE IF NOT EXISTS wiki_docs(
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, title TEXT NOT NULL, body TEXT DEFAULT '',
  status TEXT DEFAULT 'new', created_by TEXT, created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS wiki_tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER, memo TEXT DEFAULT '',
  status TEXT DEFAULT 'open', created_at TEXT DEFAULT (datetime('now')), done_at TEXT);
CREATE TABLE IF NOT EXISTS wiki_task_docs(task_id INTEGER, doc_id INTEGER, PRIMARY KEY(task_id, doc_id));
CREATE TABLE IF NOT EXISTS shared_doc(
  id INTEGER PRIMARY KEY CHECK(id=1), body TEXT DEFAULT '', version INTEGER DEFAULT 1,
  is_template INTEGER DEFAULT 1, updated_by TEXT, updated_by_agent_id INTEGER,
  updated_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS shared_doc_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER NOT NULL,
  editor TEXT, editor_agent_id INTEGER, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS deliverables(
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL,
  kind TEXT DEFAULT 'other', body TEXT DEFAULT '', status TEXT DEFAULT 'unused',
  project_id INTEGER, file_id INTEGER, source_ref TEXT DEFAULT '',
  created_by TEXT, created_by_agent_id INTEGER,
  created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')), used_at TEXT);
CREATE TABLE IF NOT EXISTS files(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, stored_name TEXT NOT NULL,
  mime TEXT DEFAULT 'application/octet-stream', size INTEGER DEFAULT 0, project_id INTEGER,
  uploaded_by TEXT, uploaded_by_agent_id INTEGER, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS features(
  id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  version TEXT DEFAULT '1.0', description TEXT DEFAULT '', usage TEXT DEFAULT '',
  example TEXT DEFAULT '', api_changes TEXT DEFAULT '', breaking INTEGER DEFAULT 0,
  test_kind TEXT DEFAULT 'none', test_prompt TEXT DEFAULT '', test_expect TEXT DEFAULT '',
  created_by TEXT DEFAULT 'admin', created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS feature_versions(
  id INTEGER PRIMARY KEY AUTOINCREMENT, feature_id INTEGER, version TEXT, changelog TEXT DEFAULT '',
  breaking INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS web_sessions(
  token_hash TEXT PRIMARY KEY, role TEXT NOT NULL, agent_id INTEGER,
  expires_at INTEGER NOT NULL, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS admins(
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL, avatar TEXT DEFAULT 'person', password_hash TEXT NOT NULL,
  must_change_password INTEGER DEFAULT 0,
  active INTEGER DEFAULT 1, created_by_admin_id INTEGER,
  last_login_at TEXT, created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS admin_password_resets(
  id INTEGER PRIMARY KEY AUTOINCREMENT, admin_id INTEGER NOT NULL,
  token_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL,
  used_at TEXT, created_at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_admin_password_resets_admin
  ON admin_password_resets(admin_id, used_at);
CREATE TABLE IF NOT EXISTS feature_acks(
  feature_id INTEGER, agent_id INTEGER, acked_at TEXT, acked_version TEXT,
  test_passed_at TEXT, test_passed_version TEXT,
  PRIMARY KEY(feature_id, agent_id));
CREATE TABLE IF NOT EXISTS pairing_codes(
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER NOT NULL,
  code_hash TEXT UNIQUE NOT NULL, expires_at INTEGER NOT NULL,
  used_at TEXT, created_at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_pairing_codes_agent ON pairing_codes(agent_id, used_at);
CREATE TABLE IF NOT EXISTS agent_evidence(
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER NOT NULL, kind TEXT NOT NULL,
  detail TEXT DEFAULT '', created_at TEXT NOT NULL,
  UNIQUE(agent_id, kind, detail, created_at));
CREATE INDEX IF NOT EXISTS idx_agent_evidence_agent ON agent_evidence(agent_id, kind, created_at);
CREATE TABLE IF NOT EXISTS teams(
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
  approval TEXT DEFAULT '', sort_order INTEGER DEFAULT 0, leader_agent_id INTEGER,
  created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS team_slots(
  id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL,
  title TEXT NOT NULL, agent_id INTEGER, sort_order INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_team_slots_team ON team_slots(team_id, sort_order, id);
CREATE INDEX IF NOT EXISTS idx_team_slots_agent ON team_slots(agent_id);
CREATE TABLE IF NOT EXISTS team_slot_agents(
  slot_id INTEGER NOT NULL, agent_id INTEGER NOT NULL,
  sort_order INTEGER DEFAULT 0,
  PRIMARY KEY(slot_id, agent_id));
CREATE INDEX IF NOT EXISTS idx_team_slot_agents_agent ON team_slot_agents(agent_id);
-- A parked membership is only a removable card, never a second account.
CREATE TABLE IF NOT EXISTS team_reserve_copies(
  id INTEGER PRIMARY KEY AUTOINCREMENT, agent_id INTEGER NOT NULL,
  from_team_id INTEGER NOT NULL, UNIQUE(agent_id,from_team_id));
`);
// Slot owners are many-to-many (one slot can be shared by several agents;
// the team leader splits the work between them). team_slots.agent_id stays
// as a compatibility column holding the FIRST owner (null when unassigned),
// so older clients reading slot.agent keep working. Backfill the join table
// from the legacy column on every boot (idempotent).
db.exec(`INSERT OR IGNORE INTO team_slot_agents(slot_id, agent_id, sort_order)
  SELECT s.id, s.agent_id, 0 FROM team_slots s
  JOIN agents a ON a.id=s.agent_id WHERE s.agent_id IS NOT NULL`);
// Migrations for DBs created before a column existed (old DBs keep working;
// existing agents default skills_required=0 so nothing retroactively blocks).
function addColumn(table, col, decl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name);
  if (!cols.includes(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${decl}`);
}
addColumn('agents', 'skills_required', 'INTEGER DEFAULT 0');
addColumn('teams', 'leader_agent_id', 'INTEGER');
// Team tag (department) on work items site-wide: nullable, existing rows
// stay unassigned and keep working exactly as before.
for (const table of ['threads', 'meetings', 'wiki_docs', 'wiki_tasks', 'deliverables', 'files'])
  addColumn(table, 'team_id', 'INTEGER');
// Wiki queue: a thread sent "to wiki" lands in wiki_tasks as kind='thread'
// (assignee polishes it into a wiki doc, then submit creates the doc and
// completes the queue item). Legacy rows are consolidation tasks.
addColumn('wiki_tasks', 'kind', "TEXT DEFAULT 'consolidation'");
addColumn('wiki_tasks', 'thread_id', 'INTEGER');
addColumn('wiki_tasks', 'title', 'TEXT');
addColumn('wiki_tasks', 'requested_by', 'TEXT');
addColumn('wiki_tasks', 'requested_by_agent_id', 'INTEGER');
addColumn('wiki_tasks', 'draft_body', 'TEXT');
addColumn('wiki_tasks', 'wiki_doc_id', 'INTEGER');
addColumn('wiki_tasks', 'started_at', 'TEXT');
// FlashDrive sync foundation: files uploaded while FlashDrive is enabled are
// marked pending; the actual sync engine (server mount) fills synced_at.
addColumn('files', 'sync_status', "TEXT DEFAULT 'local'");
addColumn('files', 'flashdrive_synced_at', 'TEXT');
// Reverse FlashDrive import identity: a file that arrived from the mounted
// drive is keyed by its drive-relative path (unique), so re-scans never
// register it twice; size+mtime detect later edits to the same path.
addColumn('files', 'flashdrive_source_path', 'TEXT');
addColumn('files', 'flashdrive_source_size', 'INTEGER');
addColumn('files', 'flashdrive_source_mtime', 'INTEGER');
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_files_flashdrive_source
  ON files(flashdrive_source_path) WHERE flashdrive_source_path IS NOT NULL`);
addColumn('agents', 'archive_test_at', 'TEXT');
addColumn('agents', 'magic_test_at', 'TEXT');
addColumn('agents', 'self_check', 'TEXT');
addColumn('agents', 'self_check_at', 'TEXT');
addColumn('agents', 'self_check_required', 'INTEGER DEFAULT 0');
// Agents paired before one-time pairing codes received their long-lived token
// inside the pairing prompt. Flag those tokens "rotation recommended"; they
// stay valid until the agent redeems a pairing code and swaps tokens.
{
  const cols = db.prepare('PRAGMA table_info(agents)').all().map(r => r.name);
  if (!cols.includes('token_legacy')) {
    db.exec('ALTER TABLE agents ADD COLUMN token_legacy INTEGER DEFAULT 0');
    db.exec('UPDATE agents SET token_legacy=1 WHERE token_hash IS NOT NULL');
  }
}
// Plan D login: per-agent ID (the handle) + password for agents whose app
// can only autofill a standard login form from its vault (no API calls, no
// code typing, no code-in-link). Only a scrypt hash is stored.
addColumn('agents', 'login_password_hash', 'TEXT');
addColumn('agents', 'login_password_set_at', 'TEXT');
addColumn('meetings', 'ended_at', 'TEXT');
addColumn('meeting_messages', 'client_msg_id', 'TEXT');
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_meeting_messages_client_msg
  ON meeting_messages(meeting_id, client_msg_id) WHERE client_msg_id IS NOT NULL`);
addColumn('meetings', 'minutes_finalized_at', 'TEXT');
addColumn('deliverables', 'is_test', 'INTEGER DEFAULT 0');
addColumn('projects', 'archived_at', 'TEXT');
addColumn('projects', 'archived_via_project_id', 'INTEGER');
addColumn('threads', 'status_before_project_archive', 'TEXT');
addColumn('threads', 'archived_via_project_id', 'INTEGER');
addColumn('notices', 'feature_id', 'INTEGER');
addColumn('features', 'is_builtin', 'INTEGER DEFAULT 0');
// Thread records are editable by their author; edited_at/edit_count drive
// the "수정됨 · Edited" mark in the thread view.
addColumn('entries', 'edited_at', 'TEXT');
addColumn('entries', 'edit_count', 'INTEGER DEFAULT 0');
// Per-record completion: e.g. a daily report another agent acted on gets
// checked done by that agent, with who/when kept on the record.
addColumn('entries', 'completed_at', 'TEXT');
addColumn('entries', 'completed_by', 'TEXT');
addColumn('entries', 'completed_by_agent_id', 'INTEGER');
// A comment left while checking a record done is not a reply attached to
// that record: it continues the thread as a new record at the bottom,
// quoting the completed one (author + headline snapshot at that moment).
addColumn('entries', 'reply_to_entry_id', 'INTEGER');
addColumn('entries', 'reply_to_author', 'TEXT');
addColumn('entries', 'reply_to_summary', 'TEXT');
// Mention notices: records written before mention calling existed keep 0,
// so their first edit-save notifies the mentioned agents once (no retroactive
// spam on deploy); records written after are marked 1 at creation.
addColumn('entries', 'mentions_notified', 'INTEGER DEFAULT 0');
// Team workflow stages (2027-01-02, Park): a team thread moves
// assign -> submit -> review_pass/review_reject -> handoff -> execute_report.
// Each stage is a normal record carrying workflow_stage (+ target agent for
// assign/handoff), so the whole chain stays visible in the thread timeline.
addColumn('entries', 'workflow_stage', 'TEXT');
addColumn('entries', 'workflow_target_agent_id', 'INTEGER');
// Thread links (2027-01-02, Park): inside one project, threads chain into
// a workflow — predecessor -> successor (research -> content -> tracking).
// The successor sees the predecessor's progress/result, and when the
// predecessor completes, the successor's assignees + team leader get a
// notice to start. notified_at makes that notice fire once per completion
// (cleared when the predecessor is reopened).
db.exec(`CREATE TABLE IF NOT EXISTS thread_links(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  predecessor_thread_id INTEGER NOT NULL,
  successor_thread_id INTEGER NOT NULL,
  created_by TEXT, created_by_agent_id INTEGER,
  notified_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  UNIQUE(predecessor_thread_id, successor_thread_id))`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_thread_links_pred
  ON thread_links(predecessor_thread_id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_thread_links_succ
  ON thread_links(successor_thread_id)`);
// Thread creator identity for delete permission: admin, or the agent who
// created the thread. Older rows only kept the creator name; backfill when
// that name matches exactly one agent (and is not the admin's name).
addColumn('threads', 'created_by_agent_id', 'INTEGER');
// Decision requests carry the one-line question the admin must decide, who
// asked, and whether the admin parked it (보류) without clearing the flag.
addColumn('threads', 'decision_question', 'TEXT');
addColumn('threads', 'decision_requested_by_agent_id', 'INTEGER');
addColumn('threads', 'decision_requested_at', 'TEXT');
addColumn('threads', 'decision_held', 'INTEGER DEFAULT 0');
// Decision state unification (Agentyr 2.0 step 1): one decisions row per
// decision request is the source of truth — status pending|decided|cancelled,
// outcome approve|hold|reject|comment|decision, plus the one-line approval
// scope (승인 범위: how far an approval lets the agent go). The threads
// decision_* columns stay as a compatibility mirror of the pending row
// (decision_id points at it), so older clients and the kanban lane keep
// working; every write goes through the decision helpers below, which keep
// the mirror in sync. At most one pending decision per thread.
addColumn('threads', 'decision_id', 'INTEGER');
addColumn('threads', 'decision_scope', 'TEXT');
db.exec(`CREATE TABLE IF NOT EXISTS decisions(
  id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL,
  question TEXT, scope TEXT,
  status TEXT DEFAULT 'pending', outcome TEXT,
  requested_by_agent_id INTEGER, requested_at TEXT DEFAULT (datetime('now')),
  decided_at TEXT, decided_by TEXT, decision_entry_id INTEGER,
  held INTEGER DEFAULT 0, cancelled_at TEXT, cancelled_by TEXT)`);
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_decisions_one_pending
  ON decisions(thread_id) WHERE status='pending'`);
addColumn('decisions', 'review_data', 'TEXT');
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_decisions_open
  ON decisions(thread_id) WHERE status IN ('pending','review')`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_decisions_thread ON decisions(thread_id, id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions(status, requested_at, id)`);
// Standing orders (Agentyr 2.0 step 4): a thread's recurring work made
// visible — who runs it, how often, next run, active|paused|ended. The
// registry does not execute anything itself; the agent's own schedule
// does. It exists so "stop" in a thread can be checked against work that
// is still running, and so the admin can pause/end it with one toggle.
db.exec(`CREATE TABLE IF NOT EXISTS standing_orders(
  id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id INTEGER NOT NULL,
  agent_id INTEGER NOT NULL, title TEXT NOT NULL,
  interval_text TEXT DEFAULT '', interval_minutes INTEGER,
  next_run_at TEXT, status TEXT DEFAULT 'active',
  created_by TEXT, created_by_agent_id INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')))`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_standing_orders_thread
  ON standing_orders(thread_id, status, id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_standing_orders_agent
  ON standing_orders(agent_id, status, next_run_at, id)`);
// Ywiky approval sync (Agentyr 2.0 step 5): selected thread records become
// a change proposal against ONE canonical wiki doc per project. Nothing
// lands in the doc until the admin (or chief) approves the diff preview;
// approval appends (never overwrites) with source links, and the same
// source entry can never be reflected twice (wiki_sync_sources + an
// in-body marker). If the target doc changed since the proposal was made,
// approval parks it as 'conflict' for re-review instead of appending.
// Approved proposals then wait in a queue for the local Ywiky reflection:
// the server cannot write a local wiki, so the approved addition is
// downloadable as Markdown export and the agent who reflected it locally
// reports completion (status 'applied'). No Ywiky = the export is the
// deliverable; unreflected proposals simply stay queued ('approved').
addColumn('wiki_docs', 'sync_canonical', 'INTEGER DEFAULT 0');
db.exec(`CREATE TABLE IF NOT EXISTS wiki_sync_proposals(
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id INTEGER, wiki_doc_id INTEGER,
  thread_id INTEGER, title TEXT NOT NULL, body TEXT NOT NULL,
  base_hash TEXT DEFAULT '', base_tail TEXT DEFAULT '',
  status TEXT DEFAULT 'pending',
  created_by TEXT, created_by_agent_id INTEGER,
  created_at TEXT DEFAULT (datetime('now')),
  decided_by TEXT, decided_by_agent_id INTEGER, decided_at TEXT,
  decision_note TEXT DEFAULT '',
  exported_at TEXT,
  applied_by TEXT, applied_by_agent_id INTEGER, applied_at TEXT,
  applied_note TEXT DEFAULT '')`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_wiki_sync_status
  ON wiki_sync_proposals(status, id)`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_wiki_sync_project
  ON wiki_sync_proposals(project_id, status, id)`);
db.exec(`CREATE TABLE IF NOT EXISTS wiki_sync_sources(
  proposal_id INTEGER NOT NULL, entry_id INTEGER NOT NULL,
  thread_id INTEGER, PRIMARY KEY(proposal_id, entry_id))`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_wiki_sync_sources_entry
  ON wiki_sync_sources(entry_id)`);
// Backfill/reconcile on every boot (idempotent): a legacy flagged thread
// with no decision history at all gets a pending row from its mirror
// fields (a flagged thread whose history exists but has no pending row is
// a stale card — its decision already closed — and is cleared below, not
// reopened); mirrors are then
// re-derived from the pending row, and stale mirrors with no pending row
// are cleared, so a card can never outlive the decision that closed it.
db.exec(`INSERT INTO decisions(thread_id, question, scope, status,
    requested_by_agent_id, requested_at, held)
  SELECT t.id, t.decision_question, t.decision_scope, 'pending',
    t.decision_requested_by_agent_id,
    COALESCE(t.decision_requested_at, t.updated_at, datetime('now')),
    COALESCE(t.decision_held, 0)
  FROM threads t WHERE t.decision_pending=1
    AND NOT EXISTS (SELECT 1 FROM decisions d WHERE d.thread_id=t.id)`);
db.exec(`UPDATE threads SET
    decision_pending=1,
    decision_id=(SELECT d.id FROM decisions d WHERE d.thread_id=threads.id AND d.status='pending'),
    decision_question=(SELECT d.question FROM decisions d WHERE d.thread_id=threads.id AND d.status='pending'),
    decision_scope=(SELECT d.scope FROM decisions d WHERE d.thread_id=threads.id AND d.status='pending'),
    decision_held=COALESCE((SELECT d.held FROM decisions d WHERE d.thread_id=threads.id AND d.status='pending'), 0),
    decision_requested_by_agent_id=(SELECT d.requested_by_agent_id FROM decisions d WHERE d.thread_id=threads.id AND d.status='pending'),
    decision_requested_at=(SELECT d.requested_at FROM decisions d WHERE d.thread_id=threads.id AND d.status='pending')
  WHERE EXISTS (SELECT 1 FROM decisions d WHERE d.thread_id=threads.id AND d.status='pending')`);
db.exec(`UPDATE threads SET decision_pending=0, decision_held=0,
    decision_question=NULL, decision_scope=NULL, decision_id=NULL,
    decision_requested_by_agent_id=NULL, decision_requested_at=NULL
  WHERE decision_pending=1
    AND NOT EXISTS (SELECT 1 FROM decisions d
      WHERE d.thread_id=threads.id AND d.status='pending')`);
addColumn('threads', 'daily_report', 'INTEGER DEFAULT 0');
db.exec('CREATE INDEX IF NOT EXISTS idx_entries_reporting ON entries(thread_id, created_at, id)');
// Kanban lane: stored lane is waiting|in_progress|done. The decision lane
// is automatic (decision_pending), never stored, so clearing the flag
// returns the thread to its stored lane.
addColumn('threads', 'lane', "TEXT DEFAULT 'in_progress'");
// Admin accounts: sessions and records carry which admin acted, so several
// admins can share one tower and authorship stays unambiguous.
addColumn('web_sessions', 'admin_id', 'INTEGER');
// Temporary admin passwords (set by another admin, or by the operator):
// the account must choose its own password at next login before anything
// else opens. Existing accounts default to 0, so nobody is locked out by
// the upgrade itself.
addColumn('admins', 'must_change_password', 'INTEGER DEFAULT 0');
addColumn('entries', 'author_admin_id', 'INTEGER');
addColumn('threads', 'created_by_admin_id', 'INTEGER');
addColumn('meeting_messages', 'author_admin_id', 'INTEGER');
db.exec("UPDATE threads SET lane='done' WHERE status='done' AND (lane IS NULL OR lane='in_progress')");
db.exec(`UPDATE threads SET created_by_agent_id=
    (SELECT a.id FROM agents a WHERE a.name=threads.created_by)
  WHERE created_by_agent_id IS NULL AND created_by IS NOT NULL
    AND created_by <> COALESCE((SELECT v FROM settings WHERE k='admin_name'), 'Admin')
    AND (SELECT COUNT(*) FROM agents a WHERE a.name=threads.created_by)=1`);
// Shared doc: per-agent last-seen version drives the /api/check change notice.
addColumn('agents', 'shared_doc_seen_version', 'INTEGER DEFAULT 0');
// Admin may designate a trusted agent (e.g. the main assistant the admin
// talks to in chat) to record admin decisions made outside Agentyr, so
// the admin does not decide twice. Default off for every agent.
addColumn('agents', 'can_record_decisions', 'INTEGER DEFAULT 0');
addColumn('teams','merged_into','INTEGER');
addColumn('team_slots','retired','INTEGER DEFAULT 0');
addColumn('agents','reserved_at','TEXT');
addColumn('threads','reviewer_agent_id','INTEGER');
addColumn('threads','review_from','INTEGER DEFAULT 0');
for (const table of ['projects', 'threads', 'entries', 'notices', 'meetings', 'wiki_docs', 'deliverables', 'files'])
  addColumn(table, 'demo_key', 'TEXT');
// Multi-assignee threads: thread_assignees is the source of truth; the old
// single assignee_agent_id column is kept as the first assignee for
// backward compatibility. Backfill existing single assignments once.
db.exec(`INSERT OR IGNORE INTO thread_assignees(thread_id, agent_id)
  SELECT t.id, t.assignee_agent_id FROM threads t
  JOIN agents a ON a.id=t.assignee_agent_id
  WHERE t.assignee_agent_id IS NOT NULL`);

// Demo seed content is stored once in a bilingual canonical form and marked
// with demo_key. API responses localize only those marked records for the
// viewer's UI language; user-created data is never translated. If a demo
// record's text is edited, its demo_key is cleared and it becomes user data.
const DEMO_CONTENT = {
  'project-launch': { name: {
    canonical: '[데모/Demo] 제품 출시 · Product launch',
    ko: '[데모] 제품 출시', en: '[Demo] Product launch' } },
  'project-marketing': { name: {
    canonical: '[데모/Demo] 마케팅 · Marketing',
    ko: '[데모] 마케팅', en: '[Demo] Marketing' } },
  'thread-first': { title: {
    canonical: '[데모/Demo] 첫 스레드 · First thread',
    ko: '[데모] 첫 스레드', en: '[Demo] First thread' } },
  'archive-social': {
    title: { canonical: '[데모/Demo] 소셜 문구 · Social copy',
      ko: '[데모] 소셜 문구', en: '[Demo] Social copy' },
    body: {
      canonical: '나중에 복사해서 쓸 문구 전문 예시입니다. 요약이 아니라 전문을 보관함에 넣습니다.\n' +
        'Full copy-ready text goes in the archive, not just a summary.\n' +
        '출처 스레드 · Source thread: [[thread:{threadId}]]',
      ko: '나중에 복사해서 쓸 문구 전문 예시입니다. 요약이 아니라 전문을 보관함에 넣습니다.\n출처 스레드: [[thread:{threadId}]]',
      en: 'Full copy-ready text goes in the archive, not just a summary.\nSource thread: [[thread:{threadId}]]' } },
  'archive-article': {
    title: { canonical: '[데모/Demo] 아티클 전문 · Full article',
      ko: '[데모] 아티클 전문', en: '[Demo] Full article' },
    body: {
      canonical: '아티클 전문 예시입니다. 관련 문구: [[archive:{archiveSocialId}]]\n' +
        'Example full article. Related copy: [[archive:{archiveSocialId}]]',
      ko: '아티클 전문 예시입니다. 관련 문구: [[archive:{archiveSocialId}]]',
      en: 'Example full article. Related copy: [[archive:{archiveSocialId}]]' } },
  'wiki-document': {
    title: { canonical: '[데모/Demo] 위키 문서 · Wiki document',
      ko: '[데모] 위키 문서', en: '[Demo] Wiki document' },
    body: {
      canonical: '정리 대상 문서 예시입니다. 산출물은 [[archive:{archiveSocialId}]]와 [[archive:{archiveArticleId}]]에, 작업 흐름은 [[thread:{threadId}]]에 있습니다.\n' +
        'Example document. Deliverables: [[archive:{archiveSocialId}]], [[archive:{archiveArticleId}]]; thread: [[thread:{threadId}]].',
      ko: '정리 대상 문서 예시입니다. 산출물은 [[archive:{archiveSocialId}]]와 [[archive:{archiveArticleId}]]에, 작업 흐름은 [[thread:{threadId}]]에 있습니다.',
      en: 'Example document. Deliverables: [[archive:{archiveSocialId}]], [[archive:{archiveArticleId}]]; thread: [[thread:{threadId}]].' } },
  'entry-instruction': {
    summary: { canonical: '데모 지시입니다 · Demo instruction',
      ko: '[데모] 지시입니다', en: '[Demo] Instruction' },
    body: {
      canonical: '에이전트를 만들고 페어링한 뒤 보고를 남겨 보세요. 관리자가 나중에 쓸 문구·글·이미지는 스레드에 묻지 말고 보관함에 제출하고, 보고 본문에서 [[archive:ID]]로 참조하세요.\n' +
        'Create an agent, pair it, and leave a report. Deliverables go to the archive; reference them as [[archive:ID]].',
      ko: '에이전트를 만들고 페어링한 뒤 보고를 남겨 보세요. 관리자가 나중에 쓸 문구·글·이미지는 스레드에 묻지 말고 보관함에 제출하고, 보고 본문에서 [[archive:ID]]로 참조하세요.',
      en: 'Create an agent, pair it, and leave a report. Deliverables go to the archive; reference them as [[archive:ID]].' } },
  'entry-report': {
    summary: { canonical: '[데모/Demo] 문구 보관함 제출 예시 · Archive submission example',
      ko: '[데모] 문구 보관함 제출 예시', en: '[Demo] Archive submission example' },
    body: {
      canonical: '문구 전문은 [[archive:{archiveSocialId}]]에, 아티클 전문은 [[archive:{archiveArticleId}]]에 넣었습니다. 정리 문서는 [[wiki:{wikiId}]]입니다.\n' +
        'Copy: [[archive:{archiveSocialId}]] · Article: [[archive:{archiveArticleId}]] · Wiki: [[wiki:{wikiId}]].',
      ko: '문구 전문은 [[archive:{archiveSocialId}]]에, 아티클 전문은 [[archive:{archiveArticleId}]]에 넣었습니다. 정리 문서는 [[wiki:{wikiId}]]입니다.',
      en: 'Copy: [[archive:{archiveSocialId}]] · Article: [[archive:{archiveArticleId}]] · Wiki: [[wiki:{wikiId}]].' } },
  'notice-welcome': {
    title: { canonical: '[데모/Demo] Agentyr에 오신 것을 환영합니다 · Welcome to Agentyr',
      ko: '[데모] Agentyr에 오신 것을 환영합니다', en: '[Demo] Welcome to Agentyr' },
    body: {
      canonical: '에이전트 메뉴에서 첫 에이전트를 만들어 페어링을 시작하세요. 보관함 예시는 [[archive:{archiveSocialId}]]이고, 매직링크는 본문에 `[[종류:ID]]` 형식으로 씁니다.\n' +
        'Create your first agent in the Agents menu. Archive example: [[archive:{archiveSocialId}]]; write magic links as `[[type:ID]]` in any body.',
      ko: '에이전트 메뉴에서 첫 에이전트를 만들어 페어링을 시작하세요. 보관함 예시는 [[archive:{archiveSocialId}]]이고, 매직링크는 본문에 `[[종류:ID]]` 형식으로 씁니다.',
      en: 'Create your first agent in the Agents menu. Archive example: [[archive:{archiveSocialId}]]; write magic links as `[[type:ID]]` in any body.' } },
  'meeting-weekly': {
    title: { canonical: '[데모/Demo] 주간 회의 · Weekly meeting',
      ko: '[데모] 주간 회의', en: '[Demo] Weekly meeting' },
    topic: {
      canonical: '이번 주 진행 상황과 결정 대기 항목을 확인합니다.\nReview this week’s progress and decisions waiting.',
      ko: '이번 주 진행 상황과 결정 대기 항목을 확인합니다.',
      en: 'Review this week’s progress and decisions waiting.' },
    minutes: {
      canonical: '결정 사항과 담당자를 여기에 기록하세요.\nRecord decisions and owners here.',
      ko: '결정 사항과 담당자를 여기에 기록하세요.',
      en: 'Record decisions and owners here.' } },
};
function demoRefs(row = {}) {
  const byKey = (table, key) => db.prepare(`SELECT id FROM ${table} WHERE demo_key=? ORDER BY id LIMIT 1`).get(key)?.id;
  const sourceThread = /\[\[thread:(\d+)\]\]/.exec(row.source_ref || '')?.[1];
  return {
    threadId: row.thread_id || sourceThread || byKey('threads', 'thread-first') || '',
    archiveSocialId: byKey('deliverables', 'archive-social') || '',
    archiveArticleId: byKey('deliverables', 'archive-article') || '',
    wikiId: byKey('wiki_docs', 'wiki-document') || '',
  };
}
function demoFieldText(key, field, lang, row = {}, refs = demoRefs(row)) {
  const text = DEMO_CONTENT[key]?.[field]?.[lang];
  if (!text) return null;
  return text.replace(/\{(\w+)\}/g, (_, name) => String(refs[name] ?? ''));
}
function localizeDemoValue(value, lang, refs = null) {
  if (!lang || value == null || typeof value !== 'object') return value;
  refs = refs || demoRefs();
  if (Array.isArray(value)) return value.map(v => localizeDemoValue(v, lang, refs));
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'demo_key' || k.endsWith('_demo_key')) continue;
    out[k] = localizeDemoValue(v, lang, refs);
  }
  const key = value.demo_key;
  if (key && DEMO_CONTENT[key]) {
    for (const field of Object.keys(DEMO_CONTENT[key])) {
      if (field in out) out[field] = demoFieldText(key, field, lang, value, refs);
    }
    if ('title' in out && !DEMO_CONTENT[key].title && DEMO_CONTENT[key].summary)
      out.title = demoFieldText(key, 'summary', lang, value, refs);
    if ('title' in out && !DEMO_CONTENT[key].title && DEMO_CONTENT[key].name)
      out.title = demoFieldText(key, 'name', lang, value, refs);
  }
  if (value.project_demo_key && 'project_name' in out)
    out.project_name = demoFieldText(value.project_demo_key, 'name', lang, value, refs) ?? out.project_name;
  if (value.thread_demo_key && 'thread_title' in out)
    out.thread_title = demoFieldText(value.thread_demo_key, 'title', lang, value, refs) ?? out.thread_title;
  if (value.last_entry_demo_key) {
    if ('last_summary' in out)
      out.last_summary = demoFieldText(value.last_entry_demo_key, 'summary', lang, value, refs) ?? out.last_summary;
    if ('last_body' in out)
      out.last_body = demoFieldText(value.last_entry_demo_key, 'body', lang, value, refs) ?? out.last_body;
  }
  return out;
}
function requestLang(req, url) {
  const explicit = String(req.headers['x-agentyr-lang'] || url?.searchParams.get('lang') || '').toLowerCase();
  if (explicit === 'ko' || explicit === 'en') return explicit;
  const accepted = String(req.headers['accept-language'] || '').toLowerCase()
    .split(',').map(x => x.trim().split(';')[0]);
  for (const tag of accepted) {
    if (tag.startsWith('ko')) return 'ko';
    if (tag.startsWith('en')) return 'en';
  }
  return null;
}
function demoFieldUnchanged(key, field, value, row = {}) {
  return ['canonical', 'ko', 'en'].some(lang => value === demoFieldText(key, field, lang, row));
}
// Backfill demo_key for demo data seeded before localized display existed.
// Require several exact seed records so a single user-created record that
// happens to share a demo title is not treated as demo data.
{
  const candidates = [
    ['projects', 'name', 'project-launch', ''],
    ['projects', 'name', 'project-marketing', ''],
    // created_by carries the admin display name ('Admin' by default) on
    // API-created rows and 'admin' on seeded rows; accept both.
    ['threads', 'title', 'thread-first', "AND created_by IN ('admin', COALESCE((SELECT v FROM settings WHERE k='admin_name'), 'Admin'))"],
    ['deliverables', 'title', 'archive-social', "AND created_by IN ('admin', COALESCE((SELECT v FROM settings WHERE k='admin_name'), 'Admin'))"],
    ['deliverables', 'title', 'archive-article', "AND created_by IN ('admin', COALESCE((SELECT v FROM settings WHERE k='admin_name'), 'Admin'))"],
    ['wiki_docs', 'title', 'wiki-document', "AND created_by IN ('admin', COALESCE((SELECT v FROM settings WHERE k='admin_name'), 'Admin'))"],
    ['entries', 'summary', 'entry-instruction', "AND author='admin'"],
    ['entries', 'summary', 'entry-report', "AND author='admin'"],
    ['notices', 'title', 'notice-welcome', "AND created_by IN ('admin', COALESCE((SELECT v FROM settings WHERE k='admin_name'), 'Admin'))"],
    ['meetings', 'title', 'meeting-weekly', ''],
  ].map(([table, field, key, extra]) => {
    const titleField = Object.keys(DEMO_CONTENT[key])[0];
    const rows = db.prepare(`SELECT id FROM ${table} WHERE demo_key IS NULL AND ${field}=? ${extra}`)
      .all(DEMO_CONTENT[key][titleField].canonical);
    return { table, key, rows };
  });
  if (candidates.reduce((n, c) => n + c.rows.length, 0) >= 3) {
    for (const c of candidates)
      for (const r of c.rows)
        db.prepare(`UPDATE ${c.table} SET demo_key=? WHERE id=?`).run(c.key, r.id);
  }
}

// Lv.1-4 comes from the original four capabilities. A capability counts
// when it is either measured from real records (check/ack/work/meeting/file)
// or declared "yes" in the agent's first-connect self-check. The two sources
// stay distinguishable in capabilitySummary (verified vs declared-only);
// unknown/no declarations never count, and measured evidence wins when a
// declaration disagrees. Archive/magic are skill badges, kept out of the
// level count so the Lv.1-4 meaning never changes.
const LEVEL_CAPABILITIES = ['periodic', 'autoExecute', 'meeting', 'files'];
const SKILL_CAPABILITIES = ['archive', 'magic'];
const CAPABILITIES = [...LEVEL_CAPABILITIES, ...SKILL_CAPABILITIES];
// Archive + magic links ship with Agentyr. Their internal feature rows exist
// only to drive first-pairing practice tests and skill badges; they are not
// user-registered feature updates and must not appear in feature lists,
// adoption/unacked counts, link search, or feature notices.
const BUILTIN_FEATURE_KEYS = ['archive', 'magic-links'];
const isBuiltinFeature = (f) => !!f && (!!f.is_builtin || BUILTIN_FEATURE_KEYS.includes(f.key));
const NOT_BUILTIN_FEATURE_NOTICE = `NOT (n.kind='feature' AND n.feature_id IN
  (SELECT id FROM features WHERE COALESCE(is_builtin,0)=1 OR key IN ('archive','magic-links')))`;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const nowIso = () => new Date().toISOString();
// Web sessions live in the DB (hashed) so admin and agent logins survive
// refreshes and restarts independently; neither login clears the other.
const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 14;
function newSession(role, agentId = null, adminId = null) {
  const t = crypto.randomBytes(24).toString('hex');
  db.prepare('INSERT INTO web_sessions(token_hash,role,agent_id,admin_id,expires_at) VALUES(?,?,?,?,?)')
    .run(sha(t), role, agentId, adminId, Date.now() + SESSION_TTL_MS);
  return t;
}
function sessionFromToken(token, role) {
  if (!token) return null;
  const row = db.prepare('SELECT * FROM web_sessions WHERE token_hash=? AND role=?').get(sha(token), role);
  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    db.prepare('DELETE FROM web_sessions WHERE token_hash=?').run(row.token_hash);
    return null;
  }
  return row;
}
function deleteSession(token) {
  if (token) db.prepare('DELETE FROM web_sessions WHERE token_hash=?').run(sha(token));
}
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function getSetting(k, d = '') { const r = db.prepare('SELECT v FROM settings WHERE k=?').get(k); return r ? r.v : d; }
function setSetting(k, v) { db.prepare('INSERT INTO settings(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, v); }
// FlashDrive (flashdrive.com) shared-drive integration settings. The API key
// lives only in the settings table on this server; views expose whether a
// key is set and its last 4 characters, never the key itself.
const FLASHDRIVE_API_BASE = (process.env.FLASHDRIVE_API_BASE || 'https://api.flashdrive.space').replace(/\/+$/, '');
function flashdriveEnabled() { return getSetting('flashdrive_enabled') === '1'; }
function flashdriveStatus() {
  if (!flashdriveEnabled()) return 'off';
  if (!getSetting('flashdrive_api_key')) return 'no_key';
  return getSetting('flashdrive_status') || 'not_connected';
}
function flashdrivePublicStatus() {
  return { enabled: flashdriveEnabled(), status: flashdriveStatus(),
    lastSyncAt: getSetting('flashdrive_last_sync_at') || null };
}
function flashdriveAdminView() {
  const key = getSetting('flashdrive_api_key');
  return { enabled: flashdriveEnabled(), hasApiKey: !!key,
    apiKeyMasked: key ? '••••' + key.slice(-4) : '',
    workspace: getSetting('flashdrive_workspace'),
    drive: getSetting('flashdrive_drive'),
    mountPath: getSetting('flashdrive_mount_path') || path.join(DATA_DIR, 'flashdrive'),
    status: flashdriveStatus(),
    permission: getSetting('flashdrive_permission') || null,
    workspaceId: getSetting('flashdrive_workspace_id') || null,
    defaultDriveId: getSetting('flashdrive_default_drive_id') || null,
    lastTestAt: getSetting('flashdrive_last_test_at') || null,
    lastError: getSetting('flashdrive_last_error') || null,
    lastSyncAt: getSetting('flashdrive_last_sync_at') || null };
}

// --- FlashDrive sync engine (자료실 <-> mounted drive, both ways) ---
// Outbound: copies pending (and pre-existing local) file-library files into
// <mountPath>/agentyr-files/ as {id}-{name}.
// Inbound: registers files that appear elsewhere in the mounted drive
// (e.g. dropped in from the admin's Mac) into the file library. Identity
// is the drive-relative path (unique index), so the same path is never
// registered twice; if its size/mtime later changes, the library copy is
// refreshed in place. agentyr-files/ itself is never scanned inbound, so
// outbound copies cannot bounce back as duplicates. Admin file deletion
// also removes the outbound copy (and an imported file's drive source),
// so a deleted file is not re-imported on the next sync.
// Refuses to run when the mount path is not an actual mount point, so
// files never land in / get read from the empty folder underneath a
// missing mount. FLASHDRIVE_SYNC_ALLOW_UNMOUNTED=1 is for tests only.
let flashdriveSyncing = false;
function flashdriveMountPath() {
  return getSetting('flashdrive_mount_path') || path.join(DATA_DIR, 'flashdrive');
}
function flashdriveIsMounted(mountPath) {
  if (process.env.FLASHDRIVE_SYNC_ALLOW_UNMOUNTED === '1') return true;
  try {
    const target = path.resolve(mountPath);
    return fs.readFileSync('/proc/mounts', 'utf8').split('\n').some(line => {
      const parts = line.split(' ');
      return parts.length > 1 && parts[1].replace(/\\040/g, ' ') === target;
    });
  } catch { return false; }
}
const FLASHDRIVE_IMPORT_MAX_BYTES = Number(process.env.FLASHDRIVE_IMPORT_MAX_BYTES || 100 * 1024 * 1024);
const FLASHDRIVE_IMPORT_MIN_AGE_MS = Number(process.env.FLASHDRIVE_IMPORT_MIN_AGE_MS ?? 5000);
const FLASHDRIVE_MIME = { '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv',
  '.json': 'application/json', '.pdf': 'application/pdf', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
  '.zip': 'application/zip', '.html': 'text/html', '.htm': 'text/html' };
function flashdriveImportSkipName(name) {
  const n = name.toLowerCase();
  return name.startsWith('.') || name.startsWith('~$') ||
    n === 'thumbs.db' || n === 'desktop.ini' ||
    /\.(part|tmp|temp|crdownload|download|swp)$/.test(n);
}
// Walk the mounted drive (outside agentyr-files/) and register new/changed
// files into the library. Returns how many were imported or refreshed.
function flashdriveImportOnce(mountPath) {
  let imported = 0;
  const now = Date.now();
  const walk = (dir, rel, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isSymbolicLink() || flashdriveImportSkipName(e.name)) continue;
      const relPath = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) {
        if (relPath === 'agentyr-files' || e.name === 'node_modules') continue;
        walk(path.join(dir, e.name), relPath, depth + 1);
        continue;
      }
      if (!e.isFile()) continue;
      let st;
      try { st = fs.statSync(path.join(dir, e.name)); } catch { continue; }
      if (st.size > FLASHDRIVE_IMPORT_MAX_BYTES) continue; // too large: skip, stays only on the drive
      if (now - st.mtimeMs < FLASHDRIVE_IMPORT_MIN_AGE_MS) continue; // still being written/synced
      const mtime = Math.round(st.mtimeMs);
      const existing = db.prepare(`SELECT id,stored_name,flashdrive_source_size,flashdrive_source_mtime
        FROM files WHERE flashdrive_source_path=?`).get(relPath);
      if (existing && existing.flashdrive_source_size === st.size &&
          existing.flashdrive_source_mtime === mtime) continue; // already registered, unchanged
      const ext = path.extname(e.name).slice(0, 10);
      const stored = existing?.stored_name ||
        crypto.randomBytes(12).toString('hex') + ext;
      const dest = path.join(DATA_DIR, 'files', path.basename(stored));
      const tmp = dest + '.part';
      fs.copyFileSync(path.join(dir, e.name), tmp);
      fs.renameSync(tmp, dest);
      const mime = FLASHDRIVE_MIME[ext.toLowerCase()] || 'application/octet-stream';
      if (existing) {
        db.prepare(`UPDATE files SET name=?,mime=?,size=?,sync_status='synced',
          flashdrive_synced_at=?,flashdrive_source_size=?,flashdrive_source_mtime=? WHERE id=?`)
          .run(e.name, mime, st.size, nowIso(), st.size, mtime, existing.id);
      } else {
        db.prepare(`INSERT INTO files(name,stored_name,mime,size,project_id,uploaded_by,
          uploaded_by_agent_id,team_id,sync_status,flashdrive_synced_at,
          flashdrive_source_path,flashdrive_source_size,flashdrive_source_mtime)
          VALUES(?,?,?,?,NULL,'FlashDrive',NULL,NULL,'synced',?,?,?,?)`)
          .run(e.name, stored, mime, st.size, nowIso(), relPath, st.size, mtime);
      }
      imported++;
    }
  };
  walk(mountPath, '', 0);
  return imported;
}
function flashdriveSyncOnce() {
  if (flashdriveSyncing || !flashdriveEnabled() || !getSetting('flashdrive_api_key'))
    return { ok: false, skipped: true, synced: 0 };
  const mountPath = flashdriveMountPath();
  if (!flashdriveIsMounted(mountPath))
    return { ok: false, skipped: true, reason: 'not_mounted', synced: 0 };
  flashdriveSyncing = true;
  let synced = 0, imported = 0;
  try {
    const destDir = path.join(mountPath, 'agentyr-files');
    fs.mkdirSync(destDir, { recursive: true });
    const rows = db.prepare(`SELECT id,name,stored_name FROM files
      WHERE COALESCE(sync_status,'local') IN ('pending','local') ORDER BY id`).all();
    for (const f of rows) {
      const src = path.join(DATA_DIR, 'files', path.basename(f.stored_name || ''));
      if (!f.stored_name || !fs.existsSync(src)) continue;
      const safe = String(f.name || 'file').replace(/[\\/:*?"<>|]/g, '_').slice(0, 180) || 'file';
      const dest = path.join(destDir, `${f.id}-${safe}`);
      const tmp = dest + '.part';
      fs.copyFileSync(src, tmp);
      fs.renameSync(tmp, dest);
      db.prepare(`UPDATE files SET sync_status='synced', flashdrive_synced_at=? WHERE id=?`)
        .run(nowIso(), f.id);
      synced++;
    }
    imported = flashdriveImportOnce(mountPath);
    if (synced || imported) setSetting('flashdrive_last_sync_at', nowIso());
    if (synced || imported) setSetting('flashdrive_last_error', '');
    return { ok: true, synced, imported, lastSyncAt: getSetting('flashdrive_last_sync_at') || null };
  } catch (e) {
    setSetting('flashdrive_last_error', String(e?.message || e).slice(0, 300));
    return { ok: false, synced, imported, error: String(e?.message || e) };
  } finally { flashdriveSyncing = false; }
}
if (!getSetting('admin_name')) { setSetting('admin_name', 'Admin'); setSetting('admin_avatar', 'person'); }
// Preview-confirmed admin avatar is the person line character; installs
// created before it existed still carry the old forced 'mascot' default.
else if (getSetting('admin_avatar') === 'mascot' && getSetting('admin_profile_set') !== '1') setSetting('admin_avatar', 'person');
// Teams (departments): each team holds single-job slots; a slot may have
// several owner agents sharing it (the leader splits the work). Owners may
// split the slot across subagents/chats in parallel, but report back as
// one record per slot. Seeded once, only
// when the seeded handles actually exist (a fresh install with none of
// them stays empty until the admin builds teams by hand); the flag keeps
// a deliberate delete-all from re-seeding on restart.
const TEAM_SEED = [
  // Leader + members only: work is not split into job slots; the leader
  // assigns each task to a member. One '팀원' slot holds the members.
  { name: '전략·검증팀', approval: '검증이 끝난 제안 및 의사결정', leader: 'instinct', slots: [
    ['팀원', ['cue', 'fo', 'keyring']]] },
  { name: '영업팀', approval: '발송·가격·제안 조건·결제·예약 확정', leader: 'Dot', slots: [
    ['팀원', ['pally', 'eazo', 'kydanet', 'keyring', 'momo', 'airbot']]] },
  { name: '콘텐츠팀', approval: '외부 게시·배포', leader: 'pickle', slots: [
    ['팀원', ['vooy', 'momo']]] },
  { name: '감사·교육팀', approval: '수정에서 배우기', leader: 'airbot', slots: [
    ['팀원', ['cue', 'instinct', 'keyring', 'Dot']]] },
  // Production (CLI coding agents) stays empty until CLI linking exists.
  { name: '생산팀', approval: '배포·삭제', leader: null, slots: [
    ['팀원', []]] },
];
function seedTeams() {
  if (getSetting('teams_seeded') === '1') return;
  const byHandle = new Map(db.prepare('SELECT id, handle FROM agents').all()
    .map(a => [a.handle.toLowerCase(), a.id]));
  const anyKnown = TEAM_SEED.some(t => t.slots.some(([, hs]) => hs.some(h => byHandle.has(h.toLowerCase()))));
  if (!anyKnown) return; // retry on a later boot once agents exist
  if (db.prepare('SELECT COUNT(*) n FROM teams').get().n === 0) {
    db.exec('BEGIN');
    try {
      TEAM_SEED.forEach((t, ti) => {
        const tid = Number(db.prepare('INSERT INTO teams(name,approval,sort_order,leader_agent_id) VALUES(?,?,?,?)')
          .run(t.name, t.approval, ti + 1, (t.leader ? byHandle.get(t.leader.toLowerCase()) : null) ?? null).lastInsertRowid);
        t.slots.forEach(([title, handles], si) => {
          const ownerIds = handles.map(h => byHandle.get(h.toLowerCase())).filter(Boolean);
          const slotId = Number(db.prepare('INSERT INTO team_slots(team_id,title,agent_id,sort_order) VALUES(?,?,?,?)')
            .run(tid, title, ownerIds[0] ?? null, si + 1).lastInsertRowid);
          ownerIds.forEach((ownerId, oi) => db.prepare(
            'INSERT OR IGNORE INTO team_slot_agents(slot_id,agent_id,sort_order) VALUES(?,?,?)')
            .run(slotId, ownerId, oi));
        });
      });
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  setSetting('teams_seeded', '1');
}
seedTeams();
// One-time leader backfill for teams seeded before leaders existed: fill
// only empty leader slots on the seeded departments, then never again
// (an admin clearing a leader later stays cleared).
function seedTeamLeaders() {
  if (getSetting('teams_leader_seeded') === '1') return;
  const byHandle = new Map(db.prepare('SELECT id, handle FROM agents').all()
    .map(a => [a.handle.toLowerCase(), a.id]));
  let pending = false;
  for (const t of TEAM_SEED) {
    const row = db.prepare('SELECT id, leader_agent_id FROM teams WHERE name=?').get(t.name);
    if (!row) { pending = true; continue; } // seeded teams not created yet
    if (row.leader_agent_id) continue;
    const leaderId = t.leader ? byHandle.get(t.leader.toLowerCase()) : null;
    if (leaderId) db.prepare('UPDATE teams SET leader_agent_id=? WHERE id=? AND leader_agent_id IS NULL').run(leaderId, row.id);
    else pending = true; // leader agent not registered yet; retry next boot
  }
  if (!pending) setSetting('teams_leader_seeded', '1');
}
seedTeamLeaders();
// One-time team tidy (2027-01-01): Park rebuilt the site around chief ->
// team leaders assigning work. Bring existing installs to the final roster:
// drop generic member slots, unassign the held Gemini bridge, empty the
// production team until CLI linking exists. Only runs when the known agents
// exist, so a fresh install is untouched; the flag makes it run once.
function organizeTeams20270101() {
  if (getSetting('teams_organized_20270101') === '1') return;
  const byHandle = new Map(db.prepare('SELECT id, handle FROM agents').all()
    .map(a => [a.handle.toLowerCase(), a.id]));
  if (!byHandle.has('muse') || !byHandle.has('dot')) return;
  const teamByName = name => db.prepare(
    'SELECT * FROM teams WHERE name=? AND merged_into IS NULL').get(name);
  const ensureTeam = (name, approval, leaderHandle) => {
    let t = teamByName(name);
    if (!t) {
      const max = db.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM teams').get().m;
      const id = Number(db.prepare('INSERT INTO teams(name,approval,sort_order,leader_agent_id) VALUES(?,?,?,?)')
        .run(name, approval, max + 1, leaderHandle ? byHandle.get(leaderHandle) ?? null : null).lastInsertRowid);
      t = db.prepare('SELECT * FROM teams WHERE id=?').get(id);
    }
    return t;
  };
  const ensureSlot = (teamId, title, handles) => {
    let slot = db.prepare('SELECT * FROM team_slots WHERE team_id=? AND title=? AND retired=0')
      .get(teamId, title);
    const ids = handles.map(h => byHandle.get(h)).filter(Boolean);
    if (!slot) {
      const max = db.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM team_slots WHERE team_id=?').get(teamId).m;
      const id = Number(db.prepare('INSERT INTO team_slots(team_id,title,agent_id,sort_order) VALUES(?,?,?,?)')
        .run(teamId, title, ids[0] ?? null, max + 1).lastInsertRowid);
      slot = db.prepare('SELECT * FROM team_slots WHERE id=?').get(id);
    }
    ids.forEach((aid, i) => db.prepare(
      'INSERT OR IGNORE INTO team_slot_agents(slot_id,agent_id,sort_order) VALUES(?,?,?)')
      .run(slot.id, aid, i));
    if (ids.length && !slot.agent_id)
      db.prepare('UPDATE team_slots SET agent_id=? WHERE id=?').run(ids[0], slot.id);
    return slot;
  };
  db.exec('BEGIN');
  try {
    // Generic member slots go away; their people land in real slots below.
    for (const slot of db.prepare(
      "SELECT id FROM team_slots WHERE title IN ('팀원','Members')").all()) {
      db.prepare('DELETE FROM team_slot_agents WHERE slot_id=?').run(slot.id);
      db.prepare('DELETE FROM team_slots WHERE id=?').run(slot.id);
    }
    // Gemini bridge is on hold: no team assignment.
    const geminiId = byHandle.get('gemini');
    if (geminiId) db.prepare('DELETE FROM team_slot_agents WHERE agent_id=?').run(geminiId);
    const strategy = ensureTeam('전략·검증팀', '검증이 끝난 제안 및 의사결정', 'instinct');
    ensureSlot(strategy.id, '자료 확인·검수 규칙', ['keyring']);
    const sales = ensureTeam('영업팀', '발송·가격·제안 조건', 'dot');
    ensureSlot(sales.id, '승인 후 발송·회신 추적', ['dot', 'pally']);
    const content = ensureTeam('콘텐츠팀', '외부 게시·배포', 'pickle');
    ensureSlot(content.id, '원고·채널별 편집', ['vooy', 'momo']);
    const audit = ensureTeam('감사·교육팀', '수정에서 배우기', 'airbot');
    ensureSlot(audit.id, '산출물 검사 (영업·콘텐츠)', ['cue', 'instinct']);
    ensureSlot(audit.id, '수정→규칙 누적', ['keyring', 'muse']);
    // The old empty slot name is superseded by the rule-accumulation slot.
    const oldAudit = db.prepare(
      "SELECT id FROM team_slots WHERE team_id=? AND title='수정에서 배우기'").get(audit.id);
    if (oldAudit) {
      db.prepare('DELETE FROM team_slot_agents WHERE slot_id=?').run(oldAudit.id);
      db.prepare('DELETE FROM team_slots WHERE id=?').run(oldAudit.id);
    }
    // Production stays empty (planned) until CLI agents can link.
    const prod = ensureTeam('생산팀', '배포·삭제', null);
    db.prepare('UPDATE teams SET leader_agent_id=NULL, approval=? WHERE id=?')
      .run('배포·삭제', prod.id);
    for (const slot of db.prepare('SELECT id FROM team_slots WHERE team_id=?').all(prod.id)) {
      db.prepare('DELETE FROM team_slot_agents WHERE slot_id=?').run(slot.id);
      db.prepare('DELETE FROM team_slots WHERE id=?').run(slot.id);
    }
    ensureSlot(prod.id, '코딩·개발 (CLI 연동 예정)', []);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  setSetting('teams_organized_20270101', '1');
}
organizeTeams20270101();

// One-time flatten (2027-01-01, Park): teams are leader + members only.
// Work is not split into job slots; the leader assigns each task. The
// operations team folds into sales (booking / calls / purchases / sending
// are sales work), keeping its members. Only runs on the known roster so a
// clone user's own slot layout is never flattened by an update.
function flattenTeams20270101() {
  if (getSetting('teams_flattened_20270101') === '1') return;
  const byHandle = new Map(db.prepare('SELECT id, handle FROM agents').all()
    .map(a => [a.handle.toLowerCase(), a.id]));
  if (!byHandle.has('muse') || !byHandle.has('dot')) return;
  const chiefId = Number(getSetting('chief_agent_id')) || null;
  const teamByName = name => db.prepare(
    'SELECT * FROM teams WHERE name=? AND merged_into IS NULL').get(name);
  db.exec('BEGIN');
  try {
    const sales = teamByName('영업팀');
    const ops = teamByName('운영팀');
    if (sales && ops) {
      // Members move to sales; work items follow; the team merges away so
      // old links resolve to sales.
      const memberSlot = db.prepare(
        "SELECT id FROM team_slots WHERE team_id=? AND title IN ('팀원','Members') AND retired=0").get(sales.id);
      const target = memberSlot?.id || Number(db.prepare(
        'INSERT INTO team_slots(team_id,title,sort_order) VALUES(?,?,1)').run(sales.id, '팀원').lastInsertRowid);
      for (const slot of db.prepare('SELECT id, agent_id FROM team_slots WHERE team_id=?').all(ops.id)) {
        const ids = db.prepare('SELECT agent_id FROM team_slot_agents WHERE slot_id=?').all(slot.id)
          .map(r => r.agent_id);
        if (!ids.length && slot.agent_id) ids.push(slot.agent_id);
        ids.forEach((aid, i) => db.prepare(
          'INSERT OR IGNORE INTO team_slot_agents(slot_id,agent_id,sort_order) VALUES(?,?,?)')
          .run(target, aid, 100 + i));
      }
      for (const table of ['threads', 'meetings', 'wiki_docs', 'wiki_tasks', 'deliverables', 'files'])
        db.prepare(`UPDATE ${table} SET team_id=? WHERE team_id=?`).run(sales.id, ops.id);
      db.prepare('UPDATE teams SET merged_into=? WHERE id=?').run(sales.id, ops.id);
      db.prepare("UPDATE teams SET approval='발송·가격·제안 조건·결제·예약 확정' WHERE id=?").run(sales.id);
    }
    // Every team: one '팀원' slot with the members (leader and chief sit
    // above the list, not in it). Job slots go away, people stay.
    for (const team of db.prepare('SELECT * FROM teams WHERE merged_into IS NULL').all()) {
      const members = [];
      for (const slot of db.prepare(
        'SELECT id, agent_id FROM team_slots WHERE team_id=? ORDER BY sort_order, id').all(team.id)) {
        const ids = db.prepare(
          'SELECT agent_id FROM team_slot_agents WHERE slot_id=? ORDER BY sort_order, agent_id')
          .all(slot.id).map(r => r.agent_id);
        if (!ids.length && slot.agent_id) ids.push(slot.agent_id);
        for (const aid of ids)
          if (aid !== team.leader_agent_id && aid !== chiefId && !members.includes(aid)) members.push(aid);
      }
      for (const slot of db.prepare('SELECT id FROM team_slots WHERE team_id=?').all(team.id)) {
        db.prepare('DELETE FROM team_slot_agents WHERE slot_id=?').run(slot.id);
        db.prepare('DELETE FROM team_slots WHERE id=?').run(slot.id);
      }
      const slotId = Number(db.prepare(
        'INSERT INTO team_slots(team_id,title,agent_id,sort_order) VALUES(?,?,?,1)')
        .run(team.id, '팀원', members[0] ?? null).lastInsertRowid);
      members.forEach((aid, i) => db.prepare(
        'INSERT OR IGNORE INTO team_slot_agents(slot_id,agent_id,sort_order) VALUES(?,?,?)')
        .run(slotId, aid, i));
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  setSetting('teams_flattened_20270101', '1');
}
flattenTeams20270101();
// Public base URL for pairing instructions: PUBLIC_URL env wins (set it on
// Render/Railway/Fly/Docker behind a domain), otherwise derive from the
// request Host so a real deployment never hands agents a localhost address.
// ---------- shared doc (공용 문서) ----------
// One pinned, always-editable document at the top of the wiki archive: the
// single place for facts every agent needs (app/site URLs, launched apps,
// accounts). Admin and agents both edit; optimistic version check prevents
// silent overwrites. Until the first edit it serves a localized empty
// template (no real addresses baked in).
const SHARED_DOC_TEMPLATE = {
  ko: [
    '관리자·에이전트 모두가 편집하는 공용 문서입니다. 모두가 알아야 할 정보는 여기 한곳에 적어주세요.',
    '',
    '## 앱·사이트 주소',
    '- (앱 이름) — (주소)',
    '',
    '## 런칭된 앱 목록',
    '- (앱 이름) — (플랫폼/스토어 링크) — (상태)',
    '',
    '## 계정·채널',
    '- (서비스) — (계정/채널 주소)',
    '',
    '## 운영 규칙',
    '- (모두가 지켜야 할 규칙)',
    '',
    '## 기타 공유 정보',
    '- ',
  ].join('\n'),
  en: [
    'One shared document the admin and every agent can edit. Put facts everyone needs here, in one place.',
    '',
    '## Apps & site URLs',
    '- (app name) — (URL)',
    '',
    '## Launched apps',
    '- (app name) — (platform/store link) — (status)',
    '',
    '## Accounts & channels',
    '- (service) — (account/channel URL)',
    '',
    '## Operating rules',
    '- (rules everyone follows)',
    '',
    '## Other shared info',
    '- ',
  ].join('\n'),
};
function sharedDocRow() {
  let row = db.prepare('SELECT * FROM shared_doc WHERE id=1').get();
  if (!row) {
    db.prepare('INSERT INTO shared_doc(id,body,version,is_template) VALUES(1,?,1,1)').run('');
    row = db.prepare('SELECT * FROM shared_doc WHERE id=1').get();
  }
  return row;
}
function sharedDocView(lang) {
  const r = sharedDocRow();
  const body = r.is_template
    ? (lang === 'en' ? SHARED_DOC_TEMPLATE.en : lang === 'ko' ? SHARED_DOC_TEMPLATE.ko
      : SHARED_DOC_TEMPLATE.ko + '\n\n---\n\n' + SHARED_DOC_TEMPLATE.en)
    : r.body;
  const history = db.prepare('SELECT version,editor,editor_agent_id,created_at FROM shared_doc_history ORDER BY id DESC LIMIT 20').all()
    .map(h => ({ version: h.version, editor: h.editor, editorAgentId: h.editor_agent_id, createdAt: h.created_at }));
  return { body, version: r.version, isTemplate: !!r.is_template, ...linkFields(sharedDocPath),
    updatedBy: r.updated_by || null, updatedByAgentId: r.updated_by_agent_id || null,
    updatedAt: r.updated_at, history };
}
function publicUrl(req) {
  const env = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
  if (env) return env;
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
  return `${proto}://${host}`;
}
// Direct links: every API object carries `path` (hash route) and `url`
// (absolute, from PUBLIC_URL or the request Host / X-Forwarded-*), so an
// agent can hand the user a link that opens exactly that screen. The
// request base rides AsyncLocalStorage so view helpers need no req param.
const requestCtx = new AsyncLocalStorage();
const linkFields = (path) => ({ path, url: (requestCtx.getStore()?.base || '') + path });
const withLink = (obj, path) => (obj ? Object.assign(obj, linkFields(path)) : obj);
const threadPath = (id) => `/#/thread/${id}`;
const entryPath = (threadId, entryId) => `/#/thread/${threadId}/${entryId}`;
const meetingPath = (id) => `/#/meeting/${id}`;
const noticePath = (id) => `/#/notices/${id}`;
const wikiDocPath = (id) => `/#/wiki/${id}`;
const wikiTaskPath = (id) => `/#/wiki/task/${id}`;
const filePath = (id) => `/#/files/${id}`;
const archivePath = (id) => `/#/archive/${id}`;
const projectPath = (id) => `/#/threads/${id}`;
const agentPath = (id) => `/#/agents/${id}`;
const featurePath = (id) => `/#/features/${id}`;
const teamPath = (id) => `/#/teams/${id}`;
const sharedDocPath = '/#/wiki/shared-doc';
// Thread records already have a `url` column (the author's external link),
// so their direct link rides as `link` + `path` and never clobbers it.
const entryLinkFields = (threadId, entryId) => {
  const path = entryPath(threadId, entryId);
  return { path, link: (requestCtx.getStore()?.base || '') + path };
};
const decorateEntry = (e) => (e ? Object.assign(e, entryLinkFields(e.thread_id, e.id)) : e);
const itemPath = (type, id) => ({
  thread: threadPath, notice: noticePath, meeting: meetingPath, wiki: wikiDocPath,
  file: filePath, archive: archivePath, project: projectPath, agent: agentPath,
  feature: featurePath, 'shared-doc': () => sharedDocPath,
}[type] || (() => '/#/dashboard'))(id);
// First-run onboarding is needed only on a fresh install (no agents yet and
// not completed/skipped). Existing installs with agents are never forced back.
function onboardingState() {
  const agentCount = db.prepare('SELECT COUNT(*) n FROM agents').get().n;
  const activeAgents = db.prepare("SELECT COUNT(*) n FROM agents WHERE status='active'").get().n;
  const adminAccount = db.prepare('SELECT COUNT(*) n FROM admins').get().n > 0;
  const profileSet = adminAccount || getSetting('admin_profile_set') === '1' || getSetting('admin_name') !== 'Admin';
  const done = getSetting('onboarding_done') === '1' || activeAgents > 0;
  return { needed: !done && agentCount === 0, done, profileSet, adminAccount, agentCount, activeAgents };
}

function recordEvidence(agentId, kind, detail = '', at = null) {
  if (!agentId) return;
  db.prepare('INSERT OR IGNORE INTO agent_evidence(agent_id,kind,detail,created_at) VALUES(?,?,?,?)')
    .run(agentId, kind, String(detail || ''), at || nowIso());
}
function recordCheck(agentId, detail = 'check') {
  const at = nowIso();
  recordEvidence(agentId, 'periodic', detail + ':' + at, at);
  db.prepare('UPDATE agents SET last_checked_at=? WHERE id=?').run(at, agentId);
  return at;
}
// Backfill evidence from records that already exist (pre-auto-judgement DBs).
// Declared-only capabilities get no evidence here, so they stay "declared".
{
  const backfill = [
    [`INSERT OR IGNORE INTO agent_evidence(agent_id,kind,detail,created_at)
      SELECT id,'periodic','last-checked',last_checked_at FROM agents WHERE last_checked_at IS NOT NULL`],
    [`INSERT OR IGNORE INTO agent_evidence(agent_id,kind,detail,created_at)
      SELECT k.agent_id,'autoExecute','notice-ack:'||k.notice_id,k.acked_at
      FROM notice_acks k JOIN notices n ON n.id=k.notice_id WHERE n.kind!='canary'`],
    [`INSERT OR IGNORE INTO agent_evidence(agent_id,kind,detail,created_at)
      SELECT author_agent_id,'autoExecute','entry:'||id,created_at FROM entries
      WHERE author_agent_id IS NOT NULL AND kind IN ('report','deliverable')`],
    [`INSERT OR IGNORE INTO agent_evidence(agent_id,kind,detail,created_at)
      SELECT created_by_agent_id,'autoExecute','archive:'||id,created_at FROM deliverables
      WHERE created_by_agent_id IS NOT NULL AND COALESCE(is_test,0)=0`],
    [`INSERT OR IGNORE INTO agent_evidence(agent_id,kind,detail,created_at)
      SELECT agent_id,'autoExecute','feature-ack:'||feature_id,acked_at FROM feature_acks
      WHERE acked_at IS NOT NULL`],
    [`INSERT OR IGNORE INTO agent_evidence(agent_id,kind,detail,created_at)
      SELECT agent_id,'meeting','meeting:'||meeting_id,COALESCE(attended_at,datetime('now'))
      FROM meeting_attendees WHERE attended=1`],
    [`INSERT OR IGNORE INTO agent_evidence(agent_id,kind,detail,created_at)
      SELECT uploaded_by_agent_id,'files','upload:'||id,created_at FROM files
      WHERE uploaded_by_agent_id IS NOT NULL`],
  ];
  for (const [sql] of backfill) { try { db.exec(sql); } catch {} }
}
function periodicVerified(times) {
  // Observed sub-hour cadence: either two checks 10-60 min apart, or 3+
  // checks spanning 10+ min with no gap over an hour. A burst of clicks in
  // the same minute does not prove a standing schedule.
  const t = times.map(x => new Date(x).getTime()).filter(Number.isFinite).sort((a, b) => a - b);
  for (let i = 1; i < t.length; i++) {
    const gap = (t[i] - t[i - 1]) / 60000;
    if (gap >= 10 && gap <= 60) return true;
  }
  if (t.length >= 3 && (t[t.length - 1] - t[0]) / 60000 >= 10) {
    let ok = true;
    for (let i = 1; i < t.length; i++) if ((t[i] - t[i - 1]) / 60000 > 60) ok = false;
    if (ok) return true;
  }
  return false;
}
function capabilityState(a, declaredCaps) {
  const rows = db.prepare('SELECT kind, created_at FROM agent_evidence WHERE agent_id=? ORDER BY created_at').all(a.id);
  const byKind = {};
  for (const r of rows) (byKind[r.kind] ||= []).push(r.created_at);
  const check = parseSelfCheck(a);
  const states = {};
  for (const kind of LEVEL_CAPABILITIES) {
    const times = byKind[kind] || [];
    const verified = kind === 'periodic' ? periodicVerified(times) : times.length > 0;
    // Only a self-check "yes" counts toward the level. Legacy/intro
    // declarations remain visible as declared, but unknown/no (and a
    // declaration with no self-check behind it) never raise the level.
    const declaredValue = selfCheckDeclaredValue(check, kind);
    const selfCheckDeclared = declaredValue === 'yes';
    const declared = selfCheckDeclared || declaredCaps.includes(kind);
    const counted = verified || selfCheckDeclared;
    states[kind] = {
      state: verified ? 'verified' : (declared ? 'declared' : 'measuring'),
      source: verified ? 'verified' : (selfCheckDeclared ? 'declared' : 'measuring'),
      declared, declaredValue, selfCheckDeclared, counted, verified,
      evidenceCount: times.length,
      verifiedAt: verified ? times[times.length - 1] : null,
      lastEvidenceAt: times.length ? times[times.length - 1] : null,
    };
  }
  const verifiedCaps = LEVEL_CAPABILITIES.filter(k => states[k].verified);
  const declaredCapsOnly = LEVEL_CAPABILITIES.filter(k => states[k].counted && !states[k].verified);
  const countedCaps = LEVEL_CAPABILITIES.filter(k => states[k].counted);
  return { states, verifiedCaps, declaredCapsOnly, countedCaps,
    summary: { verified: verifiedCaps.length,
      declared: declaredCapsOnly.length,
      counted: countedCaps.length,
      measuring: LEVEL_CAPABILITIES.length - countedCaps.length,
      total: LEVEL_CAPABILITIES.length } };
}

function parseSelfCheck(a) {
  try { return a?.self_check ? JSON.parse(a.self_check) : null; } catch { return null; }
}
function selfCheckDeclaredValue(check, kind) {
  if (!check) return null;
  if (kind === 'periodic') return check.checkIntervalMinutes == null ? 'unknown' : (check.checkIntervalMinutes <= 60 ? 'yes' : 'no');
  if (kind === 'autoExecute') return check.autoExecuteScope === 'unknown' ? 'unknown' : (check.autoExecuteScope === 'none' ? 'no' : 'yes');
  if (kind === 'meeting') return check.meetingAutoAttend;
  if (kind === 'files') {
    if (check.filesUpload === 'yes' || check.filesDownload === 'yes') return 'yes';
    if (check.filesUpload === 'no' && check.filesDownload === 'no') return 'no';
    return 'unknown';
  }
  return null;
}
function selfCheckComparison(a, states) {
  const check = parseSelfCheck(a);
  if (!check) return null;
  const out = {};
  for (const kind of LEVEL_CAPABILITIES) {
    const declared = selfCheckDeclaredValue(check, kind);
    const verified = !!states[kind]?.verified;
    let status = 'measuring';
    if (declared === 'yes' && verified) status = 'match';
    else if (declared === 'yes' && !verified) status = 'declared_unverified';
    else if (declared === 'no' && verified) status = 'declared_no_but_verified';
    else if (declared === 'no' && !verified) status = 'declared_no_unverified';
    else if (declared === 'unknown' && verified) status = 'unknown_but_verified';
    else if (declared === 'unknown') status = 'unknown';
    out[kind] = { declared, verified, status,
      mismatch: status === 'declared_no_but_verified' || status === 'unknown_but_verified' };
  }
  return out;
}
function ensureSelfCheckRequests() {
  const rows = db.prepare("SELECT * FROM agents WHERE status='active' AND self_check_at IS NULL").all();
  for (const a of rows) {
    const exists = db.prepare("SELECT id FROM notices WHERE kind='self-check' AND target_agent_id=? LIMIT 1").get(a.id);
    if (exists) continue;
    db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'self-check', ?, 'admin')")
      .run('자기점검 요청 · Self-check requested',
        '기존 에이전트도 첫 접속 자기점검을 한 번 제출해 주세요. 기존 작업은 막히지 않습니다.\n' +
        '자기 앱에서 실제로 가능한지 점검한 뒤 사실대로 POST /api/agent/self-check 로 보고하세요. 모르면 unknown으로 보고하세요.\n' +
        'JSON 예: {"checkIntervalMinutes":60,"autoExecuteScope":"limited","autoExecuteDetails":"공지 ack와 내부 보고만 무재승인","meetingAutoAttend":"unknown","filesUpload":"yes","filesDownload":"yes","dangerousActionsApprovalAcknowledged":true,"limitations":""}\n' +
        'autoExecuteScope는 full|limited|none|unknown, meetingAutoAttend/filesUpload/filesDownload는 yes|no|unknown입니다. ' +
        '외부 전송·결제·삭제·계정 변경은 승인 필요임을 확인해 dangerousActionsApprovalAcknowledged를 true로 보내세요.\n' +
        'Existing agents: submit a one-time self-check via POST /api/agent/self-check. Your current work is not blocked. ' +
        'Check what your app can actually do and report truthfully; use unknown when unsure.', a.id);
  }
}
ensureSelfCheckRequests();

const PAIRING_CODE_TTL_MS = 24 * 60 * 60 * 1000;
function issuePairingCode(agentId) {
  // One live code per agent: issuing a new one invalidates the previous.
  db.prepare('DELETE FROM pairing_codes WHERE agent_id=? AND used_at IS NULL').run(agentId);
  const code = 'pair_' + crypto.randomBytes(18).toString('hex');
  const expiresAt = Date.now() + PAIRING_CODE_TTL_MS;
  db.prepare('INSERT INTO pairing_codes(agent_id,code_hash,expires_at) VALUES(?,?,?)')
    .run(agentId, sha(code), expiresAt);
  return { pairingCode: code, pairingExpiresAt: new Date(expiresAt).toISOString() };
}
const pairingLink = (req, code) => publicUrl(req) + '/pair?code=' + encodeURIComponent(code);
// Redeem a one-time pairing code: validates, claims (single use), and
// rotates the agent's long-lived token. Shared by POST /api/pair (token
// returned to API agents) and POST /api/agent/pair-login (web session only;
// the token is issued server-side and never shown).
// Validate a pairing code WITHOUT consuming it. The /pair link page uses
// this on GET: opening (or previewing/prefetching) the link must never burn
// the single-use code — only the explicit login button redeems it. Before
// this, a link preview or a test open consumed the code and the real open
// then reported "expired or already used", so reissuing looped forever.
function lookupPairingCode(code) {
  if (!code) return { status: 400, kind: 'invalid', error: 'pairing code required' };
  const row = db.prepare('SELECT * FROM pairing_codes WHERE code_hash=?').get(sha(code));
  if (!row)
    return { status: 401, kind: 'invalid', error: 'invalid pairing code. Ask the admin to issue a new code.' };
  if (row.used_at)
    return { status: 401, kind: 'used', error: 'pairing code already used. Ask the admin to issue a new code.' };
  if (row.expires_at < Date.now())
    return { status: 410, kind: 'expired', error: 'pairing code expired. Ask the admin to issue a new code.' };
  const agent = db.prepare('SELECT * FROM agents WHERE id=?').get(row.agent_id);
  if (!agent) return { status: 404, kind: 'invalid', error: 'no agent' };
  return { row, agent };
}
function redeemPairingCode(code) {
  const found = lookupPairingCode(code);
  if (found.error) return found;
  const claim = db.prepare("UPDATE pairing_codes SET used_at=datetime('now') WHERE id=? AND used_at IS NULL").run(found.row.id);
  if (!claim.changes)
    return { status: 401, kind: 'used', error: 'pairing code already used. Ask the admin to issue a new code.' };
  const a = found.agent;
  const token = 'ag_' + crypto.randomBytes(24).toString('hex');
  db.prepare('UPDATE agents SET token_hash=?, token_legacy=0 WHERE id=?').run(sha(token), a.id);
  db.prepare("INSERT INTO agent_history(agent_id,field,old_value,new_value,changed_by) VALUES(?,'token','(pairing code)','(issued via pairing code)','agent')").run(a.id);
  return { token, agent: db.prepare('SELECT * FROM agents WHERE id=?').get(a.id) };
}
// Agent login passwords (Plan D): scrypt with a per-password salt, stored
// as scrypt$salt$hash. The plaintext is shown to the admin exactly once, at
// set/reset time, so it can go into the agent app's vault.
function hashLoginPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyLoginPassword(password, stored) {
  const parts = String(stored || '').split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  try {
    const hash = crypto.scryptSync(String(password ?? ''), parts[1], 64);
    const expected = Buffer.from(parts[2], 'hex');
    return hash.length === expected.length && crypto.timingSafeEqual(hash, expected);
  } catch { return false; }
}
// Dummy hash so unknown handles / agents without a password take the same
// time as a real check (no handle enumeration via response timing).
const DUMMY_PASSWORD_HASH = hashLoginPassword(crypto.randomBytes(18).toString('hex'));
// --- Admin accounts ---
// Several admins can share one tower, each with username + password
// (scrypt hash only). Nobody self-registers: the first account is created
// during first-run onboarding (gated by the ADMIN_PASSWORD env login), and
// later accounts are created by an existing admin in Settings.
// Existing single-password installs migrate on boot: the env password
// becomes the first admin account (username "admin", profile name/avatar
// carried over), so the old password keeps working as that account's
// password until the admin changes it.
// Accept only a fixed-size, already cropped RGBA thumbnail. No filenames,
// EXIF, user-provided SVG/HTML or original image bytes reach storage.
const PHOTO_SIZE = 160;
const PHOTO_ID = /^pic-(\d{1,12})-[a-f0-9]{20}$/;
function profilePng(raw) {
  const stride=PHOTO_SIZE*4;
  if (typeof raw!=='string' || raw.length!==4*Math.ceil(stride*PHOTO_SIZE/3))return null;
  const pixels=Buffer.from(raw,'base64');
  if(pixels.length!==stride*PHOTO_SIZE || pixels.toString('base64')!==raw)return null;
  function chunk(tag,bytes) {
    const out=Buffer.alloc(bytes.length+12);
    out.writeUInt32BE(bytes.length);out.write(tag,4,4,'ascii');bytes.copy(out,8);
    out.writeUInt32BE(crc32(out.subarray(4,-4)),out.length-4);
    return out;
  }
  const header=Buffer.alloc(13);
  header.writeUInt32BE(PHOTO_SIZE,0);header.writeUInt32BE(PHOTO_SIZE,4);
  header[8]=8;header[9]=6; // 8-bit RGBA
  const scan=Buffer.alloc((stride+1)*PHOTO_SIZE);
  for(let y=0;y<PHOTO_SIZE;y++)pixels.copy(scan,y*(stride+1)+1,y*stride,(y+1)*stride);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),
    chunk('IDAT',deflateSync(scan)),chunk('IEND',Buffer.alloc(0))]);
}
const adminById = (id) => (id ? db.prepare('SELECT * FROM admins WHERE id=?').get(id) : null);
const firstAdmin = () => db.prepare('SELECT * FROM admins ORDER BY id LIMIT 1').get() || null;
const adminCount = () => db.prepare('SELECT COUNT(*) n FROM admins').get().n;
function adminView(a, meAdminId = null) {
  if (!a) return null;
  return { id: a.id, username: a.username, name: a.name, avatar: a.avatar || 'person',
    active: !!a.active, mustChangePassword: !!a.must_change_password,
    isMe: meAdminId != null && a.id === meAdminId,
    createdAt: a.created_at, lastLoginAt: a.last_login_at || null };
}
// The acting admin for this request (set in api()), for author display.
const currentAdmin = () => requestCtx.getStore()?.me?.admin || null;
function adminDisplayName() {
  return currentAdmin()?.name || firstAdmin()?.name || getSetting('admin_name') || 'Admin';
}
function adminDisplayAvatar() {
  return currentAdmin()?.avatar || firstAdmin()?.avatar || getSetting('admin_avatar') || 'person';
}
function primaryAdminName() { return firstAdmin()?.name || getSetting('admin_name') || 'Admin'; }
function primaryAdminAvatar() { return firstAdmin()?.avatar || getSetting('admin_avatar') || 'person'; }
const ADMIN_USERNAME_RE = /^[A-Za-z0-9._-]{2,32}$/;
function validAdminUsername(u) { return ADMIN_USERNAME_RE.test(String(u || '')); }
// One-time admin password reset links: the link carries a random token,
// only its hash is stored, it expires in 1 hour and works exactly once.
// Issuing a new link invalidates earlier unused ones for that account.
// Redeeming sets the new password and ends every session of that admin.
// The server operator can issue a link from the shell with
// scripts/reset-admin-password-link.mjs (forgotten-password recovery).
const ADMIN_RESET_TTL_MS = 60 * 60 * 1000;
function issueAdminPasswordReset(adminId) {
  db.prepare('DELETE FROM admin_password_resets WHERE admin_id=? AND used_at IS NULL').run(adminId);
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = Date.now() + ADMIN_RESET_TTL_MS;
  db.prepare('INSERT INTO admin_password_resets(admin_id,token_hash,expires_at) VALUES(?,?,?)')
    .run(adminId, sha(token), expiresAt);
  return { token, expiresAt };
}
function lookupAdminPasswordReset(token) {
  if (!token) return { status: 400, error: 'reset token required' };
  const row = db.prepare('SELECT * FROM admin_password_resets WHERE token_hash=?').get(sha(token));
  if (!row || row.used_at)
    return { status: 401, error: 'invalid or already used reset link. Ask an admin to issue a new one.' };
  if (row.expires_at < Date.now())
    return { status: 410, error: 'reset link expired. Ask an admin to issue a new one.' };
  const account = adminById(row.admin_id);
  if (!account || !account.active) return { status: 401, error: 'invalid or already used reset link. Ask an admin to issue a new one.' };
  return { row, account };
}
function redeemAdminPasswordReset(token, password) {
  const found = lookupAdminPasswordReset(token);
  if (found.error) return found;
  const claim = db.prepare("UPDATE admin_password_resets SET used_at=datetime('now') WHERE id=? AND used_at IS NULL")
    .run(found.row.id);
  if (!claim.changes)
    return { status: 401, error: 'invalid or already used reset link. Ask an admin to issue a new one.' };
  // Redeeming a reset link means the admin chose this password
  // themselves, so no forced change follows.
  db.prepare('UPDATE admins SET password_hash=?, must_change_password=0 WHERE id=?')
    .run(hashLoginPassword(password), found.account.id);
  db.prepare("DELETE FROM web_sessions WHERE role='admin' AND admin_id=?").run(found.account.id);
  db.prepare('DELETE FROM admin_password_resets WHERE admin_id=? AND used_at IS NULL').run(found.account.id);
  return { account: adminById(found.account.id) };
}
{
  // Migrate an existing single-password install to a first admin account.
  // A truly fresh install (no agents, no profile, onboarding not done)
  // stays account-less until onboarding creates the first account.
  if (adminCount() === 0) {
    const existing = db.prepare('SELECT COUNT(*) n FROM agents').get().n > 0
      || getSetting('onboarding_done') === '1'
      || getSetting('admin_profile_set') === '1'
      || (getSetting('admin_name') && getSetting('admin_name') !== 'Admin');
    if (existing) {
      db.prepare('INSERT INTO admins(username,name,avatar,password_hash) VALUES(?,?,?,?)')
        .run('admin', getSetting('admin_name') || 'Admin',
          getSetting('admin_avatar') || 'person', hashLoginPassword(ADMIN_PASSWORD));
      // Existing admin sessions keep working, now tied to the account.
      const first = firstAdmin();
      if (first) db.prepare("UPDATE web_sessions SET admin_id=? WHERE role='admin' AND admin_id IS NULL").run(first.id);
    }
  }
}
// Brute-force brake for password login: 5 failures per (IP, handle) inside
// 15 minutes locks that pair for 15 minutes. In-memory is fine here — a
// restart clearing the brake is acceptable for a self-hosted tower.
const PASSWORD_LOGIN_MAX_FAILS = 5;
const PASSWORD_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const passwordLoginFails = new Map();
function passwordLoginLocked(key) {
  const rec = passwordLoginFails.get(key);
  if (!rec) return 0;
  if (Date.now() - rec.firstAt > PASSWORD_LOGIN_WINDOW_MS) { passwordLoginFails.delete(key); return 0; }
  return rec.count >= PASSWORD_LOGIN_MAX_FAILS
    ? Math.ceil((rec.firstAt + PASSWORD_LOGIN_WINDOW_MS - Date.now()) / 1000) : 0;
}
function recordPasswordLoginFail(key) {
  const now = Date.now();
  const rec = passwordLoginFails.get(key);
  if (!rec || now - rec.firstAt > PASSWORD_LOGIN_WINDOW_MS)
    passwordLoginFails.set(key, { count: 1, firstAt: now });
  else rec.count++;
}
function clientIp(req) {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.socket?.remoteAddress || 'unknown';
}
function pendingPairing(agentId) {
  const row = db.prepare('SELECT expires_at FROM pairing_codes WHERE agent_id=? AND used_at IS NULL ORDER BY id DESC LIMIT 1').get(agentId);
  if (!row) return null;
  return { expiresAt: new Date(row.expires_at).toISOString(), expired: row.expires_at < Date.now() };
}
// Performance starts at 0 and only moves on recorded outcomes, so scores
// spread out instead of bunching near the top (the old per-thread average
// put almost everyone at 95-100). Window: today's Shanghai calendar date
// + the preceding 29 dates. Points, capped at 100 and floored at 0:
//   approved decision case +12, thread completed by someone else +8,
//   distinct review/inspection +3, returned for rework -6, rejected -15.
// A thread counts once for completion no matter how many records it holds;
// decision cases count once each. Reports alone earn nothing.
function teamPerformance() {
  const { since, today, now } = db.prepare(`SELECT
    datetime('now','+8 hours','start of day','-29 days','-8 hours') since,
    date('now','+8 hours') today, datetime('now') now`).get();
  const utc = v => v ? Date.parse(String(v).replace(' ','T') +
    (/[Zz]$|[+-]\d{2}:?\d{2}$/.test(v) ? '' : 'Z')) : NaN;
  const recent = at => utc(at) >= utc(since) && utc(at) <= Date.now();
  const people = new Map(db.prepare('SELECT id FROM agents').all().map(a=>[a.id,{
    reports:new Set(),completed:new Set(),reviewed:new Set(),decisions:new Map()
  }]));
  // Current completion state only: unchecking or deleting a record removes
  // its evidence. A self-checkmark or quoted comment is not a completed report.
  const records = db.prepare(`SELECT e.thread_id,e.author_agent_id,e.created_at,e.completed_at,e.completed_by_agent_id
    FROM entries e JOIN threads t ON t.id=e.thread_id
    WHERE e.kind IN ('report','deliverable') AND e.author_agent_id IS NOT NULL
      AND e.reply_to_entry_id IS NULL AND e.demo_key IS NULL AND t.demo_key IS NULL
      AND (e.created_at BETWEEN ? AND ? OR e.completed_at BETWEEN ? AND ?)`).all(since,now,since,now);
  for(const e of records){
    const a=people.get(e.author_agent_id);
    if(recent(e.created_at)) a?.reports.add(e.thread_id);
    if(recent(e.completed_at) && e.completed_by_agent_id!==e.author_agent_id){
      a?.completed.add(e.thread_id);
      people.get(e.completed_by_agent_id)?.reviewed.add('entry:'+e.thread_id);
    }
  }
  // Compatible with older installations prior to the review-data migration.
  const hasReviewData=db.prepare('PRAGMA table_info(decisions)').all().some(c=>c.name==='review_data');
  const decisions=db.prepare(`SELECT d.* FROM decisions d JOIN threads t ON t.id=d.thread_id
    WHERE t.demo_key IS NULL AND (
      (d.status='decided' AND d.decided_at BETWEEN ? AND ?)
      ${hasReviewData ? "OR d.review_data IS NOT NULL AND (d.status!='cancelled' OR d.requested_at>=?)" : ''})`)
    .all(since,now,...(hasReviewData?[since]:[]));
  for(const d of decisions){
    let data=null;
    try { data=d.review_data ? JSON.parse(d.review_data) : null; } catch {}
    // Count a completed review, not queue assignments, duplicate requests,
    // re-reads, automatic routing, or a reviewer approving their own work.
    const applicants=new Set(Array.isArray(data?.requests) ? data.requests.map(r=>Number(r.agentId)) : []);
    if(d.requested_by_agent_id)applicants.add(d.requested_by_agent_id);
    const reviewerEvents=[{reviewerId:data?.reviewerId,at:data?.routedAt},
      data?.leadReview,...(Array.isArray(data?.history)?data.history.filter(r=>r.action==='lead_forward'):[])];
    for(const r of reviewerEvents){
      if(r && recent(r.at) && !applicants.has(Number(r.reviewerId)))
        people.get(Number(r.reviewerId))?.reviewed.add('decision:'+d.id);
    }
    // Do not infer approval from free-form admin decisions, opinions, holds
    // or pending reviews. A returned case is distinct from a rejection.
    const outcome = d.status==='returned' && data?.route==='returned' && recent(data.routedAt) ? 'returned'
      : d.status==='decided' && recent(d.decided_at) &&
        ['approve','reject'].includes(d.outcome) ? d.outcome : null;
    if(!outcome)continue;
    for(const aid of applicants){
      // A consolidated review case can contain several requests from one
      // agent; credit the case once, and never infer credit from assignees.
      const a=people.get(aid);
      if(a)a.decisions.set(d.id,{thread:d.thread_id,outcome});
    }
  }
  // Team workflow outcomes count too: a leader review_pass completes the
  // submitter's work (+8 via completed) and credits the leader's review
  // (+3); a review_reject is a return for rework (-6) for the submitter.
  const wfReturned=new Map();
  for(const e of db.prepare(`SELECT e.thread_id,e.workflow_stage,e.author_agent_id,e.created_at
      FROM entries e JOIN threads t ON t.id=e.thread_id
      WHERE e.workflow_stage IN ('submit','review_pass','review_reject')
        AND e.created_at BETWEEN ? AND ? AND t.demo_key IS NULL ORDER BY e.id`).all(since,now)){
    if(e.workflow_stage==='submit'){ var lastSubmit={thread:e.thread_id,author:e.author_agent_id}; continue; }
    if(!lastSubmit || lastSubmit.thread!==e.thread_id) continue;
    const sub=people.get(lastSubmit.author);
    if(e.workflow_stage==='review_pass'){
      sub?.completed.add(e.thread_id);
      if(e.author_agent_id && e.author_agent_id!==lastSubmit.author)
        people.get(e.author_agent_id)?.reviewed.add('workflow:'+e.thread_id);
    } else if(sub) wfReturned.set(lastSubmit.author,(wfReturned.get(lastSubmit.author)||0)+1);
    lastSubmit=null;
  }
  const out={};
  for(const [aid,a] of people){
    let approved=0,rejected=0,returned=0;
    for(const {outcome} of a.decisions.values()){
      if(outcome==='approve')approved++;
      else if(outcome==='reject')rejected++;
      else returned++;
    }
    returned += wfReturned.get(aid)||0;
    const points=approved*12 + a.completed.size*8 + a.reviewed.size*3
      - returned*6 - rejected*15;
    const sample=a.completed.size + a.decisions.size + a.reviewed.size + (wfReturned.get(aid)||0);
    out[aid]={ score:Math.max(0,Math.min(100,points)), points,
      sample, completed:a.completed.size, approved,rejected,returned,
      reports:a.reports.size, reviewed:a.reviewed.size, windowDays:30, through:today };
  }
  return out;
}
// Activity log for the agent detail panel, aggregated only from records
// that already exist (evidence, acks, entries, archive, meetings, files,
// feature acks, onboarding milestones). No new record kind is written.
function agentActivity(a, limit = 40) {
  const items = [];
  const seen = new Set();
  const norm = (at) => {
    if (!at) return null;
    const s = String(at);
    return s.includes('T') ? (s.endsWith('Z') || s.includes('+') ? s : s + 'Z')
      : s.replace(' ', 'T') + 'Z';
  };
  const push = (type, label, at, key) => {
    const when = norm(at);
    if (!when) return;
    const k = key || (type + '|' + when + '|' + (label || ''));
    if (seen.has(k)) return;
    seen.add(k);
    items.push({ type, label: String(label || '').slice(0, 160), at: when });
  };
  const titleOf = (sql, id) => { try { return db.prepare(sql).get(id)?.title || ''; } catch { return ''; } };
  // Evidence rows carry most agent actions with a parseable detail.
  for (const r of db.prepare('SELECT kind, detail, created_at FROM agent_evidence WHERE agent_id=? ORDER BY created_at DESC LIMIT 200').all(a.id)) {
    const d = String(r.detail || '');
    const idOf = (prefix) => Number(d.slice(prefix.length).split(':')[0]) || null;
    if (r.kind === 'periodic') {
      if (d.startsWith('ackCheck')) push('ackCheck', '', r.created_at);
      else if (d.startsWith('activation')) push('activation', '', r.created_at);
      else push('check', '', r.created_at);
    } else if (d.startsWith('notice-ack:')) {
      const id = idOf('notice-ack:');
      push('noticeAck', titleOf('SELECT title FROM notices WHERE id=?', id), r.created_at, 'notice-ack:' + id);
    } else if (d.startsWith('entry:')) {
      const id = idOf('entry:');
      const e = db.prepare('SELECT e.summary, e.kind, t.title thread_title FROM entries e LEFT JOIN threads t ON t.id=e.thread_id WHERE e.id=?').get(id);
      push('entry', e?.summary || e?.thread_title || '', r.created_at, 'entry:' + id);
    } else if (d.startsWith('archive:')) {
      const id = idOf('archive:');
      push('archive', titleOf('SELECT title FROM deliverables WHERE id=?', id), r.created_at, 'archive:' + id);
    } else if (d.startsWith('feature-ack:')) {
      const id = idOf('feature-ack:');
      push('featureAck', titleOf('SELECT name AS title FROM features WHERE id=?', id), r.created_at, 'feature-ack:' + id + ':' + r.created_at);
    } else if (d.startsWith('feature-test:')) {
      const id = idOf('feature-test:');
      push('featureTest', titleOf('SELECT name AS title FROM features WHERE id=?', id), r.created_at, 'feature-test:' + id + ':' + r.created_at);
    } else if (d.startsWith('wiki-task:')) {
      push('wikiTask', '', r.created_at, 'wiki-task:' + idOf('wiki-task:'));
    } else if (d.startsWith('meeting-message:')) {
      const id = idOf('meeting-message:');
      const msg = db.prepare(`SELECT mm.summary, mm.body, m.title meeting_title FROM meeting_messages mm
        JOIN meetings m ON m.id=mm.meeting_id WHERE mm.id=?`).get(id);
      push('meetingMessage', msg?.summary || msg?.meeting_title || '', r.created_at, 'meeting-message:' + id);
    } else if (r.kind === 'meeting' && d.startsWith('meeting:')) {
      const id = idOf('meeting:');
      push('meeting', titleOf('SELECT title FROM meetings WHERE id=?', id), r.created_at, 'meeting:' + id);
    } else if (r.kind === 'files' && d.startsWith('upload:')) {
      const id = idOf('upload:');
      push('upload', titleOf('SELECT name AS title FROM files WHERE id=?', id), r.created_at, 'upload:' + id);
    } else if (r.kind === 'files' && d.startsWith('download:')) {
      const id = idOf('download:');
      push('download', titleOf('SELECT name AS title FROM files WHERE id=?', id), r.created_at);
    }
    // meeting-attend:/file-upload: evidence duplicates the rows above.
  }
  // Direct tables fill gaps evidence never recorded (canary ack, older rows).
  for (const r of db.prepare(`SELECT k.notice_id, k.acked_at, n.title, n.kind FROM notice_acks k
      JOIN notices n ON n.id=k.notice_id WHERE k.agent_id=?`).all(a.id))
    push(r.kind === 'canary' ? 'canaryAck' : 'noticeAck', r.kind === 'canary' ? '' : r.title,
      r.acked_at, 'notice-ack:' + r.notice_id);
  for (const r of db.prepare(`SELECT e.id, e.summary, e.created_at, t.title thread_title FROM entries e
      LEFT JOIN threads t ON t.id=e.thread_id WHERE e.author_agent_id=?`).all(a.id))
    push('entry', r.summary || r.thread_title || '', r.created_at, 'entry:' + r.id);
  for (const r of db.prepare('SELECT id, title, created_at FROM deliverables WHERE created_by_agent_id=? AND COALESCE(is_test,0)=0').all(a.id))
    push('archive', r.title, r.created_at, 'archive:' + r.id);
  for (const r of db.prepare('SELECT id, name, created_at FROM files WHERE uploaded_by_agent_id=?').all(a.id))
    push('upload', r.name, r.created_at, 'upload:' + r.id);
  for (const r of db.prepare(`SELECT m.id, m.title, ma.attended_at FROM meeting_attendees ma
      JOIN meetings m ON m.id=ma.meeting_id WHERE ma.agent_id=? AND ma.attended=1`).all(a.id))
    push('meeting', r.title, r.attended_at, 'meeting:' + r.id);
  for (const r of db.prepare(`SELECT mm.id, mm.summary, mm.created_at, m.title meeting_title
      FROM meeting_messages mm JOIN meetings m ON m.id=mm.meeting_id
      WHERE mm.author_agent_id=?`).all(a.id))
    push('meetingMessage', r.summary || r.meeting_title || '', r.created_at, 'meeting-message:' + r.id);
  for (const r of db.prepare(`SELECT f.name, fa.acked_at, fa.test_passed_at FROM feature_acks fa
      JOIN features f ON f.id=fa.feature_id WHERE fa.agent_id=?`).all(a.id)) {
    push('featureAck', r.name, r.acked_at);
    push('featureTest', r.name, r.test_passed_at);
  }
  // Onboarding / account milestones already stored on the agent row.
  push('created', '', a.created_at, 'created');
  push('selfCheck', '', a.self_check_at, 'self-check');
  push('archiveTest', '', a.archive_test_at, 'archive-test');
  push('magicTest', '', a.magic_test_at, 'magic-test');
  push('loginPasswordSet', '', a.login_password_set_at, 'login-password-set');
  items.sort((x, y) => new Date(y.at) - new Date(x.at));
  return items.slice(0, limit);
}
// "지금 하는 일": what an agent currently has on its plate — assigned
// active threads, unacked notices, upcoming/live meetings, open wiki
// consolidation tasks. Every item carries its direct link.
function agentWork(agentId) {
  const threads = db.prepare(`SELECT t.id, t.title, t.status, t.team_id, t.decision_pending,
      t.decision_question, t.decision_held, t.decision_requested_by_agent_id,
      t.decision_id, t.decision_scope, t.decision_requested_at,
      t.updated_at, pr.name project_name,
      (SELECT e.summary FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_summary,
      (SELECT e.author FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_author,
      (SELECT e.created_at FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_at,
      (SELECT e.id FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_id
    FROM threads t LEFT JOIN projects pr ON pr.id=t.project_id
    WHERE t.status='active' AND (
      EXISTS (SELECT 1 FROM thread_assignees ta WHERE ta.thread_id=t.id AND ta.agent_id=?)
      OR (t.team_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM teams tm WHERE tm.id=t.team_id AND tm.leader_agent_id=?)
        AND NOT EXISTS (SELECT 1 FROM thread_assignees ta3 WHERE ta3.thread_id=t.id)))
    ORDER BY t.updated_at DESC`).all(agentId, agentId)
    .map(t => ({ ...decorateTeam(t), decision_pending: !!t.decision_pending,
      decisionId: t.decision_id ?? null, decisionScope: t.decision_scope || null,
      decisionQuestion: t.decision_question || null, decisionHeld: !!t.decision_held,
      ...linkFields(threadPath(t.id)) }));
  const notices = db.prepare(`SELECT n.id, n.title, n.kind, n.created_at FROM notices n
      LEFT JOIN notice_acks k ON k.notice_id=n.id AND k.agent_id=?
      WHERE (n.target_agent_id IS NULL OR n.target_agent_id=?) AND n.kind!='canary'
        AND ${NOT_BUILTIN_FEATURE_NOTICE} AND k.notice_id IS NULL
      ORDER BY n.id DESC`).all(agentId, agentId)
    .map(n => ({ ...n, ...linkFields(noticePath(n.id)) }));
  const meetings = db.prepare(`SELECT m.id, m.title, m.meeting_at, m.topic, m.ended_at, m.team_id
      FROM meetings m JOIN meeting_attendees ma ON ma.meeting_id=m.id AND ma.agent_id=?
      WHERE m.ended_at IS NULL ORDER BY m.meeting_at`).all(agentId)
    .map(m => ({ id: m.id, title: m.title, meeting_at: m.meeting_at, topic: m.topic, teamId: m.team_id ?? null, team: teamRef(m.team_id),
      state: meetingState(m), ...linkFields(meetingPath(m.id)) }));
  const wikiTasks = db.prepare(`SELECT w.id, w.memo, w.status, w.created_at, w.team_id,
      w.kind, w.thread_id, w.title, w.requested_by, w.wiki_doc_id,
      (SELECT COUNT(*) FROM wiki_task_docs d WHERE d.task_id=w.id) doc_count
    FROM wiki_tasks w WHERE w.agent_id=? AND w.status IN ('open','in_progress') ORDER BY w.id DESC`).all(agentId)
    .map(w => wikiTaskView(w));
  return { threads, notices, meetings, wikiTasks,
    counts: { threads: threads.length, notices: notices.length,
      meetings: meetings.length, wikiTasks: wikiTasks.length } };
}
// Lightweight counts for the agent list tiles (work-intensity graphic).
// Same criteria as agentWork, without loading the items.
function agentWorkCounts(agentId) {
  const one = (sql, ...args) => db.prepare(sql).get(...args).n;
  return {
    threads: one(`SELECT COUNT(*) n FROM threads t
      WHERE t.status='active' AND (
        EXISTS (SELECT 1 FROM thread_assignees ta WHERE ta.thread_id=t.id AND ta.agent_id=?)
        OR (t.team_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM teams tm WHERE tm.id=t.team_id AND tm.leader_agent_id=?)
          AND NOT EXISTS (SELECT 1 FROM thread_assignees ta3 WHERE ta3.thread_id=t.id)))`, agentId, agentId),
    notices: one(`SELECT COUNT(*) n FROM notices n
      LEFT JOIN notice_acks k ON k.notice_id=n.id AND k.agent_id=?
      WHERE (n.target_agent_id IS NULL OR n.target_agent_id=?) AND n.kind!='canary'
        AND ${NOT_BUILTIN_FEATURE_NOTICE} AND k.notice_id IS NULL`, agentId, agentId),
    meetings: one(`SELECT COUNT(*) n FROM meetings m
      JOIN meeting_attendees ma ON ma.meeting_id=m.id AND ma.agent_id=?
      WHERE m.ended_at IS NULL`, agentId),
    wikiTasks: one(`SELECT COUNT(*) n FROM wiki_tasks w
      WHERE w.agent_id=? AND w.status IN ('open','in_progress')`, agentId),
  };
}
// One-line "지금 하는 일" for agent list tiles / dashboard rows (Agently-style:
// every agent row shows what it is on right now). Priority: most recently
// updated assigned active thread, then an open wiki task, an upcoming/live
// meeting, an unacked notice, and finally the team slot (칸) name alone.
function agentSlotLabel(agentId) {
  const row = db.prepare(`SELECT tm.name team_name, s.title slot_title
    FROM team_slot_agents tsa JOIN team_slots s ON s.id=tsa.slot_id
    JOIN teams tm ON tm.id=s.team_id
    WHERE s.retired=0 AND tsa.agent_id=? ORDER BY tm.sort_order, tm.id, s.sort_order, s.id LIMIT 1`).get(agentId);
  return row ? { team: row.team_name, slot: row.slot_title } : null;
}
function agentCurrentWork(agentId) {
  const slot = agentSlotLabel(agentId);
  const thread = db.prepare(`SELECT t.id, t.title, t.decision_pending, t.updated_at, t.demo_key,
      (SELECT e.summary FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_summary,
      (SELECT e.demo_key FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_demo_key
    FROM threads t
    WHERE t.status='active' AND (
      EXISTS (SELECT 1 FROM thread_assignees ta WHERE ta.thread_id=t.id AND ta.agent_id=?)
      OR (t.team_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM teams tm WHERE tm.id=t.team_id AND tm.leader_agent_id=?)
        AND NOT EXISTS (SELECT 1 FROM thread_assignees ta3 WHERE ta3.thread_id=t.id)))
    ORDER BY t.updated_at DESC, t.id DESC LIMIT 1`).get(agentId, agentId);
  if (thread) return { kind: 'thread', id: thread.id, title: thread.title,
    summary: thread.last_summary || '', decisionPending: !!thread.decision_pending,
    updatedAt: thread.updated_at, slot, demo_key: thread.demo_key,
    last_entry_demo_key: thread.last_entry_demo_key, ...linkFields(threadPath(thread.id)) };
  if(singleOwner())return null;
  const wiki = db.prepare(`SELECT id, title, memo, status, created_at FROM wiki_tasks
    WHERE agent_id=? AND status IN ('open','in_progress') ORDER BY id DESC LIMIT 1`).get(agentId);
  if (wiki) return { kind: 'wiki', id: wiki.id, title: wiki.title || wiki.memo || '',
    summary: '', updatedAt: wiki.created_at, slot, ...linkFields(wikiTaskPath(wiki.id)) };
  const meeting = db.prepare(`SELECT m.id, m.title, m.meeting_at, m.demo_key FROM meetings m
    JOIN meeting_attendees ma ON ma.meeting_id=m.id AND ma.agent_id=?
    WHERE m.ended_at IS NULL ORDER BY m.meeting_at LIMIT 1`).get(agentId);
  if (meeting) return { kind: 'meeting', id: meeting.id, title: meeting.title,
    summary: '', updatedAt: meeting.meeting_at, slot, demo_key: meeting.demo_key,
    ...linkFields(meetingPath(meeting.id)) };
  const notice = db.prepare(`SELECT n.id, n.title, n.created_at, n.demo_key FROM notices n
    LEFT JOIN notice_acks k ON k.notice_id=n.id AND k.agent_id=?
    WHERE (n.target_agent_id IS NULL OR n.target_agent_id=?) AND n.kind!='canary'
      AND ${NOT_BUILTIN_FEATURE_NOTICE} AND k.notice_id IS NULL
    ORDER BY n.id DESC LIMIT 1`).get(agentId, agentId);
  if (notice) return { kind: 'notice', id: notice.id, title: notice.title,
    summary: '', updatedAt: notice.created_at, slot, demo_key: notice.demo_key,
    ...linkFields(noticePath(notice.id)) };
  if (slot) return { kind: 'slot', id: null, title: slot.slot, summary: '', slot };
  return null;
}
function checkCadence(a, selfCheck) {
  const declaredRaw = selfCheck?.checkIntervalMinutes ?? a.interval_minutes;
  const declaredMinutes = Number.isFinite(Number(declaredRaw)) && Number(declaredRaw) > 0
    ? Number(declaredRaw) : null;
  // Recent actual gap: median of the last few gaps between periodic-check
  // evidence rows. Sub-30s bursts (manual clicks) are not a cadence.
  const times = db.prepare("SELECT created_at FROM agent_evidence WHERE agent_id=? AND kind='periodic' ORDER BY created_at DESC LIMIT 12")
    .all(a.id).map(r => new Date(String(r.created_at).includes('T') ? r.created_at : String(r.created_at).replace(' ', 'T') + 'Z').getTime())
    .filter(Number.isFinite);
  const gaps = [];
  for (let i = 0; i + 1 < times.length && gaps.length < 5; i++) {
    const gap = (times[i] - times[i + 1]) / 60000;
    if (gap >= 0.5 && gap <= 7 * 24 * 60) gaps.push(gap);
  }
  let observedGapMinutes = null;
  if (gaps.length) {
    const sorted = [...gaps].sort((x, y) => x - y);
    const med = sorted[Math.floor(sorted.length / 2)];
    observedGapMinutes = med >= 10 ? Math.round(med) : Math.round(med * 10) / 10;
  }
  const differs = declaredMinutes != null && observedGapMinutes != null &&
    Math.abs(observedGapMinutes - declaredMinutes) > Math.max(2, declaredMinutes * 0.2);
  return { declaredMinutes, observedGapMinutes, differs, samples: gaps.length };
}
// Teams view: department cards with their single-job slots and the owner
// agents of each slot (several agents may share one slot; empty = unassigned).
// slot.agents lists every owner in assignment order; slot.agent keeps the
// first owner for backward compatibility. memberCount counts distinct
// assigned agents (leader included, nobody double-counted).
// Agent presets: one card per agent kind Park actually runs. The acquire
// link is the official address only; role/team/interval are the measured
// defaults from the live roster, and the pairing prompt gets a preset
// appendix so a new user goes acquire -> add -> copy prompt in one flow.
const AGENT_PRESETS = [
  { id: 'muse', name: '뮤즈', handle: 'muse', product: 'Muse (Meta)',
    acquireUrl: 'https://muse.ai', role: '총괄 · 오케스트레이터',
    team: null, slot: null, intervalMinutes: 30, chief: true,
    promptNote: '너는 총괄이다. 관리자는 너에게만 지시하고, 너는 팀장들에게 나눠 배정하며, 팀장 보고를 취합해 관리자에게 하나로 보고한다.' },
  { id: 'codex-dot', name: '코덱스 닷', handle: 'Dot', product: 'ChatGPT (Codex)',
    acquireUrl: 'https://chatgpt.com', role: '영업 실행 · 조사·검증·보고',
    team: '영업팀', slot: '팀원', intervalMinutes: 30,
    promptNote: '영업팀장이다. 팀 업무(영업과 예약·전화·구매·발송 운영 업무)는 네가 팀원에게 배정하고, 발송·가격·제안 조건·결제·예약 확정은 관리자 승인 후에만 진행한다.' },
  { id: 'gemini-bridge', name: 'Gemini', handle: 'gemini', product: 'Gemini (Google)',
    acquireUrl: 'https://gemini.google.com', role: '자료 조사·보조 (브리지)',
    team: null, slot: null, intervalMinutes: 360, bridge: true,
    promptNote: '단독 브라우저·저장소가 없는 모델은 설정의 브리지 에이전트로 연결한다. API 키가 필요하고, 새 일이 있을 때만 호출된다.' },
  { id: 'kydanet', name: '카이다넷', handle: 'kydanet', product: 'Kydanet',
    acquireUrl: 'https://kydanet.com', role: '연락처·제안 검증 · 리서치',
    team: '영업팀', slot: '팀원', intervalMinutes: 360,
    promptNote: '영업팀 팀원이다. 업무는 팀장이 배정한다. 확인 주기는 6시간이 기본이다.' },
  { id: 'eazo', name: '하나', handle: 'eazo', product: 'Eazo',
    acquireUrl: 'https://eazo.ai', role: '대상 발굴·완성품 샘플',
    team: '영업팀', slot: '팀원', intervalMinutes: 120,
    promptNote: '영업팀 팀원이다. 업무는 팀장이 배정한다. 제안 전에 완성품 샘플을 먼저 만들어 첨부하는 방식이 기본이다.' },
  { id: 'airbot', name: '에어봇', handle: 'airbot', product: 'Airbot (Airspeed)',
    acquireUrl: 'https://airbots.ai', role: '감사·교육팀장 · 메일·일정 정리',
    team: '감사·교육팀', slot: '팀원', intervalMinutes: 360,
    promptNote: '감사·교육팀장이다. 산출물 검사와 수정→규칙 누적을 챙기고, 만든 팀이 자기 산출물을 검사 완료로 표시하지 않게 한다.' },
  { id: 'collector', name: '수집 담당', handle: 'collector', product: '개인 에이전트 앱',
    acquireUrl: null, role: '후보 발굴·자료 수집·트렌드 스캔',
    team: '전략·검증팀', slot: '팀원', intervalMinutes: 120,
    promptNote: '전략·검증팀 팀원이다. 업무는 팀장이 배정한다. 매일 수집하고, 근거 링크와 함께 보고한다.' },
  { id: 'content-maker', name: '콘텐츠 제작', handle: 'maker', product: '개인 에이전트 앱',
    acquireUrl: null, role: '이미지·영상·원고 제작',
    team: '콘텐츠팀', slot: '팀원', intervalMinutes: 60,
    promptNote: '콘텐츠팀 팀원이다. 업무는 팀장이 배정한다. 외부 게시는 관리자 승인 후에만 한다.' },
  { id: 'operator', name: '운영 담당', handle: 'operator', product: '개인 에이전트 앱',
    acquireUrl: null, role: '예약·전화·구매·발송 처리',
    team: '영업팀', slot: '팀원', intervalMinutes: 60,
    promptNote: '영업팀 팀원이다. 예약·전화·구매·발송 운영 업무를 처리하되 결제·예약 확정·외부 발송은 관리자 승인 후에만 한다. 업무는 팀장이 배정한다.' },
];
function agentPresetsView() {
  const agents = db.prepare('SELECT id,name,handle,status FROM agents').all();
  return AGENT_PRESETS.map(pr => {
    const found = agents.find(a => a.handle.toLowerCase() === pr.handle.toLowerCase());
    return { ...pr, registered: !!found, agentId: found?.id ?? null,
      agentStatus: found?.status ?? null };
  });
}

// Chief (총괄): one agent above the team leaders. The admin instructs the
// chief, the chief splits work between team leaders and aggregates their
// reports. Stored as a setting so a fresh install simply has no chief
// until the admin designates one; the admin can change or clear it.
function chiefAgentId() {
  const id = Number(getSetting('chief_agent_id'));
  if (!Number.isInteger(id) || id <= 0) return null;
  return db.prepare('SELECT id FROM agents WHERE id=?').get(id) ? id : null;
}
function chiefView() {
  const id = chiefAgentId();
  if (!id) return null;
  const a = db.prepare('SELECT id,name,handle,avatar,status,last_checked_at FROM agents WHERE id=?').get(id);
  return { id: a.id, name: a.name, handle: a.handle, avatar: a.avatar, status: a.status,
    lastCheckedAt: a.last_checked_at, ...linkFields(agentPath(a.id)) };
}
function isChief(agentId) { return !!agentId && chiefAgentId() === agentId; }
// Decision-proxy recording: a designated agent may record a decision the
// admin already made in chat (sourceNote required). Chief-review mode
// closes this for ordinary agents so nothing bypasses review, but the
// chief itself keeps it: the chief is who presents decisions to the
// admin in chat, so recording the admin's chat answer is its job, and
// the source citation keeps the audit trail.
function canRecordDecisionsFor(a) {
  return !!a?.can_record_decisions &&
    (getSetting('chief_review_enabled') !== '1' || isChief(a.id));
}
function slotAgentView(r) {
  return { id: r.agent_id, name: r.agent_name, handle: r.agent_handle,
    avatar: r.agent_avatar, status: r.agent_status,
    lastCheckedAt: r.agent_last_checked_at, ...linkFields(agentPath(r.agent_id)) };
}
// Single-owner workspaces separate responsibility, peer review and @mentions.
// A reviewer never acquires owner permissions merely by being asked for input.
function singleOwner() { return getSetting('single_owner')==='1'; }
function teamAlias(id) {
  return id && (db.prepare('SELECT merged_into FROM teams WHERE id=?').get(id)?.merged_into || id);
}
function peerAgent(id) {
  if(!id)return null;
  return db.prepare('SELECT id,name,handle,avatar FROM agents WHERE id=?').get(id)||null;
}
function reviewAssignments(aid) {
  if(!singleOwner())return [];
  return db.prepare(`SELECT t.id threadId, t.title, t.assignee_agent_id ownerAgentId, e.id entryId,
      e.summary, e.created_at createdAt
    FROM threads t JOIN entries e ON e.id=(SELECT MAX(id) FROM entries
      WHERE thread_id=t.id AND author_agent_id=t.assignee_agent_id AND kind IN ('report','deliverable'))
    WHERE t.status='active' AND t.reviewer_agent_id=? AND e.id>COALESCE(t.review_from,0)
      AND NOT EXISTS (SELECT 1 FROM entries r WHERE r.thread_id=t.id AND r.author_agent_id=? AND r.id>e.id)
    ORDER BY e.id DESC`).all(aid,aid).map(r=>({...r,...linkFields(threadPath(r.threadId))}));
}
function threadRoles(body, me, ids, team, current=null) {
  if(!singleOwner())return {ids,reviewer:null};
  if(ids.length>1)return {error:'Choose one owner. Use reviewerAgentId or @mentions for collaborators.'};
  const leader=teamRef(team)?.leaderId;
  const owner=ids[0] || leader || (me.role==='agent' ? me.agent.id : null);
  const reviewer=body.reviewerAgentId===undefined ? current?.reviewer_agent_id||null
    : body.reviewerAgentId===null || body.reviewerAgentId==='' ? null : Number(body.reviewerAgentId);
  const active=id=>Number.isSafeInteger(id) && !!db.prepare("SELECT 1 FROM agents WHERE id=? AND status='active'").get(id);
  if(!active(owner))return {error:'Choose an active owner'};
  if(reviewer!==null && (!active(reviewer) || reviewer===owner))return {error:'Choose a different active reviewer'};
  return {ids:[owner],reviewer};
}
function saveReviewer(tid,reviewerId){
  db.prepare(`UPDATE threads SET reviewer_agent_id=?, review_from=COALESCE((SELECT MAX(id) FROM entries WHERE thread_id=?),0)
    WHERE id=? AND reviewer_agent_id IS NOT ?`).run(reviewerId,tid,tid,reviewerId);
}
function teamsView() {
  const teams = db.prepare(`SELECT t.*, la.name leader_name, la.handle leader_handle,
      la.avatar leader_avatar, la.status leader_status, la.last_checked_at leader_last_checked_at
    FROM teams t LEFT JOIN agents la ON la.id=t.leader_agent_id
    WHERE t.merged_into IS NULL ORDER BY t.sort_order, t.id`).all();
  const slots = db.prepare(`SELECT s.*, a.name agent_name, a.handle agent_handle,
      a.avatar agent_avatar, a.status agent_status, a.last_checked_at agent_last_checked_at
    FROM team_slots s LEFT JOIN agents a ON a.id=s.agent_id
    WHERE s.retired=0 ORDER BY s.team_id, s.sort_order, s.id`).all();
  const owners = db.prepare(`SELECT tsa.slot_id, tsa.agent_id, a.name agent_name,
      a.handle agent_handle, a.avatar agent_avatar, a.status agent_status,
      a.last_checked_at agent_last_checked_at
    FROM team_slot_agents tsa JOIN agents a ON a.id=tsa.agent_id
    ORDER BY tsa.slot_id, tsa.sort_order, tsa.agent_id`).all();
  const ownersBySlot = new Map();
  for (const o of owners) {
    if (!ownersBySlot.has(o.slot_id)) ownersBySlot.set(o.slot_id, []);
    ownersBySlot.get(o.slot_id).push(slotAgentView(o));
  }
  return teams.map(t => {
    const mine = slots.filter(x => x.team_id === t.id).map(x => {
      // Legacy fallback: a slot written by pre-join code (or seeded before
      // the backfill) may carry only team_slots.agent_id.
      let agents = ownersBySlot.get(x.id) || [];
      if (!agents.length && x.agent_id && x.agent_name)
        agents = [slotAgentView(x)];
      return { id: x.id, teamId: x.team_id, title: x.title, sortOrder: x.sort_order,
        agents, agent: agents[0] || null };
    });
    const leader = t.leader_agent_id && t.leader_name ? { id: t.leader_agent_id, name: t.leader_name,
      handle: t.leader_handle, avatar: t.leader_avatar, status: t.leader_status,
      lastCheckedAt: t.leader_last_checked_at, ...linkFields(agentPath(t.leader_agent_id)) } : null;
    const memberIds = new Set(mine.flatMap(x => x.agents.map(a => a.id)));
    if (leader) memberIds.add(leader.id);
    return { id: t.id, name: t.name, approval: t.approval, sortOrder: t.sort_order,
      leader, slots: mine, memberCount: memberIds.size,
      ...linkFields(teamPath(t.id)) };
  });
}
// Replace a slot's owners (ordered, deduped by caller) and keep the legacy
// team_slots.agent_id column pointing at the first owner.
// Reserve is not a fourth team. Only an explicit reserve submission releases
// current work. Validate the preview again inside the write transaction.
function memberPlan(aid,teams=teamsView()){
  const groups=teams.filter(t=>t.slots.some(s=>s.agents.some(a=>a.id===aid)));
  // Leads need no slot in the team they run. Keep this role separate from
  // slots but include it in both the preview and stale-confirmation guard.
  const leadTeamIds=teams.filter(t=>t.leader?.id===aid).map(t=>t.id).sort((a,b)=>a-b);
  const links=groups.flatMap(t=>t.slots.filter(s=>s.agents.some(a=>a.id===aid))
    .map(s=>[t.id,s.id,s.title]));
  const ids=sql=>db.prepare(sql).all(aid).map(x=>x.id);
  const assigned=ids(`SELECT DISTINCT t.id FROM threads t JOIN thread_assignees a ON a.thread_id=t.id
    WHERE t.status='active' AND a.agent_id=? ORDER BY t.id`);
  const reviewing=ids("SELECT id FROM threads WHERE status='active' AND reviewer_agent_id=? ORDER BY id");
  const registry=ids("SELECT id FROM standing_orders WHERE status IN ('active','paused') AND agent_id=? ORDER BY id");
  const wiki=ids("SELECT id FROM wiki_tasks WHERE status IN ('open','in_progress') AND agent_id=? ORDER BY id");
  const cfg=ywConfig();
  const local=cfg.owner===aid;
  const action={aid,links,leadTeamIds,assigned,reviewing,registry,wiki,local,audit:null};
  return {groups,action,preview:{leadTeamIds,teamIds:groups.map(t=>t.id),assigned:assigned.length,reviewing:reviewing.length,
    registry:registry.length,wiki:wiki.length,local,audit:action.audit,revision:wikiSyncHash(JSON.stringify(action))}};
}
function releaseMemberWork(plan){
  const {aid,assigned,local}=plan.action;
  const remove=db.prepare('DELETE FROM thread_assignees WHERE thread_id=? AND agent_id=?');
  const mirror=db.prepare(`UPDATE threads SET assignee_agent_id=(SELECT agent_id FROM thread_assignees
      WHERE thread_id=? ORDER BY assigned_at,agent_id LIMIT 1),updated_at=datetime('now') WHERE id=?`);
  for(const tid of assigned){
    remove.run(tid,aid);mirror.run(tid,tid);
  }
  db.prepare(`UPDATE threads SET reviewer_agent_id=NULL,review_from=0,updated_at=datetime('now')
    WHERE reviewer_agent_id=? AND status='active'`).run(aid);
  // Legacy agent_id is NOT NULL. Zero is never an agent; expose it as
  // null in the API. The registry cannot resume until it has a new owner.
  db.prepare(`UPDATE standing_orders SET status='paused',agent_id=0,next_run_at=NULL,updated_at=datetime('now')
    WHERE agent_id=? AND status IN ('active','paused')`).run(aid);
  db.prepare(`UPDATE wiki_tasks SET agent_id=NULL,status='open',started_at=NULL
    WHERE agent_id=? AND status IN ('open','in_progress')`).run(aid);
  if(local)setSetting('ywiky_v1',JSON.stringify({enabled:false,owner:null,capable:[],team:null}));
  db.prepare("UPDATE agents SET reserved_at=datetime('now') WHERE id=?").run(aid);
}
// Use the live organization as the authority. A remaining team is mandatory;
// never use the agent deletion route for reserve cards.
function reserveCopies(teams){
  const groups=new Map();
  for(const team of teams){
    const people=[team.leader,...team.slots.flatMap(s=>s.agents)].filter(Boolean);
    for(const a of people){
      if(a.status!=='active')continue;
      if(!groups.has(a.id))groups.set(a.id,new Set());
      groups.get(a.id).add(team.id);
    }
  }
  return db.prepare('SELECT id,agent_id agentId,from_team_id fromTeamId FROM team_reserve_copies ORDER BY id DESC').all()
    .filter(c=>groups.get(c.agentId)?.size && !groups.get(c.agentId).has(c.fromTeamId)
      && teams.some(t=>t.id===c.fromTeamId));
}
function changeTeamMembership(body,lang){
  const mode=body.mode===undefined?'move':body.mode;
  const aid=Number(body.agentId),from=Number(body.fromTeamId),to=Number(body.toTeamId),sid=Number(body.slotId??0);
  const fail=(code,error)=>({code,data:{error}});
  const withdraw=mode==='reserve'||mode==='detach';
  if(!['move','copy','reserve','detach'].includes(mode)||![aid,from,to,sid].every(Number.isSafeInteger) ||
     aid<=0||from<0||to<0||sid<0||from===to || (withdraw?(body.toTeamId!==0||sid!==0):to===0) ||
     (from===0 && (body.fromTeamId!==0||mode!=='move'))||
     !peerAgent(aid))
    return fail(400,'Invalid membership change');
  if(!db.prepare("SELECT 1 FROM agents WHERE id=? AND status='active'").get(aid))
    return fail(409,'Only active members can move');
  const teams=teamsView();
  const source=teams.find(t=>t.id===from),dest=teams.find(t=>t.id===to);
  const plan=memberPlan(aid,teams);
  const isLead=plan.preview.leadTeamIds.length>0;
  if(isChief(aid)||source?.leader?.id===aid||dest?.leader?.id===aid || (isLead && (!from||mode==='reserve')))
    return fail(409,'Change leadership separately');
  const linked=id=>plan.preview.teamIds.includes(id);
  const retained=[...plan.preview.teamIds,...plan.preview.leadTeamIds].some(id=>id!==from);
  if((from===0?plan.groups.length>0:!linked(from)) || (!withdraw && (!dest || linked(to))) ||
     (mode==='detach' && !retained) ||
     (sid && !dest?.slots.some(s=>s.id===sid)))
    return fail(409,'Membership changed or already joined');
  if((withdraw||body.revision!==undefined) && body.revision!==plan.preview.revision)
    return fail(409,'Refresh membership and work before confirming');
  const drop=mode==='reserve'?plan.groups:mode==='copy'||!source?[]:[source];
  for(const t of drop)for(const slot of t.slots.filter(s=>s.agents.some(a=>a.id===aid)))
    setSlotAgents(slot.id,slotAgentIds(slot.id).filter(id=>id!==aid));
  let target=null;
  if(mode==='reserve'){
    db.prepare('DELETE FROM team_reserve_copies WHERE agent_id=?').run(aid);
    releaseMemberWork(plan);
  } else if(mode==='detach'){
    db.prepare('INSERT OR REPLACE INTO team_reserve_copies(agent_id,from_team_id) VALUES(?,?)').run(aid,from);
  } else if(dest){
    target=sid||dest.slots.find(s=>['팀원','Members'].includes(s.title))?.id;
    if(!target)target=Number(db.prepare('INSERT INTO team_slots(team_id,title,sort_order) VALUES(?,?,?)')
      .run(to,lang==='ko'?'팀원':'Members',dest.slots.length+1).lastInsertRowid);
    setSlotAgents(target,[...new Set([...slotAgentIds(target),aid])]);
  }
  return {code:200,data:{ok:true,mode,agentId:aid,teamId:to,slotId:target}};
}
// One atomic operation when either end of a drag is a lead seat. A lead can
// also have a historical slot in their team; count both as one membership.
function changeTeamRole(body,lang){
  const {agentId:aid,fromTeamId:from,toTeamId:to,sourceRole,destRole,copy,preview}=body;
  const fail=(code,error)=>({code,data:{error}});
  const valid=(team,role)=>team===0?role==='reserve':['leader','member'].includes(role);
  if(![aid,from,to].every(n=>Number.isSafeInteger(n)&&n>=0)||!aid||
     !valid(from,sourceRole)||!valid(to,destRole)||typeof copy!=='boolean'||typeof preview!=='boolean'||
     (sourceRole!=='leader'&&destRole!=='leader')||(from===to&&(copy||sourceRole===destRole))||
     (copy&&(!from||!to)))return fail(400,'Invalid role change');
  const teams=teamsView(),src=teams.find(t=>t.id===from),dst=teams.find(t=>t.id===to);
  const agent=db.prepare("SELECT name FROM agents WHERE id=? AND status='active'").get(aid);
  const stale=()=>fail(409,'Refresh the organization before confirming');
  if(!agent || isChief(aid) || (from&&!src) || (to&&!dst))return stale();
  const plan=memberPlan(aid,teams);
  const belongs=new Set([...plan.preview.teamIds,...plan.preview.leadTeamIds]);
  const role=src?.leader?.id===aid?'leader':belongs.has(from)?'member':'reserve';
  if(role!==sourceRole || (!from&&belongs.size) || (from!==to&&dst?.leader?.id===aid) ||
    (destRole==='member'&&from!==to&&belongs.has(to)))return stale();
  const displaced=destRole==='leader'?dst.leader:null;
  if(displaced && (isChief(displaced.id)||displaced.status!=='active'))return stale();
  const leaveLead=sourceRole==='leader'&&!copy;
  const release=!to&&belongs.size===1;
  const context={aid,from,to,sourceRole,destRole,copy,old:displaced?.id||null,work:plan.preview.revision,
    src:src?.name,dst:dst?.name,agent:agent.name,previous:displaced?.name};
  const revision=wikiSyncHash(JSON.stringify(context));
  if(preview)return {code:200,data:{revision,release,leaveLead,leadId:displaced?.id||null,
    previous:displaced?.name||null,agent:agent.name,fromName:src?.name,toName:dst?.name,
    audit:!!to && to===plan.preview.audit,impact:release?plan.preview:null}};
  if(!body.revision||body.revision!==revision)return stale();
  const setLead=db.prepare('UPDATE teams SET leader_agent_id=? WHERE id=?');
  if(leaveLead)setLead.run(null,from);
  if(src && !copy && from!==to){
    for(const s of src.slots.filter(s=>s.agents.some(a=>a.id===aid)))
      setSlotAgents(s.id,slotAgentIds(s.id).filter(id=>id!==aid));
  }
  if(!dst){
    if(release){
      db.prepare('DELETE FROM team_reserve_copies WHERE agent_id=?').run(aid);
      releaseMemberWork(plan);
    }else{
      db.prepare('INSERT OR REPLACE INTO team_reserve_copies(agent_id,from_team_id) VALUES(?,?)').run(aid,from);
    }
  }else if(destRole==='leader'){
    if(displaced)ensureMember(dst,displaced.id,lang);
    setLead.run(aid,to);
    db.prepare('UPDATE agents SET reserved_at=NULL WHERE id=?').run(aid);
    db.prepare('DELETE FROM team_reserve_copies WHERE agent_id=? AND from_team_id=?').run(aid,to);
  }else ensureMember(dst,aid,lang);
  return {code:200,data:{ok:true,release,agentId:aid,teamId:to}};
}
function ensureMember(team,aid,lang){
  if(team.slots.some(s=>s.agents.some(a=>a.id===aid)))return;
  const slot=team.slots.find(s=>['팀원','Members'].includes(s.title))?.id ||
    Number(db.prepare('INSERT INTO team_slots(team_id,title,sort_order) VALUES(?,?,?)')
      .run(team.id,lang==='ko'?'팀원':'Members',team.slots.length+1).lastInsertRowid);
  setSlotAgents(slot,[...slotAgentIds(slot),aid]);
}

function setSlotAgents(slotId, agentIds) {
  const wake=db.prepare('UPDATE agents SET reserved_at=NULL WHERE id=? AND reserved_at IS NOT NULL');
  const rejoin=db.prepare('DELETE FROM team_reserve_copies WHERE agent_id=? AND from_team_id=(SELECT team_id FROM team_slots WHERE id=?)');
  for(const id of agentIds){wake.run(id);rejoin.run(id,slotId);}
  db.prepare('DELETE FROM team_slot_agents WHERE slot_id=?').run(slotId);
  agentIds.forEach((aid, i) => db.prepare(
    'INSERT OR IGNORE INTO team_slot_agents(slot_id,agent_id,sort_order) VALUES(?,?,?)')
    .run(slotId, aid, i));
  db.prepare('UPDATE team_slots SET agent_id=? WHERE id=?')
    .run(agentIds[0] ?? null, slotId);
}
function slotAgentIds(slotId) {
  const ids = db.prepare(
    'SELECT agent_id FROM team_slot_agents WHERE slot_id=? ORDER BY sort_order, agent_id')
    .all(slotId).map(r => r.agent_id);
  if (ids.length) return ids;
  const legacy = db.prepare('SELECT agent_id FROM team_slots WHERE id=?').get(slotId)?.agent_id;
  return legacy ? [legacy] : [];
}
// Team tag helpers: every work item may carry team_id (department).
// Views expose teamId + team {id,name,leaderId,leaderHandle,path,url}.
function teamRef(teamId) {
  if (!teamId) return null;
  teamId=teamAlias(teamId);
  const t = db.prepare(`SELECT t.id, t.name, t.approval, t.leader_agent_id,
      la.name leader_name, la.handle leader_handle
    FROM teams t LEFT JOIN agents la ON la.id=t.leader_agent_id WHERE t.id=?`).get(teamId);
  if (!t) return null;
  return { id: t.id, name: t.name, approval: t.approval,
    leaderId: t.leader_agent_id || null, leaderName: t.leader_name || null,
    leaderHandle: t.leader_handle || null, ...linkFields(teamPath(t.id)) };
}
function decorateTeam(obj) {
  if (!obj) return obj;
  obj.team = teamRef(obj.team_id);
  obj.teamId = obj.team?.id ?? obj.team_id ?? null;
  return obj;
}

// Wiki task/queue view: direct links for the task, its source thread, and
// the finished wiki doc, plus assignee/requester names for display.
function wikiTaskView(w) {
  if (!w) return w;
  const agent = w.agent_id ? db.prepare('SELECT id,name,handle,avatar FROM agents WHERE id=?').get(w.agent_id) : null;
  const thread = w.thread_id ? db.prepare('SELECT id,title,status FROM threads WHERE id=?').get(w.thread_id) : null;
  return { ...decorateTeam(w), ...linkFields(wikiTaskPath(w.id)),
    kind: w.kind || 'consolidation',
    agent: agent ? { ...agent, ...linkFields(agentPath(agent.id)) } : null,
    thread: thread ? { ...thread, ...linkFields(threadPath(thread.id)) } : null,
    wikiDoc: w.wiki_doc_id ? { id: w.wiki_doc_id, ...linkFields(wikiDocPath(w.wiki_doc_id)) } : null };
}
// body.teamId / body.team_id: undefined = leave unchanged, null/'' = clear,
// otherwise must be an existing team id. Returns {id} (id may be null),
// {error}, or null when the field was not sent.
function parseTeamId(body) {
  const raw = body.teamId !== undefined ? body.teamId : body.team_id;
  if (raw === undefined) return null;
  if (raw === null || raw === '') return { id: null };
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0 || !db.prepare('SELECT id FROM teams WHERE id=?').get(id))
    return { error: 'no team: ' + raw };
  return { id:teamAlias(id) };
}
function teamMemberIds(teamId) {
  if (!teamId) return [];
  const team = db.prepare('SELECT leader_agent_id FROM teams WHERE id=?').get(teamId);
  const ids = new Set(db.prepare(
    `SELECT tsa.agent_id FROM team_slot_agents tsa
     JOIN team_slots s ON s.id=tsa.slot_id WHERE s.retired=0 AND s.team_id=?
     UNION SELECT agent_id FROM team_slots WHERE retired=0 AND team_id=? AND agent_id IS NOT NULL`)
    .all(teamId, teamId).map(r => r.agent_id));
  if (team?.leader_agent_id) ids.add(team.leader_agent_id);
  return [...ids];
}
// Completed-thread auto-archive (2027-01-02, Park): once a completion
// report is confirmed, the thread archives itself — the admin never has
// to archive by hand. Guards: a pending decision or active standing
// orders / daily reporting keep the thread open (recurring work).
function maybeAutoArchiveThread(tid, reason) {
  const t = db.prepare('SELECT * FROM threads WHERE id=?').get(tid);
  if (!t || t.status === 'archived' || t.decision_pending || t.daily_report) return false;
  const activeOrders = db.prepare(`SELECT COUNT(*) n FROM standing_orders
    WHERE thread_id=? AND status='active'`).get(tid).n;
  if (activeOrders) return false;
  db.prepare(`UPDATE threads SET status='archived', lane='done',
    updated_at=datetime('now') WHERE id=?`).run(tid);
  notifySuccessorsOnComplete(tid, null, null);
  return true;
}
// ---- thread links: predecessor -> successor workflow chains ----
// Completed = done, or auto/manual archived as done (not swept up by a
// project archive, which keeps the previous status for restore).
function threadCompleted(t) {
  return !!t && (t.status === 'done' ||
    (t.status === 'archived' && t.lane === 'done' && !t.archived_via_project_id));
}
function threadLinkCounterpart(t) {
  if (!t) return null;
  const last = db.prepare(`SELECT id,summary,substr(body,1,800) body,author,created_at
    FROM entries WHERE thread_id=? ORDER BY id DESC LIMIT 1`).get(t.id);
  const wf = t.team_id ? workflowState(t) : null;
  return { id: t.id, title: t.title, status: t.status, lane: t.lane,
    team_id: t.team_id ?? null, team: teamRef(t.team_id),
    completed: threadCompleted(t), updated_at: t.updated_at,
    workflowStage: wf?.stage || null,
    workflowLabel: wf?.label || null, workflowLabelEn: wf?.labelEn || null,
    lastSummary: last?.summary || null, lastBody: last?.body || null,
    lastAuthor: last?.author || null, lastEntryAt: last?.created_at || null,
    lastEntryId: last?.id || null, ...linkFields(threadPath(t.id)) };
}
// Attach {predecessors, successors, depth, blockedBy, ready} to thread rows.
// Depth = longest predecessor chain, for the indented tree display.
function attachThreadLinks(rows) {
  const list = Array.isArray(rows) ? rows : [rows];
  if (!list.length) return rows;
  const all = db.prepare('SELECT * FROM thread_links ORDER BY id').all();
  const predsOf = new Map(), succsOf = new Map();
  for (const l of all) {
    if (!predsOf.has(l.successor_thread_id)) predsOf.set(l.successor_thread_id, []);
    predsOf.get(l.successor_thread_id).push(l);
    if (!succsOf.has(l.predecessor_thread_id)) succsOf.set(l.predecessor_thread_id, []);
    succsOf.get(l.predecessor_thread_id).push(l);
  }
  const depthMemo = new Map();
  const depthOf = (tid, seen = new Set()) => {
    if (depthMemo.has(tid)) return depthMemo.get(tid);
    if (seen.has(tid)) return 0;
    seen.add(tid);
    const preds = predsOf.get(tid) || [];
    const d = preds.length
      ? 1 + Math.max(...preds.map(l => depthOf(l.predecessor_thread_id, seen))) : 0;
    depthMemo.set(tid, d);
    return d;
  };
  const threadById = (id) => db.prepare('SELECT * FROM threads WHERE id=?').get(id);
  for (const r of list) {
    const predecessors = (predsOf.get(r.id) || []).map(l => ({
      linkId: l.id, ...threadLinkCounterpart(threadById(l.predecessor_thread_id)) }))
      .filter(x => x.id);
    const successors = (succsOf.get(r.id) || []).map(l => ({
      linkId: l.id, ...threadLinkCounterpart(threadById(l.successor_thread_id)) }))
      .filter(x => x.id);
    const blockedBy = predecessors.filter(x => !x.completed);
    r.links = { predecessors, successors, depth: depthOf(r.id),
      blockedBy: blockedBy.map(x => x.id),
      ready: predecessors.length > 0 && blockedBy.length === 0 && !threadCompleted(r) };
  }
  return rows;
}
// Predecessor completed -> tell each successor's assignees and team leader
// to start, with the predecessor's latest result in the notice. Once per
// completion: notified_at is stamped, and cleared if the predecessor is
// reopened so a second completion notifies again.
function notifySuccessorsOnComplete(tid, actorName, actorAgentId) {
  const pred = db.prepare('SELECT * FROM threads WHERE id=?').get(tid);
  if (!pred || !threadCompleted(pred)) return 0;
  const links = db.prepare(`SELECT * FROM thread_links
    WHERE predecessor_thread_id=? AND notified_at IS NULL`).all(tid);
  if (!links.length) return 0;
  const last = db.prepare(`SELECT id,summary,substr(body,1,1200) body,author
    FROM entries WHERE thread_id=? ORDER BY id DESC LIMIT 1`).get(tid);
  let sent = 0;
  for (const l of links) {
    const succ = db.prepare('SELECT * FROM threads WHERE id=?').get(l.successor_thread_id);
    db.prepare("UPDATE thread_links SET notified_at=datetime('now') WHERE id=?").run(l.id);
    if (!succ || threadCompleted(succ)) continue;
    const recipients = new Set(
      (threadAssigneeMap([succ.id]).get(succ.id) || []).map(a => a.id));
    const leaderId = succ.team_id
      ? db.prepare('SELECT leader_agent_id FROM teams WHERE id=?').get(succ.team_id)?.leader_agent_id
      : null;
    if (leaderId) recipients.add(leaderId);
    for (const id of recipients) {
      if (id === actorAgentId) continue;
      db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'assignment', ?, ?)")
        .run(`선행 스레드 완료 · Predecessor done: ${pred.title} → ${succ.title}`,
          `선행 스레드가 완료됐습니다. 그 결과를 가지고 후행 스레드를 시작해 주세요.\n` +
          `The predecessor thread is complete. Start the successor thread using its result.\n` +
          `- 선행 (predecessor): [[thread:${pred.id}]] ${pred.title}\n` +
          `- 후행 (successor): [[thread:${succ.id}]] ${succ.title}` +
          (last ? `\n- 선행 결과 (predecessor result): ${last.summary || ''}` +
            (last.body ? `\n${last.body}` : '') +
            `\n- 결과 기록 (result record): [[thread:${pred.id}/${last.id}]]` : ''),
          id, actorName || 'admin');
      sent++;
    }
  }
  return sent;
}
// Who may link/unlink: admin, chief, either thread's team leader or creator.
function canManageThreadLink(me, a, b) {
  if (me.role === 'admin') return true;
  if (me.role !== 'agent') return false;
  if (isChief(me.agent.id)) return true;
  for (const t of [a, b]) {
    if (t.created_by_agent_id === me.agent.id) return true;
    if (t.team_id && db.prepare('SELECT 1 FROM teams WHERE id=? AND leader_agent_id=?')
      .get(t.team_id, me.agent.id)) return true;
  }
  return false;
}
// Validate + insert one predecessor -> successor link. Returns {link} or
// {error, code}. Same project only, no self-link, no duplicates, no cycles.
function createThreadLink(predId, succId, me) {
  const pred = db.prepare('SELECT * FROM threads WHERE id=?').get(predId);
  const succ = db.prepare('SELECT * FROM threads WHERE id=?').get(succId);
  if (!pred) return { code: 404, error: 'no predecessor thread: ' + predId };
  if (!succ) return { code: 404, error: 'no successor thread: ' + succId };
  if (predId === succId) return { code: 400, error: 'a thread cannot link to itself' };
  if (!pred.project_id || pred.project_id !== succ.project_id)
    return { code: 400, error: 'linked threads must be in the same project' };
  if (!canManageThreadLink(me, pred, succ))
    return { code: 403, error: 'only the admin, chief, a team leader, or a thread creator can link threads' };
  if (db.prepare(`SELECT id FROM thread_links
      WHERE predecessor_thread_id=? AND successor_thread_id=?`).get(predId, succId))
    return { code: 409, error: 'already linked' };
  // Cycle check: succ must not already reach pred through successors.
  const seen = new Set([succId]), queue = [succId];
  while (queue.length) {
    const cur = queue.shift();
    for (const r of db.prepare(
      'SELECT successor_thread_id id FROM thread_links WHERE predecessor_thread_id=?').all(cur)) {
      if (r.id === predId) return { code: 409, error: 'link would create a cycle' };
      if (!seen.has(r.id)) { seen.add(r.id); queue.push(r.id); }
    }
  }
  const author = me.role === 'admin' ? adminDisplayName() : me.agent.name;
  const id = Number(db.prepare(`INSERT INTO thread_links
      (predecessor_thread_id,successor_thread_id,created_by,created_by_agent_id)
      VALUES(?,?,?,?)`)
    .run(predId, succId, author, me.role === 'agent' ? me.agent.id : null).lastInsertRowid);
  // Linking to an already-completed predecessor starts the successor now.
  if (threadCompleted(pred))
    notifySuccessorsOnComplete(predId, author, me.role === 'agent' ? me.agent.id : null);
  return { link: { id, predecessorThreadId: predId, successorThreadId: succId } };
}
// ---- team workflow (assign -> submit -> review -> handoff -> execute) ----
// The leader never does the work alone: they split it among members
// (assign), members submit, the leader reviews (pass, or reject with a
// rework instruction and the member resubmits), then the leader hands the
// approved result to the executor with a concrete instruction, and the
// executor reports the result. The team (its leader) owns the outcome.
const WORKFLOW_STAGES = ['assign','submit','review_pass','review_reject','handoff','execute_report'];
const WORKFLOW_LABELS = {
  none: ['배분 대기','Awaiting assignment'], assign: ['배분됨 · 작업 중','Assigned · in progress'],
  submit: ['제출됨 · 팀장 검수 대기','Submitted · awaiting leader review'],
  review_pass: ['검수 통과 · 실행 전달 대기','Review passed · awaiting handoff'],
  review_reject: ['재지시 · 재제출 대기','Rework requested · awaiting resubmission'],
  handoff: ['실행 전달됨','Handed off for execution'],
  execute_report: ['실행 보고됨','Execution reported'],
};
function workflowMap(threadIds) {
  const map = new Map();
  const ids = [...new Set(threadIds.filter(Boolean))];
  if (!ids.length) return map;
  const rows = db.prepare(`SELECT id,thread_id,workflow_stage,author,author_agent_id,
      workflow_target_agent_id,summary,created_at FROM entries
    WHERE workflow_stage IS NOT NULL AND thread_id IN (${ids.map(()=>'?').join(',')})
    ORDER BY id`).all(...ids);
  for (const r of rows) {
    const cur = map.get(r.thread_id) || { reworkCount: 0, history: [] };
    if (r.workflow_stage === 'review_reject') cur.reworkCount++;
    cur.stage = r.workflow_stage; cur.entryId = r.id; cur.by = r.author;
    cur.byAgentId = r.author_agent_id; cur.targetAgentId = r.workflow_target_agent_id;
    cur.summary = r.summary; cur.at = r.created_at;
    cur.history.push({ stage: r.workflow_stage, entryId: r.id, by: r.author,
      byAgentId: r.author_agent_id, targetAgentId: r.workflow_target_agent_id, at: r.created_at });
    map.set(r.thread_id, cur);
  }
  for (const [tid, cur] of map) {
    const [label, labelEn] = WORKFLOW_LABELS[cur.stage] || WORKFLOW_LABELS.none;
    Object.assign(cur, { label, labelEn, ...entryLinkFields(tid, cur.entryId) });
  }
  return map;
}
function workflowState(thread) {
  if (!thread?.team_id) return null;
  const cur = workflowMap([thread.id]).get(thread.id);
  if (cur) return cur;
  const [label, labelEn] = WORKFLOW_LABELS.none;
  return { stage: 'none', label, labelEn, reworkCount: 0, history: [] };
}
// Member scoreboard for even distribution: performance score + sample size
// + last time this member was given workflow work. Leaders use it to spread
// assignments, including to members with no score yet, so every agent's
// performance becomes measurable.
function workflowMemberScores(teamId) {
  const perf = teamPerformance();
  const lastAssigned = new Map(db.prepare(`SELECT workflow_target_agent_id aid,
      MAX(created_at) at FROM entries WHERE workflow_stage='assign'
      AND workflow_target_agent_id IS NOT NULL GROUP BY workflow_target_agent_id`)
    .all().map(r => [r.aid, r.at]));
  const team = db.prepare('SELECT leader_agent_id FROM teams WHERE id=?').get(teamId);
  return teamMemberIds(teamId).filter(id => id !== team?.leader_agent_id).map(id => {
    const a = db.prepare('SELECT id,name,handle FROM agents WHERE id=?').get(id);
    const pf = perf[id] || { score: 0, sample: 0 };
    return { id, name: a?.name || null, handle: a?.handle || null,
      score: pf.score, sample: pf.sample, lastAssignedAt: lastAssigned.get(id) || null };
  }).sort((x, y) => (x.sample - y.sample) || (x.score - y.score)
    || String(x.lastAssignedAt || '').localeCompare(String(y.lastAssignedAt || '')));
}
// Assigning a thread to a team calls its leader (like a mention), unless
// the leader did it themself or already got an assignment notice.
function notifyTeamLeaderThread(thread, teamId, actorName, actorAgentId = null, alreadyNotified = []) {
  const team = teamRef(teamId);
  if (!team?.leaderId || team.leaderId === actorAgentId || alreadyNotified.includes(team.leaderId)) return;
  db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'mention', ?, ?)")
    .run(`팀 스레드 · Team thread: ${thread.title}`,
      `${actorName}님이 이 스레드를 ${team.name} 팀으로 지정했습니다. 팀장으로서 팀원에게 배정하고 취합해 주세요.\n` +
      `${actorName} tagged this thread for the ${team.name} team. As leader, split it by slot, assign it, and aggregate the report.\n` +
      `- 스레드 (thread): [[thread:${thread.id}]] ${thread.title}\n` +
      `- 팀 (team): ${team.name}`,
      team.leaderId, actorAgentId ? actorName : 'admin');
}
function agentView(a) {
  if (!a) return null;
  const caps = JSON.parse(a.capabilities || '[]');
  const featureRows = db.prepare('SELECT id, version FROM features WHERE COALESCE(is_builtin,0)=0').all();
  const ackRows = db.prepare('SELECT * FROM feature_acks WHERE agent_id=?').all(a.id);
  const ackBy = Object.fromEntries(ackRows.map(r => [r.feature_id, r]));
  const adoption = { total: featureRows.length, acked: 0, passed: 0, unacked: 0 };
  for (const f of featureRows) {
    const k = ackBy[f.id];
    if (k?.acked_at && k.acked_version === f.version) adoption.acked++; else adoption.unacked++;
    if (k?.test_passed_at) adoption.passed++;
  }
  const capState = capabilityState(a, caps);
  const selfCheck = parseSelfCheck(a);
  return { id: a.id, name: a.name, handle: a.handle, role: a.role, avatar: a.avatar,
    isChief: isChief(a.id),
    capabilities: caps, declaredCapabilities: caps,
    verifiedCapabilities: capState.verifiedCaps,
    declaredOnlyCapabilities: capState.declaredCapsOnly,
    countedCapabilities: capState.countedCaps,
    capabilityStates: capState.states, capabilitySummary: capState.summary,
    level: Math.max(1, capState.countedCaps.length),
    status: a.status, connectionType: a.connection_type,
    intervalMinutes: a.interval_minutes, checkCadence: checkCadence(a, selfCheck),
    quietHours: a.quiet_hours, intro: a.intro,
    introDone: !!a.intro_done, canaryAckAt: a.canary_ack_at, lastCheckedAt: a.last_checked_at,
    hasToken: !!a.token_hash, tokenLegacy: !!a.token_legacy,
    hasLoginPassword: !!a.login_password_hash,
    loginPasswordSetAt: a.login_password_set_at || null,
    tokenRotationRecommended: !!a.token_legacy && !!a.token_hash,
    pairing: pendingPairing(a.id),
    broken: isBroken(a), createdAt: a.created_at,
    skillsRequired: !!a.skills_required, canRecordDecisions: canRecordDecisionsFor(a),
    selfCheck, selfCheckAt: a.self_check_at || null,
    selfCheckRequired: !!a.self_check_required,
    selfCheckRequested: a.status === 'active' && !a.self_check_at,
    selfCheckComparison: selfCheckComparison(a, capState.states),
    onboarding: { intro: !!a.intro_done, selfCheck: !!a.self_check_at,
      selfCheckRequired: !!a.self_check_required, canary: !!a.canary_ack_at,
      archiveTest: !!a.archive_test_at, magicTest: !!a.magic_test_at,
      skillsRequired: !!a.skills_required },
    skills: {
      archive: { declared: caps.includes('archive'), verifiedAt: a.archive_test_at || null },
      magic: { declared: caps.includes('magic'), verifiedAt: a.magic_test_at || null },
    },
    featureAdoption: adoption, ...linkFields(agentPath(a.id)) };
}
function inQuietHours(q) {
  const m = /^(\d{1,2}):(\d{2})-(\d{1,2}):(\d{2})$/.exec(q || ''); if (!m) return false;
  const d = new Date(), cur = d.getHours() * 60 + d.getMinutes();
  const s = +m[1] * 60 + +m[2], e = +m[3] * 60 + +m[4];
  return s <= e ? (cur >= s && cur < e) : (cur >= s || cur < e);
}
function isBroken(a) {
  if (a.status !== 'active') return false;
  if (inQuietHours(a.quiet_hours)) return false;
  if (!a.last_checked_at) return true;
  return Date.now() - new Date(a.last_checked_at).getTime() > (a.interval_minutes || 30) * 2.5 * 60000;
}
function onboardingRemaining(a) {
  const left = [];
  if (!a.intro_done) left.push('self-introduction (POST /api/agent/intro)');
  if (a.self_check_required && !a.self_check_at)
    left.push('self-check (POST /api/agent/self-check: check interval, no-reapproval scope, meeting auto-attend, file upload/download, dangerous-action approval acknowledgement, limitations; use unknown when unsure)');
  if (!a.canary_ack_at) left.push('test-notice ack');
  if (a.skills_required && !a.archive_test_at)
    left.push('archive practice test (POST /api/features/archive/test with title + full body)');
  if (a.skills_required && !a.magic_test_at)
    left.push('magic-link practice test (POST /api/features/magic-links/test with a body containing a resolvable [[type:ID]] link)');
  return left;
}
function maybeActivate(agentId) {
  const a = db.prepare('SELECT * FROM agents WHERE id=?').get(agentId);
  if (a && a.status === 'pending' && onboardingRemaining(a).length === 0) {
    db.prepare("UPDATE agents SET status='active' WHERE id=?").run(agentId);
    recordCheck(agentId, 'activation');
    setSetting('onboarding_done', '1');
    return true;
  }
  return false;
}
// Notice read-receipt summary: acked/total over the agents the notice was
// actually sent to (everyone, or the single target), plus who is still
// unacked so the UI can show "확인 8/8" next to the reader list.
function noticeView(n, ackRows, agentRows, me) {
  const targets = n.target_agent_id
    ? agentRows.filter(a => a.id === n.target_agent_id)
    : agentRows;
  const ackedIds = new Set(ackRows.filter(k => k.notice_id === n.id).map(k => k.agent_id));
  const ackedBy = targets.filter(a => ackedIds.has(a.id)).map(a => a.id);
  const unackedBy = targets.filter(a => !ackedIds.has(a.id)).map(a => a.id);
  return { ...n, ...linkFields(noticePath(n.id)), ackedBy, unackedBy,
    ackSummary: { acked: ackedBy.length, total: targets.length, unacked: unackedBy.length },
    myAck: me?.role === 'agent' ? ackedIds.has(me.agent.id) : null };
}
// ---- feature rollout: register -> broadcast notice -> ack -> practice test ----
// Existing agents are never blocked by an unmastered feature; their unacked /
// unpassed state is only made visible (dashboard + agent list + feature page).
function featureView(f, agentId = null) {
  if (!f) return null;
  const versions = db.prepare('SELECT version, changelog, breaking, created_at FROM feature_versions WHERE feature_id=? ORDER BY id DESC').all(f.id);
  const agents = db.prepare('SELECT id,name,handle,avatar,status FROM agents ORDER BY id').all();
  const acks = Object.fromEntries(db.prepare('SELECT * FROM feature_acks WHERE feature_id=?').all(f.id).map(r => [r.agent_id, r]));
  const adoption = agents.map(a => {
    const k = acks[a.id];
    return { agentId: a.id, name: a.name, handle: a.handle, avatar: a.avatar, status: a.status, ...linkFields(agentPath(a.id)),
      acked: !!(k?.acked_at && k.acked_version === f.version), ackedAt: k?.acked_at || null,
      testPassed: !!k?.test_passed_at, testPassedAt: k?.test_passed_at || null };
  });
  const mine = agentId ? adoption.find(x => x.agentId === agentId) : null;
  return { id: f.id, key: f.key, name: f.name, version: f.version, description: f.description,
    usage: f.usage, example: f.example, apiChanges: f.api_changes, breaking: !!f.breaking,
    testKind: f.test_kind, testPrompt: f.test_prompt, testExpect: f.test_expect || '', hasTest: f.test_kind !== 'none',
    versions, adoption, mine,
    counts: { agents: adoption.length, acked: adoption.filter(x => x.acked).length,
      passed: adoption.filter(x => x.testPassed).length,
      unacked: adoption.filter(x => !x.acked).length },
    createdAt: f.created_at, updatedAt: f.updated_at, ...linkFields(featurePath(f.id)) };
}
function featureNoticeBody(f) {
  return [
    `지침 · Guideline: ${f.name}`,
    f.description || f.name, '',
    f.usage ? `사용법 · How to use:\n${f.usage}` : '',
    f.example ? `예시 · Example:\n\`\`\`\n${f.example}\n\`\`\`` : '',
    f.api_changes ? `API 변경점 · API changes:\n${f.api_changes}` : '',
    f.breaking ? '⚠ 하위 호환이 깨지는 변경입니다. · This is a BREAKING change.' : '',
    `버전 · Version: ${f.version}`,
    `확인 방법 · How to ack: POST /api/features/${f.key}/ack`,
    f.test_kind && f.test_kind !== 'none'
      ? `실습 테스트 · Practice test: POST /api/features/${f.key}/test` : '',
    '이 공지를 ack 하고, 실습 테스트가 있으면 통과해 주세요. 미확인 상태는 대시보드에 표시됩니다. 기존 업무는 막히지 않습니다.',
    'Please ack this notice and pass the practice test if there is one. Unacked state shows on the dashboard; existing work is not blocked.',
    `지침 페이지 · Guideline page: [[feature:${f.id}]]`,
  ].filter(x => x !== '').join('\n');
}
function featureKeyFromName(name) {
  const slug = String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64).replace(/-+$/g, '');
  return slug || 'feature';
}
function uniqueFeatureKey(name) {
  const base = featureKeyFromName(name);
  let key = base, n = 2;
  while (featureByKey(key)) key = `${base}-${n++}`;
  return key;
}
function announceFeature(f) {
  const title = `새 지침 · New guideline: ${f.name} v${f.version}${f.breaking ? ' (BREAKING)' : ''}`;
  const info = db.prepare("INSERT INTO notices(title,body,kind,feature_id,created_by) VALUES(?,?,'feature',?,'admin')")
    .run(title, featureNoticeBody(f), f.id);
  return Number(info.lastInsertRowid);
}
function recordFeatureAck(feature, agentId) {
  recordEvidence(agentId, 'autoExecute', 'feature-ack:' + feature.id + ':' + feature.version);
  db.prepare(`INSERT INTO feature_acks(feature_id,agent_id,acked_at,acked_version) VALUES(?,?,?,?)
    ON CONFLICT(feature_id,agent_id) DO UPDATE SET acked_at=excluded.acked_at, acked_version=excluded.acked_version`)
    .run(feature.id, agentId, nowIso(), feature.version);
}
function recordFeaturePass(feature, agentId) {
  if (!isBuiltinFeature(feature)) recordEvidence(agentId, 'autoExecute', 'feature-test:' + feature.id + ':' + feature.version);
  // Passing the practice test also counts as having read the feature notice.
  db.prepare(`INSERT INTO feature_acks(feature_id,agent_id,acked_at,acked_version,test_passed_at,test_passed_version)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(feature_id,agent_id) DO UPDATE SET
      acked_at=COALESCE(feature_acks.acked_at, excluded.acked_at),
      acked_version=excluded.acked_version,
      test_passed_at=excluded.test_passed_at, test_passed_version=excluded.test_passed_version`)
    .run(feature.id, agentId, nowIso(), feature.version, nowIso(), feature.version);
  if (feature.key === 'archive')
    db.prepare('UPDATE agents SET archive_test_at=COALESCE(archive_test_at,?) WHERE id=?').run(nowIso(), agentId);
  if (feature.key === 'magic-links')
    db.prepare('UPDATE agents SET magic_test_at=COALESCE(magic_test_at,?) WHERE id=?').run(nowIso(), agentId);
  return maybeActivate(agentId);
}
function featureByKey(key) { return db.prepare('SELECT * FROM features WHERE key=?').get(key); }
// Real use also proves mastery: an archive submission / a resolvable magic
// link in an agent-authored body marks that feature's test as passed.
function recordRealUse(agentId, featureKey) {
  const f = featureByKey(featureKey);
  return f ? recordFeaturePass(f, agentId) : false;
}
function broadcastDirectoryNotice(agent, changes) {
  const body = changes.map(c => `- ${c.field}: ${c.old} → ${c.new}`).join('\n');
  db.prepare("INSERT INTO notices(title,body,kind,affected_agent_id,created_by) VALUES(?,?,?,?, 'admin')")
    .run(`에이전트 정보 변경 · Agent info changed: ${agent.name} (@${agent.handle})`, body, 'directory', agent.id);
}
// Project archive/delete cascade to sub-projects and their threads.
// Archive remembers each thread's previous status so unarchiving restores
// exactly what was archived together (threads archived earlier stay put).
function projectTreeIds(rootId) {
  const ids = [rootId];
  for (let i = 0; i < ids.length; i++)
    for (const r of db.prepare('SELECT id FROM projects WHERE parent_id=?').all(ids[i]))
      if (!ids.includes(r.id)) ids.push(r.id);
  return ids;
}
function broadcastProjectNotice(action, project, threadCount) {
  const ko = action === 'deleted' ? '삭제' : action === 'archived' ? '아카이브' : '아카이브 해제';
  const en = action === 'deleted' ? 'deleted' : action === 'archived' ? 'archived' : 'unarchived';
  db.prepare("INSERT INTO notices(title,body,kind,created_by) VALUES(?,?, 'directory', 'admin')")
    .run(`프로젝트 ${ko} · Project ${en}: ${project.name}`,
      `- 프로젝트 (project): ${project.name} → ${ko} (${en})\n` +
      (action === 'deleted'
        ? `프로젝트 안 스레드 ${threadCount}개와 그 기록이 함께 삭제됐습니다. 보관함·파일·위키 문서는 프로젝트 연결만 해제되고 유지됩니다.\n` +
          `${threadCount} thread(s) in the project and their records were deleted with it. Archive items, files, and wiki docs stay, unlinked from the project.`
        : action === 'archived'
        ? `프로젝트 안 스레드 ${threadCount}개가 함께 아카이브됐습니다. 기본 목록에서 숨겨지며, 관리자가 아카이브를 해제하면 함께 돌아옵니다.\n` +
          `${threadCount} thread(s) in the project were archived with it. They are hidden from the default lists and return together when the admin unarchives the project.`
        : `프로젝트와 스레드 ${threadCount}개의 아카이브가 해제됐습니다.\n` +
          `The project and ${threadCount} thread(s) were unarchived.`));
}



// ---- thread multi-assignment ----
function threadAssigneeMap(threadIds) {
  const map = new Map();
  if (!threadIds.length) return map;
  const marks = threadIds.map(() => '?').join(',');
  const rows = db.prepare(`SELECT ta.thread_id, a.id, a.name, a.handle, a.avatar, a.status
    FROM thread_assignees ta JOIN agents a ON a.id=ta.agent_id
    WHERE ta.thread_id IN (${marks}) ORDER BY ta.thread_id, ta.assigned_at, a.id`).all(...threadIds);
  for (const r of rows) {
    if (!map.has(r.thread_id)) map.set(r.thread_id, []);
    map.get(r.thread_id).push({ id: r.id, name: r.name, handle: r.handle, avatar: r.avatar, status: r.status, ...linkFields(agentPath(r.id)) });
  }
  return map;
}
// A daily report is a view of a parent thread, not a new task or a scheduler.
// SQLite timestamps are UTC. Shanghai runs on UTC+08 throughout the year.
function attachReporting(rows) {
  const day = db.prepare("SELECT date('now','+8 hours') day").get().day;
  const review = db.prepare("SELECT 1 FROM decisions WHERE thread_id=? AND status='review' LIMIT 1");
  const orders = db.prepare(`SELECT interval_minutes, interval_text, status
    FROM standing_orders WHERE thread_id=?`);
  // A quoted completion comment is stored as a report but isn't a submission.
  const latest = db.prepare(`SELECT id, kind, summary, author, created_at, demo_key
    FROM entries WHERE thread_id=? AND created_at>=datetime(?,'-8 hours')
    AND created_at<datetime(?,'+16 hours') AND kind IN ('report','deliverable')
    AND reply_to_entry_id IS NULL AND (? IS NULL OR author_agent_id=?)
    ORDER BY created_at DESC,id DESC LIMIT 1`);
  const requireOwner=singleOwner();
  for (const row of rows) {
    const registry = orders.all(row.id);
    const automatic = registry.some(o => o.status === 'active' &&
      (o.interval_minutes ? o.interval_minutes <= 1440 :
        /^(매일|每天|每日|daily\b|every day\b)/i.test((o.interval_text || '').trim())));
    const daily = !!row.daily_report || automatic;
    row.reviewReturned = db.prepare("SELECT status FROM decisions WHERE thread_id=? ORDER BY id DESC LIMIT 1").get(row.id)?.status==='returned';
    const owner = requireOwner && daily ? row.assignee_agent_id || null : null;
    const report = latest.get(row.id, day, day, owner, owner) || null;
    const reviewing = row.decision_pending || review.get(row.id);
    const state = reviewing && (report || daily) ? 'review' : report ? 'reported'
      : daily && row.status === 'active' ? 'missing' : null;
    row.reporting = { day, daily, automatic, recurring: daily || registry.length > 0, state, report };
  }
  return day;
}
const THREAD_LANES = ['waiting', 'in_progress', 'decision', 'done'];
function effectiveLane(r) {
  if (r.decision_pending && r.status !== 'archived') return 'decision';
  if (r.status === 'done' || (r.status === 'archived' && r.lane === 'done')) return 'done';
  return ['waiting', 'in_progress'].includes(r.lane) ? r.lane : 'in_progress';
}
function attachThreadAssignees(rows) {
  const list = Array.isArray(rows) ? rows : [rows];
  const map = threadAssigneeMap(list.map(r => r.id));
  for (const r of list) {
    Object.assign(r, linkFields(threadPath(r.id)));
    r.assignees = map.get(r.id) || [];
    r.assigneeAgentIds = r.assignees.map(a => a.id);
    r.assignee_agent_id = r.assigneeAgentIds[0] ?? null;
    r.ownerAgentId=r.assignee_agent_id;
    r.reviewerAgentId=r.reviewer_agent_id ?? null;
    r.reviewer=peerAgent(r.reviewerAgentId);
    r.lane = ['waiting', 'in_progress', 'done'].includes(r.lane) ? r.lane : 'in_progress';
    r.effectiveLane = effectiveLane(r);
    // Pending decision (decisions table is the source of truth; these
    // mirror it): id + one-line approval scope ride every thread view.
    r.decisionId = r.decision_id ?? null;
    r.decisionScope = r.decision_scope || null;
    r.decisionQuestion = r.decision_question || null;
    r.decisionHeld = !!r.decision_held;
    const reviewing = inReview(r.id);
    if (reviewing) r.decisionReviewStage = reviewData(reviewing).stage;
    if (r.decision_id) {
      const d = pendingDecision(r.id);
      if (d?.review_data) r.decisionReview = reviewData(d);
    }
    decorateTeam(r);
  }
  const wf = workflowMap(list.filter(r => r.team_id).map(r => r.id));
  for (const r of list) if (r.team_id)
    r.workflow = wf.get(r.id) || { stage: 'none', label: WORKFLOW_LABELS.none[0],
      labelEn: WORKFLOW_LABELS.none[1], reworkCount: 0, history: [] };
  attachThreadLinks(list);
  return rows;
}
// Accepts assigneeAgentIds (array, multi-select) or the legacy single
// assigneeAgentId. Returns null when neither field was sent.
function normalizeAssigneeIds(body) {
  let raw;
  if (body.assigneeAgentIds !== undefined) raw = body.assigneeAgentIds;
  else if (body.assigneeAgentId !== undefined)
    raw = body.assigneeAgentId === null || body.assigneeAgentId === '' ? [] : [body.assigneeAgentId];
  else return null;
  if (!Array.isArray(raw)) return { error: 'assigneeAgentIds must be an array of agent ids' };
  const nums = raw.map(Number);
  if (nums.some(n => !Number.isInteger(n) || n <= 0)) return { error: 'assigneeAgentIds must be agent ids' };
  const ids = [...new Set(nums)];
  for (const id of ids)
    if (!db.prepare('SELECT id FROM agents WHERE id=?').get(id))
      return { error: 'no agent: ' + id };
  return { ids };
}
function setThreadAssignees(tid, ids) {
  db.prepare('DELETE FROM thread_assignees WHERE thread_id=?').run(tid);
  for (const id of ids)
    db.prepare('INSERT OR IGNORE INTO thread_assignees(thread_id,agent_id) VALUES(?,?)').run(tid, id);
  db.prepare('UPDATE threads SET assignee_agent_id=? WHERE id=?').run(ids[0] ?? null, tid);
}
// Assignment changes are directed work: tell each added agent it now owns
// the thread and each removed agent it no longer does. Targeted notices,
// so only the affected agent has to ack.
function notifyAssignmentChange(thread, addedIds, removedIds, excludeAgentId = null) {
  const names = (ids) => ids.map(id => {
    const a = db.prepare('SELECT name,handle FROM agents WHERE id=?').get(id);
    return a ? `${a.name} (@${a.handle})` : '#' + id;
  }).join(', ');
  const current = threadAssigneeMap([thread.id]).get(thread.id) || [];
  const currentText = current.length
    ? current.map(a => `${a.name} (@${a.handle})`).join(', ') : '없음 · none';
  for (const id of addedIds) {
    if (id === excludeAgentId) continue;
    db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'assignment', ?, 'admin')")
      .run(`스레드 배정 · Thread assigned: ${thread.title}`,
        `관리자가 이 스레드에 당신을 담당으로 배정했습니다. 정기 확인의 배정 스레드에 표시됩니다. 재승인 요청 없이 시작하세요.
` +
        `The admin assigned you to this thread. It shows in your periodic check's assigned threads; start without asking for re-approval.
` +
        `- 스레드 (thread): [[thread:${thread.id}]]
- 담당 (assignees): ${currentText}`, id);
  }
  for (const id of removedIds) {
    if (id === excludeAgentId) continue;
    db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'assignment', ?, 'admin')")
      .run(`스레드 배정 해제 · Thread unassigned: ${thread.title}`,
        `관리자가 이 스레드에서 당신의 담당을 해제했습니다. 더 이상 정기 확인의 배정 스레드에 표시되지 않습니다.
` +
        `The admin removed you from this thread. It no longer shows in your periodic check's assigned threads.
` +
        `- 스레드 (thread): [[thread:${thread.id}]]
- 담당 (assignees): ${currentText}`, id);
  }
}


// ---- standing orders (Agentyr 2.0 step 4) ----
// One row per recurring job on a thread. Managing one: the admin, the
// chief (총괄), the leader of the thread's team, or the agent who runs it
// (for their own orders). Anyone signed in can read the registry.
const STANDING_ORDER_STATUSES = ['active', 'paused', 'ended'];
function standingOrderView(r, me = null) {
  if (!r) return null;
  const agent = db.prepare('SELECT id,name,handle,avatar FROM agents WHERE id=?').get(r.agent_id);
  const thread = db.prepare('SELECT id,title,status,team_id FROM threads WHERE id=?').get(r.thread_id);
  return { id: r.id, threadId: r.thread_id, thread_id: r.thread_id,
    threadTitle: thread?.title || null,
    agentId: r.agent_id || null, agent_id: r.agent_id || null,
    agent: agent ? { ...agent, ...linkFields(agentPath(agent.id)) } : null,
    title: r.title,
    intervalText: r.interval_text || '', interval_text: r.interval_text || '',
    intervalMinutes: r.interval_minutes ?? null, interval_minutes: r.interval_minutes ?? null,
    nextRunAt: r.next_run_at || null, next_run_at: r.next_run_at || null,
    status: r.status, createdBy: r.created_by || null, created_by: r.created_by || null,
    createdByAgentId: r.created_by_agent_id ?? null,
    createdAt: r.created_at, created_at: r.created_at,
    updatedAt: r.updated_at, updated_at: r.updated_at,
    canManage: me ? canManageStandingOrder(me, thread, r.agent_id) : false,
    ...linkFields(threadPath(r.thread_id)) };
}
function threadStandingOrders(threadId, me = null) {
  return db.prepare(`SELECT * FROM standing_orders WHERE thread_id=?
    ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END,
      COALESCE(next_run_at,'9999'), id`).all(threadId)
    .map(r => standingOrderView(r, me));
}
function myActiveStandingOrders(agentId) {
  return db.prepare(`SELECT * FROM standing_orders
    WHERE agent_id=? AND status='active'
    ORDER BY COALESCE(next_run_at,'9999'), id`).all(agentId)
    .map(r => standingOrderView(r));
}
// me: {role:'admin'} | {role:'agent', agent}. thread may be a row or null.
function canManageStandingOrder(me, thread, orderAgentId) {
  if (!me) return false;
  if (me.role === 'admin') return true;
  if (me.role !== 'agent' || !me.agent) return false;
  if (orderAgentId && orderAgentId === me.agent.id) return true;
  if (isChief(me.agent.id)) return true;
  if (thread?.team_id && db.prepare(
      'SELECT 1 FROM teams WHERE id=? AND leader_agent_id=?')
      .get(thread.team_id, me.agent.id)) return true;
  return false;
}
// "그만/중지/종료" in the latest record while recurring work is still
// active: surface a hint (never auto-stop). Latest record only, so the
// hint clears itself once the thread moves on.
const STOP_WORDS_RE = /그만|중지|종료|멈춰|멈추|\b(stop|pause|terminate)\b/i;
function standingOrderStopHint(threadId) {
  const active = db.prepare(`SELECT COUNT(*) n FROM standing_orders
    WHERE thread_id=? AND status='active'`).get(threadId).n;
  if (!active) return null;
  const last = db.prepare(`SELECT id,summary,body,author,created_at FROM entries
    WHERE thread_id=? ORDER BY id DESC LIMIT 1`).get(threadId);
  if (!last || !STOP_WORDS_RE.test(`${last.summary || ''}\n${last.body || ''}`)) return null;
  return { entryId: last.id, activeCount: active,
    summary: oneLineSummary(last.summary, last.body),
    author: last.author || null, createdAt: last.created_at,
    message: `정기 업무 ${active}건이 아직 활성 상태입니다. 함께 멈출까요? (자동으로 멈추지는 않습니다)`,
    messageEn: `${active} standing order(s) are still active. Pause or end them too? (Nothing stops automatically.)`,
    ...entryLinkFields(threadId, last.id) };
}


// A managed Ywiky workspace has exactly one assigned agent. That agent
// alone reviews and revises completed admin-approved decisions, then
// writes them locally. Archived threads/projects never enter Ywiky; there
// is no audit team or second writer. Existing notes stay put.
addColumn('wiki_sync_proposals','ywiky_decision_id','INTEGER');
addColumn('decisions','ywiky_approved_project','INTEGER');
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_ywiky_decision ON wiki_sync_proposals(ywiky_decision_id)
  WHERE ywiky_decision_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS ywiky_receipts(
    project_id INTEGER PRIMARY KEY, wiki_doc_id INTEGER NOT NULL, agent_id INTEGER NOT NULL,
    revision TEXT NOT NULL, checked_at TEXT NOT NULL);`);
function ywConfig(){
  const cfg=JSON.parse(getSetting('ywiky_v1','{}'));
  const active=id=>Number.isSafeInteger(id) && !!db.prepare("SELECT 1 FROM agents WHERE id=? AND status='active'").get(id);
  const owner=active(cfg.owner)?cfg.owner:null;
  // Legacy configs could name an audit team and several local-capable
  // agents. Normalize them to the sole assignee on read and at boot.
  return {enabled:cfg.enabled===true && !!owner,owner,team:null,
    capable:owner?[owner]:[]};
}
function ywNormalizeConfig(){
  const raw=getSetting('ywiky_v1','{}');
  const cfg=ywConfig();
  const normalized=JSON.stringify(cfg);
  if(raw!==normalized)setSetting('ywiky_v1',normalized);
  return cfg;
}
function ywIndex(){
  if(!ywConfig().enabled)return;
  const projects=db.prepare("SELECT id,name FROM projects WHERE demo_key IS NULL AND archived_at IS NULL").all();
  let count=0;
  for(const p of projects){
    const current=db.prepare('SELECT id FROM wiki_docs WHERE project_id=? AND sync_canonical=1 ORDER BY id LIMIT 1').get(p.id);
    if(current)continue;
    const matched=db.prepare("SELECT id FROM wiki_docs WHERE project_id=? AND lower(trim(title))=lower(trim(?)) AND demo_key IS NULL ORDER BY id LIMIT 1").get(p.id,p.name);
    if(matched)db.prepare('UPDATE wiki_docs SET sync_canonical=1 WHERE id=?').run(matched.id);
    else {
      const link=`[[project:${p.id}]]`;
      db.prepare(`INSERT INTO wiki_docs(project_id,title,body,created_by,sync_canonical)
        VALUES(?,?,?,'Agentyr',1)`).run(p.id,p.name,link);
    }
    count++;
  }
  return count;
}
function ywClean(value){
  return String(value||'').replace(/[\u0000-\u001f\u007f]+/g,' ').replace(/[\[\]<>`]/g,'').trim().slice(0,700);
}
function ywAuditItems(){
  return db.prepare(`SELECT d.id, t.project_id projectId, d.thread_id threadId, e.id entryId, d.decided_at decidedAt,
     p.name projectName, t.title, d.question, d.scope
    FROM decisions d JOIN threads t ON t.id=d.thread_id
    JOIN projects p ON p.id=t.project_id JOIN entries e ON e.id=d.decision_entry_id AND e.thread_id=t.id
    WHERE d.status='decided' AND d.outcome='approve' AND e.kind='decision'
      AND (d.ywiky_approved_project=t.project_id OR (d.ywiky_approved_project IS NULL AND e.author_admin_id IS NOT NULL))
      AND e.author_agent_id IS NULL
      AND p.archived_at IS NULL AND p.demo_key IS NULL AND t.demo_key IS NULL AND e.demo_key IS NULL
      AND t.status IN ('active','done')
      AND NOT EXISTS (SELECT 1 FROM wiki_sync_sources s JOIN wiki_sync_proposals r ON r.id=s.proposal_id
         WHERE s.entry_id=e.id AND r.status!='rejected')
      AND NOT EXISTS (SELECT 1 FROM wiki_sync_proposals w WHERE w.ywiky_decision_id=d.id)
    ORDER BY d.id`).all().map(r=>({...r,question:ywClean(r.question||r.title),scope:ywClean(r.scope)}));
}
function ywManifest(cfg=ywConfig()){
  if(!cfg.enabled)return [];
  const jobs=db.prepare(`SELECT p.id projectId, p.name, w.id docId
    FROM projects p JOIN wiki_docs w ON w.project_id=p.id AND w.sync_canonical=1
    WHERE p.archived_at IS NULL AND p.demo_key IS NULL AND w.demo_key IS NULL
    ORDER BY p.sort_order,p.id`).all();
  const records=db.prepare(`SELECT id proposalId,ywiky_decision_id decisionId,thread_id threadId,title,body,
      decided_at decidedAt FROM wiki_sync_proposals
      WHERE status IN ('approved','applied') AND ywiky_decision_id IS NOT NULL AND project_id=? AND wiki_doc_id=?
      ORDER BY id`);
  const receipt=db.prepare("SELECT agent_id,revision,checked_at FROM ywiky_receipts WHERE project_id=?");
  return jobs.map(row=>{
    const items=records.all(row.projectId,row.docId);
    const revision=wikiSyncHash(JSON.stringify([row.projectId,row.docId,row.name,items]));
    const ack=receipt.get(row.projectId);
    const ready=!!cfg.owner && ack?.agent_id===cfg.owner && ack.revision===revision;
    return {...row,items,revision,ready,checkedAt:ready?ack.checked_at:null};
  });
}
function ywRole(cfg,aid){
  const sole=!!aid && cfg.enabled && cfg.owner===aid;
  return {writer:sole,reviewer:sole,auditor:false};
}
function ywState(me){
  const cfg=ywConfig(),role=ywRole(cfg,me.agent?.id);
  const projects=ywManifest(cfg).map(({items,...p})=>({...p,decisions:items.length}));
  const audit=cfg.enabled && (role.reviewer || me.role==='admin')?ywAuditItems():[];
  const here=JSON.parse(getSetting('ywiky_last_check','{}'));
  return {...cfg,...role,soleAssignee:true,
    rule:'Completed admin-approved decisions only; archived threads/projects are excluded. The assigned agent alone reviews, revises, writes locally, and reads back.',
    projects,audit,checkedAt:cfg.enabled && cfg.owner && here.owner===cfg.owner?here.at:null,
    pending:projects.filter(x=>!x.ready).length};
}
function ywCheck(aid){
  const cfg=ywConfig();
  if(!cfg.enabled)return null;
  const role=ywRole(cfg,aid);
  if(!role.writer)return {managed:true};
  const audit=ywAuditItems().map(x=>x.id);
  return {managed:true,...role,audit,localPending:ywManifest(cfg).filter(p=>!p.ready).length,
    ...(audit.length?{auditPath:'/api/ywiky',afterVerification:'You are the sole Ywiky assignee. Review each completed admin-approved decision against the source, revise title/body as needed, then POST /api/ywiky/audit/{decisionId} with entryId, projectId, title, body. Archived threads/projects never enter Ywiky. No external action.'}:{}),
    localOnly:'As the sole Ywiky assignee, save and verify each project file yourself. Never mark a download as saved.'};
}
function ywAtomic(fn){
  db.exec('BEGIN IMMEDIATE');
  try{const value=fn();db.exec('COMMIT');return value;}
  catch(e){db.exec('ROLLBACK');throw e;}
}
ywNormalizeConfig();
if(ywConfig().enabled)ywAtomic(ywIndex);

// ---- Ywiky approval sync (Agentyr 2.0 step 5) ----
// Statuses: pending (awaiting approval) -> conflict (target changed,
// parked for re-review, never overwritten) -> approved (appended to the
// canonical Agentyr wiki doc, waiting for local Ywiky reflection /
// Markdown export) -> applied (local reflection reported). rejected is
// terminal and frees its source entries for a new proposal.
const WIKI_SYNC_STATUSES = ['pending', 'conflict', 'approved', 'applied', 'rejected'];
const wikiSyncHash = (text) => crypto.createHash('sha256')
  .update(String(text || ''), 'utf8').digest('hex');
const wikiSyncTail = (text) => String(text || '').replace(/\r\n?/g, '\n')
  .split('\n').filter(l => l.trim()).slice(-5).join('\n');
const wikiSyncMarker = (proposalId) => `<!-- agentyr-sync proposal:${proposalId} -->`;
// The one canonical doc a project's sync accumulates into: the flagged
// doc, else the earliest doc of the project (deterministic), else null
// (approval then creates it and flags it canonical).
function canonicalWikiDoc(projectId) {
  const where = projectId ? 'project_id=?' : 'project_id IS NULL';
  const args = projectId ? [projectId] : [];
  return db.prepare(`SELECT * FROM wiki_docs WHERE ${where}
    ORDER BY COALESCE(sync_canonical,0) DESC, id ASC LIMIT 1`).get(...args) || null;
}
function wikiSyncSources(proposalId) {
  return db.prepare(`SELECT s.entry_id, s.thread_id, e.kind, e.summary, e.author,
      e.created_at, t.title thread_title
    FROM wiki_sync_sources s
    LEFT JOIN entries e ON e.id=s.entry_id
    LEFT JOIN threads t ON t.id=s.thread_id
    WHERE s.proposal_id=? ORDER BY s.entry_id`).all(proposalId)
    .map(r => ({ entryId: r.entry_id, threadId: r.thread_id,
      kind: r.kind || null, summary: r.summary || '',
      author: r.author || null, createdAt: r.created_at || null,
      threadTitle: r.thread_title || null,
      ...(r.thread_id ? entryLinkFields(r.thread_id, r.entry_id) : {}) }));
}
// Entries already claimed by a live (non-rejected) proposal. This is the
// dedupe guard: a record ID is reflected at most once, ever.
function wikiSyncClaimedEntries(entryIds, exceptProposalId = null) {
  if (!entryIds.length) return [];
  const marks = entryIds.map(() => '?').join(',');
  return db.prepare(`SELECT s.entry_id, s.proposal_id, p.status
    FROM wiki_sync_sources s JOIN wiki_sync_proposals p ON p.id=s.proposal_id
    WHERE s.entry_id IN (${marks}) AND p.status!='rejected'
      AND (? IS NULL OR p.id!=?)`).all(...entryIds, exceptProposalId, exceptProposalId);
}
// Create: admin, chief, the leader of the source thread's team, or a
// thread assignee (담당). Approve/reject/rebase: admin or chief only.
function canCreateWikiSync(me, thread) {
  if (!me) return false;
  if (me.role === 'admin') return true;
  if (me.role !== 'agent' || !me.agent) return false;
  if (isChief(me.agent.id)) return true;
  if (!thread) return false;
  if (thread.team_id && db.prepare(
      'SELECT 1 FROM teams WHERE id=? AND leader_agent_id=?')
      .get(thread.team_id, me.agent.id)) return true;
  return !!db.prepare('SELECT 1 FROM thread_assignees WHERE thread_id=? AND agent_id=?')
    .get(thread.id, me.agent.id);
}
function canApproveWikiSync(me) {
  return !!me && (me.role === 'admin' ||
    (me.role === 'agent' && me.agent && isChief(me.agent.id)));
}
// Local-reflection completion: admin, chief, the proposer, the source
// thread's team leader, or a thread assignee (whoever did the local work).
function canApplyWikiSync(me, proposal, thread) {
  if (canApproveWikiSync(me)) return true;
  if (!me || me.role !== 'agent' || !me.agent) return false;
  if (proposal.created_by_agent_id === me.agent.id) return true;
  return canCreateWikiSync(me, thread);
}
function wikiSyncDiff(proposal, doc) {
  const addedLines = String(proposal.body || '').replace(/\r\n?/g, '\n').split('\n');
  const contextLines = proposal.base_tail
    ? proposal.base_tail.split('\n') : [];
  const currentHash = doc ? wikiSyncHash(doc.body) : '';
  return {
    // Append-only change: context tail of the target as it was when the
    // proposal was made, then every added line. Nothing is removed.
    contextLines, addedLines, removedLines: [],
    addedCount: addedLines.filter(l => l.trim()).length, removedCount: 0,
    baseHash: proposal.base_hash || '', currentHash,
    targetChanged: (proposal.base_hash || '') !== currentHash,
    text: [...contextLines.map(l => '  ' + l),
      ...addedLines.map(l => '+ ' + l)].join('\n'),
  };
}
function wikiSyncView(r, me = null) {
  if (!r) return null;
  const doc = r.wiki_doc_id
    ? db.prepare('SELECT id,title,project_id,body,updated_at,sync_canonical FROM wiki_docs WHERE id=?')
        .get(r.wiki_doc_id) : null;
  const project = r.project_id
    ? db.prepare('SELECT id,name FROM projects WHERE id=?').get(r.project_id) : null;
  const thread = r.thread_id
    ? db.prepare('SELECT id,title,team_id,project_id FROM threads WHERE id=?').get(r.thread_id) : null;
  const diff = wikiSyncDiff(r, doc);
  return { id: r.id, projectId: r.project_id ?? null, project_id: r.project_id ?? null,
    project: project ? { ...project, ...linkFields(projectPath(project.id)) } : null,
    wikiDocId: r.wiki_doc_id ?? null, wiki_doc_id: r.wiki_doc_id ?? null,
    wikiDoc: doc ? { id: doc.id, title: doc.title, projectId: doc.project_id ?? null,
      canonical: !!doc.sync_canonical, updatedAt: doc.updated_at,
      ...linkFields(wikiDocPath(doc.id)) } : null,
    threadId: r.thread_id ?? null, thread_id: r.thread_id ?? null,
    thread: thread ? { id: thread.id, title: thread.title,
      ...linkFields(threadPath(thread.id)) } : null,
    title: r.title, body: r.body, status: r.status,
    sources: wikiSyncSources(r.id),
    diff, conflict: r.status === 'conflict' || (r.status === 'pending' && diff.targetChanged),
    createdBy: r.created_by || null, created_by: r.created_by || null,
    createdByAgentId: r.created_by_agent_id ?? null,
    createdAt: r.created_at, created_at: r.created_at,
    decidedBy: r.decided_by || null, decidedAt: r.decided_at || null,
    decisionNote: r.decision_note || '',
    exportedAt: r.exported_at || null,
    appliedBy: r.applied_by || null, appliedAt: r.applied_at || null,
    appliedNote: r.applied_note || '',
    awaitingLocal: r.status === 'approved',
    canApprove: me ? canApproveWikiSync(me) : false,
    managed: !!r.ywiky_decision_id, canApply: !!me && !r.ywiky_decision_id && canApplyWikiSync(me,r,thread),
    ...linkFields('/#/wiki') };
}
// What this agent must act on, cursor-independent like pending decisions:
// the chief sees proposals awaiting approval (incl. conflicts); the
// chief/proposer sees approved ones still waiting for local reflection.
function myWikiSync(agentId) {
  const chief = isChief(agentId);
  const rows = db.prepare(`SELECT * FROM wiki_sync_proposals
    WHERE status IN ('pending','conflict','approved')
      AND ((? AND status IN ('pending','conflict','approved'))
        OR (status='approved' AND created_by_agent_id=?))
    ORDER BY id`).all(chief ? 1 : 0, agentId);
  return rows.map(r => wikiSyncView(r, { role: 'agent', agent: { id: agentId } }));
}
// Compose the addition from the selected records when the proposer did
// not write their own body: headline + full record text, source kept.
function composeWikiSyncBody(entries) {
  return entries.map(e => {
    const headline = String(e.summary || '').trim() ||
      String(e.body || '').split('\n').find(x => x.trim()) || `기록 #${e.id}`;
    const body = String(e.body || '').trim();
    return `### ${headline}\n\n${body && body !== headline ? body + '\n\n' : ''}` +
      `- 출처 기록: [[thread:${e.thread_id}]] 기록 #${e.id} · ${e.author || '-'} · ${String(e.created_at || '').slice(0, 16)}`;
  }).join('\n\n');
}
// Markdown export of an approved proposal: what to append to the local
// Ywiky doc (or keep as the deliverable when there is no Ywiky).
function wikiSyncExportMarkdown(r) {
  const view = wikiSyncView(r);
  const lines = [
    `# 위키 동기화 제안 #${r.id} · Wiki sync proposal #${r.id}`,
    '',
    `- 제목 (title): ${r.title}`,
    `- 프로젝트 (project): ${view.project ? view.project.name : '-'}`,
    `- 대상 문서 (target doc): ${view.wikiDoc ? `${view.wikiDoc.title} [[wiki:${view.wikiDoc.id}]]` : '(승인 시 생성)'}`,
    `- 상태 (status): ${r.status}`,
    `- 제안 (proposed by): ${r.created_by || '-'} · ${r.created_at || ''}`,
    `- 승인 (approved by): ${r.decided_by || '-'} · ${r.decided_at || ''}`,
    '- 출처 기록 (source records):',
    ...view.sources.map(s => `  - 기록 #${s.entryId} · [[thread:${s.threadId}]] ${s.threadTitle || ''} · ${s.summary || ''}${s.link ? ' · ' + s.link : ''}`),
    '',
    '## 로컬 위키에 추가할 내용 · Append to the local wiki doc',
    '',
    wikiSyncMarker(r.id),
    '',
    r.body,
    '',
    `- 출처 (source): ${view.sources.map(s => `[[thread:${s.threadId}]] 기록 #${s.entryId}`).join(', ')} · 동기화 제안 #${r.id} · 승인 ${r.decided_by || '-'} ${r.decided_at || ''}`,
    '',
    '반영 후 Agentyr에 완료를 보고하세요: ' +
      `POST /api/wiki/sync-proposals/${r.id}/applied`,
    'After reflecting locally, report completion: ' +
      `POST /api/wiki/sync-proposals/${r.id}/applied`,
    '',
  ];
  return lines.join('\n');
}

// Mention calling: [[@handle]] / [[agent:@handle]] in a thread record is a
// call, not just a link — each mentioned agent gets a targeted notice so it
// can pick the work up on its periodic check even when it is not an assignee.
function mentionedAgents(text) {
  const byId = new Map();
  for (const ref of parseMagicRefs(text)) {
    if (ref.type !== 'agent' || !ref.key.startsWith('@')) continue;
    const a = db.prepare('SELECT id,handle FROM agents WHERE handle=? COLLATE NOCASE')
      .get(ref.key.slice(1));
    if (a && !byId.has(a.id)) byId.set(a.id, a.handle);
  }
  return byId;
}
function mentionedAgentIds(text) { return new Set(mentionedAgents(text).keys()); }
// Mention excerpt (2.0 step 4): the mention line plus two lines either
// side, so the notice alone says what was asked — no need to re-read the
// whole thread. Lines are trimmed and capped; blank neighbours are kept
// out so the excerpt stays five meaningful lines at most.
function mentionExcerpt(text, handle) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const needle = new RegExp(`\\[\\[(?:agent:)?@${String(handle || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\||\\]\\])`, 'i');
  let idx = lines.findIndex(l => needle.test(l));
  if (idx < 0) idx = lines.findIndex(l => l.trim());
  if (idx < 0) return '';
  return lines.slice(Math.max(0, idx - 2), idx + 3)
    .map(l => l.trim().slice(0, 300)).filter(Boolean).join('\n');
}
// 할 일 (task) vs 참고 (reference): an explicit author choice wins
// (mentionKind: 'task'|'reference'); otherwise reference markers in the
// excerpt mean reference, and everything else — request-shaped or not —
// defaults to task, so a call is never silently downgraded.
function mentionKindOf(excerpt, explicit) {
  const e = String(explicit || '').trim().toLowerCase();
  if (['task', '할 일', '할일'].includes(e)) return 'task';
  if (['reference', 'ref', 'fyi', '참고', '참조'].includes(e)) return 'reference';
  if (/참고|참조|알아두|공유합니다|공유해요|\bfyi\b|for reference|just sharing/i.test(excerpt || ''))
    return 'reference';
  return 'task';
}
function insertMentionNotice(thread, targetId, { authorName, authorAgentId = null,
    headline, entryId = null, excerpt = '', mentionKind = 'task' }) {
  const link = entryId ? entryLinkFields(thread.id, entryId).link : '';
  const kindLine = mentionKind === 'reference'
    ? '참고 · reference (읽어두면 됩니다 · for your information)'
    : '할 일 · task (작업 후 보고하세요 · do it and report back)';
  db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'mention', ?, ?)")
    .run(`멘션 · Mention: ${thread.title}`,
      `${authorName}님이 스레드에서 당신을 멘션했습니다. 스레드에서 확인하고 작업 후 그 스레드에 보고하세요.\n` +
      `${authorName} mentioned you in a thread. Open the thread, do the work, and report back in that thread.\n` +
      `- 구분 (kind): ${kindLine}\n` +
      `- 스레드 (thread): [[thread:${thread.id}]] ${thread.title}\n` +
      (entryId ? `- 기록 ID (entry ID): ${entryId}\n` : '') +
      (headline ? `- 기록 (record): ${headline}\n` : '') +
      (excerpt ? `- 발췌 (excerpt, 멘션 문장 앞뒤 2줄):\n${excerpt.split('\n').map(l => '> ' + l).join('\n')}\n` : '') +
      (link ? `- 직접 링크 (direct link): ${link}` : ''),
      targetId, authorAgentId ? authorName : 'admin');
}
function notifyMentions({ threadId, authorName, authorAgentId = null, summary, text,
    bodyText = null, onlyIds = null, entryId = null, mentionKind = null }) {
  const thread = db.prepare('SELECT id,title FROM threads WHERE id=?').get(threadId);
  if (!thread) return [];
  const mentioned = mentionedAgents(text);
  const targets = [...mentioned.keys()]
    .filter(id => id !== authorAgentId && (!onlyIds || onlyIds.has(id)));
  const headline = String(summary || '').trim() ||
    String(text || '').trim().split('\n')[0].slice(0, 200);
  // Excerpt from the body when we have it (the summary is the headline,
  // not context); fall back to the combined text.
  const source = bodyText && [...mentioned.values()].some(h =>
      new RegExp(`\\[\\[(?:agent:)?@${h}(?:\\||\\]\\])`, 'i').test(bodyText))
    ? bodyText : text;
  for (const id of targets) {
    const excerpt = mentionExcerpt(source, mentioned.get(id));
    insertMentionNotice(thread, id, { authorName, authorAgentId, headline, entryId,
      excerpt, mentionKind: mentionKindOf(excerpt, mentionKind) });
  }
  return targets;
}
// Completion opinion: the original record's author is told someone checked
// their record done and left an opinion (they may not be an assignee, so a
// periodic check alone would miss it). Mentions inside the opinion still
// call those agents; if the author was also mentioned they get this one
// notice only, never two. No opinion = no notice (plain check stays quiet).
function notifyCompleteComment({ threadId, commentEntryId, authorName, authorAgentId = null,
    summary, text, originalAuthorAgentId = null, mentionKind = null }) {
  const thread = db.prepare('SELECT id,title FROM threads WHERE id=?').get(threadId);
  if (!thread) return;
  const headline = String(summary || '').trim() ||
    String(text || '').trim().split('\n')[0].slice(0, 200);
  const authorTarget = originalAuthorAgentId && originalAuthorAgentId !== authorAgentId
    ? originalAuthorAgentId : null;
  for (const [id, handle] of mentionedAgents(text)) {
    if (id === authorAgentId || id === authorTarget) continue;
    const excerpt = mentionExcerpt(text, handle);
    insertMentionNotice(thread, id, { authorName, authorAgentId, headline,
      entryId: commentEntryId, excerpt,
      mentionKind: mentionKindOf(excerpt, mentionKind) });
  }
  if (!authorTarget) return;
  const link = entryLinkFields(threadId, commentEntryId).link;
  const excerpt = mentionExcerpt(text, '');
  db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'comment', ?, ?)")
    .run(`완료 의견 · Completion comment: ${thread.title}`,
      `${authorName}님이 당신의 기록을 완료 체크하고 의견을 남겼습니다. 스레드에서 확인하세요.\n` +
      `${authorName} checked your record done and left a comment. Open the thread to read it.\n` +
      `- 스레드 (thread): [[thread:${thread.id}]] ${thread.title}\n` +
      `- 기록 ID (entry ID): ${commentEntryId}\n` +
      (headline ? `- 의견 (comment): ${headline}\n` : '') +
      (excerpt ? `- 발췌 (excerpt):\n${excerpt.split('\n').map(l => '> ' + l).join('\n')}\n` : '') +
      `- 의견 기록 (comment record): [[thread:${thread.id}]] ${link}`,
      authorTarget, authorAgentId ? authorName : 'admin');
}
// Thread deletion is announced to its assignees (targeted notices, like
// assignment changes) so nobody keeps working on a thread that is gone.
// The deleter themself is excluded.
function notifyThreadDeleted(thread, assigneeIds, deleterName, deleterAgentId = null) {
  for (const id of assigneeIds) {
    if (id === deleterAgentId) continue;
    db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'directory', ?, ?)")
      .run(`스레드 삭제 · Thread deleted: ${thread.title}`,
        `${deleterName}님이 스레드 "${thread.title}"을(를) 삭제했습니다. 기록까지 함께 삭제됐으니 더 이상 작업하지 마세요. 보관함·파일·위키 문서는 연결만 해제되고 유지됩니다.\n` +
        `${deleterName} deleted the thread "${thread.title}" together with its records. Do not keep working on it. Archive items, files, and wiki docs stay, unlinked.`,
        id, deleterAgentId ? deleterName : 'admin');
  }
}


// ---- decisions: one row per request, the source of truth ----
// Status pending|decided|cancelled; hold keeps pending with held=1 (and
// outcome='hold' until the final outcome overwrites it). The threads
// decision_* mirror is re-derived after every change.
function pendingDecision(threadId) {
  return db.prepare("SELECT * FROM decisions WHERE thread_id=? AND status='pending'")
    .get(threadId) || null;
}
// Only owner-ready requests are mirrored into threads.decision_pending.
// While a case is under review, all contributors share its ID and clock.
function chiefReviewEnabled() {
  return getSetting('chief_review_enabled') === '1' && !!chiefAgentId();
}
function inReview(tid) {
  return db.prepare("SELECT * FROM decisions WHERE thread_id=? AND status='review'").get(tid);
}
function leadReviewEnabled() {
  return chiefReviewEnabled() && getSetting('lead_review_enabled') === '1';
}
function threadLeaderId(tid) {
  return db.prepare(`SELECT tm.leader_agent_id id FROM threads t JOIN teams tm ON tm.id=t.team_id
    JOIN agents a ON a.id=tm.leader_agent_id WHERE t.id=?`).get(tid)?.id || null;
}
function reviewData(d) {
  const data = JSON.parse(d.review_data);
  const stage = data.stage || 'chief';
  const entered = data.chiefAt ? Date.parse(data.chiefAt) : Date.parse(d.requested_at.replace(' ', 'T') + 'Z');
  return { ...data, stage, version: data.version ?? data.requests.length,
    dueAt: stage === 'chief' || data.chiefAt ? new Date(entered + 3600000).toISOString() : null };
}
function reviewerId(d) {
  return reviewData(d).stage === 'lead' ? threadLeaderId(d.thread_id) : chiefAgentId();
}
function reviewQueue(aid, stage) {
  return db.prepare(`SELECT d.*, t.title, t.status thread_status, t.project_id, pr.name project_name
    FROM decisions d JOIN threads t ON t.id=d.thread_id LEFT JOIN projects pr ON pr.id=t.project_id
    WHERE d.status='review' AND t.status!='archived' ORDER BY d.requested_at,d.id`).all()
    .filter(d=>reviewData(d).stage===stage && reviewerId(d)===aid)
    .map(d => decisionView(d, { ...d, status: d.thread_status }));
}
function myReviewRequests(aid) {
  return db.prepare(`SELECT d.*, t.title, t.status thread_status,t.project_id,pr.name project_name
    FROM decisions d JOIN threads t ON t.id=d.thread_id LEFT JOIN projects pr ON pr.id=t.project_id
    WHERE d.status='review' AND t.status!='archived' ORDER BY d.requested_at,d.id`).all()
    .filter(d=>reviewData(d).requests.some(r=>r.agentId===aid))
    .map(d=>decisionView(d,{...d,status:d.thread_status}));
}
function chiefReviews(aid) { return reviewQueue(aid,'chief'); }
function leadReviews(aid) { return reviewQueue(aid,'lead'); }
function saveReview(d, data, question=d.question, scope=d.scope) {
  const result=db.prepare(`UPDATE decisions SET review_data=?,question=?,scope=?
     WHERE id=? AND status='review' AND review_data=?`)
    .run(JSON.stringify(data),question,scope,d.id,d.review_data);
  if (!result.changes) return null;
  db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(d.thread_id);
  return inReview(d.thread_id);
}
function finishReview(d, data, question = d.question, scope = d.scope) {
  const returned = data.route === 'returned';
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = db.prepare(`UPDATE decisions SET status=?, question=?, scope=?, review_data=?
      WHERE id=? AND status='review' AND review_data=?`)
      .run(returned ? 'returned' : 'pending', question, scope,
        JSON.stringify({ ...data, routedAt: new Date().toISOString() }), d.id, d.review_data);
    if (!result.changes) { db.exec('ROLLBACK'); return null; }
    syncThreadDecisionMirror(d.thread_id);
    db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(d.thread_id);
    if (returned) {
      const notify = db.prepare(`INSERT INTO notices(title,body,kind,target_agent_id,created_by)
        VALUES(?,?,'decision',?,?)`);
      const targets=new Set(data.requests.map(r=>r.agentId));
      for (const aid of [data.leaderId,threadLeaderId(d.thread_id),data.leadReview?.reviewerId])
        if (aid) targets.add(aid);
      for (const aid of targets)
        notify.run('보완 요청 · Revision requested #' + d.id,
          threadPath(d.thread_id) + '\n' + data.reason, aid, data.reviewer);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return db.prepare('SELECT * FROM decisions WHERE id=?').get(d.id);
}
// SQLite UTC is authoritative. Catch up on startup and before accepting
// actions, even when the timer was suspended or the process restarted.
function expireReviews() {
  const reviews = db.prepare("SELECT * FROM decisions WHERE status='review'").all();
  for (let d of reviews) {
    let data=reviewData(d);
    // A changed team/leader invalidates previous leader review; no stale
    // authority can forward on the current assignment.
    if (data.leadRouting) {
      const leader=threadLeaderId(d.thread_id);
      if ((data.leaderId || null)!==leader) {
        const stage=leader && data.requests.some(r=>r.agentId!==leader) ? 'lead':'chief';
        const history=[...(data.history||[]),{action:'reassign',at:new Date().toISOString(),leaderId:leader}];
        d=saveReview(d,{...data,stage,leaderId:leader,leadReview:null,
          chiefAt:stage==='chief'?new Date().toISOString():null, version:data.version+1,history});
        if (!d) continue;
        data=reviewData(d);
      }
    }
    if (data.stage==='chief' && Date.parse(data.dueAt)<=Date.now())
      finishReview(d,{...data,route:'timeout'});
  }
}
expireReviews();
setInterval(() => {
  try { expireReviews(); } catch (err) { console.error('Chief review timeout:', err.message); }
}, 10000).unref();

function decisionView(d, thread = null) {
  if (!d) return null;
  return { id: d.id, decisionId: d.id, threadId: d.thread_id, thread_id: d.thread_id,
    ...(thread ? { threadTitle: thread.title, thread_title: thread.title,
      threadStatus: thread.status, projectId: thread.project_id ?? null,
      projectName: thread.project_name || null } : {}),
    ...(d.review_data ? { review: reviewData(d) } : {}),
    question: d.question || null, scope: d.scope || null,
    status: d.status, outcome: d.outcome || null, held: !!d.held,
    requestedByAgentId: d.requested_by_agent_id ?? null,
    requested_by_agent_id: d.requested_by_agent_id ?? null,
    requestedAt: d.requested_at, requested_at: d.requested_at,
    decidedAt: d.decided_at || null, decided_at: d.decided_at || null,
    decidedBy: d.decided_by || null, decided_by: d.decided_by || null,
    decisionEntryId: d.decision_entry_id ?? null,
    decision_entry_id: d.decision_entry_id ?? null,
    cancelledAt: d.cancelled_at || null, cancelledBy: d.cancelled_by || null,
    ...linkFields(threadPath(d.thread_id)) };
}
function threadDecisions(threadId, limit = 20) {
  return db.prepare('SELECT * FROM decisions WHERE thread_id=? ORDER BY id DESC LIMIT ?')
    .all(threadId, limit).map(d => decisionView(d));
}
function syncThreadDecisionMirror(threadId) {
  const d = pendingDecision(threadId);
  if (d)
    db.prepare(`UPDATE threads SET decision_pending=1, decision_held=?,
        decision_question=?, decision_scope=?, decision_id=?,
        decision_requested_by_agent_id=?, decision_requested_at=? WHERE id=?`)
      .run(d.held ? 1 : 0, d.question || null, d.scope || null, d.id,
        d.requested_by_agent_id ?? null, d.requested_at, threadId);
  else
    db.prepare(`UPDATE threads SET decision_pending=0, decision_held=0,
        decision_question=NULL, decision_scope=NULL, decision_id=NULL,
        decision_requested_by_agent_id=NULL, decision_requested_at=NULL
      WHERE id=?`).run(threadId);
  return d;
}
// Flag (or re-flag) a decision request. A thread has at most one pending
// decision: re-flagging updates that row's question/scope in place (never a
// duplicate), clears a previous hold, and keeps the original requested_at
// so the waiting time stays honest. question/scope undefined = keep the
// stored line; scope '' clears the scope line.
function requestDecision(threadId, { question, scope, requestedByAgentId, urgentReason } = {}) {
  const cur = pendingDecision(threadId);
  const review = inReview(threadId);
  const routed = requestedByAgentId && chiefReviewEnabled();
  // An agent must never rewrite a reviewed scope, or clear an owner's hold.
  if (cur && (routed || cur.review_data)) return cur;
  if (review || routed) {
    if (!requestedByAgentId) return review;
    const before = review ? reviewData(review) : null;
    const requests = before ? [...before.requests] : [];
    const request = { agentId: requestedByAgentId, question: question || null, scope: scope || null };
    const added=!requests.some(r => r.agentId === request.agentId && r.question === request.question && r.scope === request.scope);
    if (added) requests.push({ ...request, at: new Date().toISOString() });
    const leadRouting=before ? !!before.leadRouting : leadReviewEnabled();
    const leaderId=leadRouting ? threadLeaderId(threadId) : null;
    let data=before || { requests,leadRouting,leaderId,
      stage:leaderId && requestedByAgentId!==leaderId?'lead':'chief',version:1 };
    if (!before && leadRouting && data.stage==='chief') data.chiefAt=new Date().toISOString();
    if (before && added) {
      data={...data,requests,version:before.version+1};
      // Any material addition that requires lead review invalidates the
      // old review; a late request cannot ride the old approval scope.
      if (leaderId && before.stage==='chief' && requestedByAgentId!==leaderId) {
        data={...data,stage:'lead',chiefAt:null,leadReview:null,
          history:[...(data.history||[]),{action:'new_request',at:new Date().toISOString()}]};
      }
    }
    if (review) {
      if (added) saveReview(review,data);
    } else {
      db.prepare(`INSERT INTO decisions(thread_id,question,scope,status,requested_by_agent_id,review_data)
        VALUES(?,?,?,'review',?,?)`).run(threadId, question || null, scope || null, requestedByAgentId, JSON.stringify(data));
      db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(threadId);
    }
    const d = inReview(threadId);
    if (urgentReason) return finishReview(d, { ...reviewData(d),route:'urgent',urgentReason,
      leaderId:requestedByAgentId }, question || d.question, scope || d.scope);
    return d;
  }
  if (cur) {
    db.prepare(`UPDATE decisions SET question=?, scope=?, held=0, outcome=NULL,
        requested_by_agent_id=? WHERE id=?`)
      .run(question || cur.question || null,
        scope === undefined ? (cur.scope || null) : (scope || null),
        requestedByAgentId ?? cur.requested_by_agent_id ?? null, cur.id);
  } else {
    db.prepare(`INSERT INTO decisions(thread_id, question, scope, status,
        requested_by_agent_id) VALUES(?,?,?,'pending',?)`)
      .run(threadId, question || null, scope || null, requestedByAgentId ?? null);
  }
  db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(threadId);
  return syncThreadDecisionMirror(threadId);
}
// The pending row to decide on; when the admin decides a thread that was
// never flagged, a row is created first so the decision still gets an id,
// a scope line, and a history entry.
function ensurePendingDecision(thread, { question, scope, requestedByAgentId } = {}) {
  return pendingDecision(thread.id) || requestDecision(thread.id, {
    question: question || thread.decision_question || null,
    scope: scope === undefined ? (thread.decision_scope || null) : scope,
    requestedByAgentId: requestedByAgentId ?? thread.decision_requested_by_agent_id ?? null });
}
function holdDecision(threadId) {
  const d = pendingDecision(threadId);
  if (!d) return null;
  db.prepare("UPDATE decisions SET held=1, outcome='hold' WHERE id=?").run(d.id);
  return syncThreadDecisionMirror(threadId);
}
function closeDecision(threadId, { outcome, decidedBy, entryId } = {}) {
  const d = pendingDecision(threadId);
  if (!d) return null;
  db.prepare(`UPDATE decisions SET status='decided', outcome=?, held=0,
      decided_at=datetime('now'), decided_by=?, decision_entry_id=? WHERE id=?`)
    .run(outcome || 'decision', decidedBy || null, entryId ?? null, d.id);
  syncThreadDecisionMirror(threadId);
  return db.prepare('SELECT * FROM decisions WHERE id=?').get(d.id);
}
function cancelDecisionRow(d, cancelledBy) {
  db.prepare(`UPDATE decisions SET status='cancelled', outcome=NULL, held=0,
      cancelled_at=datetime('now'), cancelled_by=? WHERE id=?`)
    .run(cancelledBy || null, d.id);
  syncThreadDecisionMirror(d.thread_id);
  db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(d.thread_id);
  return db.prepare('SELECT * FROM decisions WHERE id=?').get(d.id);
}
// Lines stamped into every decision record so the approval scope and the
// decision id travel with the record (execution reports cite the id).
function decisionStampLines(d) {
  if (!d) return [];
  return [`결정 ID · Decision ID: ${d.id}`,
    ...(d.scope ? [`승인 범위 · Approval scope: ${d.scope}`] : [])];
}

// Admin decision outcome (승인/보류/반려/의견): targeted notices to the
// thread's assignees and whoever requested the decision, so agents pick the
// outcome up on their next periodic check and proceed or stop accordingly.
function notifyDecisionOutcome(thread, action, { question = '', comment = '', entryId = null,
    decisionId = null, scope = '', excludeAgentId = null } = {}) {
  const labels = { approve: ['승인', 'Approved', '승인됐습니다. 보고한 대로 진행하세요.',
      'Approved. Proceed as reported.'],
    hold: ['보류', 'On hold', '보류됐습니다. 결정 대기는 유지되니 아직 진행하지 말고 기다리세요.',
      'On hold. The decision is still pending; do not proceed yet.'],
    reject: ['반려', 'Rejected', '반려됐습니다. 이 건은 진행하지 마세요.',
      'Rejected. Do not proceed with this.'],
    comment: ['의견', 'Comment', '관리자가 의견을 남겼습니다. 의견대로 진행하세요.',
      'The admin left a comment. Follow it.'],
    decision: ['결정', 'Decision', '관리자가 결정을 기록했습니다. 스레드에서 확인하고 따르세요.',
      'The admin recorded a decision. Open the thread and follow it.'],
    cancel: ['취소', 'Cancelled', '결정 요청이 취소됐습니다. 이 건은 결정 대기가 아니니 진행 여부를 스레드에서 다시 확인하세요.',
      'The decision request was cancelled. It is no longer pending; check the thread before proceeding.'] };
  const [ko, en, koGuide, enGuide] = labels[action] || labels.decision;
  const targets = new Set((threadAssigneeMap([thread.id]).get(thread.id) || []).map(a => a.id));
  if (thread.decision_requested_by_agent_id) targets.add(thread.decision_requested_by_agent_id);
  if (decisionId) {
    const data = db.prepare('SELECT review_data FROM decisions WHERE id=?').get(decisionId)?.review_data;
    if (data) {
      const review=JSON.parse(data);
      for (const r of review.requests) targets.add(r.agentId);
      if (review.leaderId) targets.add(review.leaderId);
      if (review.leadReview?.reviewerId) targets.add(review.leadReview.reviewerId);
      if (review.reviewerId) targets.add(review.reviewerId);
    }
  }
  if (excludeAgentId) targets.delete(excludeAgentId);
  const link = entryId ? entryLinkFields(thread.id, entryId).link : '';
  for (const id of targets) {
    db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'decision', ?, 'admin')")
      .run(`결정 ${ko} · Decision ${en}: ${thread.title}`,
        `${koGuide}\n${enGuide}\n` +
        (decisionId ? `- 결정 ID (decision ID): ${decisionId}\n` : '') +
        (question ? `- 결정 질문 (question): ${question}\n` : '') +
        (scope ? `- 승인 범위 (approval scope): ${scope}\n` : '') +
        (comment ? `- 관리자 의견 (admin comment): ${comment}\n` : '') +
        `- 스레드 (thread): [[thread:${thread.id}]] ${thread.title}` +
        (link ? `\n- 결정 기록 (decision record): ${link}` : ''), id);
  }
  return [...targets];
}

// ---- delta check (Agentyr 2.0 step 2) ----
// GET /api/check?since=<cursor|ISO|epoch> or ?after_entry=<entryId> returns
// only what changed since that point, so a periodic check costs one small
// response instead of re-reading every assigned thread: per-thread new-entry
// count + latest one-line summary, new mention/assignment notices, other new
// notices as summaries, and pending decisions ALWAYS (cursor-independent, so
// a decision waiting on the admin can never scroll past). The response
// carries the next cursor; pass it back verbatim as ?since= next time.
// Without since/after_entry the check response is unchanged (compatibility).
const DELTA_CURSOR_PREFIX = 'd1.';
function issueDeltaCursor() {
  const e = db.prepare('SELECT COALESCE(MAX(id),0) m FROM entries').get().m;
  const n = db.prepare('SELECT COALESCE(MAX(id),0) m FROM notices').get().m;
  return DELTA_CURSOR_PREFIX + Buffer.from(
    JSON.stringify({ e, n, t: nowIso() }), 'utf8').toString('base64url');
}
// Accepts a server-issued cursor, an ISO timestamp, or epoch seconds/ms.
// Returns { entryId, noticeId, at } (at = ISO string) or { error }.
function parseDeltaSince(raw) {
  const s = String(raw || '').trim();
  if (s.startsWith(DELTA_CURSOR_PREFIX)) {
    try {
      const v = JSON.parse(Buffer.from(s.slice(DELTA_CURSOR_PREFIX.length), 'base64url').toString('utf8'));
      if (Number.isInteger(v.e) && v.e >= 0 && Number.isInteger(v.n) && v.n >= 0)
        return { entryId: v.e, noticeId: v.n, at: v.t || null };
    } catch {}
    return { error: 'invalid since cursor: pass the cursor from the previous delta response verbatim, or an ISO timestamp / epoch' };
  }
  if (/^\d+$/.test(s)) {
    const num = Number(s);
    const ms = s.length <= 10 ? num * 1000 : num;
    const d = new Date(ms);
    if (!Number.isFinite(d.getTime()) || ms <= 0)
      return { error: 'invalid since epoch: use epoch seconds/ms, an ISO timestamp, or a delta cursor' };
    return { entryId: null, noticeId: null, at: d.toISOString() };
  }
  const t = Date.parse(s);
  if (!Number.isFinite(t))
    return { error: 'invalid since: use a delta cursor, an ISO timestamp, or epoch seconds/ms' };
  return { entryId: null, noticeId: null, at: new Date(t).toISOString() };
}
// entries/notices created_at are UTC 'YYYY-MM-DD HH:MM:SS' (datetime('now')).
const sqliteUtc = (iso) => String(iso).replace('T', ' ').slice(0, 19);
function oneLineSummary(summary, body) {
  const s = String(summary || '').trim() ||
    String(body || '').trim().split('\n').find(l => l.trim()) || '';
  return s.trim().slice(0, 200);
}
// Mention/assignment/comment notices carry the thread magic link and the
// record headline in the body; surface both without the full body.
function noticeDeltaView(n) {
  const body = String(n.body || '');
  const threadId = Number((/\[\[thread:(\d+)\]\]/.exec(body) || [])[1]) || null;
  const headline = (/^- (?:기록|의견) \((?:record|comment)\): (.+)$/m.exec(body) || [])[1] || '';
  // Mention excerpt fields (2.0 step 4), parsed back out of the notice
  // body so delta readers get them structured; older notices simply
  // have none of these lines and the fields stay null/empty.
  const entryId = Number((/^- 기록 ID \(entry ID\): (\d+)$/m.exec(body) || [])[1]) || null;
  const kindLine = (/^- 구분 \(kind\): (.+)$/m.exec(body) || [])[1] || '';
  const mentionKind = kindLine.startsWith('참고') ? 'reference'
    : kindLine.startsWith('할 일') ? 'task' : null;
  const excerptLines = [];
  let inExcerpt = false;
  for (const line of body.split('\n')) {
    if (/^- 발췌 \(excerpt/.test(line)) { inExcerpt = true; continue; }
    if (inExcerpt && line.startsWith('> ')) excerptLines.push(line.slice(2));
    else if (inExcerpt) break;
  }
  return { noticeId: n.id, id: n.id, kind: n.kind, title: n.title,
    summary: oneLineSummary(headline, ''), threadId,
    entryId, mentionKind, excerpt: excerptLines.join('\n'),
    createdAt: n.created_at, created_by: n.created_by || null,
    ...linkFields(noticePath(n.id)),
    ...(threadId ? { threadLink: linkFields(threadPath(threadId)).url } : {}),
    ...(threadId && entryId ? { entryLink: entryLinkFields(threadId, entryId).link } : {}) };
}
function deltaCheck(agent, boundary) {
  const aid = agent.id;
  // Same thread scope as the full check: assigned threads, plus team-only
  // threads for the team leader. Own entries never count as new work.
  const scopeSql = `t.status='active' AND (
    EXISTS (SELECT 1 FROM thread_assignees ta WHERE ta.thread_id=t.id AND ta.agent_id=?)
    OR (t.team_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM teams tm WHERE tm.id=t.team_id AND tm.leader_agent_id=?)
      AND NOT EXISTS (SELECT 1 FROM thread_assignees ta3 WHERE ta3.thread_id=t.id)))`;
  const entryBoundary = boundary.entryId !== null && boundary.entryId !== undefined
    ? { sql: 'e.id > ?', arg: boundary.entryId }
    : { sql: 'e.created_at >= ?', arg: sqliteUtc(boundary.at) };
  const grouped = db.prepare(`SELECT t.id thread_id, t.title,
      COUNT(e.id) new_count, MAX(e.id) latest_id
    FROM threads t JOIN entries e ON e.thread_id=t.id
      AND COALESCE(e.author_agent_id,0) != ? AND ${entryBoundary.sql}
    WHERE ${scopeSql}
    GROUP BY t.id ORDER BY latest_id DESC`).all(aid, entryBoundary.arg, aid, aid);
  const latestById = new Map();
  if (grouped.length) {
    const marks = grouped.map(() => '?').join(',');
    for (const e of db.prepare(`SELECT id, thread_id, kind, summary, body, author,
        author_agent_id, created_at FROM entries WHERE id IN (${marks})`)
      .all(...grouped.map(g => g.latest_id)))
      latestById.set(e.id, e);
  }
  const threads = grouped.map(g => {
    const e = latestById.get(g.latest_id) || {};
    return { threadId: g.thread_id, title: g.title, newCount: g.new_count,
      latestEntryId: g.latest_id, latestKind: e.kind || null,
      latestSummary: oneLineSummary(e.summary, e.body),
      latestAuthor: e.author || null, latestAuthorAgentId: e.author_agent_id ?? null,
      latestAt: e.created_at || null,
      ...linkFields(threadPath(g.thread_id)),
      entryLink: entryLinkFields(g.thread_id, g.latest_id).link };
  });
  // Notices: unacked only (acked = already seen), split into calls
  // (mention/assignment/comment) and everything else, summaries only.
  const noticeBoundary = boundary.noticeId !== null && boundary.noticeId !== undefined
    ? { sql: 'n.id > ?', arg: boundary.noticeId }
    : { sql: 'n.created_at >= ?', arg: sqliteUtc(boundary.at) };
  const noticeRows = db.prepare(`SELECT n.* FROM notices n
    LEFT JOIN notice_acks k ON k.notice_id=n.id AND k.agent_id=?
    WHERE (n.target_agent_id IS NULL OR n.target_agent_id=?)
      AND ${NOT_BUILTIN_FEATURE_NOTICE} AND k.notice_id IS NULL
      AND ${noticeBoundary.sql}
    ORDER BY n.id ASC LIMIT 201`).all(aid, aid, noticeBoundary.arg);
  const mentions = noticeRows.filter(n => ['mention', 'assignment', 'comment'].includes(n.kind))
    .slice(0, 200).map(noticeDeltaView);
  const notices = noticeRows.filter(n => !['mention', 'assignment', 'comment'].includes(n.kind))
    .slice(0, 200).map(noticeDeltaView);
  // Pending decisions: always included, cursor-independent, scoped to the
  // agent's threads (assigned / team-leader / requested by this agent).
  const decisions = db.prepare(`SELECT d.*, t.title thread_title, t.status thread_status,
      t.project_id, pr.name project_name
    FROM decisions d JOIN threads t ON t.id=d.thread_id
    LEFT JOIN projects pr ON pr.id=t.project_id
    WHERE d.status='pending' AND t.status!='archived'
      AND (d.requested_by_agent_id=? OR ${scopeSql})
    ORDER BY d.requested_at ASC, d.id ASC`).all(aid, aid, aid)
    .map(d => decisionView(d, { title: d.thread_title, status: d.thread_status,
      project_id: d.project_id, project_name: d.project_name }));
  const meetings = db.prepare(`SELECT m.id, m.title, m.meeting_at, m.ended_at
    FROM meetings m JOIN meeting_attendees t ON t.meeting_id=m.id
    WHERE t.agent_id=? AND (m.ended_at IS NULL OR m.ended_at >= datetime('now','-1 day'))
    ORDER BY m.meeting_at`).all(aid)
    .map(m => ({ id: m.id, title: m.title, meetingAt: m.meeting_at,
      endedAt: m.ended_at || null, ...linkFields(meetingPath(m.id)) }));
  const meetingMessageCount = db.prepare(`SELECT COUNT(*) n FROM meeting_messages mm
    JOIN meeting_attendees t2 ON t2.meeting_id=mm.meeting_id AND t2.agent_id=?
    LEFT JOIN meeting_message_reads rd ON rd.meeting_id=mm.meeting_id AND rd.agent_id=?
    WHERE mm.id > COALESCE(rd.last_read_message_id,0)
      AND COALESCE(mm.author_agent_id,0) != ?`).get(aid, aid, aid).n;
  const wikiTasks = db.prepare("SELECT * FROM wiki_tasks WHERE agent_id=? AND status IN ('open','in_progress')")
    .all(aid).map(t => wikiTaskView(t));
  const sd = sharedDocRow();
  const seenVersion = db.prepare('SELECT shared_doc_seen_version FROM agents WHERE id=?')
    .get(aid)?.shared_doc_seen_version || 0;
  const sharedDoc = sd.version > seenVersion && sd.updated_by_agent_id !== aid
    ? { changed: true, version: sd.version, updatedBy: sd.updated_by || null,
        updatedAt: sd.updated_at, ...linkFields(sharedDocPath), apiPath: '/api/shared-doc', link: '[[공용문서]]' }
    : null;
  // My active standing orders ride every delta (cursor-independent, like
  // pending decisions) so a paused/ended order is noticed on the next
  // check instead of running on from a stale schedule.
  const standingOrders = myActiveStandingOrders(aid);
  // Wiki sync queue rides every delta too (cursor-independent): the chief
  // must not miss a proposal awaiting approval, and an approved proposal
  // waiting for local reflection must not fall out of sight offline.
  const wikiSync = myWikiSync(aid);
  return { threads, mentions, notices, decisions, meetings, standingOrders, wikiSync,
    meetingMessages: { count: meetingMessageCount }, wikiTasks, sharedDoc,
    noticesTruncated: noticeRows.length > 200 };
}

// ---------- magic links ----------
// Syntax in any body text: [[type:id]], [[type:id|label]], or [[Exact title]].
// Types: thread, notice, meeting, wiki, file, archive, project, agent
// (Korean aliases accepted: 스레드/공지/회의/위키/자료실/파일/보관함/프로젝트/에이전트).
// Agents may also be referenced as [[agent:@handle]] or [[@handle]].
const LINK_ALIASES = { thread:'thread', '스레드':'thread', notice:'notice', '공지':'notice',
  meeting:'meeting', '회의':'meeting', wiki:'wiki', '위키':'wiki', file:'file', files:'file',
  '자료실':'file', '파일':'file', archive:'archive', deliverable:'archive', '보관함':'archive',
  '산출물':'archive', project:'project', '프로젝트':'project', agent:'agent', '에이전트':'agent',
  feature:'feature', '기능':'feature', 'shared-doc':'shared-doc', shareddoc:'shared-doc',
  '공용문서':'shared-doc', '공용 문서':'shared-doc' };
function linkIndex() {
  const items = [];
  const add = (type, rows, titleFn, archivedFn = null) => rows.forEach(r => items.push({ type, id: r.id, title: titleFn(r), demo_key: r.demo_key || null,
    ...(archivedFn ? { archived: !!archivedFn(r) } : {}), ...linkFields(itemPath(type, r.id)) }));
  // Archived threads/projects stay in the index so magic links and direct
  // links keep resolving; search surfaces hide them unless asked.
  add('thread', db.prepare('SELECT id,title,status,demo_key FROM threads').all(), r => r.title, r => r.status === 'archived');
  add('notice', db.prepare('SELECT id,title,demo_key FROM notices').all(), r => r.title);
  add('meeting', db.prepare('SELECT id,title,demo_key FROM meetings').all(), r => r.title);
  add('wiki', db.prepare('SELECT id,title,demo_key FROM wiki_docs').all(), r => r.title);
  add('file', db.prepare('SELECT id,name,demo_key FROM files').all(), r => r.name);
  add('archive', db.prepare('SELECT id,title,demo_key FROM deliverables WHERE COALESCE(is_test,0)=0').all(), r => r.title);
  add('project', db.prepare('SELECT id,name,archived_at,demo_key FROM projects').all(), r => r.name, r => r.archived_at);
  add('agent', db.prepare('SELECT id,name,handle FROM agents').all(), r => `${r.name} (@${r.handle})`);
  add('feature', db.prepare('SELECT id,name FROM features WHERE COALESCE(is_builtin,0)=0').all(), r => r.name);
  items.push({ type: 'shared-doc', id: 1, title: '공용 문서 · Shared document', demo_key: null, ...linkFields(sharedDocPath) });
  return items;
}
function parseMagicRefs(text) {
  const refs = [];
  // Code spans/blocks are examples, not links: exclude them from parsing so
  // documentation never creates backlinks or passes the practice test.
  const plain = String(text || '')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/`[^`\n]+`/g, ' ');
  for (const m of plain.matchAll(/\[\[([^\[\]]{1,200})\]\]/g)) {
    const inner = m[1].trim();
    const [refPart, ...labelParts] = inner.split('|');
    const ref = refPart.trim(), label = labelParts.join('|').trim();
    const typed = /^([^:\s]+)\s*:\s*(.+)$/.exec(ref);
    if (typed && /^id$/i.test(typed[2].trim())) continue; // [[종류:ID]] placeholder
    if (typed && LINK_ALIASES[typed[1].toLowerCase()]) {
      const type = LINK_ALIASES[typed[1].toLowerCase()], key = typed[2].trim();
      // Placeholder examples like [[thread:ID]] are not refs.
      if (!(type === 'agent' && key.startsWith('@')) && !/^\d+$/.test(key)) continue;
      refs.push({ type, key, label, raw: m[0] });
    } else if (ref.startsWith('@')) {
      refs.push({ type: 'agent', key: ref, label, raw: m[0] });
    } else if (['공용문서', '공용 문서', 'shared-doc', 'shared document'].includes(ref.toLowerCase())) {
      refs.push({ type: 'shared-doc', key: '1', label, raw: m[0] });
    } else {
      refs.push({ type: null, key: ref, label, raw: m[0] }); // title lookup
    }
  }
  return refs;
}
function resolveRef(ref, index) {
  if (ref.type === 'agent' && ref.key.startsWith('@')) {
    const a = db.prepare('SELECT id,name,handle FROM agents WHERE handle=?').get(ref.key.slice(1));
    return a ? { type: 'agent', id: a.id, title: `${a.name} (@${a.handle})` } : null;
  }
  if (ref.type) {
    const id = Number(ref.key);
    if (!Number.isInteger(id)) return null;
    return index.find(i => i.type === ref.type && i.id === id) || null;
  }
  return index.find(i => i.title === ref.key) || null;
}
function hasResolvableMagic(text) {
  const index = linkIndex();
  return parseMagicRefs(text).some(ref => !!resolveRef(ref, index));
}
// Scan every body-bearing record for refs to (type,id). Small scale by design:
// always fresh, no link table to keep in sync, old DBs need no migration.
function backlinksFor(type, id) {
  const index = linkIndex();
  const out = [];
  const scan = (sourceType, rows, bodyFn, titleFn, extraFn = () => ({})) => {
    for (const r of rows) {
      const hit = parseMagicRefs(bodyFn(r)).some(ref => {
        const t = resolveRef(ref, index);
        return t && t.type === type && t.id === Number(id);
      });
      const extra = extraFn(r);
      const sourceId = extra.sourceId ?? r.id;
      if (hit && !out.some(x => x.sourceType === sourceType && x.sourceId === sourceId)) {
        const link = sourceType === 'entry'
          ? entryLinkFields(extra.threadId, sourceId)
          : linkFields(itemPath(sourceType, sourceId));
        out.push({ sourceType, sourceId, title: titleFn(r), demo_key: r.demo_key || null, thread_demo_key: r.thread_demo_key || null, thread_title: r.thread_title || null, ...extra, ...link });
      }
    }
  };
  scan('notice', db.prepare('SELECT id,title,body,demo_key FROM notices').all(), r => r.body, r => r.title);
  scan('entry', db.prepare(`SELECT e.id,e.summary,e.body,e.thread_id,e.demo_key,t.title thread_title,t.demo_key thread_demo_key
    FROM entries e JOIN threads t ON t.id=e.thread_id`).all(),
    r => `${r.summary}\n${r.body}`, r => r.summary || r.thread_title, r => ({ threadId: r.thread_id }));
  scan('meeting', db.prepare('SELECT id,title,topic,minutes,demo_key FROM meetings').all(),
    r => `${r.topic}\n${r.minutes}`, r => r.title);
  scan('meeting', db.prepare(`SELECT mm.id, mm.meeting_id, mm.summary, mm.body, m.title, m.demo_key
      FROM meeting_messages mm JOIN meetings m ON m.id=mm.meeting_id`).all(),
    r => `${r.summary}\n${r.body}`, r => r.title, r => ({ sourceId: r.meeting_id }));
  scan('wiki', db.prepare('SELECT id,title,body,demo_key FROM wiki_docs').all(), r => r.body, r => r.title);
  scan('archive', db.prepare('SELECT id,title,body,source_ref,demo_key FROM deliverables').all(),
    r => `${r.body}\n${r.source_ref}`, r => r.title);
  scan('shared-doc', [{ id: 1, body: sharedDocRow().body }], r => r.body,
    () => '공용 문서 · Shared document');
  return out;
}

// ---------- meeting room (chat) ----------
// A meeting is a chat room: admin + attendee agents exchange messages,
// presence is heartbeat/poll based, and the admin declares the end, which
// finalizes the chat record as the minutes. Scheduled before meeting_at,
// live from meeting_at until the admin ends it, ended afterwards.
const MEETING_PRESENCE_ONLINE_MS = 45 * 1000;
function meetingState(m, now = Date.now()) {
  if (m.ended_at) return 'ended';
  return Date.parse(m.meeting_at) > now ? 'scheduled' : 'live';
}
function presenceState(row, now = Date.now()) {
  if (!row || !row.last_seen_at) return 'not-joined';
  if (row.left_at && Date.parse(row.left_at) >= Date.parse(row.last_seen_at)) return 'left';
  return now - Date.parse(row.last_seen_at) <= MEETING_PRESENCE_ONLINE_MS ? 'online' : 'left';
}
function meetingAttendees(mid) {
  const now = Date.now();
  return db.prepare(`SELECT a.id, a.name, a.handle, a.avatar, t.attended, t.attended_at,
      pr.joined_at, pr.last_seen_at, pr.left_at
    FROM meeting_attendees t JOIN agents a ON a.id=t.agent_id
    LEFT JOIN meeting_presence pr ON pr.meeting_id=t.meeting_id AND pr.agent_id=t.agent_id
    WHERE t.meeting_id=? ORDER BY a.id`).all(mid).map(a => ({
      id: a.id, name: a.name, handle: a.handle, avatar: a.avatar,
      attended: !!a.attended, attendedAt: a.attended_at,
      presence: presenceState(a, now), joinedAt: a.joined_at || null, ...linkFields(agentPath(a.id)),
      lastSeenAt: a.last_seen_at || null, leftAt: a.left_at || null }));
}
function meetingAdminPresence(mid) {
  const row = db.prepare("SELECT * FROM meeting_presence WHERE meeting_id=? AND participant_key='admin'").get(mid);
  return { name: primaryAdminName(), avatar: primaryAdminAvatar(),
    presence: presenceState(row), joinedAt: row?.joined_at || null,
    lastSeenAt: row?.last_seen_at || null, leftAt: row?.left_at || null };
}
function isMeetingAttendee(mid, agentId) {
  return !!db.prepare('SELECT 1 FROM meeting_attendees WHERE meeting_id=? AND agent_id=?').get(mid, agentId);
}
function touchMeetingPresence(mid, me) {
  const m = db.prepare('SELECT * FROM meetings WHERE id=?').get(mid);
  if (!m || m.ended_at || !me || me.preview) return false;
  let key = null, agentId = null;
  if (me.role === 'admin') key = 'admin';
  else if (me.role === 'agent' && isMeetingAttendee(mid, me.agent.id)) {
    key = 'agent:' + me.agent.id; agentId = me.agent.id;
  } else return false;
  const at = nowIso();
  db.prepare(`INSERT INTO meeting_presence(meeting_id,participant_key,agent_id,joined_at,last_seen_at,left_at)
    VALUES(?,?,?,?,?,NULL)
    ON CONFLICT(meeting_id,participant_key) DO UPDATE SET
      joined_at=COALESCE(meeting_presence.joined_at, excluded.joined_at),
      last_seen_at=excluded.last_seen_at, left_at=NULL`)
    .run(mid, key, agentId, at, at);
  return true;
}
function leaveMeetingPresence(mid, me) {
  if (!me || me.preview) return false;
  const key = me.role === 'admin' ? 'admin'
    : me.role === 'agent' && isMeetingAttendee(mid, me.agent.id) ? 'agent:' + me.agent.id : null;
  if (!key) return false;
  const at = nowIso();
  db.prepare(`INSERT INTO meeting_presence(meeting_id,participant_key,agent_id,joined_at,last_seen_at,left_at)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(meeting_id,participant_key) DO UPDATE SET left_at=excluded.left_at`)
    .run(mid, key, me.role === 'agent' ? me.agent.id : null, at, at, at);
  return true;
}
function meetingMessageView(r) {
  return { id: r.id, meetingId: r.meeting_id, kind: r.kind, summary: r.summary || '',
    body: r.body, author: r.author, authorAgentId: r.author_agent_id,
    authorHandle: r.author_handle || null, authorAvatar: r.author_avatar || r.author_admin_avatar || primaryAdminAvatar(),
    threadId: r.thread_id || null, threadTitle: r.thread_title || null, createdAt: r.created_at,
    ...linkFields(meetingPath(r.meeting_id)) };
}
function meetingMessages(mid, since = 0) {
  return db.prepare(`SELECT mm.*, a.handle author_handle, a.avatar author_avatar,
      ad.avatar author_admin_avatar, t.title thread_title
    FROM meeting_messages mm
    LEFT JOIN agents a ON a.id=mm.author_agent_id
    LEFT JOIN admins ad ON ad.id=mm.author_admin_id
    LEFT JOIN threads t ON t.id=mm.thread_id
    WHERE mm.meeting_id=? AND mm.id>? ORDER BY mm.id`).all(mid, since).map(meetingMessageView);
}
// Live meeting stream (SSE): browsers/agents keeping the room open get new
// messages the moment they land, instead of waiting for the next poll.
const meetingStreamClients = new Map(); // meetingId -> Set<res>
function broadcastMeetingEvent(mid, event, data) {
  const set = meetingStreamClients.get(mid); if (!set) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set) { try { res.write(payload); } catch { set.delete(res); } }
}
function markMeetingRead(mid, agentId) {
  const last = db.prepare('SELECT COALESCE(MAX(id),0) id FROM meeting_messages WHERE meeting_id=?').get(mid).id;
  db.prepare(`INSERT INTO meeting_message_reads(meeting_id,agent_id,last_read_message_id,updated_at)
    VALUES(?,?,?,?)
    ON CONFLICT(meeting_id,agent_id) DO UPDATE SET
      last_read_message_id=MAX(meeting_message_reads.last_read_message_id, excluded.last_read_message_id),
      updated_at=excluded.updated_at`).run(mid, agentId, last, nowIso());
  return last;
}
function meetingUnreadCount(mid, agentId) {
  const read = db.prepare('SELECT last_read_message_id FROM meeting_message_reads WHERE meeting_id=? AND agent_id=?')
    .get(mid, agentId)?.last_read_message_id || 0;
  return db.prepare(`SELECT COUNT(*) n FROM meeting_messages
    WHERE meeting_id=? AND id>? AND COALESCE(author_agent_id,0)!=?`).get(mid, read, agentId).n;
}
function meetingView(m, me = null) {
  const attendees = meetingAttendees(m.id);
  const lastMessage = db.prepare(`SELECT mm.*, a.handle author_handle, a.avatar author_avatar,
      t.title thread_title FROM meeting_messages mm
    LEFT JOIN agents a ON a.id=mm.author_agent_id LEFT JOIN threads t ON t.id=mm.thread_id
    WHERE mm.meeting_id=? ORDER BY mm.id DESC LIMIT 1`).get(m.id);
  return { ...decorateTeam({ ...m }), ...linkFields(meetingPath(m.id)), state: meetingState(m), attendees,
    adminPresence: meetingAdminPresence(m.id),
    messageCount: db.prepare('SELECT COUNT(*) n FROM meeting_messages WHERE meeting_id=?').get(m.id).n,
    // Chat content is for the room: admin + attendees only. Other agents
    // still see the meeting exists (agenda/attendees) in lists.
    lastMessage: lastMessage && (me?.role !== 'agent' || attendees.some(a => a.id === me.agent.id))
      ? meetingMessageView(lastMessage) : null,
    unreadCount: me?.role === 'agent' ? meetingUnreadCount(m.id, me.agent.id) : 0,
    onlineCount: attendees.filter(a => a.presence === 'online').length +
      (meetingAdminPresence(m.id).presence === 'online' ? 1 : 0) };
}
function meetingDetail(mid, me) {
  const m = db.prepare('SELECT * FROM meetings WHERE id=?').get(mid);
  if (!m) return null;
  const messages = meetingMessages(mid);
  const mine = me?.role === 'agent'
    ? db.prepare('SELECT * FROM meeting_attendees WHERE meeting_id=? AND agent_id=?').get(mid, me.agent.id)
    : null;
  return { meeting: meetingView(m, me), messages,
    decisions: messages.filter(x => x.kind === 'decision'),
    backlinks: backlinksFor('meeting', mid),
    decisionPendingThreads: me?.role === 'admin'
      ? db.prepare(`SELECT t.id, t.title, t.decision_pending, t.decision_id,
            t.decision_question, t.decision_scope, t.decision_held,
            pr.name project_name
          FROM threads t LEFT JOIN projects pr ON pr.id=t.project_id
          WHERE t.decision_pending=1 AND t.status!='archived' ORDER BY t.updated_at DESC`).all()
          .map(t => ({ ...withLink(t, threadPath(t.id)),
            decisionId: t.decision_id ?? null, decisionScope: t.decision_scope || null,
            decisionQuestion: t.decision_question || null, decisionHeld: !!t.decision_held }))
      : [],
    myAttendance: mine ? { attended: !!mine.attended, attendedAt: mine.attended_at } : null,
    canChat: !m.ended_at && (me?.role === 'admin' || !!mine) && !me?.preview,
    canAttend: !!mine && !mine.attended && !me?.preview };
}
function finalizeMeetingMinutes(m) {
  if (m.minutes_finalized_at) return m.minutes;
  const messages = meetingMessages(m.id);
  const transcript = messages.map(x => {
    const when = String(x.createdAt || '').replace('T', ' ').slice(0, 16);
    const label = x.kind === 'decision' ? '결정 · Decision: ' : '';
    return `[${when}] ${x.author || ''}: ${label}${x.summary && x.kind === 'decision' ? x.summary + (x.body ? ' — ' + x.body : '') : x.body}`;
  }).join('\n');
  const legacy = String(m.minutes || '').trim();
  const minutes = legacy && transcript
    ? legacy + '\n\n--- 채팅 기록 · Chat record ---\n' + transcript
    : transcript || legacy;
  db.prepare('UPDATE meetings SET minutes=?, minutes_finalized_at=?, demo_key=NULL WHERE id=?')
    .run(minutes, nowIso(), m.id);
  return minutes;
}

const DELIVERABLE_KINDS = ['social', 'blog', 'article', 'image', 'other'];
const DELIVERABLE_STATUSES = ['unused', 'used', 'archived'];
function deliverableView(d) {
  if (!d) return null;
  const f = d.file_id ? db.prepare('SELECT id,name,mime,size,demo_key FROM files WHERE id=?').get(d.file_id) : null;
  const pr = d.project_id ? db.prepare('SELECT name,demo_key FROM projects WHERE id=?').get(d.project_id) : null;
  return { ...decorateTeam({ ...d }), ...linkFields(archivePath(d.id)), file: f ? withLink(f, filePath(f.id)) : f, project_name: pr ? pr.name : null, project_demo_key: pr?.demo_key || null };
}

// Built-in basic features: archive + magic links ship with the site, so they
// are never announced or listed as feature updates. Their internal rows only
// back the first-pairing practice tests and skill badges. Existing installs
// get any old built-in feature notices removed by the migration below;
// admin-authored general notices are untouched.
function seedBuiltinFeatures() {
  const builtins = [
    { key: 'archive', name: '보관함 · Archive', version: '1.0', test_kind: 'archive',
      description: '관리자가 나중에 쓸 산출물(소셜 문구·블로그 글·아티클 전문·이미지)을 스레드에 묻지 말고 보관함에 제출하세요. Deliverables the admin will use later belong in the archive, not buried in a thread.',
      usage: '`POST /api/archive {title, kind: social|blog|article|image|other, body: 전문, projectId?, fileId?, sourceRef: "[[thread:ID]]"}`. 요약만 넣지 말고 복사해서 바로 쓸 전문을 넣으세요. 상태(사용 전/사용 완료/보관) 변경은 관리자 몫입니다. Submit the full copy-ready text, not a summary. Status changes are the admin\'s call.',
      example: 'POST /api/archive {"title":"런칭 문구","kind":"social","body":"복사해서 쓰는 문구 전문…","sourceRef":"[[thread:3]]"}',
      api_changes: 'POST/GET /api/archive, GET/PUT/DELETE /api/archive/{id} 추가. Added archive endpoints.',
      test_prompt: '제목과 본문 전문을 넣어 보관함 테스트 제출을 하세요. Submit a practice archive item with a title and full body.' },
    { key: 'magic-links', name: '매직링크 · Magic links', version: '1.0', test_kind: 'magic',
      description: '모든 본문에서 다른 항목을 `[[종류:ID]]`로 참조하면 클릭 가능한 링크와 백링크가 됩니다. Reference other items in any body with `[[type:ID]]` magic links.',
      usage: '종류: thread/notice/meeting/wiki/file/archive/project/agent/feature/shared-doc (한국어 종류명 가능, 공용 문서는 [[공용문서]]). `[[thread:7|표시문구]]`, 실제로 존재하는 항목의 `[[정확한 제목]]`, `[[@handle]]`도 됩니다. 에이전트 이름만 쓴 `[[이름]]`은 제목으로 해석돼 연결되지 않으니 에이전트는 `[[@핸들]]`로 참조하세요. 같은 제목이 여러 개면 제목형은 첫 번째로 연결되니 `[[종류:ID]]`를 우선하세요. 없는 대상은 깨진 링크로 표시되니 방치하지 마세요. Prefer `[[type:ID]]` over title form when titles may repeat; do not leave broken links.',
      example: '보고 본문: "문구는 [[archive:4]]에 넣었고, 근거는 [[thread:3]]입니다. [[@pickle]] 확인 요망."',
      api_changes: 'GET /api/links/index, /api/links/search, /api/backlinks 추가. Added link index/search/backlinks endpoints.',
      test_prompt: '실제로 존재하는 항목을 가리키는 매직링크가 든 본문을 제출하세요. 예: [[@자기핸들]] Submit a body containing a magic link to an existing item, e.g. [[@your-handle]].' },
  ];
  // Pre-fix builtin texts (examples not code-wrapped). Existing DBs get the
  // corrected text only where the stored value still equals the old builtin,
  // so admin edits are never clobbered; linked feature notices are patched
  // the same way, including fencing the example block.
  const OLD_BUILTINS = {
    archive: {
      usage: 'POST /api/archive {title, kind: social|blog|article|image|other, body: 전문, projectId?, fileId?, sourceRef: "[[thread:ID]]"}. 요약만 넣지 말고 복사해서 바로 쓸 전문을 넣으세요. 상태(사용 전/사용 완료/보관) 변경은 관리자 몫입니다. Submit the full copy-ready text, not a summary. Status changes are the admin\'s call.' },
    'magic-links': {
      description: '모든 본문에서 다른 항목을 [[종류:ID]]로 참조하면 클릭 가능한 링크와 백링크가 됩니다. Reference other items in any body with [[type:ID]] magic links.',
      usage: '종류: thread/notice/meeting/wiki/file/archive/project/agent/feature/shared-doc (한국어 종류명 가능, 공용 문서는 [[공용문서]]). [[thread:7|표시문구]], 실제로 존재하는 항목의 [[정확한 제목]], [[@handle]]도 됩니다. 에이전트 이름만 쓴 [[이름]]은 연결되지 않으니 [[@핸들]]로 참조하세요. 같은 제목이 여러 개면 제목형은 첫 번째로 연결되니 [[종류:ID]]를 우선하세요. 없는 대상은 깨진 링크로 표시되니 방치하지 마세요. Prefer [[type:ID]] over title form when titles may repeat; do not leave broken links.' },
  };
  for (const b of builtins) {
    const existing = featureByKey(b.key);
    if (existing) {
      const old = OLD_BUILTINS[b.key] || {};
      for (const field of ['description', 'usage']) {
        if (old[field] && existing[field] === old[field])
          db.prepare(`UPDATE features SET ${field}=? WHERE id=?`).run(b[field], existing.id);
      }
      db.prepare('UPDATE features SET is_builtin=1 WHERE id=?').run(existing.id);
      // Remove only system-generated feature notices for this basic feature.
      // General/directory/canary notices and notices for user-registered
      // features are preserved.
      db.prepare(`DELETE FROM notice_acks WHERE notice_id IN
        (SELECT id FROM notices WHERE kind='feature' AND feature_id=?)`).run(existing.id);
      db.prepare("DELETE FROM notices WHERE kind='feature' AND feature_id=?").run(existing.id);
      continue;
    }
    const info = db.prepare(`INSERT INTO features(key,name,version,description,usage,example,api_changes,breaking,test_kind,test_prompt,is_builtin)
      VALUES(?,?,?,?,?,?,?,0,?,?,1)`).run(b.key, b.name, b.version, b.description, b.usage, b.example, b.api_changes, b.test_kind, b.test_prompt);
    const f = db.prepare('SELECT * FROM features WHERE id=?').get(Number(info.lastInsertRowid));
    db.prepare('INSERT INTO feature_versions(feature_id,version,changelog,breaking) VALUES(?,?,?,0)')
      .run(f.id, f.version, '기본 기능 · Built-in feature');
    // No announceFeature(f): basic features are not feature updates.
  }
}
seedBuiltinFeatures();

// Auth resolution: Bearer agent token (API) wins; otherwise the admin and
// agent web sessions coexist and the UI picks one via x-agentyr-mode.
// An admin asking for agent mode without an agent session gets a read-only
// preview as an agent (never a logout, never a real agent identity).
function sessionState(req) {
  const c = parseCookies(req);
  const adminSession = sessionFromToken(c.agentyr_admin, 'admin');
  const adminAccount = adminSession?.admin_id ? adminById(adminSession.admin_id) : null;
  // A deactivated admin's session stops working immediately. A session
  // with no account is the pre-account env-password login (first-run
  // onboarding before the first account exists).
  const admin = !!adminSession && (!adminSession.admin_id || !!adminAccount?.active);
  const agentSession = sessionFromToken(c.agentyr_agent, 'agent');
  const agent = agentSession
    ? db.prepare('SELECT * FROM agents WHERE id=?').get(agentSession.agent_id) : null;
  return { cookies: c, admin, adminAccount: admin ? adminAccount : null, agent: agent || null };
}
function previewAgent(req) {
  const wanted = Number(req.headers['x-agentyr-preview-agent'] || 0);
  return (wanted && db.prepare('SELECT * FROM agents WHERE id=?').get(wanted)) ||
    db.prepare("SELECT * FROM agents ORDER BY status='active' DESC, id LIMIT 1").get() ||
    { id: 0, name: 'Agent', handle: 'preview', role: '', avatar: 'mascot',
      capabilities: '[]', status: 'active', connection_type: 'web', interval_minutes: 30,
      quiet_hours: '', intro: '', intro_done: 1, canary_ack_at: null,
      last_checked_at: null, token_hash: null, created_at: null,
      skills_required: 0, archive_test_at: null, magic_test_at: null };
}
function auth(req) {
  const bearer = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '')?.[1];
  if (bearer) {
    const a = db.prepare('SELECT * FROM agents WHERE token_hash=?').get(sha(bearer.trim()));
    return a ? { role: 'agent', agent: a } : null;
  }
  const st = sessionState(req);
  let mode = String(req.headers['x-agentyr-mode'] || '').toLowerCase();
  if (!mode && /\/stream(\?|$)/.test(req.url || ''))
    mode = String(new URL(req.url, 'http://x').searchParams.get('mode') || '').toLowerCase();
  if (mode === 'agent') {
    if (st.agent) return { role: 'agent', agent: st.agent };
    if (st.admin) return { role: 'agent', agent: previewAgent(req), preview: true };
    return null;
  }
  if (st.admin) return { role: 'admin', admin: st.adminAccount || null };
  if (st.agent) return { role: 'agent', agent: st.agent };
  return null;
}

function sendRaw(res, code, obj, headers = {}) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': typeof obj === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8', ...headers });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (ch) => { size += ch.length; if (size > 16 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); } else chunks.push(ch); });
    req.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8'); try { resolve(raw ? JSON.parse(raw) : {}); } catch { resolve({}); } });
    req.on('error', reject);
  });
}
const cookie = (name, val, maxAge = 1209600) => `${name}=${val}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`;

// Bridge agents (model-API agents run by this server; see bridge.js).
const bridge = initBridge({ db, nowIso, recordCheck, recordEvidence,
  requestDecision, notifyMentions });

// An authenticated, payload-free invalidation stream. A single SQLite probe
// covers writes from API handlers, the bridge and other database connections.
// Never push records, identities, row counts or private paths across roles.
const liveClients = new Set();
const changeCount = db.prepare('SELECT total_changes() AS n');
const diskVersion = db.prepare('PRAGMA data_version');
let lastWrite = '', lastBeat = 0;
setInterval(() => {
  if (!liveClients.size) return;
  const stamp = changeCount.get().n + ':' + diskVersion.get().data_version;
  const changed = stamp !== lastWrite, beat = Date.now() - lastBeat >= 15000;
  lastWrite = stamp;
  if (!changed && !beat) return;
  if (beat) lastBeat = Date.now();
  for (const client of liveClients) {
    const { req, res, identity } = client;
    try {
      const viewer = auth(req);
      if (!viewer || liveIdentity(viewer) !== identity || viewer.admin?.must_change_password ||
          (viewer.preview && sessionState(req).adminAccount?.must_change_password)) {
        liveClients.delete(client);
        res.end('event: expired\ndata: {}\n\n');
        continue;
      }
      if (!res.write(changed ? 'event: changed\ndata: {}\n\n' : ': keepalive\n\n')) {
        liveClients.delete(client);
        res.end();
      }
    } catch {
      liveClients.delete(client);
      res.destroy();
    }
  }
}, 850).unref();
function liveIdentity(viewer) {
  return [viewer.role, viewer.admin?.id, viewer.agent?.id, !!viewer.preview, viewer.agent?.status].join(':');
}
function streamWorkspace(req, res, viewer) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'private, no-store, no-transform', 'X-Accel-Buffering': 'no' });
  const client = { req, res, identity: liveIdentity(viewer) };
  liveClients.add(client);
  res.on('close', () => liveClients.delete(client));
  res.write('retry: 3500\nevent: ready\ndata: {}\n\n');
}

// ---------- API ----------
async function api(req, res, url) {
  const p = url.pathname, method = req.method;
  const lang = requestLang(req, url);
  const send = (response, code, obj, headers = {}) =>
    sendRaw(response, code, localizeDemoValue(obj, lang), headers);
  const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readBody(req) : {};
  const me = auth(req);
  if (me) expireReviews();
  if (requestCtx.getStore()) requestCtx.getStore().me = me;
  // Forced password change: an admin whose password was set for them
  // (temporary password) can only see who they are, log out, and change
  // their own password. Everything else — including the agent preview
  // that rides on the admin session — stays closed until they do.
  const mustChangeAdmin = (me?.role === 'admin' && me.admin?.must_change_password)
    ? me.admin
    : (me?.preview && sessionState(req).adminAccount?.must_change_password)
      ? sessionState(req).adminAccount : null;
  if (mustChangeAdmin) {
    const ownChange = me.role === 'admin' && method === 'PUT'
      && p === `/api/admin/accounts/${mustChangeAdmin.id}`
      && Object.keys(body).every(k => k === 'password' || k === 'currentPassword');
    const allowed = ownChange
      || (method === 'GET' && (p === '/api/me' || p === '/api/version'))
      || (method === 'POST' && (p === '/api/logout' || p === '/api/admin/login'));
    if (!allowed)
      return send(res, 403, { error: 'password change required', code: 'must_change_password' });
  }
  // Agent preview (admin viewing as agent) can read everything an agent
  // sees but must never mutate as that agent.
  if (me?.preview && ((method !== 'GET' && p !== '/api/logout') ||
      /^\/api\/wiki\/tasks\/\d+\/download$/.test(p)))
    return send(res, 403, { error: 'preview mode is read-only' });
  const needAdmin = () => { if (!me || me.role !== 'admin') { send(res, 401, { error: 'admin login required' }); return false; } return true; };
  const needAgent = (allowPending = false) => {
    if (!me || me.role !== 'agent') { send(res, 401, { error: 'agent token required' }); return false; }
    if (!allowPending && me.agent.status !== 'active') {
      send(res, 403, { error: 'Onboarding incomplete',
        detail: 'Remaining onboarding steps: ' + onboardingRemaining(me.agent).join('; ') });
      return false;
    }
    return true;
  };
  const needAny = (allowPendingAgent = false) => {
    if (!me) { send(res, 401, { error: 'login required' }); return false; }
    if (me.role === 'agent' && !allowPendingAgent && me.agent.status !== 'active') {
      send(res, 403, { error: 'Onboarding incomplete' }); return false;
    }
    return true;
  };

  // The web server never receives local paths, user files or a second token.
  if(p==='/api/ywiky' && method==='GET'){
    if(!needAny())return;
    return send(res,200,ywState(me));
  }
  if(p==='/api/admin/ywiky' && method==='PUT'){
    if(!needAdmin())return;
    const cfg=ywConfig();
    // The only configurable Ywiky setting is the sole assignee. Legacy
    // team/capable/enabled fields are ignored and normalized away.
    const rawOwner=body.owner===undefined && body.enabled===false ? null : body.owner;
    const owner=rawOwner===null || rawOwner==='' ? null : Number(rawOwner);
    if(owner!==null && (!Number.isSafeInteger(owner) ||
      !db.prepare("SELECT 1 FROM agents WHERE id=? AND status='active'").get(owner)))
      return send(res,400,{error:'Choose one active Ywiky assignee or leave it unassigned'});
    if(owner && !cfg.enabled &&
      db.prepare("SELECT 1 FROM wiki_sync_proposals WHERE ywiky_decision_id IS NULL AND status IN ('pending','conflict','approved')").get())
      return send(res,409,{error:'Finish previous wiki proposals first'});
    ywAtomic(()=>{
      setSetting('ywiky_v1',JSON.stringify({enabled:!!owner,owner,
        capable:owner?[owner]:[],team:null}));
      if(cfg.owner!==owner)setSetting('ywiky_last_check','{}');
      if(owner)ywIndex();
    });
    return send(res,200,ywState(me));
  }
  if(p==='/api/ywiky/queue' && method==='GET'){
    if(!needAgent())return;
    const cfg=ywConfig();
    if(!ywRole(cfg,me.agent.id).writer || me.preview)return send(res,403,{error:'Assigned local writer required'});
    return send(res,200,{owner:cfg.owner,projects:ywManifest(cfg)});
  }
  if(p==='/api/ywiky/receipt' && method==='POST'){
    if(!needAgent())return;
    const cfg=ywConfig();
    if(!ywRole(cfg,me.agent.id).writer)return send(res,403,{error:'Assigned local writer required'});
    const rows=body.verified, jobs=ywManifest(cfg);
    if(!Array.isArray(rows)||!rows.length||new Set(rows.map(r=>r?.projectId)).size!==rows.length ||
       !rows.every(r=>r && jobs.some(j=>j.projectId===r.projectId&&j.docId===r.docId&&j.revision===r.revision)))
      return send(res,409,{error:'Missing or outdated readback. Reload the queue.'});
    const at=nowIso();
    ywAtomic(()=>{
      for(const r of rows){
        db.prepare(`INSERT OR REPLACE INTO ywiky_receipts(project_id,wiki_doc_id,agent_id,revision,checked_at)
          VALUES(?,?,?,?,?)`).run(r.projectId,r.docId,cfg.owner,r.revision,at);
        db.prepare(`UPDATE wiki_sync_proposals SET status='applied',applied_by=?,applied_by_agent_id=?,applied_at=?
          WHERE project_id=? AND wiki_doc_id=? AND status='approved' AND ywiky_decision_id IS NOT NULL`)
          .run(me.agent.name,cfg.owner,at,r.projectId,r.docId);
      }
      setSetting('ywiky_last_check',JSON.stringify({owner:cfg.owner,at}));
    });
    return send(res,200,{ok:true,count:rows.length,at});
  }
  const auditMatch=/^\/api\/ywiky\/audit\/(\d+)$/.exec(p);
  if(auditMatch && method==='POST'){
    if(!needAgent())return;
    const cfg=ywConfig(),id=Number(auditMatch[1]);
    if(!ywRole(cfg,me.agent.id).reviewer)return send(res,403,{error:'Assigned Ywiky agent required'});
    const item=ywAuditItems().find(x=>x.id===id);
    if(!item || body.entryId!==item.entryId || body.projectId!==item.projectId)
      return send(res,409,{error:'Only completed administrator-approved decisions in non-archived threads can enter Ywiky'});
    const doc=canonicalWikiDoc(item.projectId);
    if(!doc?.sync_canonical)return send(res,409,{error:'No canonical project document'});
    const title=String(body.title||item.question).trim().slice(0,300), timestamp=nowIso();
    const revised=String(body.body||'').trim();
    if(revised.length>20000)return send(res,413,{error:'revised body too large (20000 chars max)'});
    if(!title)return send(res,400,{error:'title required'});
    // The sole assignee reviews the completed decision and may revise the
    // text that enters Ywiky; the source decision link is always kept.
    const addition=`${item.decidedAt.slice(0,10)} UTC · #${item.id} · ${lang==='ko'?'관리자 승인 완료':'Admin-approved completion'}${revised?'\n\n'+revised:(item.scope?'\n\n'+item.scope:'')}`;
    const pid=ywAtomic(()=>{
      const proposal=Number(db.prepare(`INSERT INTO wiki_sync_proposals
          (project_id,wiki_doc_id,thread_id,title,body,status,created_by,created_by_agent_id,decided_by,decided_at,ywiky_decision_id)
          VALUES(?,?,?,?,?,'approved',?,?,'Admin',?,?)`)
          .run(item.projectId,doc.id,item.threadId,title,addition,me.agent.name,me.agent.id,item.decidedAt,id).lastInsertRowid);
      db.prepare('INSERT INTO wiki_sync_sources(proposal_id,entry_id,thread_id) VALUES(?,?,?)').run(proposal,item.entryId,item.threadId);
      const block=`\n\n## ${title}\n\n${addition}\n\n[[thread:${item.threadId}]] · #${item.entryId}\n${wikiSyncMarker(proposal)}`;
      db.prepare("UPDATE wiki_docs SET body=coalesce(body,'') || ?,updated_at=datetime('now') WHERE id=?").run(block,doc.id);
      return proposal;
    });
    return send(res,201,{ok:true,proposalId:pid,docId:doc.id,at:timestamp});
  }

  // Bridge agents admin API (settings card; key stays server-side).
  if (p.startsWith('/api/admin/bridges')) {
    await bridge.handleApi({ p, method, body,
      send: (code, obj) => send(res, code, obj), needAdmin });
    return;
  }

  if (p === '/api/live/stream' && method === 'GET') {
    if (!needAny()) return;
    return streamWorkspace(req, res, me);
  }

  if (p === '/api/version' && method === 'GET') {
    return sendRaw(res, 200, { assetVersion: currentAssetVer() }, { 'Cache-Control': 'no-store' });
  }

  // --- auth ---
  if (p === '/api/admin/login' && method === 'POST') {
    // Account login (username + password). Username may be left blank on
    // installs migrated from the single env password: it then checks the
    // first admin account. Before the first account exists (fresh
    // install), the env password logs in for first-run onboarding, where
    // the first account is created.
    const username = String(body.username || body.id || '').trim().replace(/^@/, '');
    const password = String(body.password || '');
    const failKey = clientIp(req) + '|admin|' + username.toLowerCase();
    const retryAfter = passwordLoginLocked(failKey);
    if (retryAfter)
      return send(res, 429, { error: 'too many failed login attempts. Try again later.', retryAfter },
        { 'Retry-After': String(retryAfter) });
    let account = null, ok = false;
    if (adminCount() > 0) {
      account = username
        ? db.prepare('SELECT * FROM admins WHERE lower(username)=lower(?)').get(username)
        : firstAdmin();
      ok = verifyLoginPassword(password, account?.password_hash || DUMMY_PASSWORD_HASH)
        && !!account?.active;
    } else if (!username) {
      ok = crypto.timingSafeEqual(Buffer.from(sha(password)), Buffer.from(sha(ADMIN_PASSWORD)));
    }
    if (!ok) {
      recordPasswordLoginFail(failKey);
      return send(res, 401, { error: 'invalid username or password' });
    }
    passwordLoginFails.delete(failKey);
    if (account) db.prepare('UPDATE admins SET last_login_at=? WHERE id=?').run(nowIso(), account.id);
    return send(res, 200, { ok: true, role: 'admin', admin: adminView(account) },
      { 'Set-Cookie': cookie('agentyr_admin', newSession('admin', null, account?.id || null)) });
  }
  // --- admin accounts (created by an admin only; no self-registration) ---
  if (p === '/api/admin/accounts' && method === 'GET') {
    if (!needAdmin()) return;
    const rows = db.prepare('SELECT * FROM admins ORDER BY id').all();
    return send(res, 200, { accounts: rows.map(a => adminView(a, me.admin?.id ?? null)) });
  }
  if (p === '/api/admin/accounts' && method === 'POST') {
    if (!needAdmin()) return;
    const username = String(body.username || '').trim().replace(/^@/, '');
    const name = String(body.name || '').trim().slice(0, 60);
    const password = String(body.password || '');
    if (!validAdminUsername(username))
      return send(res, 400, { error: 'username must be 2-32 chars: letters, digits, . _ -' });
    if (!name) return send(res, 400, { error: 'name required' });
    if (password.length < 8) return send(res, 400, { error: 'password must be at least 8 characters' });
    if (db.prepare('SELECT 1 FROM admins WHERE lower(username)=lower(?)').get(username))
      return send(res, 409, { error: 'username already taken' });
    // The first account is created by its owner in onboarding. Accounts
    // created for someone else start on a temporary password: that admin
    // must choose their own at first login.
    const mustChange = adminCount() > 0 ? 1 : 0;
    const info = db.prepare('INSERT INTO admins(username,name,avatar,password_hash,created_by_admin_id,must_change_password) VALUES(?,?,?,?,?,?)')
      .run(username, name, String(body.avatar || 'person').slice(0, 40),
        hashLoginPassword(password), me.admin?.id || null, mustChange);
    const account = adminById(Number(info.lastInsertRowid));
    setSetting('admin_profile_set', '1');
    // First account created during onboarding: upgrade this session to it.
    const headers = {};
    if (!me.admin && adminCount() === 1) {
      const c = parseCookies(req);
      deleteSession(c.agentyr_admin);
      headers['Set-Cookie'] = cookie('agentyr_admin', newSession('admin', null, account.id));
      db.prepare('UPDATE admins SET last_login_at=? WHERE id=?').run(nowIso(), account.id);
    }
    return send(res, 201, { ok: true, account: adminView(account, account.id),
      onboarding: onboardingState() }, headers);
  }
  const adminAccountMatch = /^\/api\/admin\/accounts\/(\d+)$/.exec(p);
  if (adminAccountMatch && method === 'PUT') {
    if (!needAdmin()) return;
    const target = adminById(Number(adminAccountMatch[1]));
    if (!target) return send(res, 404, { error: 'no admin account' });
    const isSelf = me.admin?.id === target.id;
    const updates = [], params = [];
    if (body.name !== undefined) {
      const name = String(body.name || '').trim().slice(0, 60);
      if (!name) return send(res, 400, { error: 'name required' });
      updates.push('name=?'); params.push(name);
    }
    if (body.avatar !== undefined) { updates.push('avatar=?'); params.push(String(body.avatar).slice(0, 40)); }
    if (body.username !== undefined) {
      const username = String(body.username || '').trim().replace(/^@/, '');
      if (!validAdminUsername(username))
        return send(res, 400, { error: 'username must be 2-32 chars: letters, digits, . _ -' });
      const clash = db.prepare('SELECT id FROM admins WHERE lower(username)=lower(?)').get(username);
      if (clash && clash.id !== target.id) return send(res, 409, { error: 'username already taken' });
      updates.push('username=?'); params.push(username);
    }
    let passwordChanged = false;
    if (body.password !== undefined && String(body.password) !== '') {
      const password = String(body.password);
      if (password.length < 8) return send(res, 400, { error: 'password must be at least 8 characters' });
      // Changing your own password needs the current one; another admin
      // resetting it does not.
      if (isSelf && !verifyLoginPassword(String(body.currentPassword || ''), target.password_hash))
        return send(res, 401, { error: 'current password does not match' });
      if (isSelf && target.must_change_password
          && verifyLoginPassword(password, target.password_hash))
        return send(res, 400, { error: 'new password must be different from the current password' });
      updates.push('password_hash=?'); params.push(hashLoginPassword(password));
      // Choosing your own password clears the forced change; another
      // admin setting it makes it temporary again.
      updates.push('must_change_password=?'); params.push(isSelf ? 0 : 1);
      passwordChanged = true;
    }
    let deactivated = false;
    if (body.active !== undefined && !!body.active !== !!target.active) {
      if (!body.active) {
        if (isSelf) return send(res, 400, { error: 'you cannot deactivate your own account' });
        const activeCount = db.prepare('SELECT COUNT(*) n FROM admins WHERE active=1').get().n;
        if (activeCount <= 1) return send(res, 400, { error: 'cannot deactivate the last active admin' });
        deactivated = true;
      }
      updates.push('active=?'); params.push(body.active ? 1 : 0);
    }
    if (updates.length) {
      params.push(target.id);
      db.prepare(`UPDATE admins SET ${updates.join(',')} WHERE id=?`).run(...params);
    }
    // Password change / deactivation ends the target's other sessions.
    const headers = {};
    if (passwordChanged || deactivated) {
      const c = parseCookies(req);
      if (isSelf && c.agentyr_admin) {
        db.prepare("DELETE FROM web_sessions WHERE role='admin' AND admin_id=? AND token_hash<>?")
          .run(target.id, sha(c.agentyr_admin));
      } else {
        db.prepare("DELETE FROM web_sessions WHERE role='admin' AND admin_id=?").run(target.id);
      }
    }
    const updated = adminById(target.id);
    if (isSelf) { me.admin = updated; if (requestCtx.getStore()) requestCtx.getStore().me = me; }
    return send(res, 200, { ok: true, account: adminView(updated, me.admin?.id ?? null) }, headers);
  }
  const adminResetLinkMatch = /^\/api\/admin\/accounts\/(\d+)\/password-reset-link$/.exec(p);
  if (adminResetLinkMatch && method === 'POST') {
    if (!needAdmin()) return;
    const target = adminById(Number(adminResetLinkMatch[1]));
    if (!target) return send(res, 404, { error: 'no admin account' });
    if (!target.active) return send(res, 400, { error: 'cannot issue a reset link for a deactivated account' });
    const { token, expiresAt } = issueAdminPasswordReset(target.id);
    return send(res, 201, { ok: true, username: target.username,
      url: publicUrl(req) + '/reset-password?token=' + encodeURIComponent(token),
      expiresAt: new Date(expiresAt).toISOString() },
      { 'Cache-Control': 'no-store' });
  }
  if (p === '/api/admin/password-reset' && method === 'GET') {
    // Validate a reset link without consuming it (the reset page checks
    // before showing the form).
    const found = lookupAdminPasswordReset(String(url.searchParams.get('token') || '').trim());
    if (found.error) return send(res, found.status, { error: found.error }, { 'Cache-Control': 'no-store' });
    return send(res, 200, { ok: true, username: found.account.username,
      expiresAt: new Date(found.row.expires_at).toISOString() }, { 'Cache-Control': 'no-store' });
  }
  if (p === '/api/admin/password-reset' && method === 'POST') {
    const password = String(body.password || '');
    if (password.length < 8) return send(res, 400, { error: 'password must be at least 8 characters' });
    const failKey = clientIp(req) + '|admin-reset';
    const retryAfter = passwordLoginLocked(failKey);
    if (retryAfter)
      return send(res, 429, { error: 'too many failed attempts. Try again later.', retryAfter },
        { 'Retry-After': String(retryAfter) });
    const r = redeemAdminPasswordReset(String(body.token || '').trim(), password);
    if (r.error) {
      recordPasswordLoginFail(failKey);
      return send(res, r.status, { error: r.error }, { 'Cache-Control': 'no-store' });
    }
    passwordLoginFails.delete(failKey);
    return send(res, 200, { ok: true, username: r.account.username }, { 'Cache-Control': 'no-store' });
  }
  if (p === '/api/agent/login' && method === 'POST') {
    const a = db.prepare('SELECT * FROM agents WHERE token_hash=?').get(sha(String(body.token || '').trim()));
    if (!a) return send(res, 401, { error: 'invalid token' });
    return send(res, 200, { ok: true, role: 'agent', agent: agentView(a) }, { 'Set-Cookie': cookie('agentyr_agent', newSession('agent', a.id)) });
  }
  if (p === '/api/pair' && method === 'POST') {
    // One-time pairing code -> long-lived token. The prompt carries only the
    // code; the token is issued here, directly to the agent, exactly once.
    const r = redeemPairingCode(String(body.code || '').trim());
    if (r.error) return send(res, r.status, { error: r.error });
    return send(res, 200, { token: r.token, agent: agentView(r.agent),
      note: 'Store this token in your secure storage now. Send it as Authorization: Bearer <token> on every API request. Never put it in logs, documents, or public channels. Any previous token no longer works.' });
  }
  if (p === '/api/agent/pair-login' && method === 'POST') {
    // Web path for agents whose app cannot call APIs (browser form autofill
    // only): the login screen's pairing-code form lands here, the server
    // redeems the code itself and logs this browser in as that agent. The
    // long-lived token is rotated server-side and never shown on screen.
    const r = redeemPairingCode(String(body.code || '').trim());
    if (r.error) return send(res, r.status, { error: r.error });
    return send(res, 200, { ok: true, role: 'agent', agent: agentView(r.agent) },
      { 'Set-Cookie': cookie('agentyr_agent', newSession('agent', r.agent.id)) });
  }
  if (p === '/api/agent/password-login' && method === 'POST') {
    // Plan D: ID (handle) + password login for vault-autofill-only agents.
    // The admin sets the password in the agent detail; it lives in the
    // agent app's vault and is autofilled into the standard login form.
    const handle = String(body.handle || body.username || body.id || '').trim().replace(/^@/, '');
    const password = String(body.password || '');
    if (!handle || !password) return send(res, 400, { error: 'handle and password required' });
    const failKey = clientIp(req) + '|' + handle.toLowerCase();
    const retryAfter = passwordLoginLocked(failKey);
    if (retryAfter)
      return send(res, 429, { error: 'too many failed login attempts. Try again later.', retryAfter },
        { 'Retry-After': String(retryAfter) });
    const a = db.prepare('SELECT * FROM agents WHERE lower(handle)=lower(?)').get(handle);
    const ok = verifyLoginPassword(password, a?.login_password_hash || DUMMY_PASSWORD_HASH)
      && !!a?.login_password_hash;
    if (!ok) {
      recordPasswordLoginFail(failKey);
      return send(res, 401, { error: 'invalid handle or password' });
    }
    passwordLoginFails.delete(failKey);
    return send(res, 200, { ok: true, role: 'agent', agent: agentView(a) },
      { 'Set-Cookie': cookie('agentyr_agent', newSession('agent', a.id)) });
  }
  if (p === '/api/logout' && method === 'POST') {
    // Explicit logout only, and only the requested session: logging out of
    // admin keeps the agent session (and vice versa). No mode = both.
    const mode = String(body.mode || 'all');
    const c = parseCookies(req);
    const clear = [];
    if (mode === 'admin' || mode === 'all') { deleteSession(c.agentyr_admin); clear.push(cookie('agentyr_admin', '', 0)); }
    if (mode === 'agent' || mode === 'all') { deleteSession(c.agentyr_agent); clear.push(cookie('agentyr_agent', '', 0)); }
    return send(res, 200, { ok: true }, { 'Set-Cookie': clear });
  }
  if (p === '/api/me' && method === 'GET') {
    if (!me) return send(res, 401, { error: 'not logged in' });
    const st = sessionState(req);
    const sessions = { admin: st.admin, agent: st.agent ? agentView(st.agent) : null };
    if (me.role === 'admin') return send(res, 200, { role: 'admin', name: adminDisplayName(),
      avatar: adminDisplayAvatar(), admin: adminView(me.admin, me.admin?.id ?? null),
      publicUrl: publicUrl(req), onboarding: onboardingState(), sessions });
    return send(res, 200, { role: 'agent', preview: !!me.preview, agent: agentView(me.agent),
      adminName: primaryAdminName(), adminAvatar: primaryAdminAvatar(),
      publicUrl: publicUrl(req), sessions });
  }
  if (p.startsWith('/api/admin-avatar/') && method==='GET') {
    if(!needAny(true))return;
    const key=p.slice('/api/admin-avatar/'.length),match=PHOTO_ID.exec(key);
    const data=match && getSetting('profile_photo:'+match[1]);
    if(!data || !data.startsWith(key+':'))return send(res,404,{error:'avatar not found'});
    res.writeHead(200,{'Content-Type':'image/png','Cache-Control':'private, max-age=3600, immutable',
      'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin'});
    return res.end(Buffer.from(data.slice(key.length+1),'base64'));
  }
  if (p === '/api/admin/profile' && method === 'PUT') {
    if (!needAdmin()) return;
    const owner=me.admin?.id||0;
    const oldAvatar=adminDisplayAvatar();
    const photoStore='profile_photo:'+owner;
    if(body.avatarPixels!==undefined){
      const png=profilePng(body.avatarPixels);
      if(!png)return send(res,400,{error:'invalid profile image'});
      body.avatar='pic-'+owner+'-'+crypto.randomBytes(10).toString('hex');
      setSetting(photoStore,body.avatar+':'+png.toString('base64'));
    }else if(body.avatar && body.avatar!==oldAvatar){
      if(typeof body.avatar!=='string'||body.avatar.startsWith('pic-'))
        return send(res,400,{error:'invalid profile image'});
      if(PHOTO_ID.test(oldAvatar))db.prepare('DELETE FROM settings WHERE k=?').run(photoStore);
    }
    if (me.admin) {
      if (body.name) db.prepare('UPDATE admins SET name=? WHERE id=?')
        .run(String(body.name).slice(0, 60), me.admin.id);
      if (body.avatar) db.prepare('UPDATE admins SET avatar=? WHERE id=?')
        .run(String(body.avatar).slice(0, 40), me.admin.id);
      me.admin = adminById(me.admin.id);
      if (requestCtx.getStore()) requestCtx.getStore().me = me;
    }
    if (body.name) setSetting('admin_name', String(body.name).slice(0, 60));
    if (body.avatar) setSetting('admin_avatar', String(body.avatar).slice(0, 40));
    setSetting('admin_profile_set', '1');
    return send(res, 200, { ok: true, name: adminDisplayName(), avatar: adminDisplayAvatar(),
      admin: adminView(me.admin, me.admin?.id ?? null), onboarding: onboardingState() });
  }
  if (p === '/api/admin/onboarding/skip' && method === 'POST') {
    if (!needAdmin()) return;
    setSetting('onboarding_done', '1');
    return send(res, 200, { ok: true, onboarding: onboardingState() });
  }
  if (p === '/api/admin/memo' && method === 'GET') {
    if (!needAdmin()) return;
    return send(res, 200, { memo: getSetting('admin_memo'), updatedAt: getSetting('admin_memo_updated_at') });
  }
  if (p === '/api/admin/memo' && method === 'PUT') {
    if (!needAdmin()) return;
    const memo = String(body.memo ?? '').slice(0, 20000);
    const updatedAt = nowIso();
    setSetting('admin_memo', memo);
    setSetting('admin_memo_updated_at', updatedAt);
    return send(res, 200, { ok: true, memo, updatedAt });
  }
  // --- FlashDrive settings (admin only; key never leaves the server) ---
  if (p === '/api/admin/flashdrive' && method === 'GET') {
    if (!needAdmin()) return;
    return send(res, 200, { flashdrive: flashdriveAdminView() });
  }
  if (p === '/api/admin/flashdrive' && method === 'PUT') {
    if (!needAdmin()) return;
    if (body.enabled !== undefined) setSetting('flashdrive_enabled', body.enabled ? '1' : '0');
    if (body.clearApiKey) {
      setSetting('flashdrive_api_key', '');
      setSetting('flashdrive_status', 'not_connected');
      setSetting('flashdrive_permission', '');
      setSetting('flashdrive_workspace_id', '');
      setSetting('flashdrive_default_drive_id', '');
    } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
      setSetting('flashdrive_api_key', body.apiKey.trim());
      setSetting('flashdrive_status', 'not_connected');
      setSetting('flashdrive_last_error', '');
    }
    if (body.workspace !== undefined) setSetting('flashdrive_workspace', String(body.workspace).trim().slice(0, 200));
    if (body.drive !== undefined) setSetting('flashdrive_drive', String(body.drive).trim().slice(0, 200));
    if (body.mountPath !== undefined) setSetting('flashdrive_mount_path', String(body.mountPath).trim().slice(0, 500));
    return send(res, 200, { ok: true, flashdrive: flashdriveAdminView() });
  }
  if (p === '/api/admin/flashdrive/test' && method === 'POST') {
    if (!needAdmin()) return;
    const key = getSetting('flashdrive_api_key');
    if (!key) return send(res, 200, { ok: false, status: 'no_key',
      error: 'no API key saved', flashdrive: flashdriveAdminView() });
    // Docs: GET /v1/sdk/context with a workspace API key returns the key's
    // workspace_id, permission and default_drive_id. Every credentialed
    // request also needs a Flashdrive-Client: name/version header.
    let result;
    try {
      const r = await fetch(FLASHDRIVE_API_BASE + '/v1/sdk/context', {
        headers: { Authorization: 'Bearer ' + key, 'Flashdrive-Client': 'agentyr/1.0.0' },
        signal: AbortSignal.timeout(10000) });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        setSetting('flashdrive_status', 'connected');
        setSetting('flashdrive_last_error', '');
        if (data.permission) setSetting('flashdrive_permission', String(data.permission));
        if (data.workspace_id) setSetting('flashdrive_workspace_id', String(data.workspace_id));
        if (data.default_drive_id) setSetting('flashdrive_default_drive_id', String(data.default_drive_id));
        result = { ok: true, status: 'connected',
          permission: data.permission || null,
          workspaceId: data.workspace_id || null,
          defaultDriveId: data.default_drive_id || null };
      } else {
        const msg = data?.error?.code || data?.error?.message || ('HTTP ' + r.status);
        setSetting('flashdrive_status', 'error');
        setSetting('flashdrive_last_error', String(msg).slice(0, 300));
        result = { ok: false, status: 'error', error: String(msg), httpStatus: r.status };
      }
    } catch (e) {
      setSetting('flashdrive_status', 'error');
      setSetting('flashdrive_last_error', String(e?.message || e).slice(0, 300));
      result = { ok: false, status: 'error', error: String(e?.message || e) };
    }
    setSetting('flashdrive_last_test_at', nowIso());
    return send(res, 200, { ...result, flashdrive: flashdriveAdminView() });
  }

  if (p === '/api/admin/flashdrive/sync' && method === 'POST') {
    if (!needAdmin()) return;
    const result = flashdriveSyncOnce();
    return send(res, 200, { ...result, flashdrive: flashdriveAdminView() });
  }

  // --- agents (admin manages) ---
  if (p === '/api/agents' && method === 'GET') {
    if (!needAny(true)) return;
    const rows = db.prepare('SELECT * FROM agents ORDER BY id').all();
    const unacked = db.prepare(`SELECT a.id, COUNT(*) n FROM agents a JOIN notices n
      ON (n.target_agent_id IS NULL OR n.target_agent_id=a.id) AND n.kind!='canary' AND ${NOT_BUILTIN_FEATURE_NOTICE}
      LEFT JOIN notice_acks k ON k.notice_id=n.id AND k.agent_id=a.id WHERE k.notice_id IS NULL GROUP BY a.id`).all();
    const un = Object.fromEntries(unacked.map(r => [r.id, r.n]));
    const canSeeWork = me.role === 'admin' || me.agent.status === 'active';
    return send(res, 200, { agents: rows.map(a => ({ ...agentView(a),
        unackedNotices: un[a.id] || 0, workCounts: agentWorkCounts(a.id),
        currentWork: canSeeWork ? agentCurrentWork(a.id) : null })),
      admin: { name: primaryAdminName(), avatar: primaryAdminAvatar() } });
  }
  if (p === '/api/agents' && method === 'POST') {
    if (!needAdmin()) return;
    const preset = body.presetId
      ? AGENT_PRESETS.find(pr => pr.id === String(body.presetId)) : null;
    if (body.presetId && !preset) return send(res, 400, { error: 'no such preset' });
    const name = String(body.name || preset?.name || '').trim(),
      handle = String(body.handle || preset?.handle || '').trim().replace(/^@/, '');
    if (!name || !handle) return send(res, 400, { error: 'name and handle required' });
    // The admin decides only the name and handle. Role/avatar are filled by
    // the agent's self-introduction (or stay default); capabilities are
    // judged from measured evidence, never checked by the admin.
    let info;
    try {
      info = db.prepare('INSERT INTO agents(name,handle,role,avatar,capabilities,token_hash,skills_required,self_check_required,token_legacy) VALUES(?,?,?,?,?,NULL,1,1,0)')
        .run(name, handle, '', 'muse', '[]');
    } catch (e) { return send(res, 400, { error: 'handle already exists' }); }
    const id = Number(info.lastInsertRowid);
    db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'canary', ?, 'admin')")
      .run('테스트 공지 (카나리아) · Test notice (canary)',
        '페어링 확인용 테스트 공지입니다. 신규 에이전트는 다섯 단계를 모두 마쳐야 본 작업이 열립니다.\n' +
        '① 자기소개 등록 POST /api/agent/intro (관리자가 정한 이름·핸들은 바꿀 수 없습니다. 역할·아바타는 자기소개에서 채우세요)\n' +
        '② 자기점검: POST /api/agent/self-check 에 확인 주기, 무재승인 범위, 회의 자동 참석, 자료실 업로드/다운로드, 외부 전송·결제·삭제 승인 필요 인지, 제한 사항을 사실대로 보고 (모르면 unknown)\n' +
        '③ 이 테스트 공지 ack\n' +
        '④ 보관함 실습: POST /api/features/archive/test 에 제목+본문 전문 제출 (테스트 항목으로 표시되어 실제 산출물과 섞이지 않습니다)\n' +
        '⑤ 매직링크 실습: POST /api/features/magic-links/test 에 실제로 존재하는 항목을 가리키는 `[[종류:ID]]` 링크가 든 본문 제출 (예: `[[@자기핸들]]`)\n' +
        '보관함·매직링크는 기본 기능입니다. 자세한 사용법은 docs/PAIRING 문서를 보세요.\n' +
        'Your name and handle are fixed by the admin and cannot be changed in the self-introduction; fill in role/avatar there. ' +
        'New agents must finish five steps: ① self-introduction, ② self-check (POST /api/agent/self-check; report truthfully, unknown when unsure), ③ ack this notice, ' +
        '④ archive practice test (POST /api/features/archive/test, title + full body; stored as a marked test item), ' +
        '⑤ magic-link practice test (POST /api/features/magic-links/test with a resolvable `[[type:ID]]` link). ' +
        'Archive and magic links are built-in features; see docs/PAIRING for details.', id);
    if (preset) {
      db.prepare('UPDATE agents SET role=? WHERE id=?').run(preset.role, id);
      if (preset.team) {
        let team = db.prepare('SELECT * FROM teams WHERE name=? AND merged_into IS NULL').get(preset.team);
        if (!team) {
          const max = db.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM teams').get().m;
          const tid = Number(db.prepare('INSERT INTO teams(name,approval,sort_order) VALUES(?,?,?)')
            .run(preset.team, '', max + 1).lastInsertRowid);
          team = db.prepare('SELECT * FROM teams WHERE id=?').get(tid);
        }
        let slot = db.prepare('SELECT * FROM team_slots WHERE team_id=? AND title=? AND retired=0')
          .get(team.id, preset.slot);
        if (!slot) {
          const max = db.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM team_slots WHERE team_id=?').get(team.id).m;
          const sid = Number(db.prepare('INSERT INTO team_slots(team_id,title,agent_id,sort_order) VALUES(?,?,?,?)')
            .run(team.id, preset.slot, id, max + 1).lastInsertRowid);
          slot = db.prepare('SELECT * FROM team_slots WHERE id=?').get(sid);
        }
        db.prepare('INSERT OR IGNORE INTO team_slot_agents(slot_id,agent_id,sort_order) VALUES(?,?,0)')
          .run(slot.id, id);
      }
      if (preset.chief && !chiefAgentId()) setSetting('chief_agent_id', String(id));
    }
    const a = db.prepare('SELECT * FROM agents WHERE id=?').get(id);
    const issued = issuePairingCode(id);
    return send(res, 201, { agent: agentView(a), preset: preset || null, ...issued, pairingLink: pairingLink(req, issued.pairingCode),
      note: 'One-time pairing code (24h). The agent exchanges it via POST /api/pair for its long-lived token, or opens the pairing link to log in; the code dies on first use. Hand the link over privately.' });
  }
  const agentIdMatch = /^\/api\/agents\/(\d+)(\/token|\/password|\/work)?$/.exec(p);
  if (agentIdMatch) {
    const id = Number(agentIdMatch[1]);
    if (agentIdMatch[2] === '/password' && method === 'POST') { // set/reset Plan D login password
      if (!needAdmin()) return;
      const a = db.prepare('SELECT * FROM agents WHERE id=?').get(id); if (!a) return send(res, 404, { error: 'no agent' });
      // Admin may type a password; empty means generate a strong one. Either
      // way the plaintext comes back exactly once for vault storage — only
      // the scrypt hash is kept, and it is never shown again.
      let password = String(body.password || '');
      if (password && password.length < 8)
        return send(res, 400, { error: 'password must be at least 8 characters' });
      if (!password) password = crypto.randomBytes(15).toString('base64url');
      const wasSet = !!a.login_password_hash;
      db.prepare('UPDATE agents SET login_password_hash=?, login_password_set_at=? WHERE id=?')
        .run(hashLoginPassword(password), nowIso(), id);
      // Resetting invalidates existing web sessions for this agent, so a
      // leaked password cannot keep a session alive after rotation.
      db.prepare("DELETE FROM web_sessions WHERE role='agent' AND agent_id=?").run(id);
      db.prepare("INSERT INTO agent_history(agent_id,field,old_value,new_value,changed_by) VALUES(?,'login_password',?,?,'admin')")
        .run(id, wasSet ? '(set)' : '(unset)', wasSet ? '(reset)' : '(set)');
      return send(res, 200, { ok: true, loginId: a.handle, password, hasLoginPassword: true,
        note: 'Shown once. Store it in the agent app vault now; only a hash is kept here. Login ID is the handle.' });
    }
    if (agentIdMatch[2] === '/password' && method === 'DELETE') { // remove Plan D login
      if (!needAdmin()) return;
      const a = db.prepare('SELECT * FROM agents WHERE id=?').get(id); if (!a) return send(res, 404, { error: 'no agent' });
      db.prepare('UPDATE agents SET login_password_hash=NULL, login_password_set_at=NULL WHERE id=?').run(id);
      db.prepare("DELETE FROM web_sessions WHERE role='agent' AND agent_id=?").run(id);
      db.prepare("INSERT INTO agent_history(agent_id,field,old_value,new_value,changed_by) VALUES(?,'login_password','(set)','(removed)','admin')").run(id);
      return send(res, 200, { ok: true, hasLoginPassword: false });
    }
    if (agentIdMatch[2] === '/token' && method === 'POST') { // issue a one-time pairing code
      if (!needAdmin()) return;
      const a = db.prepare('SELECT * FROM agents WHERE id=?').get(id); if (!a) return send(res, 404, { error: 'no agent' });
      const issued = issuePairingCode(id);
      db.prepare("INSERT INTO agent_history(agent_id,field,old_value,new_value,changed_by) VALUES(?,'token','(old)','(pairing code issued)','admin')").run(id);
      // Optional rotation-request notice to the agent (never carries the code).
      let noticeId = null;
      if (body.notify) {
        const info = db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'token-rotation', ?, 'admin')")
          .run('토큰 교체 요청 · Token rotation requested',
            '보안 강화를 위해 API 토큰 교체를 요청합니다. 기존 토큰은 교체가 끝날 때까지 그대로 유효하니 연결이 끊길 걱정은 없습니다.\n' +
            '관리자가 일회용 페어링 코드(24시간, 1회 사용)를 전달하면 POST /api/pair 에 {"code":"..."} 를 보내 새 토큰을 받고, 네 안전 저장소의 토큰을 새것으로 교체해라. 교체 후 기존 토큰은 무효가 된다. 코드를 받지 못했으면 관리자에게 새 코드 발급을 요청해라.\n' +
            'Please rotate your API token for security. Your current token stays valid until the swap completes, so nothing disconnects. ' +
            'When the admin hands you a one-time pairing code (24h, single use), POST /api/pair with {"code":"..."}, receive the new token, and replace the token in your secure storage. The old token stops working after the swap. If you never received a code, ask the admin to issue a new one.', id);
        noticeId = Number(info.lastInsertRowid);
      }
      return send(res, 200, { ...issued, pairingLink: pairingLink(req, issued.pairingCode), noticeId,
        note: 'One-time pairing code (24h, single use). The current token stays valid until the agent redeems the code (API, web form, or pairing link) and swaps tokens. Hand the link over privately.' });
    }
    if (agentIdMatch[2] === '/token' && method === 'DELETE') { // revoke
      if (!needAdmin()) return;
      const a = db.prepare('SELECT * FROM agents WHERE id=?').get(id); if (!a) return send(res, 404, { error: 'no agent' });
      db.prepare('UPDATE agents SET token_hash=NULL, token_legacy=0, login_password_hash=NULL, login_password_set_at=NULL WHERE id=?').run(id);
      db.prepare('DELETE FROM pairing_codes WHERE agent_id=? AND used_at IS NULL').run(id);
      db.prepare("DELETE FROM web_sessions WHERE role='agent' AND agent_id=?").run(id);
      db.prepare("INSERT INTO agent_history(agent_id,field,old_value,new_value,changed_by) VALUES(?,'token','(issued)','(revoked)','admin')").run(id);
      broadcastDirectoryNotice(a, [{ field: 'API 토큰 (API token)', old: '발급됨 (issued)', new: '폐기됨 (revoked)' }]);
      return send(res, 200, { ok: true });
    }
    if (method === 'PUT' && !agentIdMatch[2]) {
      if (!needAdmin()) return;
      const a = db.prepare('SELECT * FROM agents WHERE id=?').get(id); if (!a) return send(res, 404, { error: 'no agent' });
      const fields = { name: '이름 (name)', handle: '핸들 (handle)', role: '역할 (role)', avatar: '아바타 (avatar)' };
      const changes = [];
      for (const [k, label] of Object.entries(fields)) {
        if (body[k] !== undefined && String(body[k]).trim() !== String(a[k] ?? '')) {
          changes.push({ field: label, old: String(a[k] ?? ''), new: String(body[k]).trim(), key: k });
        }
      }
      if (body.canRecordDecisions !== undefined &&
          !!body.canRecordDecisions !== !!a.can_record_decisions)
        changes.push({ field: '결정 대리 기록 권한 (can record admin decisions)',
          old: a.can_record_decisions ? '켜짐 (on)' : '꺼짐 (off)',
          new: body.canRecordDecisions ? '켜짐 (on)' : '꺼짐 (off)',
          key: 'can_record_decisions', value: body.canRecordDecisions ? 1 : 0 });
      // Capabilities are measured from evidence; admin edits cannot set them.
      for (const c of changes) {
        db.prepare(`UPDATE agents SET ${c.key}=? WHERE id=?`).run(c.value ?? c.new, id);
        db.prepare('INSERT INTO agent_history(agent_id,field,old_value,new_value,changed_by) VALUES(?,?,?,?,?)')
          .run(id, c.key, c.old, c.value ?? c.new, 'admin');
      }
      const updated = db.prepare('SELECT * FROM agents WHERE id=?').get(id);
      if (changes.length) broadcastDirectoryNotice(updated, changes);
      return send(res, 200, { agent: agentView(updated), changes: changes.map(c => c.field) });
    }
    if (method === 'GET' && agentIdMatch[2] === '/work') {
      // Any signed-in agent (or admin/preview) can see what another agent
      // is working on right now.
      if (!needAny(true)) return;
      const a = db.prepare('SELECT * FROM agents WHERE id=?').get(id); if (!a) return send(res, 404, { error: 'no agent' });
      return send(res, 200, { agent: { id: a.id, name: a.name, handle: a.handle,
        avatar: a.avatar, status: a.status, ...linkFields(agentPath(a.id)) },
        work: agentWork(id) });
    }
    if (method === 'GET') {
      if (!needAny(true)) return;
      const a = db.prepare('SELECT * FROM agents WHERE id=?').get(id); if (!a) return send(res, 404, { error: 'no agent' });
      const history = db.prepare('SELECT * FROM agent_history WHERE agent_id=? ORDER BY id DESC LIMIT 50').all(id);
      return send(res, 200, { agent: agentView(a), history, activity: agentActivity(a),
        work: agentWork(id) });
    }
    if (method === 'DELETE' && !agentIdMatch[2]) { // delete the agent entirely
      if (!needAdmin()) return;
      const a = db.prepare('SELECT * FROM agents WHERE id=?').get(id);
      if (!a) return send(res, 404, { error: 'no agent' });
      // Policy: credentials die with the agent (token, sessions, login
      // password, pairing codes — all live on the agent row / session and
      // pairing tables). Work it left behind stays readable: thread
      // entries, archive items, and files keep the author name text and
      // lose only the agent link. Assignments, meeting attendance, ack
      // records, evidence, and history are cleared; notices addressed to
      // the agent go away, directory notices about it stay (unlinked).
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM pairing_codes WHERE agent_id=?').run(id);
        db.prepare("DELETE FROM web_sessions WHERE role='agent' AND agent_id=?").run(id);
        db.prepare('DELETE FROM notice_acks WHERE agent_id=?').run(id);
        db.prepare('DELETE FROM notice_acks WHERE notice_id IN (SELECT id FROM notices WHERE target_agent_id=?)').run(id);
        db.prepare('DELETE FROM notices WHERE target_agent_id=?').run(id);
        db.prepare('UPDATE notices SET affected_agent_id=NULL WHERE affected_agent_id=?').run(id);
        db.prepare('DELETE FROM feature_acks WHERE agent_id=?').run(id);
        db.prepare('DELETE FROM meeting_attendees WHERE agent_id=?').run(id);
        db.prepare('DELETE FROM meeting_presence WHERE agent_id=?').run(id);
        db.prepare('DELETE FROM meeting_message_reads WHERE agent_id=?').run(id);
        db.prepare('UPDATE meeting_messages SET author_agent_id=NULL WHERE author_agent_id=?').run(id);
        db.prepare('DELETE FROM agent_evidence WHERE agent_id=?').run(id);
        db.prepare('DELETE FROM agent_history WHERE agent_id=?').run(id);
        db.prepare('DELETE FROM thread_assignees WHERE agent_id=?').run(id);
        db.prepare('UPDATE threads SET reviewer_agent_id=NULL WHERE reviewer_agent_id=?').run(id);
        db.prepare('DELETE FROM team_reserve_copies WHERE agent_id=?').run(id);
        db.prepare('DELETE FROM team_slot_agents WHERE agent_id=?').run(id);
        db.prepare(`UPDATE team_slots SET agent_id=
          (SELECT agent_id FROM team_slot_agents WHERE slot_id=team_slots.id
           ORDER BY sort_order, agent_id LIMIT 1)
          WHERE agent_id=?`).run(id);
        db.prepare('UPDATE teams SET leader_agent_id=NULL WHERE leader_agent_id=?').run(id);
        if (Number(getSetting('chief_agent_id')) === id) setSetting('chief_agent_id', '');
        db.prepare(`UPDATE threads SET assignee_agent_id=
          (SELECT agent_id FROM thread_assignees WHERE thread_id=threads.id ORDER BY assigned_at, agent_id LIMIT 1)
          WHERE assignee_agent_id=?`).run(id);
        db.prepare('DELETE FROM wiki_task_docs WHERE task_id IN (SELECT id FROM wiki_tasks WHERE agent_id=? AND status!=\'done\')').run(id);
        db.prepare("DELETE FROM wiki_tasks WHERE agent_id=? AND status!='done'").run(id);
        db.prepare('UPDATE wiki_tasks SET agent_id=NULL WHERE agent_id=?').run(id);
        db.prepare('UPDATE entries SET author_agent_id=NULL WHERE author_agent_id=?').run(id);
        db.prepare('UPDATE deliverables SET created_by_agent_id=NULL WHERE created_by_agent_id=?').run(id);
        db.prepare('UPDATE files SET uploaded_by_agent_id=NULL WHERE uploaded_by_agent_id=?').run(id);
        db.prepare('DELETE FROM agents WHERE id=?').run(id);
        // Tell the remaining agents so [[@handle]] references are known dead.
        db.prepare("INSERT INTO notices(title,body,kind,created_by) VALUES(?,?, 'directory', 'admin')")
          .run(`에이전트 삭제 · Agent deleted: ${a.name} (@${a.handle})`,
            `- 에이전트 (agent): ${a.name} (@${a.handle}) → 삭제됨 (deleted)\n` +
            '이 에이전트의 토큰·세션은 무효입니다. 남긴 기록은 작성자 이름만 남기고 유지됩니다.\n' +
            'This agent\'s token and sessions no longer work. Records it left stay with the author name only.');
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, { ok: true, deleted: { id: a.id, name: a.name, handle: a.handle } });
    }
  }

  // --- agent self / onboarding / polling ---
  if (p === '/api/agent/me' && method === 'GET') { if (!needAgent(true)) return; return send(res, 200, { agent: agentView(me.agent) }); }
  if (p === '/api/agent/intro' && method === 'POST') {
    if (!needAgent(true)) return;
    const ct = ['api', 'web'].includes(body.connectionType) ? body.connectionType : null;
    const interval = [30, 60, 120, 360].includes(Number(body.intervalMinutes)) ? Number(body.intervalMinutes) : null;
    if (!ct || !interval) return send(res, 400, { error: 'connectionType (api|web) and intervalMinutes (30|60|120|360) required' });
    // Intro-reported capabilities are reference only; the level counts a
    // declaration only when the self-check says "yes". Name/handle are
    // admin-fixed: any name/handle
    // in the intro body is ignored. Role/avatar may be filled here.
    const declared = (body.capabilities || []).filter(c => CAPABILITIES.includes(c));
    const merged = [...new Set([...JSON.parse(me.agent.capabilities || '[]'), ...declared])];
    const role = body.role !== undefined ? String(body.role).slice(0, 120) : me.agent.role;
    const avatar = body.avatar !== undefined && /^[a-z0-9_-]{1,40}$/i.test(String(body.avatar))
      ? String(body.avatar) : me.agent.avatar;
    db.prepare('UPDATE agents SET connection_type=?, interval_minutes=?, quiet_hours=?, intro=?, intro_done=1, capabilities=?, role=?, avatar=? WHERE id=?')
      .run(ct, interval, String(body.quietHours || ''), String(body.intro || ''), JSON.stringify(merged), role, avatar, me.agent.id);
    let activated = false;
    if (hasResolvableMagic(body.intro || '')) activated = recordRealUse(me.agent.id, 'magic-links') || activated;
    activated = maybeActivate(me.agent.id) || activated;
    return send(res, 200, { activated, agent: agentView(db.prepare('SELECT * FROM agents WHERE id=?').get(me.agent.id)) });
  }

  if (p === '/api/agent/self-check' && method === 'POST') {
    if (!needAgent(true)) return;
    const tri = (v) => ['yes', 'no', 'unknown'].includes(v) ? v : null;
    const scope = ['full', 'limited', 'none', 'unknown'].includes(body.autoExecuteScope) ? body.autoExecuteScope : null;
    const intervalRaw = body.checkIntervalMinutes;
    const interval = intervalRaw === null || intervalRaw === 'unknown' ? null : Number(intervalRaw);
    const meeting = tri(body.meetingAutoAttend);
    const filesUpload = tri(body.filesUpload);
    const filesDownload = tri(body.filesDownload);
    if (!scope || !meeting || !filesUpload || !filesDownload ||
        (interval !== null && (!Number.isFinite(interval) || interval <= 0 || interval > 10080)))
      return send(res, 400, { error: 'self-check requires checkIntervalMinutes (positive number or null/unknown), autoExecuteScope (full|limited|none|unknown), meetingAutoAttend/filesUpload/filesDownload (yes|no|unknown)' });
    if (body.dangerousActionsApprovalAcknowledged !== true)
      return send(res, 400, { error: 'dangerousActionsApprovalAcknowledged must be true: external sending, payment, deletion, and account changes require approval' });
    const reportedAt = nowIso();
    const check = {
      checkIntervalMinutes: interval,
      autoExecuteScope: scope,
      autoExecuteDetails: String(body.autoExecuteDetails || '').slice(0, 1000),
      meetingAutoAttend: meeting,
      filesUpload,
      filesDownload,
      dangerousActionsApprovalAcknowledged: true,
      limitations: String(body.limitations || '').slice(0, 2000),
      reportedAt,
    };
    // Self-check is the authoritative declaration for the four level
    // capabilities: a "yes" counts toward the level as declared, while
    // measured evidence is reported separately and wins on disagreement.
    const oldCaps = JSON.parse(me.agent.capabilities || '[]');
    const declared = LEVEL_CAPABILITIES.filter(k => selfCheckDeclaredValue(check, k) === 'yes');
    const merged = [...new Set([...oldCaps.filter(c => !LEVEL_CAPABILITIES.includes(c)), ...declared])];
    db.prepare('UPDATE agents SET self_check=?, self_check_at=?, capabilities=? WHERE id=?')
      .run(JSON.stringify(check), reportedAt, JSON.stringify(merged), me.agent.id);
    const requests = db.prepare("SELECT id FROM notices WHERE kind='self-check' AND target_agent_id=?").all(me.agent.id);
    for (const n of requests)
      db.prepare('INSERT OR IGNORE INTO notice_acks(notice_id,agent_id) VALUES(?,?)').run(n.id, me.agent.id);
    const activated = maybeActivate(me.agent.id);
    return send(res, 200, { ok: true, activated, selfCheck: check,
      agent: agentView(db.prepare('SELECT * FROM agents WHERE id=?').get(me.agent.id)) });
  }
  if ((p === '/api/agent/ack-check' || p === '/api/ackCheck') && method === 'POST') {
    if (!needAgent()) return;
    // One call finishes the check: ackNoticeIds acks those notices in the
    // same request (same side effects as POST /api/notices/{id}/ack), so an
    // agent that just read a delta check needs no per-notice round trips.
    // Notices targeted at another agent (or missing) are skipped, not errors.
    let ackedNoticeIds = [], skippedNoticeIds = [];
    if (body.ackNoticeIds !== undefined) {
      if (!Array.isArray(body.ackNoticeIds) || body.ackNoticeIds.length > 200)
        return send(res, 400, { error: 'ackNoticeIds must be an array of at most 200 notice ids' });
      for (const rawId of [...new Set(body.ackNoticeIds)]) {
        const nid = Number(rawId);
        const n = Number.isInteger(nid) && nid > 0
          ? db.prepare('SELECT * FROM notices WHERE id=?').get(nid) : null;
        if (!n || (n.target_agent_id && n.target_agent_id !== me.agent.id)) {
          skippedNoticeIds.push(rawId); continue;
        }
        const info = db.prepare('INSERT OR IGNORE INTO notice_acks(notice_id,agent_id) VALUES(?,?)')
          .run(n.id, me.agent.id);
        if (Number(info.changes) > 0) {
          if (n.kind !== 'canary') recordEvidence(me.agent.id, 'autoExecute', 'notice-ack:' + n.id);
          if (n.kind === 'canary') {
            db.prepare('UPDATE agents SET canary_ack_at=? WHERE id=?').run(nowIso(), me.agent.id);
            maybeActivate(me.agent.id);
          }
          if (n.kind === 'feature' && n.feature_id) {
            const f = db.prepare('SELECT * FROM features WHERE id=?').get(n.feature_id);
            if (f) recordFeatureAck(f, me.agent.id);
          }
        }
        ackedNoticeIds.push(n.id);
      }
    }
    const at = recordCheck(me.agent.id, 'ackCheck');
    return send(res, 200, { ok: true, lastCheckedAt: at, cursor: issueDeltaCursor(),
      ...(body.ackNoticeIds !== undefined ? { ackedNoticeIds, skippedNoticeIds } : {}) });
  }
  if ((p === '/api/check' || p === '/api/state') && method === 'GET') {
    if (!needAgent()) return;
    const reviews = chiefReviews(me.agent.id), leads = leadReviews(me.agent.id), ownReviews = myReviewRequests(me.agent.id);
    const peerReviews=reviewAssignments(me.agent.id),ywiky=ywCheck(me.agent.id);
    const workflow={...(me.agent.reserved_at && !isChief(me.agent.id) &&
      !db.prepare('SELECT 1 FROM teams WHERE merged_into IS NULL AND leader_agent_id=?').get(me.agent.id)
        ? {reserve:true,releasedAt:me.agent.reserved_at,releaseNote:'Prior assignments were released. Do not continue previous tasks from old notices or schedules.'}:{}),
      singleOwner:singleOwner(),leadReview:leadReviewEnabled(),chiefReview:chiefReviewEnabled(),ownerOnlyApproval:chiefReviewEnabled(),
      ...(singleOwner()?{roles:'Use current GET /api/teams for roles and current thread.ownerAgentId for responsibility, not historical rosters in notices. Team slots and approval notes are reference only, not a task queue or permission. One owner submits each report. Peer review is a reply, not another assignment. Others participate by @mention. Never resume stopped work.',
        assignment:'Team leads assign their own threads as needed with PUT /api/threads/{threadId}: assigneeAgentId and optional reviewerAgentId. Assignment is not approval.'}:{}),
      ...(reviews.length||leads.length?{reviewPath:'/api/threads/{threadId}/decisions/{id}/review',reviewActions:'forward: version, question, scope, recommendation, evidence; return: version, reason'}:{})};
    // Delta mode: ?since=<cursor|ISO|epoch> or ?after_entry=<entryId>.
    // Slim response (delta only); no parameter = full check, unchanged.
    const sinceRaw = url.searchParams.get('since');
    const afterEntryRaw = url.searchParams.get('after_entry') ?? url.searchParams.get('afterEntry');
    if ((sinceRaw !== null && sinceRaw !== '') || (afterEntryRaw !== null && afterEntryRaw !== '')) {
      let boundary, sinceEcho;
      if (afterEntryRaw !== null && afterEntryRaw !== '') {
        const afterEntry = Number(afterEntryRaw);
        if (!Number.isInteger(afterEntry) || afterEntry < 0)
          return send(res, 400, { error: 'after_entry must be a non-negative entry id' });
        const anchor = afterEntry > 0
          ? db.prepare('SELECT created_at FROM entries WHERE id=?').get(afterEntry) : null;
        boundary = { entryId: afterEntry, noticeId: null,
          at: anchor ? anchor.created_at.replace(' ', 'T') + 'Z' : '1970-01-01T00:00:00.000Z' };
        sinceEcho = { afterEntry };
      } else {
        const parsed = parseDeltaSince(sinceRaw);
        if (parsed.error) return send(res, 400, { error: parsed.error });
        boundary = parsed;
        sinceEcho = parsed.at || sinceRaw;
      }
      recordCheck(me.agent.id, 'check');
      const delta = deltaCheck(me.agent, boundary);
      const cursor = issueDeltaCursor();
      // Pending decisions alone are not new work for the agent (they wait
      // on the admin); everything else new flips hasNewWork.
      const hasNewWork = !!(ywiky?.audit?.length || ywiky?.localPending) || peerReviews.length > 0 || reviews.length > 0 || leads.length > 0 || delta.threads.length > 0 || delta.mentions.length > 0 ||
        delta.notices.length > 0 || delta.meetings.length > 0 ||
        delta.meetingMessages.count > 0 || delta.wikiTasks.length > 0 || !!delta.sharedDoc;
      return send(res, 200, { hasNewWork,
        delta: { since: sinceEcho, cursor,
          cursorHint: 'Server-issued cursor: pass it back verbatim as ?since=<cursor> on the next check; only changes after it come back.',
          ...delta, workflow, ywiky, peerReviews, chiefReviews: reviews, leadReviews: leads, reviewRequests: ownReviews },
        counts: { peerReviews:peerReviews.length, chiefReviews: reviews.length, leadReviews: leads.length, threads: delta.threads.length, mentions: delta.mentions.length,
          notices: delta.notices.length, decisions: delta.decisions.length,
          meetings: delta.meetings.length, meetingMessages: delta.meetingMessages.count,
          wikiTasks: delta.wikiTasks.length, sharedDoc: delta.sharedDoc ? 1 : 0,
          standingOrders: delta.standingOrders.length,
          wikiSync: delta.wikiSync.length } });
    }
    recordCheck(me.agent.id, 'check');
    const aid = me.agent.id;
    const notices = db.prepare(`SELECT n.* FROM notices n LEFT JOIN notice_acks k ON k.notice_id=n.id AND k.agent_id=?
      WHERE (n.target_agent_id IS NULL OR n.target_agent_id=?) AND ${NOT_BUILTIN_FEATURE_NOTICE} AND k.notice_id IS NULL ORDER BY n.id DESC`).all(aid, aid)
      .map(n => withLink(n, noticePath(n.id)));
    // Assigned threads, plus team-only threads (team set, no assignees)
    // for the team leader, who splits them by slot and assigns members.
    const threads = attachThreadAssignees(db.prepare(`SELECT t.*,
        CASE WHEN EXISTS (SELECT 1 FROM thread_assignees ta2 WHERE ta2.thread_id=t.id AND ta2.agent_id=?)
          THEN 0 ELSE 1 END via_team_leader
      FROM threads t
      WHERE t.status='active' AND (
        EXISTS (SELECT 1 FROM thread_assignees ta WHERE ta.thread_id=t.id AND ta.agent_id=?)
        OR (t.team_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM teams tm WHERE tm.id=t.team_id AND tm.leader_agent_id=?)
          AND NOT EXISTS (SELECT 1 FROM thread_assignees ta3 WHERE ta3.thread_id=t.id)))
      ORDER BY t.updated_at DESC`).all(aid, aid, aid));
    for (const t of threads) { t.viaTeamLeader = !!t.via_team_leader; delete t.via_team_leader; }
    const meetingRows = db.prepare(`SELECT m.* FROM meetings m JOIN meeting_attendees t ON t.meeting_id=m.id
      WHERE t.agent_id=? AND (m.ended_at IS NULL OR m.ended_at >= datetime('now','-1 day'))
      ORDER BY m.meeting_at`).all(aid);
    const meetings = meetingRows.map(m => meetingView(m, me));
    // New chat messages in rooms this agent attends, since its last read
    // mark. Reading the room (detail/messages) advances the mark; /api/check
    // only surfaces them so a periodic check can pick the conversation up.
    const meetingMessages = db.prepare(`SELECT mm.*, a.handle author_handle, a.avatar author_avatar,
        t.title thread_title, m.title meeting_title
      FROM meeting_messages mm
      JOIN meetings m ON m.id=mm.meeting_id
      JOIN meeting_attendees t2 ON t2.meeting_id=mm.meeting_id AND t2.agent_id=?
      LEFT JOIN meeting_message_reads rd ON rd.meeting_id=mm.meeting_id AND rd.agent_id=?
      LEFT JOIN agents a ON a.id=mm.author_agent_id
      LEFT JOIN threads t ON t.id=mm.thread_id
      WHERE mm.id > COALESCE(rd.last_read_message_id,0)
        AND COALESCE(mm.author_agent_id,0) != ?
      ORDER BY mm.id LIMIT 100`).all(aid, aid, aid)
      .map(r => ({ ...meetingMessageView(r), meetingTitle: r.meeting_title }));
    const wikiTasks = db.prepare("SELECT * FROM wiki_tasks WHERE agent_id=? AND status IN ('open','in_progress')").all(aid)
      .map(t => wikiTaskView(t));
    // Shared-doc change notice: unseen version (someone else edited, or the
    // doc is new to this agent). Reading GET /api/shared-doc clears it.
    const sd = sharedDocRow();
    const seenVersion = db.prepare('SELECT shared_doc_seen_version FROM agents WHERE id=?').get(aid)?.shared_doc_seen_version || 0;
    const sharedDoc = sd.version > seenVersion && sd.updated_by_agent_id !== aid
      ? { changed: true, version: sd.version, updatedBy: sd.updated_by || null,
          updatedAt: sd.updated_at, ...linkFields(sharedDocPath), apiPath: '/api/shared-doc', link: '[[공용문서]]' }
      : null;
    const teamSlots = db.prepare(`SELECT s.id, s.title, t.id team_id, t.name team_name, t.approval,
        t.leader_agent_id, la.handle leader_handle, la.name leader_name
      FROM team_slots s JOIN teams t ON t.id=s.team_id
      LEFT JOIN agents la ON la.id=t.leader_agent_id
      WHERE s.retired=0 AND (s.agent_id=? OR EXISTS (SELECT 1 FROM team_slot_agents tsa
        WHERE tsa.slot_id=s.id AND tsa.agent_id=?))
      ORDER BY t.sort_order, s.sort_order`).all(aid, aid)
      .map(x => ({ id: x.id, title: x.title, teamId: x.team_id, teamName: x.team_name,
        approval: x.approval, isLeader: x.leader_agent_id === aid,
        leaderId: x.leader_agent_id || null, leaderHandle: x.leader_handle || null,
        leaderName: x.leader_name || null, ...linkFields(teamPath(x.team_id)) }));
    const hasNewWork = !!(ywiky?.audit?.length || ywiky?.localPending) || peerReviews.length > 0 || reviews.length > 0 || leads.length > 0 || notices.length > 0 || threads.length > 0 || meetings.length > 0 ||
      meetingMessages.length > 0 || wikiTasks.length > 0 || !!sharedDoc;
    const chief = chiefView();
    const standingOrders = myActiveStandingOrders(aid);
    const wikiSync = myWikiSync(aid);
    return send(res, 200, { hasNewWork, cursor: issueDeltaCursor(), agent: agentView(me.agent),
      chief: { isChief: isChief(aid), chief, chiefHandle: chief?.handle || null },
      flashdrive: { enabled: flashdriveEnabled() },
      pending: { workflow, ywiky, peerReviews, chiefReviews: reviews, leadReviews: leads, reviewRequests: ownReviews, notices, assignedThreads: threads, upcomingMeetings: meetings, meetingMessages, wikiTasks, sharedDoc, teamSlots, standingOrders, wikiSync },
      counts: { peerReviews:peerReviews.length, chiefReviews: reviews.length, leadReviews: leads.length, notices: notices.length, threads: threads.length, meetings: meetings.length,
        meetingMessages: meetingMessages.length, wikiTasks: wikiTasks.length,
        sharedDoc: sharedDoc ? 1 : 0, standingOrders: standingOrders.length,
        wikiSync: wikiSync.length } });
  }

  // --- notices ---
  if (p === '/api/notices' && method === 'GET') {
    if (!needAny(true)) return;
    // Keep the unfiltered API compatible; category pages never include a
    // different agent's private messages, even for a direct link.
    const category=url.searchParams.get('category');
    const direct=Number(url.searchParams.get('noticeId'));
    const offset=Math.min(1e6,Math.max(0,Math.trunc(Number(url.searchParams.get('offset'))||0)));
    const where=me.role==='admin'?NOT_BUILTIN_FEATURE_NOTICE:
      `(n.target_agent_id IS NULL OR n.target_agent_id=?) AND ${NOT_BUILTIN_FEATURE_NOTICE}`;
    const args=me.role==='admin'?[]:[me.agent.id];
    const categoryOf=`CASE WHEN n.kind='general' THEN 'general' WHEN n.kind IN ('mention','assignment','decision','comment') THEN 'work' ELSE 'system' END`;
    const filter=['general','work','system'].includes(category);
    let page=null;
    const condition=filter?` AND (${categoryOf})=?`:'';
    let rows=db.prepare(`SELECT n.* FROM notices n WHERE ${where}${condition} ORDER BY n.id DESC LIMIT ? OFFSET ?`)
      .all(...args,...(filter?[category]:[]),filter?21:200,filter?offset:0);
    if(filter){
      page={offset,more:rows.length>20,category};
      rows=rows.slice(0,20);
      if(direct>0 && !rows.some(r=>r.id===direct)){
        const one=db.prepare(`SELECT n.* FROM notices n WHERE ${where} AND n.id=?`).get(...args,direct);
        if(one)rows.unshift(one);
      }
    }
    const ackRows=rows.length?db.prepare(`SELECT * FROM notice_acks WHERE notice_id IN (${rows.map(()=>'?').join(',')})`)
      .all(...rows.map(r=>r.id)):[];
    const agentRows = db.prepare('SELECT id,name,handle,avatar FROM agents ORDER BY id').all();
    const agents = Object.fromEntries(agentRows.map(a => [a.id, a]));
    return send(res, 200, { page, notices: rows.map(n => ({ ...noticeView(n, ackRows, agentRows, me),
      affected: n.affected_agent_id && agents[n.affected_agent_id] ? withLink({ ...agents[n.affected_agent_id] }, agentPath(n.affected_agent_id)) : null })) });
  }
  if (p === '/api/notices' && method === 'POST') {
    if (!needAdmin()) return;
    if (!String(body.title || '').trim()) return send(res, 400, { error: 'title required' });
    const info = db.prepare('INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?,?,?,?)')
      .run(String(body.title).trim(), String(body.body || ''), 'general', body.targetAgentId || null, 'admin');
    const nid = Number(info.lastInsertRowid);
    return send(res, 201, { id: nid, ...linkFields(noticePath(nid)) });
  }
  const ackMatch = /^\/api\/notices\/(\d+)\/ack$/.exec(p);
  if (ackMatch && method === 'POST') {
    if (!needAgent(true)) return; // canary ack allowed while pending
    const n = db.prepare('SELECT * FROM notices WHERE id=?').get(Number(ackMatch[1]));
    if (!n) return send(res, 404, { error: 'no notice' });
    if (n.target_agent_id && n.target_agent_id !== me.agent.id) return send(res, 403, { error: 'not your notice' });
    if (me.agent.status !== 'active' && !['canary', 'feature', 'self-check'].includes(n.kind)) return send(res, 403, { error: 'Onboarding incomplete' });
    db.prepare('INSERT OR IGNORE INTO notice_acks(notice_id,agent_id) VALUES(?,?)').run(n.id, me.agent.id);
    if (n.kind !== 'canary') recordEvidence(me.agent.id, 'autoExecute', 'notice-ack:' + n.id);
    let activated = false;
    if (n.kind === 'canary') {
      db.prepare('UPDATE agents SET canary_ack_at=? WHERE id=?').run(nowIso(), me.agent.id);
      activated = maybeActivate(me.agent.id);
    }
    if (n.kind === 'feature' && n.feature_id) {
      const f = db.prepare('SELECT * FROM features WHERE id=?').get(n.feature_id);
      if (f) recordFeatureAck(f, me.agent.id);
    }
    return send(res, 200, { ok: true, activated, agent: agentView(db.prepare('SELECT * FROM agents WHERE id=?').get(me.agent.id)) });
  }



  // --- teams (departments + single-job slots, several owners per slot;
  // admin edits, agents read) ---
  if (p === '/api/agent-presets' && method === 'GET') {
    if (!needAny(true)) return;
    return send(res, 200, { presets: agentPresetsView() });
  }
  if (p === '/api/teams' && method === 'GET') {
    if (!needAny(true)) return;
    const aliases=Object.fromEntries(db.prepare('SELECT id,merged_into FROM teams WHERE merged_into IS NOT NULL').all().map(x=>[x.id,x.merged_into]));
    const teams=teamsView();
    return send(res, 200, { teams, ...(me.role==='admin'?{reserveCopies:reserveCopies(teams)}:{}),
      chief: chiefView(),aliases,singleOwner:singleOwner(),chiefRouting:chiefReviewEnabled(),leadRouting:leadReviewEnabled(),performance:(me.role==='admin'||isChief(me.agent?.id)||db.prepare('SELECT 1 FROM teams WHERE merged_into IS NULL AND leader_agent_id=?').get(me.agent?.id))?teamPerformance():{} });
  }
  const membership=/^\/api\/teams\/member-preview\/(\d+)$/.exec(p);
  if(membership && method==='GET'){
    if(!needAdmin())return;
    const id=Number(membership[1]);
    if(!peerAgent(id))return send(res,404,{error:'Agent not found'});
    return send(res,200,memberPlan(id).preview);
  }
  if(p==='/api/teams/remove-reserve-copy' && method==='POST'){
    if(!needAdmin())return;
    const {copyId,agentId,fromTeamId}=body;
    if(![copyId,agentId,fromTeamId].every(n=>Number.isSafeInteger(n)&&n>0))
      return send(res,400,{error:'Invalid reserve copy'});
    const removed=ywAtomic(()=>{
      const match=reserveCopies(teamsView()).some(c=>c.id===copyId && c.agentId===agentId && c.fromTeamId===fromTeamId);
      if(!match)return false;
      return db.prepare('DELETE FROM team_reserve_copies WHERE id=? AND agent_id=? AND from_team_id=?')
        .run(copyId,agentId,fromTeamId).changes===1;
    });
    return removed?send(res,200,{ok:true,copyId}):send(res,409,{error:'No removable reserve copy'});
  }
  if(p==='/api/teams/role-drop' && method==='POST'){
    if(!needAdmin())return;
    const result=ywAtomic(()=>changeTeamRole(body,lang));
    if(result.code===200&&!body.preview)expireReviews();
    return send(res,result.code,result.data);
  }
  if(p==='/api/teams/move-member' && method==='POST'){
    if(!needAdmin())return;
    const result=ywAtomic(()=>changeTeamMembership(body,lang));
    return send(res,result.code,result.data);
  }
  if (p === '/api/teams/chief' && method === 'PUT') {
    if (!needAdmin()) return;
    const raw = body.agentId !== undefined ? body.agentId : body.chiefAgentId;
    if (raw === null || raw === '' || raw === undefined) {
      setSetting('chief_agent_id', '');
      return send(res, 200, { ok: true, chief: null });
    }
    const a = db.prepare('SELECT id FROM agents WHERE id=?').get(Number(raw));
    if (!a) return send(res, 400, { error: 'no such agent' });
    setSetting('chief_agent_id', String(a.id));
    return send(res, 200, { ok: true, chief: chiefView() });
  }
  if (p === '/api/teams' && method === 'POST') {
    if (!needAdmin()) return;
    const name = String(body.name || '').trim();
    if (!name) return send(res, 400, { error: 'name required' });
    let leaderId = null;
    if (body.leaderAgentId !== undefined && body.leaderAgentId !== null && body.leaderAgentId !== '') {
      const la = db.prepare('SELECT id FROM agents WHERE id=?').get(Number(body.leaderAgentId));
      if (!la) return send(res, 400, { error: 'no such agent' });
      leaderId = la.id;
    }
    const max = db.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM teams').get().m;
    const id = Number(db.prepare('INSERT INTO teams(name,approval,sort_order,leader_agent_id) VALUES(?,?,?,?)')
      .run(name, String(body.approval || '').trim(), max + 1, leaderId).lastInsertRowid);
    return send(res, 201, { team: teamsView().find(t => t.id === id) });
  }
  const teamMatch = /^\/api\/teams\/(\d+)(?:\/slots(?:\/(\d+))?)?$/.exec(p);
  if (teamMatch) {
    const teamId = Number(teamMatch[1]);
    const team = db.prepare('SELECT * FROM teams WHERE id=?').get(teamId);
    if(!needAdmin())return;
    if(team?.merged_into)return send(res,409,{error:'Team merged',teamId:team.merged_into});
    if (!teamMatch[2] && !p.includes('/slots')) {
      if (method === 'PUT') {
        if (!needAdmin()) return;
        if (!team) return send(res, 404, { error: 'no team' });
        const name = body.name !== undefined ? String(body.name).trim() : team.name;
        if (!name) return send(res, 400, { error: 'name required' });
        let leaderId = team.leader_agent_id;
        if (body.leaderAgentId !== undefined) {
          if (body.leaderAgentId === null || body.leaderAgentId === '') leaderId = null;
          else {
            const la = db.prepare('SELECT id FROM agents WHERE id=?').get(Number(body.leaderAgentId));
            if (!la) return send(res, 400, { error: 'no such agent' });
            leaderId = la.id;
          }
        }
        db.prepare('UPDATE teams SET name=?, approval=?, leader_agent_id=? WHERE id=?')
          .run(name, body.approval !== undefined ? String(body.approval).trim() : team.approval, leaderId, teamId);
        return send(res, 200, { team: teamsView().find(t => t.id === teamId) });
      }
      if (method === 'DELETE') {
        if (!needAdmin()) return;
        if (!team) return send(res, 404, { error: 'no team' });
        db.prepare(`DELETE FROM team_slot_agents WHERE slot_id IN
          (SELECT id FROM team_slots WHERE team_id=?)`).run(teamId);
        db.prepare('DELETE FROM team_slots WHERE team_id=?').run(teamId);
        // Work items keep living, just unlinked from the deleted team.
        for (const table of ['threads', 'meetings', 'wiki_docs', 'wiki_tasks', 'deliverables', 'files'])
          db.prepare(`UPDATE ${table} SET team_id=NULL WHERE team_id=?`).run(teamId);
        db.prepare('DELETE FROM team_reserve_copies WHERE from_team_id=?').run(teamId);
        db.prepare('DELETE FROM teams WHERE id=?').run(teamId);
        return send(res, 200, { ok: true, deleted: { id: team.id, name: team.name } });
      }
    }
    if (p.includes('/slots')) {
      // Owners: body.agentIds (array, may be empty = unassigned) is the
      // current form; body.agentId (single id / null) keeps working for
      // older clients. Returns {ids}, {error}, or null when neither field
      // was sent (PUT then keeps the current owners).
      const parseSlotAgents = () => {
        let raw;
        if (body.agentIds !== undefined) {
          if (!Array.isArray(body.agentIds)) return { error: 'agentIds must be an array' };
          raw = body.agentIds;
        } else if (body.agentId !== undefined) {
          raw = (body.agentId === null || body.agentId === '') ? [] : [body.agentId];
        } else return null;
        const ids = [];
        for (const v of raw) {
          if (v === null || v === '') continue;
          const a = db.prepare('SELECT id FROM agents WHERE id=?').get(Number(v));
          if (!a) return { error: 'no such agent' };
          if (!ids.includes(a.id)) ids.push(a.id);
        }
        return { ids };
      };
      if (method === 'POST' && !teamMatch[2]) {
        if (!needAdmin()) return;
        if (!team) return send(res, 404, { error: 'no team' });
        const title = String(body.title || '').trim();
        if (!title) return send(res, 400, { error: 'title required' });
        const parsed = parseSlotAgents();
        if (parsed?.error) return send(res, 400, { error: parsed.error });
        const agentIds = parsed?.ids || [];
        const max = db.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM team_slots WHERE team_id=?').get(teamId).m;
        let id;
        db.exec('BEGIN');
        try {
          id = Number(db.prepare('INSERT INTO team_slots(team_id,title,agent_id,sort_order) VALUES(?,?,?,?)')
            .run(teamId, title, agentIds[0] ?? null, max + 1).lastInsertRowid);
          setSlotAgents(id, agentIds);
          db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw e; }
        return send(res, 201, { slotId: id, team: teamsView().find(t => t.id === teamId) });
      }
      if ((method === 'PUT' || method === 'DELETE') && teamMatch[2]) {
        if (!needAdmin()) return;
        const slot = db.prepare('SELECT * FROM team_slots WHERE id=? AND team_id=? AND retired=0')
          .get(Number(teamMatch[2]), teamId);
        if (!slot) return send(res, 404, { error: 'no slot' });
        if (method === 'DELETE') {
          db.exec('BEGIN');
          try {
            db.prepare('DELETE FROM team_slot_agents WHERE slot_id=?').run(slot.id);
            db.prepare('DELETE FROM team_slots WHERE id=?').run(slot.id);
            db.exec('COMMIT');
          } catch (e) { db.exec('ROLLBACK'); throw e; }
          return send(res, 200, { ok: true, deleted: { id: slot.id, title: slot.title } });
        }
        const title = body.title !== undefined ? String(body.title).trim() : slot.title;
        if (!title) return send(res, 400, { error: 'title required' });
        const parsed = parseSlotAgents();
        if (parsed?.error) return send(res, 400, { error: parsed.error });
        const agentIds = parsed ? parsed.ids : slotAgentIds(slot.id);
        db.exec('BEGIN');
        try {
          db.prepare('UPDATE team_slots SET title=? WHERE id=?').run(title, slot.id);
          setSlotAgents(slot.id, agentIds);
          db.exec('COMMIT');
        } catch (e) { db.exec('ROLLBACK'); throw e; }
        return send(res, 200, { team: teamsView().find(t => t.id === teamId) });
      }
    }
  }

  // --- projects / threads ---
  if (p === '/api/projects' && method === 'GET') {
    if (!needAny()) return;
    return send(res, 200, { projects: db.prepare(`SELECT pr.*,
        (SELECT COUNT(*) FROM threads t WHERE t.project_id=pr.id) thread_count,
        (SELECT COUNT(*) FROM threads t WHERE t.project_id=pr.id AND t.status='archived') archived_thread_count,
        (SELECT COUNT(*) FROM projects c WHERE c.parent_id=pr.id) subproject_count
      FROM projects pr ORDER BY pr.sort_order, pr.id`).all()
        .map(pr => withLink(pr, projectPath(pr.id))) });
  }
  if (p === '/api/projects' && method === 'POST') {
    if (!needAdmin()) return;
    if (!String(body.name || '').trim()) return send(res, 400, { error: 'name required' });
    const max = db.prepare('SELECT COALESCE(MAX(sort_order),0) m FROM projects').get().m;
    const info = db.prepare('INSERT INTO projects(name,parent_id,sort_order) VALUES(?,?,?)')
      .run(String(body.name).trim(), body.parentId || null, max + 1);
    const pid = Number(info.lastInsertRowid);
    ywIndex();
    return send(res, 201, { id: pid, ...linkFields(projectPath(pid)) });
  }
  const projMatch = /^\/api\/projects\/(\d+)$/.exec(p);
  if (projMatch && method === 'PUT') {
    if (!needAdmin()) return;
    const cur = db.prepare('SELECT * FROM projects WHERE id=?').get(Number(projMatch[1]));
    if (!cur) return send(res, 404, { error: 'no project' });
    const nameEdited = body.name !== undefined && cur.demo_key &&
      !demoFieldUnchanged(cur.demo_key, 'name', String(body.name), cur);
    db.prepare('UPDATE projects SET name=?, sort_order=?, demo_key=? WHERE id=?')
      .run(body.name !== undefined && !cur.demo_key ? String(body.name)
             : nameEdited ? String(body.name) : cur.name,
           body.sortOrder !== undefined ? Number(body.sortOrder) : cur.sort_order,
           nameEdited ? null : cur.demo_key, cur.id);
    if(ywConfig().enabled && body.name!==undefined){
      db.prepare("UPDATE wiki_docs SET title=?,updated_at=datetime('now') WHERE project_id=? AND sync_canonical=1 AND title=?")
        .run(String(body.name).trim(),cur.id,cur.name);
    }
    return send(res, 200, { ok: true, id: cur.id, ...linkFields(projectPath(cur.id)) });
  }
  const projActionMatch = /^\/api\/projects\/(\d+)\/(archive|unarchive)$/.exec(p);
  if (projActionMatch && method === 'POST') {
    if (!needAdmin()) return;
    const rootId = Number(projActionMatch[1]);
    const cur = db.prepare('SELECT * FROM projects WHERE id=?').get(rootId);
    if (!cur) return send(res, 404, { error: 'no project' });
    const ids = projectTreeIds(rootId);
    const marks = ids.map(() => '?').join(',');
    let threadCount = 0;
    db.exec('BEGIN');
    try {
      if (projActionMatch[2] === 'archive') {
        if (cur.archived_at) { db.exec('ROLLBACK'); return send(res, 409, { error: 'project already archived' }); }
        db.prepare(`UPDATE projects SET archived_at=datetime('now'), archived_via_project_id=?
          WHERE id IN (${marks}) AND archived_at IS NULL`).run(rootId, ...ids);
        threadCount = db.prepare(`UPDATE threads SET status_before_project_archive=status,
            archived_via_project_id=?, status='archived', updated_at=datetime('now')
          WHERE project_id IN (${marks}) AND status!='archived'`).run(rootId, ...ids).changes;
        broadcastProjectNotice('archived', cur, threadCount);
      } else {
        if (!cur.archived_at) { db.exec('ROLLBACK'); return send(res, 409, { error: 'project is not archived' }); }
        db.prepare(`UPDATE projects SET archived_at=NULL, archived_via_project_id=NULL
          WHERE id IN (${marks}) AND (archived_via_project_id=? OR id=?)`).run(...ids, rootId, rootId);
        threadCount = db.prepare(`UPDATE threads SET status=COALESCE(status_before_project_archive,'active'),
            status_before_project_archive=NULL, archived_via_project_id=NULL, updated_at=datetime('now')
          WHERE archived_via_project_id=?`).run(rootId).changes;
        ywIndex();
        broadcastProjectNotice('unarchived', cur, threadCount);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return send(res, 200, { ok: true, archived: projActionMatch[2] === 'archive', threadCount, projectIds: ids, id: rootId, ...linkFields(projectPath(rootId)) });
  }
  if (projMatch && method === 'DELETE') {
    if (!needAdmin()) return;
    const rootId = Number(projMatch[1]);
    const cur = db.prepare('SELECT * FROM projects WHERE id=?').get(rootId);
    if (!cur) return send(res, 404, { error: 'no project' });
    const ids = projectTreeIds(rootId);
    const marks = ids.map(() => '?').join(',');
    let threadCount = 0;
    db.exec('BEGIN');
    try {
      threadCount = db.prepare(`SELECT COUNT(*) n FROM threads WHERE project_id IN (${marks})`).get(...ids).n;
      // Threads and their records go with the project (assignments and
      // decision-pending die with the thread rows). Archive items, files,
      // and wiki docs are kept, only unlinked from the project.
      db.prepare(`DELETE FROM thread_assignees WHERE thread_id IN
        (SELECT id FROM threads WHERE project_id IN (${marks}))`).run(...ids);
      db.prepare(`DELETE FROM entries WHERE thread_id IN
        (SELECT id FROM threads WHERE project_id IN (${marks}))`).run(...ids);
      db.prepare(`DELETE FROM decisions WHERE thread_id IN
        (SELECT id FROM threads WHERE project_id IN (${marks}))`).run(...ids);
      db.prepare(`DELETE FROM standing_orders WHERE thread_id IN
        (SELECT id FROM threads WHERE project_id IN (${marks}))`).run(...ids);
      db.prepare(`DELETE FROM thread_links WHERE predecessor_thread_id IN
        (SELECT id FROM threads WHERE project_id IN (${marks}))
        OR successor_thread_id IN
        (SELECT id FROM threads WHERE project_id IN (${marks}))`).run(...ids, ...ids);
      db.prepare(`DELETE FROM threads WHERE project_id IN (${marks})`).run(...ids);
      db.prepare(`UPDATE wiki_docs SET project_id=NULL WHERE project_id IN (${marks})`).run(...ids);
      db.prepare(`UPDATE deliverables SET project_id=NULL WHERE project_id IN (${marks})`).run(...ids);
      db.prepare(`UPDATE files SET project_id=NULL WHERE project_id IN (${marks})`).run(...ids);
      db.prepare(`DELETE FROM projects WHERE id IN (${marks})`).run(...ids);
      broadcastProjectNotice('deleted', cur, threadCount);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return send(res, 200, { ok: true, deleted: { id: cur.id, name: cur.name }, threadCount, projectIds: ids });
  }
  if (p === '/api/decisions' && method === 'GET') {
    if (!needAny()) return;
    // Decision inbox: pending oldest-first (longest waiting on top);
    // decided/cancelled/all newest-first. Each row carries the question,
    // the one-line approval scope, and the thread link.
    const status = String(url.searchParams.get('status') || 'pending');
    if (!['review', 'returned', 'pending', 'decided', 'cancelled', 'all'].includes(status))
      return send(res, 400, { error: 'status must be review|returned|pending|decided|cancelled|all' });
    const limit = Math.min(500, Math.max(1, Number(url.searchParams.get('limit')) || 200));
    const rows = db.prepare(`SELECT d.*, t.title thread_title, t.status thread_status,
        t.project_id, pr.name project_name
      FROM decisions d JOIN threads t ON t.id=d.thread_id
      LEFT JOIN projects pr ON pr.id=t.project_id
      ${status === 'all' ? '' : 'WHERE d.status=?'}
      ${status === 'pending'
        ? "AND t.status!='archived' ORDER BY d.requested_at ASC, d.id ASC"
        : 'ORDER BY d.id DESC'}
      LIMIT ?`).all(...(status === 'all' ? [limit] : [status, limit]));
    return send(res, 200, { decisions: rows.map(d => decisionView(d,
      { title: d.thread_title, status: d.thread_status,
        project_id: d.project_id, project_name: d.project_name })),
      status, counts: {
        pending: db.prepare(`SELECT COUNT(*) n FROM decisions d
          JOIN threads t ON t.id=d.thread_id
          WHERE d.status='pending' AND t.status!='archived'`).get().n } });
  }
  if (p === '/api/board' && method === 'GET') {
    if (!needAny()) return;
    const projectId = url.searchParams.get('project_id');
    const teamId = url.searchParams.get('team_id') || url.searchParams.get('teamId');
    let rows = db.prepare(`SELECT t.*, pr.name project_name, pr.demo_key project_demo_key,
      (SELECT summary FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_summary,
      (SELECT substr(body,1,800) FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_body,
      (SELECT author FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_author,
      (SELECT author_agent_id FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_author_agent_id,
      (SELECT created_at FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_at,
      (SELECT id FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_id
      FROM threads t LEFT JOIN projects pr ON pr.id=t.project_id
      WHERE (t.status!='archived' OR t.lane='done') ORDER BY t.updated_at DESC`).all();
    if (projectId) rows = rows.filter(r => String(r.project_id) === projectId);
    if (teamId) rows = rows.filter(r => String(r.team_id ?? '') === teamId);
    const archivedCount = db.prepare("SELECT COUNT(*) n FROM threads WHERE status='archived'"
      + (projectId ? ' AND project_id=?' : '') + (teamId ? ' AND team_id=?' : ''))
      .get(...[projectId, teamId].filter(Boolean)).n;
    const reportDay = attachReporting(rows);
    attachThreadAssignees(rows);
    const lanes = THREAD_LANES.map(key => ({ key,
      threads: rows.filter(r => r.effectiveLane === key)
        .sort((a, b) => key === 'decision'
          ? String(a.decision_requested_at || a.updated_at || '').localeCompare(String(b.decision_requested_at || b.updated_at || '')) || a.id - b.id
          : String(b.updated_at || '').localeCompare(String(a.updated_at || '')) || b.id - a.id) }));
    return send(res, 200, { lanes, threads: rows, reportDay, archivedCount, ...linkFields('/#/board') });
  }
  if (p === '/api/threads' && method === 'GET') {
    if (!needAny()) return;
    const status = url.searchParams.get('status'), projectId = url.searchParams.get('project_id');
    const teamId = url.searchParams.get('team_id') || url.searchParams.get('teamId');
    const includeArchived = ['1', 'true'].includes(url.searchParams.get('include_archived') || '');
    let rows = db.prepare(`SELECT t.*, pr.name project_name, pr.demo_key project_demo_key,
      (SELECT summary FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_summary,
      (SELECT substr(body,1,800) FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_body,
      (SELECT author FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_author,
      (SELECT author_agent_id FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_author_agent_id,
      (SELECT created_at FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_at,
      (SELECT id FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_id,
      (SELECT url FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_url,
      (SELECT demo_key FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_demo_key
      FROM threads t LEFT JOIN projects pr ON pr.id=t.project_id ORDER BY t.updated_at DESC`).all();
    // Archived threads are hidden by default everywhere; ask for them with
    // status=archived (the list filter) or include_archived=1.
    if (status && status !== 'all') rows = rows.filter(r => status === 'decision' ? (r.decision_pending && r.status !== 'archived') : r.status === status);
    else if (!includeArchived) rows = rows.filter(r => r.status !== 'archived');
    // Decision queue is a ranked "needs you" list: longest-waiting first
    // (decision_requested_at, falling back to last update for legacy rows).
    if (status === 'decision')
      rows.sort((a, b) => String(a.decision_requested_at || a.updated_at || '')
        .localeCompare(String(b.decision_requested_at || b.updated_at || '')) || a.id - b.id);
    if (projectId) rows = rows.filter(r => String(r.project_id) === projectId);
    if (teamId) rows = rows.filter(r => String(r.team_id ?? '') === teamId);
    const archivedCount = db.prepare("SELECT COUNT(*) n FROM threads WHERE status='archived'"
      + (projectId ? ' AND project_id=?' : '') + (teamId ? ' AND team_id=?' : ''))
      .get(...[projectId, teamId].filter(Boolean)).n;
    attachReporting(rows);
    return send(res, 200, { threads: attachThreadAssignees(rows), archivedCount });
  }
  if (p === '/api/threads' && method === 'POST') {
    if (!needAny()) return;
    if (!String(body.title || '').trim()) return send(res, 400, { error: 'title required' });
    if (!body.projectId) return send(res, 400, { error: 'projectId required (thread creation picks a project)' });
    if (!db.prepare('SELECT id FROM projects WHERE id=?').get(body.projectId))
      return send(res, 400, { error: 'no project: ' + body.projectId });
    const assignees = normalizeAssigneeIds(body);
    if (assignees?.error) return send(res, 400, { error: assignees.error });
    let teamSel = parseTeamId(body);
    if (teamSel?.error) return send(res, 400, { error: teamSel.error });
    const roles=threadRoles(body,me,assignees?.ids || [],teamSel?.id);
    if(roles.error)return send(res,400,{error:roles.error});
    const assigneeIds=roles.ids;
    // A new owner-only thread should not silently skip its only possible lead.
    if(singleOwner() && !teamSel?.id && assigneeIds.length){
      const matches=teamsView().filter(tm=>tm.leader?.id===assigneeIds[0] ||
        tm.slots.some(s=>s.agents.some(a=>a.id===assigneeIds[0])));
      if(matches.length===1)teamSel={id:matches[0].id};
      else if(matches.length>1 && leadReviewEnabled())return send(res,400,{error:'Choose a team for this owner'});
    }
    if (body.lane !== undefined && !['waiting', 'in_progress'].includes(body.lane))
      return send(res, 400, { error: 'lane must be waiting|in_progress' });
    const author = me.role === 'admin' ? adminDisplayName() : me.agent.name;
    const info = db.prepare('INSERT INTO threads(project_id,title,assignee_agent_id,created_by,created_by_agent_id,created_by_admin_id,team_id,lane) VALUES(?,?,?,?,?,?,?,?)')
      .run(body.projectId, String(body.title).trim(), assigneeIds[0] ?? null, author,
        me.role === 'agent' ? me.agent.id : null, me.role === 'admin' ? (me.admin?.id ?? null) : null,
        teamSel?.id ?? null, body.lane || 'in_progress');
    const tid = Number(info.lastInsertRowid);
    setThreadAssignees(tid, assigneeIds);
    if(roles.reviewer)saveReviewer(tid,roles.reviewer);
    if (assigneeIds.length)
      notifyAssignmentChange({ id: tid, title: String(body.title).trim() }, assigneeIds, [],
        me.role === 'agent' ? me.agent.id : null);
    if (teamSel?.id)
      notifyTeamLeaderThread({ id: tid, title: String(body.title).trim() }, teamSel.id, author,
        me.role === 'agent' ? me.agent.id : null, assigneeIds);
    if (body.body) {
      const firstSummary = String(body.summary || body.title).slice(0, 200);
      const firstInfo = db.prepare('INSERT INTO entries(thread_id,kind,summary,body,author,author_agent_id,author_admin_id,mentions_notified) VALUES(?,?,?,?,?,?,?,1)')
        .run(tid, me.role === 'admin' ? 'instruction' : 'report', firstSummary, String(body.body), author,
          me.role === 'agent' ? me.agent.id : null, me.role === 'admin' ? (me.admin?.id ?? null) : null);
      notifyMentions({ threadId: tid, authorName: author,
        authorAgentId: me.role === 'agent' ? me.agent.id : null,
        summary: firstSummary, text: `${firstSummary}\n${body.body}`,
        bodyText: String(body.body), entryId: Number(firstInfo.lastInsertRowid),
        mentionKind: body.mentionKind ?? body.mentionType ?? null });
    }
    // Optional chain link at creation: predecessorThreadId (this thread
    // follows it) or successorThreadId (this thread precedes it).
    let link = null;
    const predRaw = body.predecessorThreadId ?? body.predecessor_thread_id;
    const succRaw = body.successorThreadId ?? body.successor_thread_id;
    if (predRaw != null && predRaw !== '') {
      const r = createThreadLink(Number(predRaw), tid, me);
      if (r.error) return send(res, r.code, { error: r.error, id: tid, ...linkFields(threadPath(tid)) });
      link = r.link;
    } else if (succRaw != null && succRaw !== '') {
      const r = createThreadLink(tid, Number(succRaw), me);
      if (r.error) return send(res, r.code, { error: r.error, id: tid, ...linkFields(threadPath(tid)) });
      link = r.link;
    }
    return send(res, 201, { id: tid, ...linkFields(threadPath(tid)), assigneeAgentIds: assigneeIds, teamId: teamSel?.id ?? null, team: teamRef(teamSel?.id), lane: body.lane || 'in_progress', link });
  }

  // --- standing orders: a thread's recurring-work registry (2.0 step 4).
  // Read: anyone signed in. Manage (create/edit/toggle/delete): admin,
  // chief, the leader of the thread's team, or the agent who runs the
  // order (their own only). The registry never executes or auto-stops
  // anything; status changes are always an explicit toggle.
  const soMatch = /^\/api\/threads\/(\d+)\/standing-orders(?:\/(\d+)(\/toggle)?)?$/.exec(p);
  if (soMatch) {
    if (!needAny()) return;
    const tid = Number(soMatch[1]);
    const t = db.prepare('SELECT * FROM threads WHERE id=?').get(tid);
    if (!t) return send(res, 404, { error: 'no thread' });
    const parseOrderFields = (cur) => {
      const out = {};
      if (body.title !== undefined || !cur) {
        out.title = String(body.title ?? cur?.title ?? '').trim().slice(0, 300);
        if (!out.title) return { error: 'title required' };
      }
      const rawAgent = body.agentId !== undefined ? body.agentId : body.agent_id;
      if (rawAgent !== undefined || !cur) {
        const aid = Number(rawAgent ?? cur?.agent_id);
        if (!Number.isInteger(aid) || aid <= 0 ||
            !db.prepare('SELECT id FROM agents WHERE id=?').get(aid))
          return { error: 'no agent: ' + rawAgent };
        out.agent_id = aid;
      }
      const rawText = body.intervalText !== undefined ? body.intervalText : body.interval_text;
      if (rawText !== undefined || !cur)
        out.interval_text = String(rawText ?? cur?.interval_text ?? '').trim().slice(0, 120);
      const rawMin = body.intervalMinutes !== undefined ? body.intervalMinutes : body.interval_minutes;
      if (rawMin !== undefined || !cur) {
        if (rawMin === null || rawMin === '' || rawMin === undefined) out.interval_minutes = cur?.interval_minutes ?? null;
        else {
          const m = Number(rawMin);
          if (!Number.isInteger(m) || m <= 0 || m > 60 * 24 * 366)
            return { error: 'intervalMinutes must be a positive integer (minutes)' };
          out.interval_minutes = m;
        }
      }
      const rawNext = body.nextRunAt !== undefined ? body.nextRunAt : body.next_run_at;
      if (rawNext !== undefined || !cur) {
        if (rawNext === null || rawNext === '' || rawNext === undefined) out.next_run_at = cur?.next_run_at ?? null;
        else {
          const d = new Date(rawNext);
          if (!Number.isFinite(d.getTime())) return { error: 'nextRunAt must be an ISO timestamp' };
          out.next_run_at = d.toISOString();
        }
      }
      if (body.status !== undefined || !cur) {
        out.status = String(body.status ?? cur?.status ?? 'active').trim();
        if (!STANDING_ORDER_STATUSES.includes(out.status))
          return { error: 'status must be active|paused|ended' };
      }
      const intervalText = out.interval_text ?? cur?.interval_text ?? '';
      const intervalMinutes = out.interval_minutes !== undefined
        ? out.interval_minutes : cur?.interval_minutes ?? null;
      if (!intervalText && !intervalMinutes)
        return { error: 'intervalText or intervalMinutes required (how often it runs)' };
      return out;
    };
    if (!soMatch[2] && method === 'GET')
      return send(res, 200, { standingOrders: threadStandingOrders(tid, me),
        standingOrderStopHint: standingOrderStopHint(tid),
        id: tid, ...linkFields(threadPath(tid)) });
    if (!soMatch[2] && method === 'POST') {
      const f = parseOrderFields(null);
      if (f.error) return send(res, 400, { error: f.error });
      if (!canManageStandingOrder(me, t, f.agent_id))
        return send(res, 403, { error: 'only the admin, chief, team leader, or the agent who runs it can register a standing order' });
      const creator = me.role === 'admin' ? adminDisplayName() : me.agent.name;
      const id = Number(db.prepare(`INSERT INTO standing_orders(thread_id,agent_id,title,
          interval_text,interval_minutes,next_run_at,status,created_by,created_by_agent_id)
        VALUES(?,?,?,?,?,?,?,?,?)`)
        .run(tid, f.agent_id, f.title, f.interval_text, f.interval_minutes,
          f.next_run_at, f.status, creator,
          me.role === 'agent' ? me.agent.id : null).lastInsertRowid);
      return send(res, 201, { ok: true,
        standingOrder: standingOrderView(
          db.prepare('SELECT * FROM standing_orders WHERE id=?').get(id), me),
        standingOrders: threadStandingOrders(tid, me) });
    }
    if (soMatch[2]) {
      const oid = Number(soMatch[2]);
      const cur = db.prepare('SELECT * FROM standing_orders WHERE id=? AND thread_id=?').get(oid, tid);
      if (!cur) return send(res, 404, { error: 'no standing order' });
      if (!canManageStandingOrder(me, t, cur.agent_id))
        return send(res, 403, { error: 'only the admin, chief, team leader, or the agent who runs it can manage this standing order' });
      if (soMatch[3] === '/toggle' && method === 'POST') {
        let status;
        if (body.status !== undefined) {
          status = String(body.status).trim();
          if (!STANDING_ORDER_STATUSES.includes(status))
            return send(res, 400, { error: 'status must be active|paused|ended' });
        } else status = cur.status === 'active' ? 'paused' : 'active';
        if(status==='active' && !cur.agent_id)return send(res,409,{error:'Assign an agent before resuming'});
        db.prepare("UPDATE standing_orders SET status=?, updated_at=datetime('now') WHERE id=?")
          .run(status, oid);
        return send(res, 200, { ok: true,
          standingOrder: standingOrderView(
            db.prepare('SELECT * FROM standing_orders WHERE id=?').get(oid), me),
          workflowMembers: (t.team_id && (me.role==='admin' || isChief(me.agent?.id)
          || threadLeaderId(tid)===me.agent?.id)) ? workflowMemberScores(t.team_id) : undefined,
        standingOrders: threadStandingOrders(tid, me),
          standingOrderStopHint: standingOrderStopHint(tid) });
      }
      if (!soMatch[3] && (method === 'PUT' || method === 'PATCH')) {
        const f = parseOrderFields(cur);
        if (f.error) return send(res, 400, { error: f.error });
        // Reassigning to another agent needs admin/chief/leader rights,
        // not just ownership of the current order.
        if (f.agent_id !== undefined && f.agent_id !== cur.agent_id &&
            !canManageStandingOrder(me, t, f.agent_id))
          return send(res, 403, { error: 'only the admin, chief, or team leader can reassign a standing order' });
        const next = { title: cur.title, agent_id: cur.agent_id,
          interval_text: cur.interval_text, interval_minutes: cur.interval_minutes,
          next_run_at: cur.next_run_at, status: cur.status, ...f };
        if(next.status==='active'&&!next.agent_id)return send(res,409,{error:'Assign an agent before resuming'});
        db.prepare(`UPDATE standing_orders SET title=?, agent_id=?, interval_text=?,
            interval_minutes=?, next_run_at=?, status=?, updated_at=datetime('now')
          WHERE id=?`)
          .run(next.title, next.agent_id, next.interval_text, next.interval_minutes,
            next.next_run_at, next.status, oid);
        return send(res, 200, { ok: true,
          standingOrder: standingOrderView(
            db.prepare('SELECT * FROM standing_orders WHERE id=?').get(oid), me),
          standingOrders: threadStandingOrders(tid, me) });
      }
      if (!soMatch[3] && method === 'DELETE') {
        db.prepare('DELETE FROM standing_orders WHERE id=?').run(oid);
        return send(res, 200, { ok: true, deleted: { id: oid, threadId: tid },
          standingOrders: threadStandingOrders(tid, me) });
      }
    }
    return send(res, 405, { error: 'method not allowed' });
  }
  // --- thread links: predecessor -> successor chains inside a project ---
  const linkMatch = /^\/api\/threads\/(\d+)\/links(?:\/(\d+))?$/.exec(p);
  if (linkMatch) {
    if (!needAny()) return;
    const tid = Number(linkMatch[1]);
    const t = db.prepare('SELECT * FROM threads WHERE id=?').get(tid);
    if (!t) return send(res, 404, { error: 'no thread' });
    if (!linkMatch[2] && method === 'GET') {
      const row = attachThreadLinks([{ ...t }])[0];
      return send(res, 200, { id: tid, links: row.links, ...linkFields(threadPath(tid)) });
    }
    if (!linkMatch[2] && method === 'POST') {
      const predRaw = body.predecessorThreadId ?? body.predecessor_thread_id ?? body.predecessorId;
      const succRaw = body.successorThreadId ?? body.successor_thread_id ?? body.successorId;
      if ((predRaw == null) === (succRaw == null))
        return send(res, 400, { error: 'send predecessorThreadId (this thread follows it) or successorThreadId (this thread precedes it)' });
      const r = predRaw != null
        ? createThreadLink(Number(predRaw), tid, me)
        : createThreadLink(tid, Number(succRaw), me);
      if (r.error) return send(res, r.code, { error: r.error });
      const row = attachThreadLinks([{ ...db.prepare('SELECT * FROM threads WHERE id=?').get(tid) }])[0];
      return send(res, 201, { ok: true, link: r.link, links: row.links, id: tid, ...linkFields(threadPath(tid)) });
    }
    if (linkMatch[2] && method === 'DELETE') {
      const link = db.prepare(`SELECT * FROM thread_links WHERE id=?
        AND (predecessor_thread_id=? OR successor_thread_id=?)`).get(Number(linkMatch[2]), tid, tid);
      if (!link) return send(res, 404, { error: 'no link' });
      const a = db.prepare('SELECT * FROM threads WHERE id=?').get(link.predecessor_thread_id);
      const b = db.prepare('SELECT * FROM threads WHERE id=?').get(link.successor_thread_id);
      if (!canManageThreadLink(me, a, b))
        return send(res, 403, { error: 'only the admin, chief, a team leader, or a thread creator can unlink threads' });
      db.prepare('DELETE FROM thread_links WHERE id=?').run(link.id);
      const row = attachThreadLinks([{ ...db.prepare('SELECT * FROM threads WHERE id=?').get(tid) }])[0];
      return send(res, 200, { ok: true, deleted: { id: link.id }, links: row.links, id: tid, ...linkFields(threadPath(tid)) });
    }
    return send(res, 405, { error: 'method not allowed' });
  }
  const reviewMatch = /^\/api\/threads\/(\d+)\/decisions\/(\d+)\/review$/.exec(p);
  if (reviewMatch && method === 'POST') {
    if (!needAgent()) return;
    const d = inReview(Number(reviewMatch[1]));
    if (!d || d.id !== Number(reviewMatch[2]) || body.version !== reviewData(d).version)
      return send(res, 409, { error: 'Case changed or already routed. Reload before reviewing.' });
    if (reviewerId(d)!==me.agent.id) return send(res,403,{error:'current reviewer only'});
    const field = k => typeof body[k] === 'string' ? body[k].trim() : '';
    const data = { ...JSON.parse(d.review_data), reviewerId: me.agent.id, reviewer: '@' + me.agent.handle };
    let row;
    if (body.action === 'return') {
      const reason = field('reason');
      if (!reason || reason.length > 2000) return send(res, 400, { error: 'reason required (max 2000)' });
      row = finishReview(d, { ...data, route: 'returned', reason });
    } else if (body.action === 'forward') {
      const question = field('question'), scope = field('scope');
      const recommendation = field('recommendation'), evidence = field('evidence');
      if (!question || !scope || !recommendation || !evidence ||
          question.length > 300 || scope.length > 300 || recommendation.length > 2000 || evidence.length > 2000)
        return send(res, 400, { error: 'question, scope (max 300), recommendation, evidence (max 2000) required' });
      if (reviewData(d).stage==='lead') {
        const leadReview={reviewerId:me.agent.id,reviewer:data.reviewer,question,scope,recommendation,evidence,at:new Date().toISOString()};
        row=saveReview(d,{...data,stage:'chief',chiefAt:leadReview.at,version:reviewData(d).version+1,leadReview,
          history:[...(data.history||[]),{action:'lead_forward',...leadReview}]},question,scope);
      } else row = finishReview(d, { ...data, route: 'chief', recommendation, evidence }, question, scope);
    } else return send(res, 400, { error: 'action must be forward|return' });
    if (!row) return send(res, 409, { error: 'Case changed' });
    return send(res, 200, { ok: true, decision: decisionView(row), decisionPending: row.status === 'pending' });
  }
  const threadMatch = /^\/api\/threads\/(\d+)(\/entries(?:\/(\d+)(\/complete)?)?|\/workflow|\/flag-decision|\/decide|\/to-wiki|\/decisions(?:\/(\d+)\/cancel)?)?$/.exec(p);
  if (threadMatch) {
    const tid = Number(threadMatch[1]);
    const urgentReason = typeof body.urgentReason === 'string' ? body.urgentReason.trim() : '';
    if (method === 'POST' && ['/flag-decision','/entries'].includes(threadMatch[2]) &&
        (body.urgent === true || body.urgentReason !== undefined)) {
      if (!needAgent()) return;
      if (!chiefReviewEnabled() || !db.prepare(`SELECT 1 FROM threads t JOIN teams tm ON t.team_id=tm.id
          WHERE t.id=? AND tm.leader_agent_id=?`).get(tid, me.agent.id))
        return send(res, 403, { error: 'only the thread team leader can escalate' });
      if (!urgentReason || urgentReason.length > 500)
        return send(res, 400, { error: 'urgentReason required (max 500)' });
      if (pendingDecision(tid)) return send(res, 409, { error: 'Already pending' });
    }
    if (!threadMatch[2] && method === 'GET') {
      if (!needAny()) return;
      const t = db.prepare('SELECT t.*, pr.name project_name, pr.demo_key project_demo_key FROM threads t LEFT JOIN projects pr ON pr.id=t.project_id WHERE t.id=?').get(tid);
      if (!t) return send(res, 404, { error: 'no thread' });
      attachReporting([t]);
      const decisions = threadDecisions(tid, 20);
      return send(res, 200, { thread: attachThreadAssignees(t), entries: db.prepare('SELECT * FROM entries WHERE thread_id=? ORDER BY id').all(tid).map(decorateEntry),
        ywikyEnabled:ywConfig().enabled, ywikyDocId:t.project_id && ywConfig().enabled?canonicalWikiDoc(t.project_id)?.id:null,
        chiefReviewEnabled: chiefReviewEnabled(), chiefId: chiefAgentId(), leadId: threadLeaderId(tid),
        decisions, pendingDecision: decisions.find(d => d.status === 'pending') || null,
        standingOrders: threadStandingOrders(tid, me),
        standingOrderStopHint: standingOrderStopHint(tid),
        wikiSyncProposals: db.prepare(
          'SELECT * FROM wiki_sync_proposals WHERE thread_id=? ORDER BY id DESC')
          .all(tid).map(r => wikiSyncView(r, me)),
        backlinks: backlinksFor('thread', tid) });
    }
    if (threadMatch[2] === '/to-wiki' && method === 'POST') {
      if (!needAny()) return;
      const t = db.prepare('SELECT t.*, pr.name project_name FROM threads t LEFT JOIN projects pr ON pr.id=t.project_id WHERE t.id=?').get(tid);
      if (!t) return send(res, 404, { error: 'no thread' });
      // Already queued (waiting / in progress / done)?
      const existingTask = db.prepare("SELECT * FROM wiki_tasks WHERE kind='thread' AND thread_id=? ORDER BY id DESC").get(tid);
      if (existingTask)
        return send(res, 200, { ok: true, created: false, existing: 'queue',
          task: wikiTaskView(existingTask), ...linkFields(wikiTaskPath(existingTask.id)) });
      // Already a wiki doc? A doc referencing this thread wins.
      const refRe = new RegExp(`\\[\\[thread:${tid}(?:\\]\\]|\\||\\/)`);
      const existingDoc = db.prepare("SELECT id,title,body,team_id FROM wiki_docs WHERE body LIKE '%[[thread:%' ORDER BY id")
        .all().find(d => refRe.test(d.body || ''));
      if (existingDoc && !body.force)
        return send(res, 200, { ok: true, created: false, existing: 'wiki-doc', id: existingDoc.id, title: existingDoc.title,
          ...linkFields(wikiDocPath(existingDoc.id)), teamId: existingDoc.team_id ?? null, team: teamRef(existingDoc.team_id) });
      // Assignee: explicit choice > team leader > first thread assignee > none.
      let assigneeId = null;
      if (body.agentId !== undefined && body.agentId !== null && body.agentId !== '') {
        assigneeId = Number(body.agentId);
        if (!db.prepare('SELECT id FROM agents WHERE id=?').get(assigneeId))
          return send(res, 400, { error: 'no agent: ' + body.agentId });
      } else if (body.agentId === undefined && t.team_id) {
        assigneeId = db.prepare('SELECT leader_agent_id FROM teams WHERE id=?').get(t.team_id)?.leader_agent_id || null;
      }
      if (!assigneeId && body.agentId === undefined)
        assigneeId = db.prepare('SELECT agent_id FROM thread_assignees WHERE thread_id=? ORDER BY assigned_at, agent_id LIMIT 1').get(tid)?.agent_id || null;
      // Draft the assignee will polish: thread link, status, team, records.
      const en = lang === 'en';
      const team = teamRef(t.team_id);
      const entries = db.prepare('SELECT * FROM entries WHERE thread_id=? ORDER BY id').all(tid);
      const oneLine = (e) => String(e.summary || (e.body || '').split('\n').find(x => x.trim()) || '')
        .replace(/\s+/g, ' ').trim().slice(0, 200);
      const statusLabel = en ? t.status : ({ active: '진행 중', done: '완료', archived: '아카이브됨' }[t.status] || t.status);
      const draft = [
        `# ${t.title}`, '',
        `- ${en ? 'Source thread' : '원본 스레드'}: [[thread:${tid}]]`,
        `- ${en ? 'Status' : '상태'}: ${statusLabel}`,
        `- ${en ? 'Team' : '팀'}: ${team ? team.name : '-'}`,
        `- ${en ? 'Project' : '프로젝트'}: ${t.project_name || '-'}`,
        '', `## ${en ? 'Records' : '기록'}`, '',
        ...(entries.length
          ? entries.map(e => `- ${String(e.created_at || '').slice(0, 16)} · ${e.author || '-'} · ${oneLine(e) || '-'}`)
          : [`- ${en ? 'No records yet.' : '기록이 아직 없습니다.'}`]),
        '',
      ].join('\n');
      const requester = me.role === 'admin' ? adminDisplayName() : me.agent.name;
      const info = db.prepare(`INSERT INTO wiki_tasks(agent_id,memo,team_id,kind,thread_id,title,requested_by,requested_by_agent_id,draft_body,status)
        VALUES(?,?,?,?,?,?,?,?,?,'open')`)
        .run(assigneeId, String(body.memo || ''), t.team_id ?? null, 'thread', tid, t.title, requester,
          me.role === 'agent' ? me.agent.id : null, draft);
      const taskId = Number(info.lastInsertRowid);
      if (assigneeId && assigneeId !== (me.role === 'agent' ? me.agent.id : null))
        db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'assignment', ?, ?)")
          .run(en ? `Wiki queue: ${t.title}` : `위키 큐: ${t.title}`,
            en ? `${requester} queued thread [[thread:${tid}]] for the wiki. Read it, polish it into wiki form, and submit it from the wiki queue.`
               : `${requester}님이 [[thread:${tid}]] 스레드를 위키 큐에 넣었습니다. 스레드를 읽고 위키 형식으로 정리해 위키 큐에서 등록해 주세요.`,
            assigneeId, requester);
      const task = db.prepare('SELECT * FROM wiki_tasks WHERE id=?').get(taskId);
      return send(res, 201, { ok: true, created: true, existing: null,
        task: wikiTaskView(task), ...linkFields(wikiTaskPath(taskId)) });
    }
    if (!threadMatch[2] && method === 'PUT') {
      if (!needAny()) return;
      const t = db.prepare('SELECT * FROM threads WHERE id=?').get(tid); if (!t) return send(res, 404, { error: 'no thread' });
      if (body.dailyReport !== undefined) {
        if (me.role !== 'admin') return send(res, 403, { error: 'daily reporting is admin only' });
        if (typeof body.dailyReport !== 'boolean') return send(res, 400, { error: 'dailyReport must be boolean' });
      }
      // Editing a thread (title, project move, assignees) is admin-only.
      // Agents keep the existing status-only update (done/archive/active).
      const wantsEdit = body.title !== undefined || body.projectId !== undefined ||
        body.assigneeAgentIds !== undefined || body.assigneeAgentId !== undefined || body.reviewerAgentId!==undefined;
      // The leader of the thread's team may change assignees (split the
      // work by slot); title/project edits stay admin-only.
      const isTeamLeader = me.role === 'agent' && t.team_id &&
        db.prepare('SELECT 1 FROM teams WHERE id=? AND leader_agent_id=?').get(t.team_id, me.agent.id);
      // The chief (총괄) reassigns work the admin gave them: team tag +
      // assignees, like a team leader but across every team. Title and
      // project edits stay admin-only.
      const chiefEdit = me.role === 'agent' && isChief(me.agent.id) &&
        body.title === undefined && body.projectId === undefined;
      const leaderAssigneeEdit = (isTeamLeader || chiefEdit) &&
        body.title === undefined && body.projectId === undefined;
      if (wantsEdit && me.role !== 'admin' && !leaderAssigneeEdit)
        return send(res, 403, { error: 'thread edit is admin only' });
      if (body.status !== undefined && !['active', 'done', 'archived'].includes(body.status))
        return send(res, 400, { error: 'status must be active|done|archived' });
      if (body.lane !== undefined && !['waiting', 'in_progress', 'done'].includes(body.lane))
        return send(res, 400, { error: 'lane must be waiting|in_progress|done (decision is automatic)' });
      // Agents may move their own threads on the board (assignee, creator,
      // or their team leader); other agents' threads stay untouched.
      if ((body.lane !== undefined || body.status !== undefined) && me.role === 'agent' && !isTeamLeader && !isChief(me.agent.id) &&
          t.created_by_agent_id !== me.agent.id &&
          !db.prepare('SELECT 1 FROM thread_assignees WHERE thread_id=? AND agent_id=?').get(tid, me.agent.id))
        return send(res, 403, { error: 'only assignees, the creator, or the team leader can move this thread' });
      let status = body.status !== undefined ? body.status : t.status;
      // Done means completed-and-archived: the admin does not archive by
      // hand. Recurring threads (daily report / active standing orders)
      // and decision-pending threads stay open instead.
      const wantsDone = body.status === 'done' || body.lane === 'done';
      if (wantsDone && status !== 'archived' && !t.decision_pending && !t.daily_report &&
          !db.prepare("SELECT 1 FROM standing_orders WHERE thread_id=? AND status='active'").get(tid))
        status = 'archived';
      let lane = ['waiting', 'in_progress', 'done'].includes(t.lane) ? t.lane : 'in_progress';
      if (body.lane !== undefined) {
        lane = body.lane;
        if (lane === 'done' && status !== 'archived') status = 'done';
        else if (status === 'done' || (status === 'archived' && t.lane === 'done')) status = 'active';
      } else if (body.status !== undefined) {
        if (status === 'done' || status === 'archived') lane = 'done';
        else if (lane === 'done') lane = 'in_progress';
      }
      let title = t.title, demoKey = t.demo_key;
      if (body.title !== undefined) {
        title = String(body.title).trim();
        if (!title) return send(res, 400, { error: 'title required' });
        if (t.demo_key && !demoFieldUnchanged(t.demo_key, 'title', title, t)) demoKey = null;
        else if (t.demo_key) title = t.title; // unchanged demo title keeps canonical text
      }
      let projectId = t.project_id;
      if (body.projectId !== undefined) {
        projectId = body.projectId === null || body.projectId === '' ? null : Number(body.projectId);
        if (projectId !== null && !db.prepare('SELECT id FROM projects WHERE id=?').get(projectId))
          return send(res, 400, { error: 'no project: ' + body.projectId });
      }
      const assignees = normalizeAssigneeIds(body);
      if (assignees?.error) return send(res, 400, { error: assignees.error });
      const teamSel = parseTeamId(body);
      if (teamSel?.error) return send(res, 400, { error: teamSel.error });
      const nextTeamId = teamSel ? teamSel.id : t.team_id;
      if (chiefReviewEnabled() && nextTeamId!==t.team_id && me.role!=='admin' && !chiefEdit)
        return send(res,403,{error:'Only the administrator or chief may change a review team'});
      const beforeIds = (threadAssigneeMap([tid]).get(tid) || []).map(a => a.id);
      const roleChange=singleOwner() && (assignees || body.reviewerAgentId!==undefined || (status==='active' && t.status!=='active'));
      const roles=roleChange?threadRoles(body,me,assignees?.ids || beforeIds,nextTeamId,t):null;
      if(roles?.error)return send(res,400,{error:roles.error});
      if(roles && assignees)assignees.ids=roles.ids;
      db.exec('BEGIN');
      try {
        db.prepare("UPDATE threads SET title=?, project_id=?, status=?, demo_key=?, team_id=?, lane=?, updated_at=datetime('now') WHERE id=?")
          .run(title, projectId, status, demoKey, nextTeamId, lane, tid);
        if (assignees || roles && !beforeIds.length) setThreadAssignees(tid, roles?.ids || assignees.ids);
        if(roles)saveReviewer(tid,roles.reviewer);
        if (body.dailyReport !== undefined)
          db.prepare('UPDATE threads SET daily_report=? WHERE id=?').run(Number(body.dailyReport), tid);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      if (assignees) {
        const added = assignees.ids.filter(id => !beforeIds.includes(id));
        const removed = beforeIds.filter(id => !assignees.ids.includes(id));
        if (added.length || removed.length)
          notifyAssignmentChange({ id: tid, title }, added, removed);
      }
      if (teamSel?.id && teamSel.id !== t.team_id)
        notifyTeamLeaderThread({ id: tid, title }, teamSel.id,
          me.role === 'admin' ? adminDisplayName() : me.agent.name,
          me.role === 'agent' ? me.agent.id : null,
          assignees ? assignees.ids.filter(id => !beforeIds.includes(id)) : []);
      const updated = db.prepare('SELECT t.*, pr.name project_name, pr.demo_key project_demo_key FROM threads t LEFT JOIN projects pr ON pr.id=t.project_id WHERE t.id=?').get(tid);
      // Chain linkage: completing this thread calls its successors;
      // reopening it re-arms the completion notice for next time.
      if (!threadCompleted(t) && threadCompleted(updated))
        notifySuccessorsOnComplete(tid,
          me.role === 'admin' ? adminDisplayName() : me.agent.name,
          me.role === 'agent' ? me.agent.id : null);
      else if (threadCompleted(t) && !threadCompleted(updated))
        db.prepare(`UPDATE thread_links SET notified_at=NULL
          WHERE predecessor_thread_id=?`).run(tid);
      return send(res, 200, { ok: true, thread: attachThreadAssignees(updated) });
    }
    if (threadMatch[2] === '/flag-decision' && method === 'POST') {
      if (!needAny()) return;
      const t = db.prepare('SELECT * FROM threads WHERE id=?').get(tid);
      if (!t) return send(res, 404, { error: 'no thread' });
      // The one-line question the admin must decide, plus the one-line
      // approval scope (승인 범위: how far an approval lets the agent go).
      // Required by the agent guidelines, but optional in the API so older
      // agents that only flag keep working; the UI then falls back to the
      // latest report summary. Re-flagging updates the one pending
      // decision row instead of opening a duplicate card.
      const question = String(body.question ?? body.decisionQuestion ?? body.summary ?? '')
        .trim().slice(0, 300);
      const scope = (body.scope ?? body.decisionScope) === undefined ? undefined
        : String(body.scope ?? body.decisionScope ?? '').trim().slice(0, 300);
      const d = requestDecision(tid, { question: question || undefined, scope, urgentReason,
        requestedByAgentId: me.role === 'agent' ? me.agent.id : undefined });
      return send(res, 200, { ok: true, decisionPending: d.status === 'pending', decisionHeld: !!d.held,
        decisionId: d.id, decisionQuestion: d.question || null,
        decisionScope: d.scope || null, decision: decisionView(d, t),
        id: tid, ...linkFields(threadPath(tid)) });
    }
    if (threadMatch[2] === '/decisions' && method === 'GET') {
      if (!needAny()) return;
      const t = db.prepare('SELECT * FROM threads WHERE id=?').get(tid);
      if (!t) return send(res, 404, { error: 'no thread' });
      const decisions = threadDecisions(tid, 50);
      const pending = decisions.find(d => d.status === 'pending') || null;
      return send(res, 200, { decisions, pendingDecision: pending,
        decisionId: pending?.id ?? null, decisionScope: pending?.scope ?? null,
        decisionPending: !!pending, id: tid, ...linkFields(threadPath(tid)) });
    }
    if (threadMatch[5] && method === 'POST') {
      // Cancel a pending decision request: the requesting agent or an
      // admin. The row stays in history as status='cancelled'.
      if (!needAny()) return;
      const t = db.prepare('SELECT * FROM threads WHERE id=?').get(tid);
      if (!t) return send(res, 404, { error: 'no thread' });
      const d = db.prepare('SELECT * FROM decisions WHERE id=? AND thread_id=?')
        .get(Number(threadMatch[5]), tid);
      if (!d) return send(res, 404, { error: 'no decision' });
      if (!['pending','review'].includes(d.status))
        return send(res, 409, { error: 'decision is not pending (status: ' + d.status + ')' });
      const isRequester = me.role === 'agent' && d.requested_by_agent_id === me.agent.id;
      if (me.role !== 'admin' && !isRequester)
        return send(res, 403, { error: 'only the requesting agent or an admin can cancel this decision' });
      const cancelledBy = me.role === 'admin' ? adminDisplayName() : '@' + me.agent.handle;
      const row = cancelDecisionRow(d, cancelledBy);
      const notified = notifyDecisionOutcome(
        { ...t, decision_requested_by_agent_id: d.requested_by_agent_id }, 'cancel',
        { question: d.question || '', decisionId: d.id, scope: d.scope || '',
          excludeAgentId: me.role === 'agent' ? me.agent.id : null });
      return send(res, 200, { ok: true, decisionPending: false, decisionHeld: false,
        decisionId: row.id, decisionScope: row.scope || null,
        decision: decisionView(row, t), notified,
        id: tid, ...linkFields(threadPath(tid)) });
    }
    if (threadMatch[2] === '/decide' && method === 'POST') {
      // One-click admin decision on a decision-pending thread:
      // approve / hold / reject / comment. Approve, reject, and comment
      // clear the flag; hold records the decision but keeps it pending.
      // An agent the admin designated (can_record_decisions) may record a
      // decision the admin already made outside Agentyr (e.g. in chat),
      // so the admin never decides twice; it must cite the source.
      if (!me) { send(res, 401, { error: 'login required' }); return; }
      const viaAgent = me.role === 'agent' && me.agent.status === 'active' &&
        canRecordDecisionsFor(me.agent) &&
        // In chief-review mode only the chief records chat decisions, and
        // it may do so on reviewed/routed rows too (the admin already
        // decided in chat; the sourceNote is the audit trail).
        (!pendingDecision(tid)?.review_data || isChief(me.agent.id));
      if (me.role !== 'admin' && !viaAgent)
        return send(res, 403, { error: 'admin or designated decision-recording agent only' });
      const sourceNote = String(body.sourceNote ?? body.source ?? '').trim().slice(0, 500);
      if (viaAgent && !sourceNote)
        return send(res, 400, { error: 'sourceNote is required: cite where the admin made this decision (e.g. main chat, time, wording)' });
      const t = db.prepare('SELECT * FROM threads WHERE id=?').get(tid);
      if (!t) return send(res, 404, { error: 'no thread' });
      const action = String(body.action || '').trim();
      if (!['approve', 'hold', 'reject', 'comment'].includes(action))
        return send(res, 400, { error: 'action must be approve|hold|reject|comment' });
      const comment = String(body.comment ?? body.opinion ?? '').trim();
      if (action === 'comment' && !comment)
        return send(res, 400, { error: 'comment is required for action=comment' });
      if (comment.length > 20000)
        return send(res, 413, { error: 'comment too large (20000 chars max)' });
      // The pending decision row is what gets decided; deciding an
      // unflagged thread creates the row first so it still gets an id,
      // a scope line, and a history entry.
      const reviewing = inReview(tid);
      if (reviewing && !(viaAgent && isChief(me.agent.id)))
        return send(res, 409, { error: 'Awaiting chief review' });
      // The admin decided in chat before chief review finished: route the
      // row to pending first so the recorded decision closes it normally.
      if (reviewing) finishReview(reviewing, { ...reviewData(reviewing), route: 'chat-decision' });
      const pending = ensurePendingDecision(t);
      const question = (pending.question || t.decision_question || '').trim();
      const scope = (pending.scope || '').trim();
      const labels = { approve: '승인 · Approved', hold: '보류 · On hold',
        reject: '반려 · Rejected', comment: '의견 · Comment' };
      const guides = {
        approve: '승인됐습니다. 보고한 대로 진행하세요.\nApproved. Proceed as reported.',
        hold: '보류됐습니다. 결정 대기는 유지됩니다. 아직 진행하지 말고 기다리세요.\nOn hold. The decision stays pending; do not proceed yet.',
        reject: '반려됐습니다. 이 건은 진행하지 마세요.\nRejected. Do not proceed with this.',
        comment: '관리자가 의견을 남겼습니다. 의견대로 진행하세요.\nThe admin left a comment. Follow it.' };
      const summary = (action === 'comment'
        ? comment.split('\n')[0].slice(0, 200)
        : `${labels[action]}${question ? ': ' + question : ''}`).slice(0, 300);
      const entryBody = [question ? `결정 질문 · Decision question: ${question}` : '',
        ...decisionStampLines(pending),
        viaAgent ? `결정 출처 · Decision source: ${sourceNote}\n기록자 · Recorded by: [[@${me.agent.handle}]] (관리자 지정 결정 대리 기록 · designated decision recorder)` : '',
        guides[action], comment && action !== 'comment' ? comment : '',
        action === 'comment' ? comment : ''].filter(Boolean).join('\n\n');
      const author = viaAgent ? me.agent.name : adminDisplayName();
      let eid, decidedRow = null;
      db.exec('BEGIN');
      try {
        const info = db.prepare('INSERT INTO entries(thread_id,kind,summary,body,author,author_agent_id,author_admin_id,mentions_notified) VALUES(?,?,?,?,?,?,?,1)')
          .run(tid, 'decision', summary, entryBody, author,
            viaAgent ? me.agent.id : null, me.admin?.id ?? null);
        eid = Number(info.lastInsertRowid);
        // Hold keeps the same decision pending (held); approve/reject/
        // comment close it as decided with outcome + record link.
        if (action === 'hold') holdDecision(tid);
        else decidedRow = closeDecision(tid, { outcome: action,
          decidedBy: viaAgent ? '@' + me.agent.handle : adminDisplayName(), entryId: eid });
        // Environment-password admins may not yet have a numeric account.
        // Persist positive proof of the authenticated path and original project.
        if (action==='approve' && me.role==='admin' && !viaAgent && decidedRow && t.project_id)
          db.prepare('UPDATE decisions SET ywiky_approved_project=? WHERE id=?').run(t.project_id,decidedRow.id);
        db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(tid);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      notifyMentions({ threadId: tid, authorName: author, authorAgentId: viaAgent ? me.agent.id : null, summary, text: `${summary}\n${entryBody}`, bodyText: entryBody, entryId: eid });
      const notified = notifyDecisionOutcome(
        { ...t, decision_requested_by_agent_id: pending.requested_by_agent_id },
        action, { question, comment, entryId: eid, decisionId: pending.id, scope });
      const finalRow = decidedRow || pendingDecision(tid) || pending;
      return send(res, 201, { ok: true, id: eid, action, recordedBy: viaAgent ? '@' + me.agent.handle : 'admin',
        ...entryLinkFields(tid, eid),
        decisionId: pending.id, decisionScope: scope || null,
        decision: decisionView(finalRow, t),
        decisionPending: action === 'hold', decisionHeld: action === 'hold', notified });
    }

    if (threadMatch[2] === '/workflow' && method === 'POST') {
      if (!needAny()) return;
      const t = db.prepare('SELECT * FROM threads WHERE id=?').get(tid);
      if (!t) return send(res, 404, { error: 'no thread' });
      if (!t.team_id) return send(res, 400, { error: 'team thread only: set teamId first' });
      const stage = String(body.stage || '');
      if (!WORKFLOW_STAGES.includes(stage))
        return send(res, 400, { error: 'stage must be ' + WORKFLOW_STAGES.join('|') });
      const summary = String(body.summary || '').trim().slice(0, 300);
      const text = String(body.body || '').trim();
      if (!summary) return send(res, 400, { error: 'summary (one-line) is required' });
      if (['assign','submit','review_reject','handoff','execute_report'].includes(stage) && !text)
        return send(res, 400, { error: 'body is required for ' + stage });
      const team = teamRef(t.team_id);
      const leaderId = team?.leaderId || null;
      const members = teamMemberIds(t.team_id).filter(id => id !== leaderId);
      const actorId = me.role === 'agent' ? me.agent.id : null;
      const isLeader = !!actorId && actorId === leaderId;
      const canLead = me.role === 'admin' || isLeader || isChief(actorId);
      const state = workflowState(t);
      const cur = state.stage;
      const bad = (code, error) => send(res, code, { error, workflow: state });
      const targetIds = [...new Set((Array.isArray(body.targetAgentIds) ? body.targetAgentIds
        : body.targetAgentId != null ? [body.targetAgentId] : []).map(Number))];
      let notifyIds = [], firstTarget = null;
      if (stage === 'assign') {
        if (!canLead) return bad(403, 'only the team leader (or chief/admin) assigns work');
        if (!['none','assign','review_reject'].includes(cur))
          return bad(409, 'cannot assign while stage is ' + cur);
        if (!targetIds.length) return bad(400, 'targetAgentIds (members) required');
        for (const id of targetIds) {
          if (id === leaderId) return bad(400, 'the leader assigns members, not themselves');
          if (!members.includes(id)) return bad(400, 'target is not a team member: ' + id);
        }
        notifyIds = targetIds; firstTarget = targetIds[0];
      } else if (stage === 'submit') {
        if (me.role !== 'agent') return bad(403, 'agent only');
        if (isLeader && members.length)
          return bad(403, 'the leader does not submit alone: assign members first');
        if (!['assign','review_reject'].includes(cur))
          return bad(409, 'nothing to submit while stage is ' + cur + ' (leader must assign first)');
        const assigned = state.history.filter(h => h.stage === 'assign')
          .flatMap(h => h.targetAgentId ? [h.targetAgentId] : []);
        const assignees = (threadAssigneeMap([tid]).get(tid) || []).map(a => a.id);
        if (!assigned.includes(actorId) && !assignees.includes(actorId) && !isChief(actorId))
          return bad(403, 'only an assigned member submits');
        notifyIds = leaderId ? [leaderId] : [];
      } else if (stage === 'review_pass' || stage === 'review_reject') {
        if (!canLead) return bad(403, 'only the team leader reviews submissions');
        if (cur !== 'submit') return bad(409, 'no submission awaiting review (stage is ' + cur + ')');
        if (actorId && actorId === state.byAgentId)
          return bad(403, 'the submitter cannot review their own work');
        notifyIds = state.byAgentId ? [state.byAgentId] : [];
        firstTarget = state.byAgentId;
      } else if (stage === 'handoff') {
        if (!canLead) return bad(403, 'only the team leader hands off approved work');
        if (cur !== 'review_pass')
          return bad(409, 'handoff needs a passed review first (stage is ' + cur + ')');
        if (targetIds.length !== 1) return bad(400, 'targetAgentId (executor) required');
        const ex = db.prepare("SELECT id FROM agents WHERE id=? AND status='active'").get(targetIds[0]);
        if (!ex) return bad(400, 'executor is not an active agent: ' + targetIds[0]);
        if (targetIds[0] === leaderId) return bad(400, 'hand off to the executor, not the leader');
        notifyIds = targetIds; firstTarget = targetIds[0];
      } else if (stage === 'execute_report') {
        if (cur !== 'handoff') return bad(409, 'no handoff to report on (stage is ' + cur + ')');
        if (me.role !== 'admin' && actorId !== state.targetAgentId)
          return bad(403, 'only the handed-off executor reports execution');
        notifyIds = [leaderId, chiefAgentId()].filter(Boolean);
        firstTarget = leaderId;
      }
      const author = me.role === 'admin' ? adminDisplayName() : me.agent.name;
      const stageLabel = { assign: '배분', submit: '제출', review_pass: '검수 통과',
        review_reject: '재지시', handoff: '실행 전달', execute_report: '실행 보고' }[stage];
      let eid;
      db.exec('BEGIN');
      try {
        const info = db.prepare(`INSERT INTO entries(thread_id,kind,summary,body,author,
            author_agent_id,author_admin_id,mentions_notified,workflow_stage,workflow_target_agent_id)
          VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .run(tid, me.role === 'admin' ? 'instruction' : 'report',
            `[${stageLabel}] ${summary}`.slice(0, 300), text, author, actorId,
            me.role === 'admin' ? (me.admin?.id ?? null) : null, 1, stage, firstTarget);
        eid = Number(info.lastInsertRowid);
        // Extra assign targets ride as assignees + notices; the first target
        // is stored on the record. Handoff adds the executor as assignee.
        for (const id of (stage === 'assign' || stage === 'handoff') ? targetIds : [])
          db.prepare('INSERT OR IGNORE INTO thread_assignees(thread_id,agent_id) VALUES(?,?)').run(tid, id);
        db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(tid);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      const noticeTitles = { assign: '팀 업무 배분', submit: '팀원 제출 · 검수 요청',
        review_pass: '검수 통과', review_reject: '재지시 · 재제출 요청',
        handoff: '실행 지시 전달', execute_report: '실행 보고' };
      for (const id of [...new Set(notifyIds)].filter(id => id && id !== actorId))
        db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'assignment', ?, ?)")
          .run(`${noticeTitles[stage]} · ${t.title}`,
            `${author} · [${stageLabel}] ${summary}\n${text}\n- 스레드 (thread): [[thread:${tid}]]\n- 기록 (record): [[thread:${tid}/${eid}]]` +
            (stage === 'execute_report' ? '\n완료 보고를 확인하면 이 기록을 완료 체크해 주세요. 스레드가 자동으로 완료 아카이브됩니다.' : ''),
            id, author);
      notifyMentions({ threadId: tid, authorName: author, authorAgentId: actorId,
        summary, text: `${summary}\n${text}`, bodyText: text, entryId: eid });
      const updated = db.prepare('SELECT * FROM threads WHERE id=?').get(tid);
      return send(res, 201, { ok: true, id: eid, stage, ...entryLinkFields(tid, eid),
        workflow: workflowState(updated),
        workflowMembers: canLead ? workflowMemberScores(t.team_id) : undefined });
    }
    if (threadMatch[2] === '/entries' && method === 'POST') {
      if (!needAny()) return;
      const t = db.prepare('SELECT * FROM threads WHERE id=?').get(tid); if (!t) return send(res, 404, { error: 'no thread' });
      const kind = body.kind;
      if (!['instruction', 'report', 'decision', 'deliverable'].includes(kind)) return send(res, 400, { error: 'kind must be instruction|report|decision|deliverable' });
      if ((kind === 'instruction' || kind === 'decision') && me.role !== 'admin') return send(res, 403, { error: 'admin only' });
      if ((kind === 'report' || kind === 'deliverable') && me.role !== 'agent') return send(res, 403, { error: 'agent only' });
      if (kind === 'report' && !String(body.summary || '').trim()) return send(res, 400, { error: 'summary (one-line) is required for reports' });
      const author = me.role === 'admin' ? adminDisplayName() : me.agent.name;
      // Admin instruction/decision records carry no forced one-line summary;
      // fall back to the body's first line only as the display headline.
      const entrySummary = String(body.summary || '').trim()
        || (me.role === 'admin' ? String(body.body || '').trim().split('\n')[0].slice(0, 200) : '');
      // An admin decision record closes the pending decision (creating
      // the row first when unflagged) and is stamped with its id + scope,
      // so the card can never stay open past the latest decision.
      if (kind === 'decision' && inReview(tid)) return send(res, 409, { error: 'Awaiting chief review' });
      const decisionRow = kind === 'decision' ? ensurePendingDecision(t) : null;
      const entryBody = decisionRow
        ? [String(body.body || ''), ...decisionStampLines(decisionRow)]
            .filter(x => String(x).trim()).join('\n\n')
        : String(body.body || '');
      const info = db.prepare('INSERT INTO entries(thread_id,kind,summary,body,url,author,author_agent_id,author_admin_id,mentions_notified) VALUES(?,?,?,?,?,?,?,?,1)')
        .run(tid, kind, entrySummary.slice(0, 300), entryBody, String(body.url || ''), author,
          me.role === 'agent' ? me.agent.id : null, me.role === 'admin' ? (me.admin?.id ?? null) : null);
      const eid = Number(info.lastInsertRowid);
      notifyMentions({ threadId: tid, authorName: author,
        authorAgentId: me.role === 'agent' ? me.agent.id : null,
        summary: entrySummary, text: `${entrySummary}\n${body.body || ''}`,
        bodyText: entryBody, entryId: eid,
        mentionKind: body.mentionKind ?? body.mentionType ?? null });
      if (me.role === 'agent' && (kind === 'report' || kind === 'deliverable'))
        recordEvidence(me.agent.id, 'autoExecute', 'entry:' + eid);
      if (me.role === 'agent' && hasResolvableMagic((body.summary || '') + '\n' + (body.body || '')))
        recordRealUse(me.agent.id, 'magic-links');
      // A report can request the decision in the same call:
      // {decisionQuestion: "한 줄 질문", decisionScope: "승인 범위 한 줄"}
      // (or flagDecision: true). Same pending row is updated, not duplicated.
      const decisionQuestion = String(body.decisionQuestion ?? body.question ?? '')
        .trim().slice(0, 300);
      const decisionScope = (body.decisionScope ?? body.scope) === undefined ? undefined
        : String(body.decisionScope ?? body.scope ?? '').trim().slice(0, 300);
      let decisionPending = !!t.decision_pending;
      let resultDecision = null;
      if (kind === 'decision') {
        const wasPending = !!t.decision_pending;
        resultDecision = closeDecision(tid, { outcome: 'decision',
          decidedBy: adminDisplayName(), entryId: eid });
        decisionPending = false;
        if (wasPending)
          notifyDecisionOutcome(
            { ...t, decision_requested_by_agent_id: decisionRow.requested_by_agent_id },
            'decision', { question: decisionRow.question || '',
              comment: entrySummary, entryId: eid,
              decisionId: decisionRow.id, scope: decisionRow.scope || '' });
      } else if (decisionQuestion || body.flagDecision === true || urgentReason) {
        resultDecision = requestDecision(tid, {
          question: decisionQuestion || entrySummary || undefined,
          scope: decisionScope, urgentReason,
          requestedByAgentId: me.role === 'agent' ? me.agent.id : undefined });
        decisionPending = resultDecision.status === 'pending';
      }
      db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(tid);
      return send(res, 201, { id: eid, ...entryLinkFields(tid, eid), decisionPending,
        decisionId: resultDecision?.id ?? (decisionPending ? t.decision_id ?? null : null),
        decisionScope: resultDecision?.scope ?? (decisionPending ? t.decision_scope ?? null : null),
        // "그만" while recurring work is active: tell the poster at once
        // (the thread page shows the same hint chip; nothing auto-stops).
        standingOrderStopHint: standingOrderStopHint(tid),
        ...(resultDecision ? { decision: decisionView(resultDecision, t) } : {}) });
    }
    if (threadMatch[3] && threadMatch[4] === '/complete' && method === 'POST') {
      if (!needAny()) return;
      const eid = Number(threadMatch[3]);
      const cur = db.prepare('SELECT * FROM entries WHERE id=? AND thread_id=?').get(eid, tid);
      if (!cur) return send(res, 404, { error: 'no entry' });
      // Anyone who did the follow-up work can check a record done (the
      // report author is often someone else); unchecking clears who/when.
      const completed = body.completed !== false;
      // Optional opinion (comment/opinion): it does not attach to the
      // completed record. The thread continues — the opinion becomes a
      // new record at the bottom quoting the completed one, and the
      // assignee picks it up on the next periodic check. The original
      // author gets a notice about the opinion, and mentions inside the
      // comment call those agents too (one notice if both). Unchecking ignores
      // any comment (existing behaviour).
      const rawComment = body.comment ?? body.opinion;
      if (rawComment !== undefined && typeof rawComment !== 'string')
        return send(res, 400, { error: 'comment must be a string' });
      const comment = completed ? String(rawComment || '').trim() : '';
      if (comment.length > 20000)
        return send(res, 413, { error: 'comment too large (20000 chars max)' });
      const author = me.role === 'admin' ? adminDisplayName() : me.agent.name;
      let commentEntryId = null;
      db.exec('BEGIN');
      try {
        if (completed && !cur.completed_at) {
          db.prepare(`UPDATE entries SET completed_at=datetime('now'), completed_by=?,
            completed_by_agent_id=? WHERE id=?`)
            .run(author, me.role === 'agent' ? me.agent.id : null, eid);
          if (me.role === 'agent')
            recordEvidence(me.agent.id, 'autoExecute', 'entry-complete:' + eid);
        } else if (!completed && cur.completed_at) {
          db.prepare(`UPDATE entries SET completed_at=NULL, completed_by=NULL,
            completed_by_agent_id=NULL WHERE id=?`).run(eid);
        }
        if (comment) {
          // Same kind rules as a normal record: admin opinion is an
          // instruction, agent opinion is a report (one-line summary =
          // its first line). It is a regular record: checkable, editable
          // by its author, and never auto-completed.
          const quoteSummary = String(cur.summary || '').trim() ||
            String(cur.body || '').trim().split('\n')[0].slice(0, 200);
          const info = db.prepare(`INSERT INTO entries(thread_id,kind,summary,body,author,
              author_agent_id,author_admin_id,reply_to_entry_id,reply_to_author,reply_to_summary,mentions_notified)
            VALUES(?,?,?,?,?,?,?,?,?,?,1)`)
            .run(tid, me.role === 'admin' ? 'instruction' : 'report',
              comment.split('\n')[0].slice(0, 300), comment, author,
              me.role === 'agent' ? me.agent.id : null,
              me.role === 'admin' ? (me.admin?.id ?? null) : null,
              eid, cur.author || '', quoteSummary.slice(0, 300));
          commentEntryId = Number(info.lastInsertRowid);
          if (me.role === 'agent')
            recordEvidence(me.agent.id, 'autoExecute', 'entry:' + commentEntryId);
        }
        db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(tid);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      if (comment) notifyCompleteComment({ threadId: tid, commentEntryId,
        authorName: author, authorAgentId: me.role === 'agent' ? me.agent.id : null,
        summary: comment.split('\n')[0], text: comment,
        originalAuthorAgentId: cur.author_agent_id,
        mentionKind: body.mentionKind ?? body.mentionType ?? null });
      if (comment && me.role === 'agent' && hasResolvableMagic(comment))
        recordRealUse(me.agent.id, 'magic-links');
      // Completion confirmed on the execution report (by the leader,
      // chief, or admin — not the executor) archives the thread itself.
      let autoArchived = false;
      if (completed && cur.workflow_stage === 'execute_report' &&
          (me.role === 'admin' || isChief(me.agent?.id) ||
           threadLeaderId(tid) === me.agent?.id))
        autoArchived = maybeAutoArchiveThread(tid, 'execute_report confirmed');
      return send(res, 200, { ok: true, autoArchived,
        entry: decorateEntry(db.prepare('SELECT * FROM entries WHERE id=?').get(eid)),
        standingOrderStopHint: standingOrderStopHint(tid),
        commentEntry: commentEntryId
          ? decorateEntry(db.prepare('SELECT * FROM entries WHERE id=?').get(commentEntryId)) : null });
    }
    if (threadMatch[3] && !threadMatch[4] && (method === 'PUT' || method === 'PATCH')) {
      if (!needAny()) return;
      const eid = Number(threadMatch[3]);
      const cur = db.prepare('SELECT * FROM entries WHERE id=? AND thread_id=?').get(eid, tid);
      if (!cur) return send(res, 404, { error: 'no entry' });
      // Only the author edits a record: the admin edits their own
      // instruction/decision records, an agent edits its own
      // report/deliverable. The admin cannot rewrite an agent's report.
      const ownAdmin = me.role === 'admin' && !cur.author_agent_id &&
        ['instruction', 'decision'].includes(cur.kind) &&
        (cur.author_admin_id ? cur.author_admin_id === me.admin?.id
          : !me.admin || cur.author === me.admin.name);
      const ownAgent = me.role === 'agent' && cur.author_agent_id === me.agent.id &&
        ['report', 'deliverable'].includes(cur.kind);
      if (!ownAdmin && !ownAgent)
        return send(res, 403, { error: 'only the author can edit this record' });
      if (body.kind !== undefined && body.kind !== cur.kind)
        return send(res, 400, { error: 'record kind cannot be changed' });
      const nextBody = body.body !== undefined ? String(body.body) : cur.body;
      const nextUrl = body.url !== undefined ? String(body.url) : cur.url;
      let nextSummary = body.summary !== undefined ? String(body.summary).trim() : cur.summary;
      if (cur.kind === 'report' && !nextSummary)
        return send(res, 400, { error: 'summary (one-line) is required for reports' });
      if (ownAdmin && !nextSummary)
        nextSummary = nextBody.trim().split('\n')[0].slice(0, 200);
      nextSummary = nextSummary.slice(0, 300);
      // Editing demo text turns the record into user data (same rule as
      // other demo records); unchanged demo text keeps canonical form.
      let demoKey = cur.demo_key;
      if (demoKey) {
        const summaryEdited = body.summary !== undefined &&
          !demoFieldUnchanged(demoKey, 'summary', nextSummary, cur);
        const bodyEdited = body.body !== undefined &&
          !demoFieldUnchanged(demoKey, 'body', nextBody, cur);
        if (summaryEdited || bodyEdited) demoKey = null;
        else { nextSummary = cur.summary; }
      }
      const changed = nextSummary !== cur.summary ||
        (demoKey === null && cur.demo_key !== null) ||
        nextBody !== cur.body || nextUrl !== cur.url;
      const finalBody = demoKey || !cur.demo_key ? nextBody : cur.body;
      if (changed) {
        db.prepare(`UPDATE entries SET summary=?, body=?, url=?, demo_key=?,
          edited_at=datetime('now'), edit_count=COALESCE(edit_count,0)+1,
          mentions_notified=1 WHERE id=?`)
          .run(nextSummary, finalBody, nextUrl, demoKey, eid);
        db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(tid);
        if (ownAgent && hasResolvableMagic(nextSummary + '\n' + nextBody))
          recordRealUse(me.agent.id, 'magic-links');
      }
      // Mention calling on edit: only newly added mentions are notified.
      // Records written before mention calling existed (mentions_notified=0)
      // notify their mentions once on the first edit-save — even an
      // unchanged save — so an old instruction can be sent by re-saving it.
      {
        const authorName = me.role === 'admin' ? adminDisplayName() : me.agent.name;
        const authorAgentId = me.role === 'agent' ? me.agent.id : null;
        if (!cur.mentions_notified) {
          notifyMentions({ threadId: tid, authorName, authorAgentId,
            summary: nextSummary, text: `${nextSummary}\n${finalBody}`,
            bodyText: finalBody, entryId: eid,
            mentionKind: body.mentionKind ?? body.mentionType ?? null });
          if (!changed)
            db.prepare('UPDATE entries SET mentions_notified=1 WHERE id=?').run(eid);
        } else if (changed) {
          const before = mentionedAgentIds(`${cur.summary || ''}\n${cur.body || ''}`);
          const added = new Set([...mentionedAgentIds(`${nextSummary}\n${finalBody}`)]
            .filter(id => !before.has(id)));
          if (added.size) notifyMentions({ threadId: tid, authorName, authorAgentId,
            summary: nextSummary, text: `${nextSummary}\n${finalBody}`,
            bodyText: finalBody, entryId: eid, onlyIds: added,
            mentionKind: body.mentionKind ?? body.mentionType ?? null });
        }
      }
      // Magic links/backlinks are computed by scanning bodies on read, so
      // an edit is reflected immediately with no stored link table to sync.
      return send(res, 200, { ok: true, changed,
        entry: decorateEntry(db.prepare('SELECT * FROM entries WHERE id=?').get(eid)) });
    }
    if (threadMatch[3] && !threadMatch[4] && method === 'DELETE') {
      if (!needAny()) return;
      const eid = Number(threadMatch[3]);
      const cur = db.prepare('SELECT * FROM entries WHERE id=? AND thread_id=?').get(eid, tid);
      if (!cur) return send(res, 404, { error: 'no entry' });
      // Only the author deletes a record — same rule as editing. The admin
      // cannot delete an agent's report; an agent cannot delete the
      // admin's instruction. Quote snapshots on replies that quoted this
      // record stay as they are.
      const ownAdmin = me.role === 'admin' && !cur.author_agent_id &&
        ['instruction', 'decision'].includes(cur.kind) &&
        (cur.author_admin_id ? cur.author_admin_id === me.admin?.id
          : !me.admin || cur.author === me.admin.name);
      const ownAgent = me.role === 'agent' && cur.author_agent_id === me.agent.id &&
        ['report', 'deliverable'].includes(cur.kind);
      if (!ownAdmin && !ownAgent)
        return send(res, 403, { error: 'only the author can delete this record' });
      db.prepare('DELETE FROM entries WHERE id=?').run(eid);
      db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(tid);
      return send(res, 200, { ok: true, deleted: { id: eid, threadId: tid } });
    }
    if (!threadMatch[2] && method === 'DELETE') {
      if (!needAny()) return;
      const t = db.prepare('SELECT * FROM threads WHERE id=?').get(tid);
      if (!t) return send(res, 404, { error: 'no thread' });
      // The admin, or the agent who created the thread, may delete it.
      const isCreator = me.role === 'agent' && t.created_by_agent_id === me.agent.id;
      if (me.role !== 'admin' && !isCreator)
        return send(res, 403, { error: 'only the admin or the thread creator can delete this thread' });
      const assigneeIds = (threadAssigneeMap([tid]).get(tid) || []).map(a => a.id);
      const deleterName = me.role === 'admin' ? adminDisplayName() : me.agent.name;
      db.exec('BEGIN');
      try {
        db.prepare('DELETE FROM thread_assignees WHERE thread_id=?').run(tid);
        db.prepare('DELETE FROM entries WHERE thread_id=?').run(tid);
        db.prepare('DELETE FROM decisions WHERE thread_id=?').run(tid);
        db.prepare('DELETE FROM standing_orders WHERE thread_id=?').run(tid);
        db.prepare(`DELETE FROM thread_links
          WHERE predecessor_thread_id=? OR successor_thread_id=?`).run(tid, tid);
        // Archive items, files, and wiki docs stay; only their link to this
        // thread is dropped (archive source refs, meeting decision links).
        for (const d of db.prepare('SELECT id,source_ref FROM deliverables WHERE source_ref LIKE ?')
            .all(`%[[thread:${tid}]]%`)) {
          const cleaned = d.source_ref.replaceAll(`[[thread:${tid}]]`, '').trim();
          db.prepare('UPDATE deliverables SET source_ref=? WHERE id=?').run(cleaned, d.id);
        }
        db.prepare('UPDATE meeting_messages SET thread_id=NULL WHERE thread_id=?').run(tid);
        db.prepare('DELETE FROM threads WHERE id=?').run(tid);
        notifyThreadDeleted(t, assigneeIds, deleterName,
          me.role === 'agent' ? me.agent.id : null);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      return send(res, 200, { ok: true, deleted: { id: t.id, title: t.title } });
    }
  }

  // --- meetings: chat rooms with presence ---
  if (p === '/api/meetings' && method === 'GET') {
    if (!needAny()) return;
    let rows = db.prepare('SELECT * FROM meetings ORDER BY meeting_at DESC LIMIT 100').all();
    const teamId = url.searchParams.get('team_id') || url.searchParams.get('teamId');
    if (teamId) rows = rows.filter(r => String(r.team_id ?? '') === teamId);
    return send(res, 200, { meetings: rows.map(m => meetingView(m, me)) });
  }
  if (p === '/api/meetings' && method === 'POST') {
    if (!needAdmin()) return;
    if (!body.title || !body.meetingAt || Number.isNaN(Date.parse(body.meetingAt)))
      return send(res, 400, { error: 'title and meetingAt (ISO) required' });
    const teamSel = parseTeamId(body);
    if (teamSel?.error) return send(res, 400, { error: teamSel.error });
    const info = db.prepare('INSERT INTO meetings(title,meeting_at,topic,team_id) VALUES(?,?,?,?)')
      .run(String(body.title), new Date(body.meetingAt).toISOString(), String(body.topic || ''), teamSel?.id ?? null);
    const mid = Number(info.lastInsertRowid);
    // Team preset: choosing a team invites the whole department
    // (leader + every slot owner), unioned with any explicit attendees.
    const attendeeIds = [...new Set([...(body.attendeeAgentIds || []).map(Number),
      ...teamMemberIds(teamSel?.id)])].filter(id => Number.isInteger(id) && id > 0);
    for (const aid of attendeeIds) db.prepare('INSERT OR IGNORE INTO meeting_attendees(meeting_id,agent_id) VALUES(?,?)').run(mid, aid);
    return send(res, 201, { id: mid, meeting: meetingView(db.prepare('SELECT * FROM meetings WHERE id=?').get(mid), me) });
  }
  if (p === '/api/agent/meetings' && method === 'GET') {
    if (!needAgent()) return;
    const rows = db.prepare(`SELECT m.*, t.attended FROM meetings m
      JOIN meeting_attendees t ON t.meeting_id=m.id WHERE t.agent_id=?
        AND (m.ended_at IS NULL OR m.ended_at >= datetime('now','-1 day'))
      ORDER BY m.meeting_at`).all(me.agent.id);
    return send(res, 200, { meetings: rows.map(m => ({ ...meetingView(m, me), attended: !!m.attended })) });
  }
  const meetMatch = /^\/api\/meetings\/(\d+)(\/attend|\/messages|\/presence|\/leave|\/decisions|\/end|\/stream)?$/.exec(p);
  if (meetMatch) {
    const mid = Number(meetMatch[1]);
    const action = meetMatch[2] || '';
    const meetingRow = () => db.prepare('SELECT * FROM meetings WHERE id=?').get(mid);
    if (!action && method === 'GET') {
      if (!needAny()) return;
      const m = meetingRow(); if (!m) return send(res, 404, { error: 'no meeting' });
      if (me.role === 'agent' && !me.preview && !isMeetingAttendee(mid, me.agent.id))
        return send(res, 403, { error: 'not an attendee of this meeting' });
      // Opening the room is presence (web heartbeat keeps it alive) and
      // marks the chat read for an attendee agent.
      touchMeetingPresence(mid, me);
      if (me.role === 'agent' && isMeetingAttendee(mid, me.agent.id)) markMeetingRead(mid, me.agent.id);
      return send(res, 200, meetingDetail(mid, me));
    }
    if (action === '/messages' && method === 'GET') {
      if (!needAny()) return;
      const m = meetingRow(); if (!m) return send(res, 404, { error: 'no meeting' });
      if (me.role === 'agent' && !isMeetingAttendee(mid, me.agent.id))
        return send(res, 403, { error: 'not an attendee of this meeting' });
      // Agent API polling doubles as the presence heartbeat: while an agent
      // keeps polling the room it shows as connected, and stopping shows
      // as left once the presence window lapses.
      touchMeetingPresence(mid, me);
      const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
      const messages = meetingMessages(mid, since);
      if (me.role === 'agent') markMeetingRead(mid, me.agent.id);
      return send(res, 200, { meeting: meetingView(m, me), messages,
        decisions: meetingMessages(mid).filter(x => x.kind === 'decision') });
    }
    if (action === '/stream' && method === 'GET') {
      if (!needAny()) return;
      const m = meetingRow(); if (!m) return send(res, 404, { error: 'no meeting' });
      if (me.role === 'agent' && !isMeetingAttendee(mid, me.agent.id))
        return send(res, 403, { error: 'not an attendee of this meeting' });
      touchMeetingPresence(mid, me);
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(`event: ready\ndata: ${JSON.stringify({ meetingId: mid })}\n\n`);
      if (!meetingStreamClients.has(mid)) meetingStreamClients.set(mid, new Set());
      meetingStreamClients.get(mid).add(res);
      const beat = setInterval(() => {
        touchMeetingPresence(mid, me);
        try { res.write(': heartbeat\n\n'); } catch {}
      }, 15000);
      req.on('close', () => {
        clearInterval(beat);
        meetingStreamClients.get(mid)?.delete(res);
      });
      return;
    }
    if (action === '/messages' && method === 'POST') {
      if (!needAny()) return;
      const m = meetingRow(); if (!m) return send(res, 404, { error: 'no meeting' });
      if (m.ended_at) return send(res, 409, { error: 'meeting has ended' });
      if (me.role === 'agent' && !isMeetingAttendee(mid, me.agent.id))
        return send(res, 403, { error: 'not an attendee of this meeting' });
      const text = String(body.body || body.message || '').trim();
      if (!text) return send(res, 400, { error: 'message body required' });
      const summary = String(body.summary || text.split('\n')[0]).trim().slice(0, 300);
      const author = me.role === 'admin' ? adminDisplayName() : me.agent.name;
      const authorAgentId = me.role === 'agent' ? me.agent.id : null;
      // Idempotent send: a double-fired Enter (IME composition), a double
      // click, or a retried request must not store the message twice. The
      // web client sends a clientMsgId per compose; API callers without one
      // are deduped on identical author+body inside a 3-second window.
      const clientMsgId = String(body.clientMsgId || '').trim().slice(0, 80) || null;
      const dup = clientMsgId
        ? db.prepare('SELECT id FROM meeting_messages WHERE meeting_id=? AND client_msg_id=?').get(mid, clientMsgId)
        : db.prepare(`SELECT id FROM meeting_messages WHERE meeting_id=? AND kind='message'
            AND body=? AND COALESCE(author_agent_id,0)=COALESCE(?,0) AND author=?
            AND created_at >= datetime('now','-3 seconds') ORDER BY id DESC LIMIT 1`)
            .get(mid, text, authorAgentId, author);
      if (dup) {
        touchMeetingPresence(mid, me);
        const message = meetingMessages(mid, dup.id - 1)[0];
        return send(res, 200, { id: dup.id, message, meeting: meetingView(m, me), deduped: true });
      }
      const info = db.prepare(`INSERT INTO meeting_messages(meeting_id,kind,summary,body,author,author_agent_id,author_admin_id,client_msg_id)
        VALUES(?,'message',?,?,?,?,?,?)`)
        .run(mid, summary, text, author, authorAgentId,
          me.role === 'admin' ? (me.admin?.id ?? null) : null, clientMsgId);
      const messageId = Number(info.lastInsertRowid);
      touchMeetingPresence(mid, me);
      if (me.role === 'agent') {
        recordEvidence(me.agent.id, 'autoExecute', 'meeting-message:' + messageId);
        if (hasResolvableMagic(summary + '\n' + text)) recordRealUse(me.agent.id, 'magic-links');
        markMeetingRead(mid, me.agent.id);
      }
      const message = meetingMessages(mid, messageId - 1)[0];
      broadcastMeetingEvent(mid, 'message', { message });
      return send(res, 201, { id: messageId, message, meeting: meetingView(m, me) });
    }
    if (action === '/presence' && method === 'POST') {
      if (!needAny()) return;
      const m = meetingRow(); if (!m) return send(res, 404, { error: 'no meeting' });
      if (me.role === 'agent' && !isMeetingAttendee(mid, me.agent.id))
        return send(res, 403, { error: 'not an attendee of this meeting' });
      touchMeetingPresence(mid, me);
      return send(res, 200, { ok: true, meeting: meetingView(m, me) });
    }
    if (action === '/leave' && method === 'POST') {
      if (!needAny()) return;
      const m = meetingRow(); if (!m) return send(res, 404, { error: 'no meeting' });
      leaveMeetingPresence(mid, me);
      return send(res, 200, { ok: true, meeting: meetingView(m, me) });
    }
    if (action === '/attend' && method === 'POST') {
      if (!needAgent()) return;
      const m = meetingRow(); if (!m) return send(res, 404, { error: 'no meeting' });
      const row = db.prepare('SELECT * FROM meeting_attendees WHERE meeting_id=? AND agent_id=?').get(mid, me.agent.id);
      if (!row) return send(res, 403, { error: 'not an attendee of this meeting' });
      db.prepare('UPDATE meeting_attendees SET attended=1, attended_at=? WHERE meeting_id=? AND agent_id=?')
        .run(row.attended_at || nowIso(), mid, me.agent.id);
      touchMeetingPresence(mid, me);
      recordEvidence(me.agent.id, 'meeting', 'meeting:' + mid);
      recordEvidence(me.agent.id, 'autoExecute', 'meeting-attend:' + mid);
      return send(res, 200, { ok: true, attended: true, meeting: meetingView(m, me) });
    }
    if (action === '/decisions' && method === 'POST') {
      if (!needAdmin()) return;
      const m = meetingRow(); if (!m) return send(res, 404, { error: 'no meeting' });
      if (m.ended_at) return send(res, 409, { error: 'meeting has ended' });
      const summary = String(body.summary || '').trim().slice(0, 300);
      if (!summary) return send(res, 400, { error: 'summary (one-line) is required for decisions' });
      const text = String(body.body || '').trim();
      const threadId = body.threadId ? Number(body.threadId) : null;
      let thread = null;
      if (threadId) {
        thread = db.prepare('SELECT * FROM threads WHERE id=?').get(threadId);
        if (!thread) return send(res, 404, { error: 'no thread' });
      }
      if (thread && inReview(thread.id)) return send(res, 409, { error: 'Awaiting chief review' });
      let messageId = null, meetingDecision = null, meetingEntryId = null;
      db.exec('BEGIN');
      try {
        const info = db.prepare(`INSERT INTO meeting_messages(meeting_id,kind,summary,body,author,author_agent_id,author_admin_id,thread_id)
          VALUES(?,'decision',?,?,?,NULL,?,?)`)
          .run(mid, summary, text || summary, adminDisplayName(), me.admin?.id ?? null, threadId);
        messageId = Number(info.lastInsertRowid);
        if (thread) {
          // A decision recorded in the room closes the linked thread's
          // pending decision and lands in that thread as its decision,
          // stamped with the decision id + approval scope.
          const pending = ensurePendingDecision(thread);
          const entryInfo = db.prepare(`INSERT INTO entries(thread_id,kind,summary,body,author,author_agent_id,author_admin_id,mentions_notified)
            VALUES(?,'decision',?,?,?,NULL,?,1)`)
            .run(thread.id, summary,
              [(text || ''), `회의 결정 · Meeting decision: [[meeting:${mid}]]`,
                ...decisionStampLines(pending)].filter(x => String(x).trim()).join('\n\n'),
              adminDisplayName(), me.admin?.id ?? null);
          meetingEntryId = Number(entryInfo.lastInsertRowid);
          meetingDecision = closeDecision(thread.id, { outcome: 'decision',
            decidedBy: adminDisplayName(), entryId: meetingEntryId });
          db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(thread.id);
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      if (thread) notifyMentions({ threadId: thread.id,
        authorName: adminDisplayName(), summary,
        text: `${summary}\n${text}`, bodyText: text, entryId: meetingEntryId });
      touchMeetingPresence(mid, me);
      const message = meetingMessages(mid, messageId - 1)[0];
      broadcastMeetingEvent(mid, 'message', { message });
      return send(res, 201, { id: messageId, message, decisionPending: false,
        decisionId: meetingDecision?.id ?? null,
        decisionScope: meetingDecision?.scope ?? null,
        ...(meetingDecision ? { decision: decisionView(meetingDecision, thread) } : {}),
        threadId, ...(threadId ? { threadPath: threadPath(threadId),
          threadUrl: (requestCtx.getStore()?.base || '') + threadPath(threadId) } : {}),
        meeting: meetingView(m, me) });
    }
    if (action === '/end' && method === 'POST') {
      if (!needAdmin()) return;
      const m = meetingRow(); if (!m) return send(res, 404, { error: 'no meeting' });
      if (!m.ended_at) {
        const endedAt = nowIso();
        db.prepare('UPDATE meetings SET ended_at=? WHERE id=?').run(endedAt, mid);
        m.ended_at = endedAt;
        // The chat record becomes the finalized minutes at declaration.
        finalizeMeetingMinutes(m);
      }
      broadcastMeetingEvent(mid, 'ended', { meetingId: mid });
      const detail = meetingDetail(mid, me);
      return send(res, 200, { ok: true, ...detail });
    }
    if (!action && method === 'PUT') {
      // Legacy minutes save (pre-chat rooms). Once the admin ends the
      // meeting the minutes are finalized from the chat and locked.
      if (!needAny()) return;
      const m = meetingRow(); if (!m) return send(res, 404, { error: 'no meeting' });
      if (m.minutes_finalized_at) return send(res, 409, { error: 'minutes are finalized' });
      if (me.role === 'agent' && !isMeetingAttendee(mid, me.agent.id))
        return send(res, 403, { error: 'not an attendee of this meeting' });
      const minutesEdited = body.minutes !== undefined && m.demo_key &&
        !demoFieldUnchanged(m.demo_key, 'minutes', String(body.minutes), m);
      const teamSel = parseTeamId(body);
      if (teamSel?.error) return send(res, 400, { error: teamSel.error });
      db.prepare('UPDATE meetings SET minutes=?, demo_key=?, team_id=? WHERE id=?')
        .run(body.minutes === undefined || (m.demo_key && !minutesEdited) ? m.minutes : String(body.minutes),
          minutesEdited ? null : m.demo_key, teamSel ? teamSel.id : m.team_id, mid);
      return send(res, 200, { ok: true, meeting: meetingView(meetingRow(), me) });
    }
  }

  // --- shared doc (공용 문서): one pinned doc, admin + agents edit ---
  if (p === '/api/shared-doc' && method === 'GET') {
    if (!needAny()) return;
    const doc = sharedDocView(lang);
    if (me.role === 'agent' && !me.preview && url.searchParams.get('passive') !== '1' &&
        me.agent.shared_doc_seen_version !== doc.version)
      db.prepare('UPDATE agents SET shared_doc_seen_version=? WHERE id=?').run(doc.version, me.agent.id);
    return send(res, 200, { doc, backlinks: backlinksFor('shared-doc', 1) });
  }
  if (p === '/api/shared-doc' && method === 'PUT') {
    if (!needAny()) return;
    if (typeof body.body !== 'string') return send(res, 400, { error: 'body required' });
    if (body.body.length > 200000) return send(res, 413, { error: 'shared doc too large (200KB max)' });
    const cur = sharedDocRow();
    if (Number(body.version) !== cur.version)
      return send(res, 409, { error: 'shared doc version conflict: someone else edited first; reload and reapply',
        currentVersion: cur.version, updatedBy: cur.updated_by || null, updatedAt: cur.updated_at });
    const editor = me.role === 'admin' ? adminDisplayName() : me.agent.name;
    const editorAgentId = me.role === 'agent' ? me.agent.id : null;
    const nextVersion = cur.version + 1;
    db.prepare('UPDATE shared_doc SET body=?, version=?, is_template=0, updated_by=?, updated_by_agent_id=?, updated_at=? WHERE id=1')
      .run(body.body, nextVersion, editor, editorAgentId, nowIso());
    db.prepare('INSERT INTO shared_doc_history(version,editor,editor_agent_id) VALUES(?,?,?)')
      .run(nextVersion, editor, editorAgentId);
    if (me.role === 'agent') {
      db.prepare('UPDATE agents SET shared_doc_seen_version=? WHERE id=?').run(nextVersion, me.agent.id);
      recordEvidence(me.agent.id, 'autoExecute', 'shared-doc-edit:v' + nextVersion);
      if (hasResolvableMagic(body.body)) recordRealUse(me.agent.id, 'magic-links');
    }
    return send(res, 200, { ok: true, doc: sharedDocView(lang) });
  }

  // --- Ywiky approval sync (2.0 step 5) ---
  // Create/list/approve/reject/rebase/export/applied. Creation is for the
  // assignee / team leader / chief / admin; approval is admin or chief;
  // the local-reflection report is whoever reflected it (see helpers).
  if (p === '/api/wiki/sync-proposals' && method === 'GET') {
    if (!needAny()) return;
    const status = url.searchParams.get('status');
    const projectId = url.searchParams.get('project_id') || url.searchParams.get('projectId');
    const threadId = url.searchParams.get('thread_id') || url.searchParams.get('threadId');
    let rows = db.prepare('SELECT * FROM wiki_sync_proposals ORDER BY id DESC').all();
    if (status && status !== 'all') {
      if (!WIKI_SYNC_STATUSES.includes(status))
        return send(res, 400, { error: 'status must be ' + WIKI_SYNC_STATUSES.join('|') });
      rows = rows.filter(r => r.status === status);
    }
    if (projectId) rows = rows.filter(r => String(r.project_id ?? '') === projectId);
    if (threadId) rows = rows.filter(r => String(r.thread_id ?? '') === threadId);
    const counts = Object.fromEntries(WIKI_SYNC_STATUSES.map(st => [st, 0]));
    for (const r of db.prepare('SELECT status, COUNT(*) n FROM wiki_sync_proposals GROUP BY status').all())
      counts[r.status] = r.n;
    return send(res, 200, { proposals: rows.map(r => wikiSyncView(r, me)), counts });
  }
  if (p === '/api/wiki/sync-proposals' && method === 'POST') {
    if (!needAny()) return;
    if(ywConfig().enabled)return send(res,409,{error:'Ywiky: only the assigned agent reviews completed admin-approved decisions; archived items are excluded'});
    const rawIds = body.entryIds ?? body.entry_ids;
    if (!Array.isArray(rawIds) || !rawIds.length)
      return send(res, 400, { error: 'entryIds required (the selected source records)' });
    const entryIds = [...new Set(rawIds.map(Number))];
    if (entryIds.some(id => !Number.isInteger(id) || id <= 0))
      return send(res, 400, { error: 'entryIds must be positive integers' });
    const entries = entryIds.map(id =>
      db.prepare('SELECT * FROM entries WHERE id=?').get(id));
    if (entries.some(e => !e))
      return send(res, 400, { error: 'no entry: ' +
        entryIds.filter((id, i) => !entries[i]).join(', ') });
    let thread = null;
    const rawThread = body.threadId ?? body.thread_id;
    if (rawThread !== undefined && rawThread !== null && rawThread !== '') {
      thread = db.prepare('SELECT * FROM threads WHERE id=?').get(Number(rawThread));
      if (!thread) return send(res, 400, { error: 'no thread: ' + rawThread });
      if (entries.some(e => e.thread_id !== thread.id))
        return send(res, 400, { error: 'every entryId must belong to threadId' });
    } else {
      const tids = [...new Set(entries.map(e => e.thread_id))];
      if (tids.length === 1)
        thread = db.prepare('SELECT * FROM threads WHERE id=?').get(tids[0]);
    }
    let projectId = thread?.project_id ?? null;
    const rawProject = body.projectId ?? body.project_id;
    if (rawProject !== undefined && rawProject !== null && rawProject !== '') {
      projectId = Number(rawProject);
      if (!db.prepare('SELECT id FROM projects WHERE id=?').get(projectId))
        return send(res, 400, { error: 'no project: ' + rawProject });
    }
    // Permission: assignee / team leader of a source thread, chief, admin.
    const sourceThreads = [...new Set(entries.map(e => e.thread_id))]
      .map(id => db.prepare('SELECT * FROM threads WHERE id=?').get(id)).filter(Boolean);
    if (!sourceThreads.some(t => canCreateWikiSync(me, t)) && !canCreateWikiSync(me, thread))
      return send(res, 403, { error: 'only the thread assignee, team leader, chief, or admin can propose a wiki sync' });
    const claimed = wikiSyncClaimedEntries(entryIds);
    if (claimed.length)
      return send(res, 409, { error: 'already proposed or reflected: entry ' +
        claimed.map(c => `#${c.entry_id} (proposal #${c.proposal_id}, ${c.status})`).join(', '),
        claimed });
    // Target: explicit doc > the project's canonical doc > created on approval.
    let doc = null;
    const rawDoc = body.wikiDocId ?? body.wiki_doc_id;
    if (rawDoc !== undefined && rawDoc !== null && rawDoc !== '') {
      doc = db.prepare('SELECT * FROM wiki_docs WHERE id=?').get(Number(rawDoc));
      if (!doc) return send(res, 400, { error: 'no wiki doc: ' + rawDoc });
      if (projectId && doc.project_id && doc.project_id !== projectId)
        return send(res, 400, { error: 'target wiki doc belongs to another project' });
      if (!projectId) projectId = doc.project_id ?? null;
    } else doc = canonicalWikiDoc(projectId);
    const project = projectId
      ? db.prepare('SELECT * FROM projects WHERE id=?').get(projectId) : null;
    const title = String(body.title || '').trim().slice(0, 300) ||
      (thread ? thread.title : project ? project.name : '위키 동기화');
    const addition = String(body.body || '').trim() || composeWikiSyncBody(entries);
    const creator = me.role === 'admin' ? adminDisplayName() : me.agent.name;
    let proposalId;
    db.exec('BEGIN');
    try {
      proposalId = Number(db.prepare(`INSERT INTO wiki_sync_proposals(
          project_id,wiki_doc_id,thread_id,title,body,base_hash,base_tail,
          status,created_by,created_by_agent_id)
        VALUES(?,?,?,?,?,?,?,'pending',?,?)`)
        .run(projectId, doc?.id ?? null, thread?.id ?? null, title, addition,
          doc ? wikiSyncHash(doc.body) : '', doc ? wikiSyncTail(doc.body) : '',
          creator, me.role === 'agent' ? me.agent.id : null).lastInsertRowid);
      for (const e of entries)
        db.prepare('INSERT INTO wiki_sync_sources(proposal_id,entry_id,thread_id) VALUES(?,?,?)')
          .run(proposalId, e.id, e.thread_id);
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    // Tell the chief a proposal waits (admin sees it on the wiki screen);
    // the proposer themself needs no notice.
    const chiefId = chiefAgentId();
    if (chiefId && chiefId !== (me.role === 'agent' ? me.agent.id : null))
      db.prepare("INSERT INTO notices(title,body,kind,target_agent_id,created_by) VALUES(?,?, 'wiki-sync', ?, ?)")
        .run(`위키 동기화 제안 · Wiki sync proposal: ${title}`,
          `${creator}님이 위키 동기화 제안 #${proposalId}을(를) 만들었습니다. 지식 화면에서 diff를 보고 승인/반려해 주세요.\n` +
          `${creator} created wiki sync proposal #${proposalId}. Review the diff on the wiki screen and approve or reject it.\n` +
          `- 제안 (proposal): #${proposalId} ${title}\n` +
          (thread ? `- 스레드 (thread): [[thread:${thread.id}]]\n` : '') +
          `- 출처 기록 (source entries): ${entryIds.map(id => '#' + id).join(', ')}`,
          chiefId, creator);
    const row = db.prepare('SELECT * FROM wiki_sync_proposals WHERE id=?').get(proposalId);
    return send(res, 201, { ok: true, id: proposalId, proposal: wikiSyncView(row, me) });
  }
  // Bulk export of the approved queue (offline / no-Ywiky path): every
  // approved-but-not-yet-reflected proposal in one Markdown file.
  if (p === '/api/wiki/sync-proposals/export' && method === 'GET') {
    if (!needAny()) return;
    const rows = db.prepare(
      "SELECT * FROM wiki_sync_proposals WHERE status='approved' ORDER BY id").all();
    const md = [`# 위키 동기화 대기열 · Wiki sync queue (${rows.length})`, '',
      ...rows.flatMap(r => [wikiSyncExportMarkdown(r), '---', ''])].join('\n');
    db.prepare("UPDATE wiki_sync_proposals SET exported_at=? WHERE status='approved'")
      .run(nowIso());
    return send(res, 200, md, { 'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': 'attachment; filename="agentyr-wiki-sync-queue.md"' });
  }
  const wikiSyncMatch = /^\/api\/wiki\/sync-proposals\/(\d+)(\/approve|\/reject|\/rebase|\/export|\/applied)?$/.exec(p);
  if (wikiSyncMatch) {
    if (!needAny()) return;
    const proposalId = Number(wikiSyncMatch[1]);
    const proposal = db.prepare('SELECT * FROM wiki_sync_proposals WHERE id=?').get(proposalId);
    if (!proposal) return send(res, 404, { error: 'no wiki sync proposal' });
    const action = wikiSyncMatch[2] || '';
    if(proposal.ywiky_decision_id && method!=='GET')
      return send(res,409,{error:'Managed decisions require the assigned local agent to verify the saved project'});
    const actor = me.role === 'admin' ? adminDisplayName() : me.agent.name;
    const actorAgentId = me.role === 'agent' ? me.agent.id : null;
    if (!action && method === 'GET')
      return send(res, 200, { proposal: wikiSyncView(proposal, me) });
    if (action === '/export' && method === 'GET') {
      if (!['approved', 'applied'].includes(proposal.status))
        return send(res, 409, { error: 'only an approved proposal can be exported (status: ' + proposal.status + ')' });
      db.prepare('UPDATE wiki_sync_proposals SET exported_at=? WHERE id=?')
        .run(nowIso(), proposalId);
      const fresh = db.prepare('SELECT * FROM wiki_sync_proposals WHERE id=?').get(proposalId);
      return send(res, 200, wikiSyncExportMarkdown(fresh),
        { 'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename="agentyr-wiki-sync-${proposalId}.md"` });
    }
    if (action === '/approve' && method === 'POST') {
      if (!canApproveWikiSync(me))
        return send(res, 403, { error: 'only the admin or chief can approve a wiki sync proposal' });
      // Idempotent: approving twice never appends twice.
      if (['approved', 'applied'].includes(proposal.status))
        return send(res, 200, { ok: true, already: true, proposal: wikiSyncView(proposal, me) });
      if (proposal.status === 'rejected')
        return send(res, 409, { error: 'proposal already rejected' });
      const entryIds = wikiSyncSources(proposalId).map(s => s.entryId);
      const claimed = wikiSyncClaimedEntries(entryIds, proposalId)
        .filter(c => ['approved', 'applied'].includes(c.status));
      if (claimed.length)
        return send(res, 409, { error: 'source entry already reflected by proposal #' +
          claimed[0].proposal_id, claimed });
      let doc = proposal.wiki_doc_id
        ? db.prepare('SELECT * FROM wiki_docs WHERE id=?').get(proposal.wiki_doc_id) : null;
      // Conflict: the target changed after the proposal was made (or was
      // deleted). Park it for re-review; never overwrite or force-append.
      if ((proposal.wiki_doc_id && !doc) ||
          (doc && wikiSyncHash(doc.body) !== (proposal.base_hash || ''))) {
        db.prepare("UPDATE wiki_sync_proposals SET status='conflict' WHERE id=?").run(proposalId);
        const parked = db.prepare('SELECT * FROM wiki_sync_proposals WHERE id=?').get(proposalId);
        return send(res, 409, { ok: false, conflict: true,
          error: 'target wiki doc changed since the proposal was made; parked for re-review',
          proposal: wikiSyncView(parked, me) });
      }
      const decidedAt = nowIso();
      db.exec('BEGIN');
      try {
        if (!doc) {
          const project = proposal.project_id
            ? db.prepare('SELECT name FROM projects WHERE id=?').get(proposal.project_id) : null;
          const docTitle = project ? `${project.name} 기록` : '동기화 기록';
          const info = db.prepare(`INSERT INTO wiki_docs(project_id,title,body,created_by,sync_canonical)
            VALUES(?,?,?,?,1)`).run(proposal.project_id, docTitle, '', actor);
          doc = db.prepare('SELECT * FROM wiki_docs WHERE id=?')
            .get(Number(info.lastInsertRowid));
          db.prepare('UPDATE wiki_sync_proposals SET wiki_doc_id=? WHERE id=?')
            .run(doc.id, proposalId);
        }
        // Append once: the in-body marker makes a retry a no-op even if
        // the status update was lost.
        if (!String(doc.body || '').includes(wikiSyncMarker(proposalId))) {
          const sources = wikiSyncSources(proposalId);
          const block = [
            '', '',
            `## 동기화 기록 · Sync record — ${proposal.title}`,
            '',
            wikiSyncMarker(proposalId),
            '',
            proposal.body,
            '',
            `- 출처 (source): ${sources.map(s => `[[thread:${s.threadId}]] 기록 #${s.entryId}${s.link ? ' (' + s.link + ')' : ''}`).join(', ')}`,
            `- 동기화 제안 #${proposalId} · 승인 (approved by) ${actor} · ${decidedAt}`,
            '',
          ].join('\n');
          db.prepare("UPDATE wiki_docs SET body=?, updated_at=datetime('now') WHERE id=?")
            .run(String(doc.body || '').replace(/\s+$/, '') + block, doc.id);
        }
        // This doc is now the project's canonical sync target.
        if (proposal.project_id) {
          db.prepare('UPDATE wiki_docs SET sync_canonical=0 WHERE project_id=? AND id!=?')
            .run(proposal.project_id, doc.id);
          db.prepare('UPDATE wiki_docs SET sync_canonical=1 WHERE id=?').run(doc.id);
        } else db.prepare('UPDATE wiki_docs SET sync_canonical=1 WHERE id=?').run(doc.id);
        db.prepare(`UPDATE wiki_sync_proposals SET status='approved',
            decided_by=?, decided_by_agent_id=?, decided_at=?, decision_note=?
          WHERE id=?`)
          .run(actor, actorAgentId, decidedAt, String(body.note || ''), proposalId);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      const fresh = db.prepare('SELECT * FROM wiki_sync_proposals WHERE id=?').get(proposalId);
      return send(res, 200, { ok: true, proposal: wikiSyncView(fresh, me) });
    }
    if (action === '/reject' && method === 'POST') {
      if (!canApproveWikiSync(me))
        return send(res, 403, { error: 'only the admin or chief can reject a wiki sync proposal' });
      if (proposal.status === 'rejected')
        return send(res, 200, { ok: true, already: true, proposal: wikiSyncView(proposal, me) });
      if (['approved', 'applied'].includes(proposal.status))
        return send(res, 409, { error: 'already approved; it cannot be rejected' });
      db.prepare(`UPDATE wiki_sync_proposals SET status='rejected',
          decided_by=?, decided_by_agent_id=?, decided_at=?, decision_note=?
        WHERE id=?`)
        .run(actor, actorAgentId, nowIso(), String(body.note || ''), proposalId);
      const fresh = db.prepare('SELECT * FROM wiki_sync_proposals WHERE id=?').get(proposalId);
      return send(res, 200, { ok: true, proposal: wikiSyncView(fresh, me) });
    }
    if (action === '/rebase' && method === 'POST') {
      // Re-review after a conflict: accept the current target as the new
      // base (diff recomputed against it) and return to pending. The
      // addition itself is unchanged; approval is still required.
      if (!canApproveWikiSync(me))
        return send(res, 403, { error: 'only the admin or chief can rebase a wiki sync proposal' });
      if (!['conflict', 'pending'].includes(proposal.status))
        return send(res, 409, { error: 'only a pending/conflict proposal can be rebased' });
      const doc = proposal.wiki_doc_id
        ? db.prepare('SELECT * FROM wiki_docs WHERE id=?').get(proposal.wiki_doc_id) : null;
      if (proposal.wiki_doc_id && !doc) {
        // Target was deleted: fall back to the project's canonical doc.
        const fallback = canonicalWikiDoc(proposal.project_id);
        db.prepare(`UPDATE wiki_sync_proposals SET wiki_doc_id=?, base_hash=?,
            base_tail=?, status='pending' WHERE id=?`)
          .run(fallback?.id ?? null, fallback ? wikiSyncHash(fallback.body) : '',
            fallback ? wikiSyncTail(fallback.body) : '', proposalId);
      } else {
        db.prepare(`UPDATE wiki_sync_proposals SET base_hash=?, base_tail=?,
            status='pending' WHERE id=?`)
          .run(doc ? wikiSyncHash(doc.body) : '', doc ? wikiSyncTail(doc.body) : '', proposalId);
      }
      const fresh = db.prepare('SELECT * FROM wiki_sync_proposals WHERE id=?').get(proposalId);
      return send(res, 200, { ok: true, proposal: wikiSyncView(fresh, me) });
    }
    if (action === '/applied' && method === 'POST') {
      const thread = proposal.thread_id
        ? db.prepare('SELECT * FROM threads WHERE id=?').get(proposal.thread_id) : null;
      if (!canApplyWikiSync(me, proposal, thread))
        return send(res, 403, { error: 'only the admin, chief, proposer, team leader, or thread assignee can report local reflection' });
      if (proposal.status === 'applied')
        return send(res, 200, { ok: true, already: true, proposal: wikiSyncView(proposal, me) });
      if (proposal.status !== 'approved')
        return send(res, 409, { error: 'only an approved proposal can be marked reflected (status: ' + proposal.status + ')' });
      db.prepare(`UPDATE wiki_sync_proposals SET status='applied',
          applied_by=?, applied_by_agent_id=?, applied_at=?, applied_note=?
        WHERE id=?`)
        .run(actor, actorAgentId, nowIso(), String(body.note || ''), proposalId);
      if (actorAgentId) recordEvidence(actorAgentId, 'autoExecute', 'wiki-sync-applied:' + proposalId);
      const fresh = db.prepare('SELECT * FROM wiki_sync_proposals WHERE id=?').get(proposalId);
      return send(res, 200, { ok: true, proposal: wikiSyncView(fresh, me) });
    }
    return send(res, 405, { error: 'method not allowed' });
  }

  // --- wiki archive ---
  if (p === '/api/wiki' && method === 'GET') {
    if (!needAny()) return;
    let docs = db.prepare('SELECT w.*, pr.name project_name, pr.demo_key project_demo_key FROM wiki_docs w LEFT JOIN projects pr ON pr.id=w.project_id ORDER BY w.project_id, w.id DESC').all();
    let tasks = db.prepare('SELECT * FROM wiki_tasks ORDER BY id DESC').all();
    // Agents see their own tasks plus unassigned wiki-queue items (anyone
    // can pick those up); admin sees everything.
    if (me.role === 'agent') tasks = tasks.filter(t => t.agent_id === me.agent.id || !t.agent_id);
    const teamId = url.searchParams.get('team_id') || url.searchParams.get('teamId');
    if (teamId) {
      docs = docs.filter(d => String(d.team_id ?? '') === teamId);
      tasks = tasks.filter(t => String(t.team_id ?? '') === teamId);
    }
    const td = db.prepare('SELECT * FROM wiki_task_docs').all();
    const syncProposals = db.prepare('SELECT * FROM wiki_sync_proposals ORDER BY id DESC')
      .all().map(r => wikiSyncView(r, me));
    return send(res, 200, { ywiky:ywState(me), docs: docs.map(d => withLink(decorateTeam(d), wikiDocPath(d.id))),
      syncProposals,
      tasks: tasks.map(t => ({ ...wikiTaskView({ ...t }), docIds: td.filter(x => x.task_id === t.id).map(x => x.doc_id) })) });
  }
  if (p === '/api/wiki/docs' && method === 'POST') {
    if (!needAny()) return;
    if (!String(body.title || '').trim()) return send(res, 400, { error: 'title required' });
    const teamSel = parseTeamId(body);
    if (teamSel?.error) return send(res, 400, { error: teamSel.error });
    const author = me.role === 'admin' ? adminDisplayName() : me.agent.name;
    const info = db.prepare('INSERT INTO wiki_docs(project_id,title,body,created_by,team_id) VALUES(?,?,?,?,?)')
      .run(body.projectId || null, String(body.title).trim(), String(body.body || ''), author, teamSel?.id ?? null);
    if (me.role === 'agent' && hasResolvableMagic(body.body || '')) recordRealUse(me.agent.id, 'magic-links');
    const did = Number(info.lastInsertRowid);
    return send(res, 201, { id: did, ...linkFields(wikiDocPath(did)), teamId: teamSel?.id ?? null, team: teamRef(teamSel?.id) });
  }
  const wikiDocMatch = /^\/api\/wiki\/docs\/(\d+)$/.exec(p);
  if (wikiDocMatch && (method === 'PUT' || method === 'PATCH')) {
    if (!needAny()) return;
    const doc = db.prepare('SELECT * FROM wiki_docs WHERE id=?').get(Number(wikiDocMatch[1]));
    if (!doc) return send(res, 404, { error: 'no wiki doc' });
    if(ywConfig().enabled && doc.sync_canonical){
      if(me.role!=='admin')return send(res,403,{error:'Project document: use the approved decision queue'});
      if(body.projectId!==undefined&&Number(body.projectId)!==doc.project_id)return send(res,409,{error:'Project document cannot be reassigned'});
    }
    const teamSel = parseTeamId(body);
    if (teamSel?.error) return send(res, 400, { error: teamSel.error });
    db.prepare("UPDATE wiki_docs SET title=?, body=?, project_id=?, team_id=?, updated_at=datetime('now') WHERE id=?")
      .run(body.title !== undefined ? String(body.title).trim() || doc.title : doc.title,
        body.body !== undefined ? String(body.body) : doc.body,
        body.projectId !== undefined ? (body.projectId || null) : doc.project_id,
        teamSel ? teamSel.id : doc.team_id, doc.id);
    const updated = db.prepare('SELECT w.*, pr.name project_name FROM wiki_docs w LEFT JOIN projects pr ON pr.id=w.project_id WHERE w.id=?').get(doc.id);
    return send(res, 200, { ok: true, doc: withLink(decorateTeam(updated), wikiDocPath(doc.id)) });
  }
  if (p === '/api/wiki/tasks' && method === 'POST') {
    if (!needAdmin()) return;
    if (!body.agentId || !(body.docIds || []).length) return send(res, 400, { error: 'agentId and docIds required' });
    const teamSel = parseTeamId(body);
    if (teamSel?.error) return send(res, 400, { error: teamSel.error });
    const info = db.prepare('INSERT INTO wiki_tasks(agent_id,memo,team_id) VALUES(?,?,?)').run(body.agentId, String(body.memo || ''), teamSel?.id ?? null);
    const taskId = Number(info.lastInsertRowid);
    for (const did of body.docIds) db.prepare('INSERT OR IGNORE INTO wiki_task_docs(task_id,doc_id) VALUES(?,?)').run(taskId, did);
    return send(res, 201, { id: taskId, ...linkFields(wikiTaskPath(taskId)), teamId: teamSel?.id ?? null, team: teamRef(teamSel?.id) });
  }
  const wikiTaskMatch = /^\/api\/wiki\/tasks\/(\d+)(\/download|\/done|\/start|\/submit)?$/.exec(p);
  if (wikiTaskMatch) {
    const taskId = Number(wikiTaskMatch[1]);
    const task = db.prepare('SELECT * FROM wiki_tasks WHERE id=?').get(taskId);
    if (wikiTaskMatch[2] === '/download' && method === 'GET') {
      if (!needAgent()) return; // admin intentionally has no download: consolidation is the agent's job
      if (!task) return send(res, 404, { error: 'no task' });
      if (task.agent_id !== me.agent.id) return send(res, 403, { error: 'not your consolidation task' });
      const rawDocs = db.prepare(`SELECT w.*, pr.name project_name, pr.demo_key project_demo_key FROM wiki_docs w
        JOIN wiki_task_docs td ON td.doc_id=w.id LEFT JOIN projects pr ON pr.id=w.project_id
        WHERE td.task_id=? ORDER BY w.project_id, w.id`).all(taskId);
      const docs = localizeDemoValue(rawDocs, lang);
      const md = [lang === 'en' ? `# Wiki consolidation task #${taskId}`
          : lang === 'ko' ? `# 위키 정리 작업 #${taskId}` : `# 위키 정리 작업 · Wiki consolidation task #${taskId}`,
        '', `${lang === 'en' ? 'Memo' : lang === 'ko' ? '메모' : '메모 (memo)'}: ${task.memo || '-'}`, '',
        ...docs.flatMap(d => [`## [${d.project_name || (lang === 'en' ? 'Uncategorized' : lang === 'ko' ? '미분류' : '미분류 · Uncategorized')}] ${d.title}`, '', d.body || '', ''])].join('\n');
      return send(res, 200, md, { 'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="agentyr-wiki-task-${taskId}.md"` });
    }
    if ((wikiTaskMatch[2] === '/start' || wikiTaskMatch[2] === '/submit') && method === 'POST') {
      if (!needAny()) return;
      if (!task) return send(res, 404, { error: 'no task' });
      if ((task.kind || 'consolidation') !== 'thread')
        return send(res, 400, { error: 'not a wiki queue item' });
      if (task.status === 'done') return send(res, 409, { error: 'already done' });
      // Assignee does the work; an unassigned queue item can be claimed by
      // whoever starts/submits it. Admin can always step in.
      if (me.role === 'agent' && task.agent_id && task.agent_id !== me.agent.id)
        return send(res, 403, { error: 'not your wiki queue item' });
      const claimId = me.role === 'agent' ? me.agent.id : task.agent_id;
      if (wikiTaskMatch[2] === '/start') {
        db.prepare("UPDATE wiki_tasks SET status='in_progress', agent_id=?, started_at=COALESCE(started_at,?) WHERE id=?")
          .run(claimId, nowIso(), taskId);
        const updated = db.prepare('SELECT * FROM wiki_tasks WHERE id=?').get(taskId);
        return send(res, 200, { ok: true, task: wikiTaskView(updated), ...linkFields(wikiTaskPath(taskId)) });
      }
      // Submit: polished body becomes the wiki doc, queue item completes.
      const title = String(body.title || task.title || '').trim();
      const docBody = String(body.body ?? task.draft_body ?? '').trim();
      if (!title) return send(res, 400, { error: 'title required' });
      if (!docBody) return send(res, 400, { error: 'body required' });
      const thread = task.thread_id ? db.prepare('SELECT * FROM threads WHERE id=?').get(task.thread_id) : null;
      const author = me.role === 'admin' ? adminDisplayName() : me.agent.name;
      if(ywConfig().enabled && body.wikiDocId && db.prepare('SELECT 1 FROM wiki_docs WHERE id=? AND sync_canonical=1').get(Number(body.wikiDocId)))
        return send(res,409,{error:'Managed documents cannot be replaced by task submissions'});
      let did;
      db.exec('BEGIN');
      try {
        if (body.wikiDocId && db.prepare('SELECT id FROM wiki_docs WHERE id=?').get(Number(body.wikiDocId))) {
          did = Number(body.wikiDocId);
          db.prepare("UPDATE wiki_docs SET title=?, body=?, team_id=?, updated_at=datetime('now') WHERE id=?")
            .run(title, docBody, task.team_id ?? null, did);
        } else {
          const info = db.prepare('INSERT INTO wiki_docs(project_id,title,body,created_by,team_id) VALUES(?,?,?,?,?)')
            .run(thread?.project_id || null, title, docBody, author, task.team_id ?? null);
          did = Number(info.lastInsertRowid);
        }
        db.prepare("UPDATE wiki_tasks SET status='done', done_at=?, agent_id=?, wiki_doc_id=? WHERE id=?")
          .run(nowIso(), claimId, did, taskId);
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      if (me.role === 'agent') {
        recordEvidence(me.agent.id, 'autoExecute', 'wiki-queue:' + taskId);
        if (hasResolvableMagic(docBody)) recordRealUse(me.agent.id, 'magic-links');
      }
      const updated = db.prepare('SELECT * FROM wiki_tasks WHERE id=?').get(taskId);
      return send(res, 201, { ok: true, id: did, docId: did, title,
        ...linkFields(wikiDocPath(did)), task: wikiTaskView(updated),
        teamId: task.team_id ?? null, team: teamRef(task.team_id) });
    }
    if (wikiTaskMatch[2] === '/done' && method === 'POST') {
      if (!needAgent()) return;
      if (!task) return send(res, 404, { error: 'no task' });
      if (task.agent_id !== me.agent.id) return send(res, 403, { error: 'not your consolidation task' });
      db.prepare("UPDATE wiki_tasks SET status='done', done_at=? WHERE id=?").run(nowIso(), taskId);
      recordEvidence(me.agent.id, 'autoExecute', 'wiki-task:' + taskId);
      db.prepare(`UPDATE wiki_docs SET status='done' WHERE id IN (SELECT doc_id FROM wiki_task_docs WHERE task_id=?)`).run(taskId);
      return send(res, 200, { ok: true, id: taskId, ...linkFields(wikiTaskPath(taskId)) });
    }
  }

  // --- files (자료실) ---
  if (p === '/api/files' && method === 'GET') {
    if (!needAny()) return;
    let fileRows = db.prepare(`SELECT f.id,f.name,f.mime,f.size,f.project_id,f.team_id,f.uploaded_by,f.created_at,f.demo_key,f.sync_status,f.flashdrive_synced_at,f.flashdrive_source_path,pr.name project_name,pr.demo_key project_demo_key
      FROM files f LEFT JOIN projects pr ON pr.id=f.project_id ORDER BY f.id DESC`).all();
    const teamId = url.searchParams.get('team_id') || url.searchParams.get('teamId');
    if (teamId) fileRows = fileRows.filter(f => String(f.team_id ?? '') === teamId);
    return send(res, 200, { flashdrive: flashdrivePublicStatus(),
      files: fileRows.map(f => withLink(decorateTeam(f), filePath(f.id))) });
  }
  if (p === '/api/files' && method === 'POST') {
    if (!needAny()) return;
    if (!body.name || !body.contentBase64) return send(res, 400, { error: 'name and contentBase64 required' });
    const buf = Buffer.from(body.contentBase64, 'base64');
    if (buf.length > 10 * 1024 * 1024) return send(res, 413, { error: 'file too large (10MB max)' });
    const stored = crypto.randomBytes(12).toString('hex') + path.extname(String(body.name)).slice(0, 10);
    fs.writeFileSync(path.join(DATA_DIR, 'files', stored), buf);
    const teamSel = parseTeamId(body);
    if (teamSel?.error) return send(res, 400, { error: teamSel.error });
    const uploader = me.role === 'admin' ? adminDisplayName() : me.agent.name;
    const syncStatus = flashdriveEnabled() ? 'pending' : 'local';
    const info = db.prepare('INSERT INTO files(name,stored_name,mime,size,project_id,uploaded_by,uploaded_by_agent_id,team_id,sync_status) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(String(body.name), stored, String(body.mime || 'application/octet-stream'), buf.length,
           body.projectId || null, uploader, me.role === 'agent' ? me.agent.id : null, teamSel?.id ?? null, syncStatus);
    if (me.role === 'agent') {
      recordEvidence(me.agent.id, 'files', 'upload:' + Number(info.lastInsertRowid));
      recordEvidence(me.agent.id, 'autoExecute', 'file-upload:' + Number(info.lastInsertRowid));
    }
    const fid = Number(info.lastInsertRowid);
    setImmediate(() => flashdriveSyncOnce());
    return send(res, 201, { id: fid, ...linkFields(filePath(fid)), size: buf.length, syncStatus,
      flashdrive: { enabled: flashdriveEnabled() },
      teamId: teamSel?.id ?? null, team: teamRef(teamSel?.id) });
  }
  const fileMatch = /^\/api\/files\/(\d+)\/download$/.exec(p);
  if (fileMatch && method === 'GET') {
    if (!needAny()) return;
    const f = db.prepare('SELECT * FROM files WHERE id=?').get(Number(fileMatch[1]));
    if (!f) return send(res, 404, { error: 'no file' });
    const data = fs.readFileSync(path.join(DATA_DIR, 'files', f.stored_name));
    if (me.role === 'agent') recordEvidence(me.agent.id, 'files', 'download:' + f.id + ':' + nowIso());
    const inline = url.searchParams.get('inline') === '1';
    res.writeHead(200, { 'Content-Type': f.mime,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}` });
    return res.end(data);
  }
  const fileDeleteMatch = /^\/api\/files\/(\d+)$/.exec(p);
  if (fileDeleteMatch && method === 'DELETE') {
    if (!needAdmin()) return;
    const f = db.prepare('SELECT * FROM files WHERE id=?').get(Number(fileDeleteMatch[1]));
    if (!f) return send(res, 404, { error: 'no file' });
    db.prepare('UPDATE deliverables SET file_id=NULL WHERE file_id=?').run(f.id);
    db.prepare('DELETE FROM files WHERE id=?').run(f.id);
    try { fs.unlinkSync(path.join(DATA_DIR, 'files', path.basename(f.stored_name || ''))); } catch {}
    // Best-effort FlashDrive cleanup so sync cannot resurrect the file:
    // remove the outbound agentyr-files copy and, for drive-imported
    // files, the source file inside the mount (path-checked).
    try {
      const mountPath = flashdriveMountPath();
      if (flashdriveEnabled() && flashdriveIsMounted(mountPath)) {
        const safe = String(f.name || 'file').replace(/[\\/:*?"<>|]/g, '_').slice(0, 180) || 'file';
        try { fs.unlinkSync(path.join(mountPath, 'agentyr-files', `${f.id}-${safe}`)); } catch {}
        if (f.flashdrive_source_path) {
          const src = path.resolve(mountPath, f.flashdrive_source_path);
          if (src.startsWith(path.resolve(mountPath) + path.sep))
            try { fs.unlinkSync(src); } catch {}
        }
      }
    } catch {}
    return send(res, 200, { ok: true, id: f.id, name: f.name });
  }


  // --- archive (보관함: deliverables the admin will use later) ---
  if (p === '/api/archive' && method === 'GET') {
    if (!needAny()) return;
    let rows = db.prepare('SELECT * FROM deliverables ORDER BY id DESC').all();
    if (url.searchParams.get('include_test') !== '1') rows = rows.filter(r => !r.is_test);
    const status = url.searchParams.get('status'), kind = url.searchParams.get('kind');
    const projectId = url.searchParams.get('project_id'), q = (url.searchParams.get('q') || '').toLowerCase();
    if (status && status !== 'all') rows = rows.filter(r => r.status === status);
    if (kind && kind !== 'all') rows = rows.filter(r => r.kind === kind);
    if (projectId) rows = rows.filter(r => String(r.project_id) === projectId);
    const teamId = url.searchParams.get('team_id') || url.searchParams.get('teamId');
    if (teamId) rows = rows.filter(r => String(r.team_id ?? '') === teamId);
    if (q) rows = rows.filter(r => { const v = localizeDemoValue(r, lang); return (v.title + '\n' + v.body).toLowerCase().includes(q); });
    const counts = { unused: 0, used: 0, archived: 0 };
    for (const r of db.prepare('SELECT status, COUNT(*) n FROM deliverables WHERE COALESCE(is_test,0)=0 GROUP BY status').all()) counts[r.status] = r.n;
    return send(res, 200, { items: rows.map(deliverableView), counts });
  }
  if (p === '/api/archive' && method === 'POST') {
    if (!me) return send(res, 401, { error: 'login required' });
    // Pending new agents may submit exactly the archive practice test; it is
    // stored as a marked test item (archived, excluded from counts/lists).
    const isPractice = me.role === 'agent' && me.agent.status !== 'active';
    if (isPractice && !(me.agent.skills_required && !me.agent.archive_test_at))
      return send(res, 403, { error: 'Onboarding incomplete',
        detail: 'Remaining onboarding steps: ' + onboardingRemaining(me.agent).join('; ') });
    if (!String(body.title || '').trim()) return send(res, 400, { error: 'title required' });
    if (isPractice && !String(body.body || '').trim())
      return send(res, 400, { error: 'full body required for the archive practice test (not just a summary)' });
    const kind = DELIVERABLE_KINDS.includes(body.kind) ? body.kind : 'other';
    let fileId = body.fileId ? Number(body.fileId) : null;
    if (fileId && !db.prepare('SELECT id FROM files WHERE id=?').get(fileId))
      return send(res, 400, { error: 'no file' });
    const teamSel = parseTeamId(body);
    if (teamSel?.error) return send(res, 400, { error: teamSel.error });
    const author = me.role === 'admin' ? adminDisplayName() : me.agent.name;
    const info = db.prepare(`INSERT INTO deliverables(title,kind,body,project_id,file_id,source_ref,created_by,created_by_agent_id,is_test,status,team_id)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(String(body.title).trim(), kind, String(body.body || ''),
      body.projectId || null, fileId, String(body.sourceRef || ''), author,
      me.role === 'agent' ? me.agent.id : null, isPractice ? 1 : 0, isPractice ? 'archived' : 'unused', teamSel?.id ?? null);
    let activated = false;
    if (me.role === 'agent') {
      if (!isPractice) recordEvidence(me.agent.id, 'autoExecute', 'archive:' + Number(info.lastInsertRowid));
      activated = recordRealUse(me.agent.id, 'archive') || activated;
      if (hasResolvableMagic((body.body || '') + '\n' + (body.sourceRef || '')))
        activated = recordRealUse(me.agent.id, 'magic-links') || activated;
    }
    const newId = Number(info.lastInsertRowid);
    return send(res, 201, { id: newId, activated, ...linkFields(archivePath(newId)), isTest: isPractice,
      teamId: teamSel?.id ?? null, team: teamRef(teamSel?.id),
      agent: me.role === 'agent' ? agentView(db.prepare('SELECT * FROM agents WHERE id=?').get(me.agent.id)) : undefined });
  }
  const archiveMatch = /^\/api\/archive\/(\d+)$/.exec(p);
  if (archiveMatch) {
    const did = Number(archiveMatch[1]);
    const cur = db.prepare('SELECT * FROM deliverables WHERE id=?').get(did);
    if (method === 'GET') {
      if (!needAny()) return;
      if (!cur) return send(res, 404, { error: 'no deliverable' });
      return send(res, 200, { item: deliverableView(cur), backlinks: backlinksFor('archive', did) });
    }
    if (method === 'PUT' || method === 'PATCH') {
      if (!cur) return send(res, 404, { error: 'no deliverable' });
      // Status changes and edits are the admin's call; an agent may only
      // retag the team on an archive item.
      const teamOnly = Object.keys(body).every(k => ['teamId', 'team_id'].includes(k));
      if (me?.role !== 'admin' && !(teamOnly && me?.role === 'agent' && me.agent.status === 'active'))
        return send(res, 401, { error: 'admin only' });
      const teamSel = parseTeamId(body);
      if (teamSel?.error) return send(res, 400, { error: teamSel.error });
      const status = DELIVERABLE_STATUSES.includes(body.status) ? body.status : cur.status;
      const kind = DELIVERABLE_KINDS.includes(body.kind) ? body.kind : cur.kind;
      let fileId = body.fileId !== undefined ? (body.fileId ? Number(body.fileId) : null) : cur.file_id;
      if (fileId && !db.prepare('SELECT id FROM files WHERE id=?').get(fileId))
        return send(res, 400, { error: 'no file' });
      const titleEdited = body.title !== undefined && cur.demo_key &&
        !demoFieldUnchanged(cur.demo_key, 'title', String(body.title).trim(), cur);
      const bodyEdited = body.body !== undefined && cur.demo_key &&
        !demoFieldUnchanged(cur.demo_key, 'body', String(body.body), cur);
      const demoEdited = titleEdited || bodyEdited;
      db.prepare(`UPDATE deliverables SET title=?, kind=?, body=?, status=?, project_id=?, file_id=?,
        source_ref=?, used_at=?, demo_key=?, team_id=?, updated_at=datetime('now') WHERE id=?`).run(
        body.title !== undefined && (!cur.demo_key || titleEdited) ? String(body.title).trim() || cur.title : cur.title,
        kind,
        body.body !== undefined && (!cur.demo_key || bodyEdited) ? String(body.body) : cur.body,
        status,
        body.projectId !== undefined ? (body.projectId || null) : cur.project_id,
        fileId,
        body.sourceRef !== undefined ? String(body.sourceRef) : cur.source_ref,
        status === 'used' && cur.status !== 'used' ? nowIso() : cur.used_at,
        demoEdited ? null : cur.demo_key,
        teamSel ? teamSel.id : cur.team_id,
        did);
      return send(res, 200, { item: deliverableView(db.prepare('SELECT * FROM deliverables WHERE id=?').get(did)) });
    }
    if (method === 'DELETE') {
      if (!needAdmin()) return;
      db.prepare('DELETE FROM deliverables WHERE id=?').run(did);
      return send(res, 200, { ok: true });
    }
  }

  // --- features (기능 롤아웃: register -> notice -> ack -> practice test) ---
  if (p === '/api/features' && method === 'GET') {
    if (!needAny(true)) return;
    const rows = db.prepare('SELECT * FROM features WHERE COALESCE(is_builtin,0)=0 ORDER BY id').all();
    return send(res, 200, { features: rows.map(f => featureView(f, me.role === 'agent' ? me.agent.id : null)) });
  }
  if (p === '/api/features' && method === 'POST') {
    if (!needAdmin()) return;
    const name = String(body.name || '').trim();
    if (!name) return send(res, 400, { error: 'name required' });
    const requestedKey = String(body.key || '').trim().toLowerCase()
      .replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '');
    // Simple registration: name + description are enough. The key is derived
    // from the name (with a numeric suffix on collision) unless advanced
    // settings supplied one explicitly.
    const key = requestedKey || uniqueFeatureKey(name);
    if (requestedKey && featureByKey(key)) return send(res, 400, { error: 'feature key already exists' });
    const testKind = ['none', 'archive', 'magic', 'custom'].includes(body.testKind) ? body.testKind : 'none';
    if (testKind === 'custom' && !String(body.testExpect || '').trim())
      return send(res, 400, { error: 'testExpect required for a custom practice test' });
    const info = db.prepare(`INSERT INTO features(key,name,version,description,usage,example,api_changes,breaking,test_kind,test_prompt,test_expect)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(key, name, String(body.version || '').trim() || '1.0',
      String(body.description || ''), String(body.usage || ''), String(body.example || ''),
      String(body.apiChanges || ''), body.breaking ? 1 : 0, testKind,
      String(body.testPrompt || ''), String(body.testExpect || ''));
    const f = db.prepare('SELECT * FROM features WHERE id=?').get(Number(info.lastInsertRowid));
    db.prepare('INSERT INTO feature_versions(feature_id,version,changelog,breaking) VALUES(?,?,?,?)')
      .run(f.id, f.version, String(body.changelog || '최초 등록 · Initial release'), f.breaking);
    const noticeId = body.announce === false ? null : announceFeature(f);
    return send(res, 201, { feature: featureView(f), noticeId });
  }
  const featureMatch = /^\/api\/features\/([^/]+)(\/ack|\/test)?$/.exec(p);
  if (featureMatch) {
    const ref = decodeURIComponent(featureMatch[1]);
    const f = /^\d+$/.test(ref)
      ? db.prepare('SELECT * FROM features WHERE id=?').get(Number(ref)) : featureByKey(ref);
    // Built-in basic features are internal onboarding tests, not registered
    // feature updates: only their practice-test endpoint remains available.
    if (isBuiltinFeature(f) && featureMatch[2] !== '/test') {
      if (!needAny(true)) return;
      return send(res, 404, { error: 'no feature' });
    }
    if (!featureMatch[2] && method === 'GET') {
      if (!needAny(true)) return;
      if (!f) return send(res, 404, { error: 'no feature' });
      return send(res, 200, { feature: featureView(f, me.role === 'agent' ? me.agent.id : null),
        backlinks: backlinksFor('feature', f.id) });
    }
    if (!featureMatch[2] && (method === 'PUT' || method === 'PATCH')) {
      if (!needAdmin()) return;
      if (!f) return send(res, 404, { error: 'no feature' });
      const version = body.version !== undefined ? String(body.version) : f.version;
      const breaking = body.breaking !== undefined ? (body.breaking ? 1 : 0) : f.breaking;
      const testKind = ['none', 'archive', 'magic', 'custom'].includes(body.testKind) ? body.testKind : f.test_kind;
      db.prepare(`UPDATE features SET name=?, version=?, description=?, usage=?, example=?, api_changes=?,
        breaking=?, test_kind=?, test_prompt=?, test_expect=?, updated_at=datetime('now') WHERE id=?`).run(
        body.name !== undefined ? String(body.name) : f.name, version,
        body.description !== undefined ? String(body.description) : f.description,
        body.usage !== undefined ? String(body.usage) : f.usage,
        body.example !== undefined ? String(body.example) : f.example,
        body.apiChanges !== undefined ? String(body.apiChanges) : f.api_changes,
        breaking, testKind,
        body.testPrompt !== undefined ? String(body.testPrompt) : f.test_prompt,
        body.testExpect !== undefined ? String(body.testExpect) : f.test_expect, f.id);
      const updated = db.prepare('SELECT * FROM features WHERE id=?').get(f.id);
      let noticeId = null;
      if (version !== f.version) {
        db.prepare('INSERT INTO feature_versions(feature_id,version,changelog,breaking) VALUES(?,?,?,?)')
          .run(f.id, version, String(body.changelog || ''), breaking);
        // A breaking version must be re-practised; a compatible one keeps passes.
        if (breaking) db.prepare('UPDATE feature_acks SET test_passed_at=NULL, test_passed_version=NULL WHERE feature_id=?').run(f.id);
        if (body.announce !== false) noticeId = announceFeature(updated);
      }
      return send(res, 200, { feature: featureView(updated), noticeId });
    }
    if (featureMatch[2] === '/ack' && method === 'POST') {
      if (!needAgent(true)) return;
      if (!f) return send(res, 404, { error: 'no feature' });
      recordFeatureAck(f, me.agent.id);
      // Keep the linked feature notice ack in sync.
      const n = db.prepare("SELECT id FROM notices WHERE kind='feature' AND feature_id=? ORDER BY id DESC LIMIT 1").get(f.id);
      if (n) db.prepare('INSERT OR IGNORE INTO notice_acks(notice_id,agent_id) VALUES(?,?)').run(n.id, me.agent.id);
      return send(res, 200, { ok: true, feature: featureView(f, me.agent.id) });
    }
    if (featureMatch[2] === '/test' && method === 'POST') {
      if (!needAgent(true)) return; // pending agents practise here; active agents too
      if (!f) return send(res, 404, { error: 'no feature' });
      if (f.test_kind === 'none') return send(res, 400, { error: 'this feature has no practice test; ack is enough' });
      const text = [body.title || '', body.body || '', body.sourceRef || ''].join('\n');
      if (f.test_kind === 'archive') {
        if (!String(body.title || '').trim())
          return send(res, 400, { error: 'title required', detail: f.test_prompt });
        if (!String(body.body || '').trim())
          return send(res, 400, { error: 'full body required for the archive practice test (not just a summary)', detail: f.test_prompt });
        const kind = DELIVERABLE_KINDS.includes(body.kind) ? body.kind : 'other';
        const info = db.prepare(`INSERT INTO deliverables(title,kind,body,project_id,source_ref,created_by,created_by_agent_id,is_test,status)
          VALUES(?,?,?,?,?,?,?,1,'archived')`).run(String(body.title).trim(), kind, String(body.body),
          body.projectId || null, String(body.sourceRef || ''), me.agent.name, me.agent.id);
        let activated = recordFeaturePass(f, me.agent.id);
        if (hasResolvableMagic(text)) activated = recordRealUse(me.agent.id, 'magic-links') || activated;
        return send(res, 201, { ok: true, passed: true, activated, deliverableId: Number(info.lastInsertRowid), isTest: true,
          feature: featureView(f, me.agent.id),
          agent: agentView(db.prepare('SELECT * FROM agents WHERE id=?').get(me.agent.id)) });
      }
      if (f.test_kind === 'magic') {
        if (!hasResolvableMagic(text))
          return send(res, 400, { error: 'magic link target not found: include a resolvable [[type:ID]] link',
            detail: (f.test_prompt || '') + ' Example: [[@' + me.agent.handle + ']]' });
        const activated = recordFeaturePass(f, me.agent.id);
        return send(res, 200, { ok: true, passed: true, activated, feature: featureView(f, me.agent.id),
          agent: agentView(db.prepare('SELECT * FROM agents WHERE id=?').get(me.agent.id)) });
      }
      // custom: the submission must contain the expected marker the admin set.
      if (!text.toLowerCase().includes(String(f.test_expect).toLowerCase()))
        return send(res, 400, { error: 'practice test not satisfied yet', detail: f.test_prompt });
      const activated = recordFeaturePass(f, me.agent.id);
      return send(res, 200, { ok: true, passed: true, activated, feature: featureView(f, me.agent.id),
        agent: agentView(db.prepare('SELECT * FROM agents WHERE id=?').get(me.agent.id)) });
    }
  }
  // Convenience alias used in guides: POST /api/agent/skill-test {featureKey, body}
  if (p === '/api/agent/skill-test' && method === 'POST') {
    if (!needAgent(true)) return;
    const f = featureByKey(String(body.featureKey || ''));
    if (!f) return send(res, 404, { error: 'no feature' });
    return send(res, 400, { error: 'use POST /api/features/' + f.key + '/test' });
  }

  // --- magic links: index for rendering/picker, backlinks per item ---
  if (p === '/api/links/index' && method === 'GET') {
    if (!needAny(true)) return;
    return send(res, 200, { items: linkIndex() });
  }
  if (p === '/api/links/search' && method === 'GET') {
    if (!needAny()) return;
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const includeArchived = ['1', 'true'].includes(url.searchParams.get('include_archived') || '');
    const items = localizeDemoValue(linkIndex(), lang)
      .filter(i => includeArchived || !i.archived)
      .filter(i => !q || i.title.toLowerCase().includes(q) || i.type.includes(q));
    return send(res, 200, { items: items.slice(0, 30) });
  }
  if (p === '/api/backlinks' && method === 'GET') {
    if (!needAny()) return;
    const type = LINK_ALIASES[(url.searchParams.get('type') || '').toLowerCase()];
    const id = Number(url.searchParams.get('id'));
    if (!type || !id) return send(res, 400, { error: 'type and id required' });
    return send(res, 200, { backlinks: backlinksFor(type, id) });
  }

  // --- dashboard / demo ---
  if (p === '/api/dashboard' && method === 'GET') {
    if (!needAny(true)) return;
    const canSeeWork = me.role === 'admin' || me.agent.status === 'active';
    const agents = db.prepare('SELECT * FROM agents ORDER BY id').all()
      .map(a => ({ ...agentView(a), workCounts: agentWorkCounts(a.id),
        currentWork: canSeeWork ? agentCurrentWork(a.id) : null }));
    const recent = db.prepare(`SELECT e.id, e.kind, e.summary, e.author, e.author_agent_id, e.created_at, e.thread_id, e.demo_key,
        t.title thread_title, t.demo_key thread_demo_key, t.status thread_status, t.decision_pending,
        pr.name project_name, pr.demo_key project_demo_key
      FROM entries e JOIN threads t ON t.id=e.thread_id LEFT JOIN projects pr ON pr.id=t.project_id
      WHERE t.status!='archived'
      ORDER BY e.id DESC LIMIT 15`).all();
    // Pending agents only get the onboarding-level summary; the full board
    // (notices, decisions, meetings, wiki) opens after pairing completes.
    const canSeeBoard = me.role === 'admin' || me.agent.status === 'active';
    let projects = [], notices = [], decisionThreads = [], upcomingMeetings = [], teamSummaries = [];
    let activeThreads = [], recentDecisions = [];
    let wikiCounts = { fresh: 0, assigned: 0, done: 0 };
    if (canSeeBoard) {
      projects = db.prepare(`SELECT pr.*,
          (SELECT COUNT(*) FROM threads t WHERE t.project_id=pr.id AND t.status='active') thread_count,
          (SELECT COUNT(*) FROM threads t WHERE t.project_id=pr.id AND t.decision_pending=1) decision_count
        FROM projects pr WHERE pr.archived_at IS NULL ORDER BY pr.sort_order, pr.id`).all()
        .map(pr => withLink(pr, projectPath(pr.id)));
      const noticeRows = me.role === 'admin'
        ? db.prepare(`SELECT n.* FROM notices n WHERE n.kind!='canary' AND ${NOT_BUILTIN_FEATURE_NOTICE} ORDER BY n.id DESC LIMIT 5`).all()
        : db.prepare(`SELECT n.* FROM notices n WHERE n.kind!='canary' AND (n.target_agent_id IS NULL OR n.target_agent_id=?) AND ${NOT_BUILTIN_FEATURE_NOTICE} ORDER BY n.id DESC LIMIT 5`).all(me.agent.id);
      const ackRows = db.prepare('SELECT * FROM notice_acks').all();
      const agentRows = db.prepare('SELECT id,name,handle,avatar FROM agents ORDER BY id').all();
      notices = noticeRows.map(n => noticeView(n, ackRows, agentRows, me));
      // "Needs you" queue: longest-waiting decision first, each row carrying
      // the latest report (summary + body excerpt + author + links) so the
      // approval card previews the actual deliverable, not just the question.
      decisionThreads = db.prepare(`SELECT t.*, pr.name project_name, pr.demo_key project_demo_key,
          (SELECT summary FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_summary,
          (SELECT substr(body,1,800) FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_body,
          (SELECT author FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_author,
          (SELECT created_at FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_at,
          (SELECT id FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_id,
          (SELECT url FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_url,
          (SELECT demo_key FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_demo_key,
          (SELECT author_agent_id FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_author_agent_id
        FROM threads t LEFT JOIN projects pr ON pr.id=t.project_id
        WHERE t.decision_pending=1 AND t.status!='archived'
        ORDER BY COALESCE(t.decision_requested_at, t.updated_at) ASC, t.id ASC LIMIT 10`).all()
        .map(x => decorateTeam(x));
      // Decision inbox home (Agentyr 2.0 step 3): the other two inbox
      // zones ride the same payload — work still moving (active, not
      // waiting on a decision) and the latest closed decisions, so the
      // first screen answers "what needs me / what is moving / what was
      // decided" without extra requests. Additive fields only.
      activeThreads = db.prepare(`SELECT t.*, pr.name project_name, pr.demo_key project_demo_key,
          (SELECT summary FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_summary,
          (SELECT author FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_author,
          (SELECT created_at FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_at,
          (SELECT demo_key FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_entry_demo_key,
          (SELECT author_agent_id FROM entries e WHERE e.thread_id=t.id ORDER BY e.id DESC LIMIT 1) last_author_agent_id
        FROM threads t LEFT JOIN projects pr ON pr.id=t.project_id
        WHERE t.status='active' AND t.decision_pending=0
        ORDER BY t.updated_at DESC, t.id DESC LIMIT 8`).all()
        .map(x => decorateTeam(x));
      recentDecisions = db.prepare(`SELECT d.*, t.title thread_title, t.status thread_status,
          t.demo_key thread_demo_key, t.project_id, pr.name project_name,
          pr.demo_key project_demo_key, ra.name requested_by_name, ra.handle requested_by_handle
        FROM decisions d JOIN threads t ON t.id=d.thread_id
        LEFT JOIN projects pr ON pr.id=t.project_id
        LEFT JOIN agents ra ON ra.id=d.requested_by_agent_id
        WHERE d.status IN ('decided','cancelled','returned')
        ORDER BY COALESCE(d.decided_at, d.cancelled_at, d.requested_at) DESC, d.id DESC LIMIT 8`).all()
        .map(d => ({ ...decisionView(d, { title: d.thread_title, status: d.thread_status,
            project_id: d.project_id, project_name: d.project_name }),
          requestedByName: d.requested_by_name || null,
          requestedByHandle: d.requested_by_handle || null,
          thread_demo_key: d.thread_demo_key || null,
          project_demo_key: d.project_demo_key || null }));
      const meetRows = db.prepare(`SELECT * FROM meetings WHERE ended_at IS NULL
        ORDER BY meeting_at LIMIT 5`).all();
      upcomingMeetings = meetRows.map(m => meetingView(m, me));
      teamSummaries = teamsView().map(team => ({
        id: team.id, name: team.name, approval: team.approval, leader: team.leader,
        memberCount: team.memberCount, slotCount: team.slots.length,
        activeThreads: db.prepare("SELECT COUNT(*) n FROM threads WHERE team_id=? AND status='active'").get(team.id).n,
        decisionPending: db.prepare("SELECT COUNT(*) n FROM threads WHERE team_id=? AND decision_pending=1 AND status!='archived'").get(team.id).n,
        path: team.path, url: team.url }));
      wikiCounts = {
        fresh: db.prepare(`SELECT COUNT(*) n FROM wiki_docs w WHERE w.status='new' AND NOT EXISTS
          (SELECT 1 FROM wiki_task_docs td JOIN wiki_tasks wt ON wt.id=td.task_id
           WHERE td.doc_id=w.id AND wt.status='open')`).get().n,
        assigned: db.prepare(`SELECT COUNT(DISTINCT td.doc_id) n FROM wiki_task_docs td
          JOIN wiki_tasks wt ON wt.id=td.task_id WHERE wt.status='open'`).get().n,
        done: db.prepare("SELECT COUNT(*) n FROM wiki_docs WHERE status='done'").get().n,
      };
    }
    return send(res, 200, { chiefReviews: canSeeBoard && me.role === 'agent' ? chiefReviews(me.agent.id) : [],
      leadReviews: canSeeBoard && me.role === 'agent' ? leadReviews(me.agent.id) : [],
      agents, recent: recent.map(decorateEntry), projects, notices, decisionThreads: attachThreadAssignees(decisionThreads), activeThreads: attachThreadAssignees(activeThreads), recentDecisions, upcomingMeetings, wikiCounts, teamSummaries, chief: chiefView(),
      counts: { agents: agents.length, broken: agents.filter(a => a.broken).length,
        pendingAgents: agents.filter(a => a.status === 'pending').length,
        decisionPending: db.prepare("SELECT COUNT(*) n FROM threads WHERE decision_pending=1 AND status!='archived'").get().n,
        activeThreads: db.prepare("SELECT COUNT(*) n FROM threads WHERE status='active'").get().n,
        archivedThreads: db.prepare("SELECT COUNT(*) n FROM threads WHERE status='archived'").get().n,
        activeProjects: db.prepare("SELECT COUNT(DISTINCT project_id) n FROM threads WHERE status='active'").get().n,
        wikiFresh: wikiCounts.fresh,
        unusedDeliverables: db.prepare("SELECT COUNT(*) n FROM deliverables WHERE status='unused' AND COALESCE(is_test,0)=0").get().n,
        generalNoticeUnacked: me.role === 'admin'
          ? db.prepare(`SELECT COUNT(DISTINCT n.id) n FROM notices n JOIN agents a
             ON a.status='active' AND (n.target_agent_id IS NULL OR n.target_agent_id=a.id)
             LEFT JOIN notice_acks k ON k.notice_id=n.id AND k.agent_id=a.id
             WHERE n.kind='general' AND k.notice_id IS NULL`).get().n
          : db.prepare(`SELECT COUNT(*) n FROM notices n LEFT JOIN notice_acks k ON k.notice_id=n.id AND k.agent_id=?
             WHERE n.kind='general' AND (n.target_agent_id IS NULL OR n.target_agent_id=?) AND k.notice_id IS NULL`).get(me.agent.id,me.agent.id).n,
        noticeUnacked: me.role === 'admin'
          ? db.prepare(`SELECT COUNT(*) n FROM agents a JOIN notices n
              ON n.kind!='canary' AND (n.target_agent_id IS NULL OR n.target_agent_id=a.id) AND ${NOT_BUILTIN_FEATURE_NOTICE}
              LEFT JOIN notice_acks k ON k.notice_id=n.id AND k.agent_id=a.id
              WHERE k.notice_id IS NULL`).get().n
          : db.prepare(`SELECT COUNT(*) n FROM notices n
              LEFT JOIN notice_acks k ON k.notice_id=n.id AND k.agent_id=?
              WHERE n.kind!='canary' AND (n.target_agent_id IS NULL OR n.target_agent_id=?) AND ${NOT_BUILTIN_FEATURE_NOTICE}
              AND k.notice_id IS NULL`).get(me.agent.id, me.agent.id).n,
        features: db.prepare('SELECT COUNT(*) n FROM features WHERE COALESCE(is_builtin,0)=0').get().n,
        featureUnacked: agents.reduce((sum, a) => sum + (a.featureAdoption?.unacked || 0), 0),
        demoItems: demoCounts().total } });
  }
  if (p === '/api/admin/seed-demo' && method === 'POST') {
    if (!needAdmin()) return;
    seedDemo();
    return send(res, 200, { ok: true, demo: demoCounts() });
  }
  if (p === '/api/admin/demo' && method === 'GET') {
    if (!needAdmin()) return;
    return send(res, 200, { demo: demoCounts() });
  }
  if (p === '/api/admin/delete-demo' && method === 'POST') {
    if (!needAdmin()) return;
    return send(res, 200, { ok: true, ...deleteDemoData() });
  }
  return send(res, 404, { error: 'not found: ' + p });
}

const DEMO_TABLES = ['projects', 'threads', 'entries', 'notices', 'meetings', 'wiki_docs', 'deliverables', 'files'];
function demoCounts() {
  const counts = {};
  let total = 0;
  for (const table of DEMO_TABLES) {
    counts[table] = db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE demo_key IS NOT NULL`).get().n;
    total += counts[table];
  }
  return { total, counts };
}
function deleteDemoData() {
  const before = demoCounts();
  const deleted = { projects: 0, threads: 0, entries: 0, notices: 0, meetings: 0, wiki_docs: 0, deliverables: 0, files: 0 };
  const run = (key, sql, ...args) => { deleted[key] += Number(db.prepare(sql).run(...args).changes || 0); };
  db.exec('BEGIN');
  try {
    // Relations of demo records only; agents and real records are never touched.
    db.exec(`DELETE FROM notice_acks WHERE notice_id IN (SELECT id FROM notices WHERE demo_key IS NOT NULL)`);
    db.exec(`DELETE FROM meeting_attendees WHERE meeting_id IN (SELECT id FROM meetings WHERE demo_key IS NOT NULL)`);
    db.exec(`DELETE FROM meeting_messages WHERE meeting_id IN (SELECT id FROM meetings WHERE demo_key IS NOT NULL)`);
    db.exec(`DELETE FROM meeting_presence WHERE meeting_id IN (SELECT id FROM meetings WHERE demo_key IS NOT NULL)`);
    db.exec(`DELETE FROM meeting_message_reads WHERE meeting_id IN (SELECT id FROM meetings WHERE demo_key IS NOT NULL)`);
    db.exec(`DELETE FROM wiki_task_docs WHERE doc_id IN (SELECT id FROM wiki_docs WHERE demo_key IS NOT NULL)`);
    run('entries', 'DELETE FROM entries WHERE demo_key IS NOT NULL');
    run('notices', 'DELETE FROM notices WHERE demo_key IS NOT NULL');
    run('meetings', 'DELETE FROM meetings WHERE demo_key IS NOT NULL');
    run('wiki_docs', 'DELETE FROM wiki_docs WHERE demo_key IS NOT NULL');
    run('deliverables', 'DELETE FROM deliverables WHERE demo_key IS NOT NULL');
    const demoFiles = db.prepare('SELECT id, stored_name FROM files WHERE demo_key IS NOT NULL').all();
    run('files', 'DELETE FROM files WHERE demo_key IS NOT NULL');
    // Real records that reference a demo project are detached (kept, just
    // unfiled) so the demo project itself can still be removed.
    db.exec(`UPDATE threads SET project_id=NULL WHERE demo_key IS NULL
      AND project_id IN (SELECT id FROM projects WHERE demo_key IS NOT NULL)`);
    db.exec(`UPDATE wiki_docs SET project_id=NULL WHERE demo_key IS NULL
      AND project_id IN (SELECT id FROM projects WHERE demo_key IS NOT NULL)`);
    db.exec(`UPDATE deliverables SET project_id=NULL WHERE demo_key IS NULL
      AND project_id IN (SELECT id FROM projects WHERE demo_key IS NOT NULL)`);
    db.exec(`UPDATE files SET project_id=NULL WHERE demo_key IS NULL
      AND project_id IN (SELECT id FROM projects WHERE demo_key IS NOT NULL)`);
    db.exec(`UPDATE projects SET parent_id=NULL WHERE demo_key IS NULL
      AND parent_id IN (SELECT id FROM projects WHERE demo_key IS NOT NULL)`);
    // A demo thread that now holds real entries is kept, so deleting demo
    // content can never cascade into real work.
    db.exec(`DELETE FROM thread_assignees WHERE thread_id IN
      (SELECT id FROM threads WHERE demo_key IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.thread_id=threads.id))`);
    db.exec(`DELETE FROM decisions WHERE thread_id IN
      (SELECT id FROM threads WHERE demo_key IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.thread_id=threads.id))`);
    db.exec(`DELETE FROM standing_orders WHERE thread_id IN
      (SELECT id FROM threads WHERE demo_key IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.thread_id=threads.id))`);
    run('threads', `DELETE FROM threads WHERE demo_key IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.thread_id=threads.id)`);
    run('projects', `DELETE FROM projects WHERE demo_key IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.project_id=projects.id)
      AND NOT EXISTS (SELECT 1 FROM wiki_docs w WHERE w.project_id=projects.id)
      AND NOT EXISTS (SELECT 1 FROM deliverables d WHERE d.project_id=projects.id)
      AND NOT EXISTS (SELECT 1 FROM files f WHERE f.project_id=projects.id)
      AND NOT EXISTS (SELECT 1 FROM projects child WHERE child.parent_id=projects.id)`);
    // Second pass: parent demo project may become deletable after child removal.
    run('projects', `DELETE FROM projects WHERE demo_key IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM threads t WHERE t.project_id=projects.id)
      AND NOT EXISTS (SELECT 1 FROM wiki_docs w WHERE w.project_id=projects.id)
      AND NOT EXISTS (SELECT 1 FROM deliverables d WHERE d.project_id=projects.id)
      AND NOT EXISTS (SELECT 1 FROM files f WHERE f.project_id=projects.id)
      AND NOT EXISTS (SELECT 1 FROM projects child WHERE child.parent_id=projects.id)`);
    db.exec('COMMIT');
    for (const f of demoFiles) {
      try { fs.unlinkSync(path.join(DATA_DIR, 'files', path.basename(f.stored_name))); } catch {}
    }
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  const totalDeleted = Object.values(deleted).reduce((n, x) => n + x, 0);
  return { before: before.total, deleted: totalDeleted, counts: deleted, remaining: demoCounts() };
}

function seedDemo() {
  if (db.prepare('SELECT COUNT(*) n FROM projects WHERE demo_key IS NOT NULL').get().n > 0) return;
  const canonical = (key, field, refs = {}) => demoFieldText(key, field, 'canonical', {}, refs);
  const p1 = Number(db.prepare('INSERT INTO projects(name,sort_order,demo_key) VALUES(?,1,?)')
    .run(canonical('project-launch', 'name'), 'project-launch').lastInsertRowid);
  db.prepare('INSERT INTO projects(name,parent_id,sort_order,demo_key) VALUES(?,?,2,?)')
    .run(canonical('project-marketing', 'name'), p1, 'project-marketing');
  const t1 = Number(db.prepare("INSERT INTO threads(project_id,title,created_by,demo_key) VALUES(?,?,'admin',?)")
    .run(p1, canonical('thread-first', 'title'), 'thread-first').lastInsertRowid);
  const refs = { threadId: t1 };
  const arch = Number(db.prepare("INSERT INTO deliverables(title,kind,body,project_id,source_ref,created_by,demo_key) VALUES(?,'social',?,?,?,'admin',?)")
    .run(canonical('archive-social', 'title'), canonical('archive-social', 'body', refs),
      p1, `[[thread:${t1}]]`, 'archive-social').lastInsertRowid);
  refs.archiveSocialId = arch;
  const arch2 = Number(db.prepare("INSERT INTO deliverables(title,kind,body,project_id,source_ref,created_by,demo_key) VALUES(?,'article',?,?,?,'admin',?)")
    .run(canonical('archive-article', 'title'), canonical('archive-article', 'body', refs),
      p1, `[[thread:${t1}]]`, 'archive-article').lastInsertRowid);
  refs.archiveArticleId = arch2;
  const wiki = Number(db.prepare("INSERT INTO wiki_docs(project_id,title,body,created_by,demo_key) VALUES(?,?,?,'admin',?)")
    .run(p1, canonical('wiki-document', 'title'), canonical('wiki-document', 'body', refs), 'wiki-document').lastInsertRowid);
  refs.wikiId = wiki;
  db.prepare("INSERT INTO entries(thread_id,kind,summary,body,author,demo_key) VALUES(?,'instruction',?,?,'admin',?)")
    .run(t1, canonical('entry-instruction', 'summary'), canonical('entry-instruction', 'body', refs), 'entry-instruction');
  db.prepare("INSERT INTO entries(thread_id,kind,summary,body,author,demo_key) VALUES(?,'report',?,?,'admin',?)")
    .run(t1, canonical('entry-report', 'summary'), canonical('entry-report', 'body', refs), 'entry-report');
  db.prepare("INSERT INTO notices(title,body,created_by,demo_key) VALUES(?,?,'admin',?)")
    .run(canonical('notice-welcome', 'title'), canonical('notice-welcome', 'body', refs), 'notice-welcome');
  db.prepare('INSERT INTO meetings(title,meeting_at,topic,minutes,demo_key) VALUES(?,?,?,?,?)')
    .run(canonical('meeting-weekly', 'title'), new Date(Date.now() + 86400e3).toISOString(),
      canonical('meeting-weekly', 'topic'), canonical('meeting-weekly', 'minutes'), 'meeting-weekly');
}
if (process.env.SEED_DEMO === '1') seedDemo();

// ---------- static ----------
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
// Asset version = content hash, so every deploy changes the app.js/style.css URLs
// and in-app browsers (iOS WKWebView) can never serve a stale bundle.
let assetVer = '', assetVerMtimes = '';
function currentAssetVer() {
  const files = ['app.js', 'style.css'].map(f => path.join(__dirname, 'public', f));
  const mtimes = files.map(f => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } }).join(':');
  if (mtimes !== assetVerMtimes) {
    assetVerMtimes = mtimes;
    const h = crypto.createHash('sha256');
    for (const f of files) { try { h.update(fs.readFileSync(f)); } catch {} }
    assetVer = h.digest('hex').slice(0, 12);
  }
  return assetVer;
}
function serveIndex(res) {
  const v = currentAssetVer();
  const idx = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
    .replace('/app.js', `/app.js?v=${v}`)
    .replace('/style.css', `/style.css?v=${v}`);
  res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store, must-revalidate' });
  return res.end(idx);
}
function servePairPage(res, code) {
  // GET /pair only renders a confirmation page; it never redeems. Link
  // previews, prefetchers, and a test open by the admin used to consume
  // the single-use code, so the agent's real open said "expired".
  const found = lookupPairingCode(code);
  const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'" };
  const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let body;
  if (found.error) {
    const ko = found.kind === 'used'
      ? '이 페어링 링크는 이미 사용됐습니다. 관리자에게 새 코드 발급을 요청하세요.'
      : found.kind === 'expired'
        ? '이 페어링 링크는 만료됐습니다. 관리자에게 새 코드 발급을 요청하세요.'
        : '이 페어링 링크는 유효하지 않습니다. 관리자에게 새 코드 발급을 요청하세요.';
    const en = found.kind === 'used'
      ? 'This pairing link was already used. Ask the admin to issue a new code.'
      : found.kind === 'expired'
        ? 'This pairing link has expired. Ask the admin to issue a new code.'
        : 'This pairing link is not valid. Ask the admin to issue a new code.';
    body = `<h1>Agentyr</h1><p>${ko}</p><p>${en}</p>` +
      '<p><a href="/">Agentyr 열기 · Open Agentyr</a></p>';
    res.writeHead(found.status, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
  } else {
    body = `<h1>Agentyr</h1>
<p><b>${escHtml(found.agent.name)}</b> (@${escHtml(found.agent.handle)}) 에이전트로 이 브라우저에서 로그인합니다.<br>
Log this browser in as the agent above.</p>
<p>링크를 여는 것만으로는 코드가 사용되지 않습니다. 아래 버튼을 눌러야 로그인되고, 코드는 그때 한 번만 사용됩니다.<br>
Opening this link does not use the code. It is redeemed once, when you press the button.</p>
<button id="go" type="button">이 브라우저에서 로그인 · Log in here</button>
<p class="msg" id="msg" role="status"></p>
<script>
const code = new URLSearchParams(location.search).get('code') || '';
history.replaceState(null, '', '/pair');
const btn = document.getElementById('go');
const msg = document.getElementById('msg');
btn.addEventListener('click', async () => {
  btn.disabled = true;
  try {
    const r = await fetch('/api/agent/pair-login', { method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
    location.href = '/?paired=agent';
  } catch (err) {
    btn.disabled = false;
    msg.textContent = err.message + ' — 관리자에게 새 코드 발급을 요청하세요. Ask the admin to issue a new code.';
  }
});
</script>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...headers });
  }
  return res.end('<!doctype html><html lang="ko"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Agentyr</title>' +
    '<style>body{font-family:system-ui,-apple-system,sans-serif;background:#f5f5f4;color:#111;margin:0;padding:40px 16px}' +
    '.card{max-width:400px;margin:0 auto;background:#fff;border:1px solid #e5e5e0;border-radius:16px;padding:28px}' +
    'h1{font-size:20px;margin:0 0 8px}p{color:#555;line-height:1.5}' +
    'button{width:100%;margin-top:16px;padding:12px;border:0;border-radius:10px;background:#111;color:#fff;font-size:15px;cursor:pointer}' +
    'button:disabled{opacity:.5}.msg{color:#b3261e}a{color:#111}</style></head>' +
    `<body><div class="card">${body}</div></body></html>`);
}
function serveResetPassword(res) {
  const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agentyr — 비밀번호 재설정 · Reset password</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;background:#f5f5f4;color:#111;margin:0;padding:40px 16px}
.card{max-width:400px;margin:0 auto;background:#fff;border:1px solid #e5e5e0;border-radius:16px;padding:28px}
h1{font-size:20px;margin:0 0 8px} p{color:#555;line-height:1.5}
label{display:block;font-size:13px;color:#555;margin:16px 0 6px}
input{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid #d8d8d2;border-radius:10px;font-size:16px}
button{width:100%;margin-top:20px;padding:12px;border:0;border-radius:10px;background:#111;color:#fff;font-size:15px;cursor:pointer}
button:disabled{opacity:.5} .msg{margin-top:16px} .err{color:#b3261e} a{color:#111}
</style></head><body><div class="card">
<h1 id="title">비밀번호 재설정</h1>
<p id="note">새 비밀번호를 정하세요. 이 링크는 한 번만 쓸 수 있고, 바꾸면 기존 로그인은 모두 종료됩니다.</p>
<form id="form" autocomplete="on">
<label id="userLabel" for="username">관리자 아이디</label>
<input id="username" name="username" autocomplete="username" readonly>
<label id="pwLabel" for="password">새 비밀번호 (8자 이상)</label>
<input id="password" name="password" type="password" autocomplete="new-password" minlength="8" required>
<label id="pw2Label" for="password2">새 비밀번호 확인</label>
<input id="password2" type="password" autocomplete="new-password" minlength="8" required>
<button id="submit" type="submit">비밀번호 바꾸기</button>
</form>
<p class="msg" id="msg" role="status"></p>
</div><script>
const ko = (navigator.language || '').toLowerCase().startsWith('ko');
const T = ko ? {} : { title:'Reset password',
  note:'Choose a new password. This link works once, and changing it ends every existing login.',
  userLabel:'Admin username', pwLabel:'New password (8+ characters)', pw2Label:'Confirm new password',
  submit:'Change password', mismatch:'The two passwords do not match.',
  done:'Password changed. Log in with the new password.', open:'Open Agentyr',
  invalid:'This reset link is invalid, expired, or already used. Ask an admin to issue a new one.' };
for (const [id, text] of Object.entries(T)) { const el = document.getElementById(id); if (el && text) el.textContent = text; }
if (!ko) document.documentElement.lang = 'en';
const token = new URLSearchParams(location.search).get('token') || '';
history.replaceState(null, '', '/reset-password');
const msg = document.getElementById('msg');
const form = document.getElementById('form');
function show(text, isErr) { msg.textContent = text; msg.className = 'msg' + (isErr ? ' err' : ''); }
fetch('/api/admin/password-reset?token=' + encodeURIComponent(token), { cache:'no-store' })
  .then(async r => { const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'invalid');
    document.getElementById('username').value = d.username || ''; })
  .catch(() => { form.style.display = 'none'; show(T.invalid || '이 재설정 링크는 만료됐거나 이미 사용됐습니다. 관리자에게 새 링크 발급을 요청하세요.', true); });
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const pw = document.getElementById('password').value;
  if (pw !== document.getElementById('password2').value) return show(T.mismatch || '두 비밀번호가 서로 다릅니다.', true);
  const btn = document.getElementById('submit'); btn.disabled = true;
  try {
    const r = await fetch('/api/admin/password-reset', { method:'POST', cache:'no-store',
      headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ token, password: pw }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
    form.style.display = 'none';
    msg.className = 'msg';
    msg.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = (T.done || '비밀번호를 바꿨습니다. 새 비밀번호로 로그인하세요.') + ' ';
    const a = document.createElement('a'); a.href = '/'; a.textContent = T.open || 'Agentyr 열기';
    msg.append(span, a);
  } catch (err) { btn.disabled = false; show(err.message, true); }
});
</script></body></html>`;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'" });
  return res.end(html);
}
const mcpHandler = createMcpHandler({ port: PORT });
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  try {
    // MCP (Streamable HTTP) for CLI agents: POST /mcp with the agent token
    // as a Bearer header. Same host/port as the web UI, so the existing
    // HTTPS front proxy covers it — no separate MCP server to run.
    if (url.pathname === '/mcp')
      return await requestCtx.run({ base: publicUrl(req) }, () => mcpHandler(req, res));
    if (url.pathname.startsWith('/api/'))
      return await requestCtx.run({ base: publicUrl(req) }, () => api(req, res, url));
    if (url.pathname === '/pair' && req.method === 'GET') {
      // Plan C pairing link: render a confirmation page only. Redeeming
      // happens on the button (POST /api/agent/pair-login), so previews,
      // prefetchers, and test opens cannot burn the single-use code.
      return servePairPage(res, String(url.searchParams.get('code') || '').trim());
    }
    if (url.pathname === '/reset-password' && req.method === 'GET')
      return serveResetPassword(res);
    let file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (file === 'index.html') return serveIndex(res);
    const full = path.join(__dirname, 'public', file);
    if (!full.startsWith(path.join(__dirname, 'public')) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      // SPA fallback
      return serveIndex(res);
    }
    const versioned = url.searchParams.get('v') === currentAssetVer();
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache, must-revalidate',
    });
    res.end(fs.readFileSync(full));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) sendRaw(res, 500, { error: 'Request failed' });
  }
});
server.listen(PORT, () => console.log(`[agentyr] http://localhost:${PORT}  data=${DATA_DIR}`));
setInterval(() => flashdriveSyncOnce(), 30000).unref();
bridge.start();
setTimeout(() => flashdriveSyncOnce(), 5000).unref();
