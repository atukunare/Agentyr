// Agentyr bridge: run a model-API agent from inside this server.
//
// Some agents have no browser, storage, or scheduler of their own (a Gemini
// app agent, a bare model API). The bridge is their scheduler and hands:
// every interval it checks Agentyr as that agent, and only when there is
// new work (unacked notices, assigned threads with new records, mentions)
// does it call the model API once, post the result back as a thread record,
// and ack the notices. No new work, no model call, no cost.
//
// Providers: "gemini" (Google AI Studio key, generateContent REST) and
// "openai" (any OpenAI-compatible chat/completions endpoint: OpenAI, Grok,
// Claude via a gateway, local models...). The API key is stored only in
// this server's DB and is only ever shown masked (last 4 chars).
//
// Safety: the model only writes thread records. It never sends externally,
// pays, deletes, or changes accounts; anything like that must come back as
// needsDecision, which flags the thread decision-pending for the admin.
// Sensitive values (tokens, passwords, keys, personal data) must not be
// repeated into the model prompt or the report; the standing prompt says
// so, and notice/thread text is truncated before it leaves the server.
import crypto from 'node:crypto';

const PROVIDERS = {
  gemini: { label: 'Gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-2.5-flash' },
  openai: { label: 'OpenAI-compatible', defaultBaseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-4o-mini' },
};

const SAFETY_PROMPT = [
  'You are a bridge agent inside Agentyr, an agent control tower. You have no browser, no files, and no tools: you can only read the work items below and write one report.',
  'Rules:',
  '- Answer in the language of the work item (Korean work gets a Korean report).',
  '- Never send anything externally, pay, delete, or change accounts. If the work needs any of that, or needs the admin to choose, set needsDecision=true with a one-line decisionQuestion and a one-line decisionScope (how far an approval would let you go). Do not claim you did it.',
  '- Never repeat secrets (tokens, passwords, API keys) or personal data, even if they appear in the work items. Refer to them only as "the secret value".',
  '- Do not invent facts, numbers, links, or completed actions. If you cannot verify something from the work items, say so plainly.',
  '- Keep the report useful and short: what you found, what it means, what should happen next.',
  'Reply with ONLY a JSON object, no markdown fences:',
  '{"summary":"one line","body":"the report (markdown ok)","needsDecision":false,"decisionQuestion":"","decisionScope":""}',
].join('\n');

export function initBridge(deps) {
  const { db, nowIso, recordCheck, recordEvidence, requestDecision, notifyMentions } = deps;
  db.exec(`CREATE TABLE IF NOT EXISTS bridge_agents(
    agent_id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'gemini',
    base_url TEXT DEFAULT '',
    api_key TEXT DEFAULT '',
    model TEXT DEFAULT '',
    interval_minutes INTEGER DEFAULT 360,
    daily_cap INTEGER DEFAULT 8,
    role_prompt TEXT DEFAULT '',
    enabled INTEGER DEFAULT 1,
    last_run_at TEXT, last_status TEXT DEFAULT 'never', last_error TEXT DEFAULT '',
    last_call_at TEXT, calls_date TEXT DEFAULT '', calls_today INTEGER DEFAULT 0,
    last_entry_id INTEGER DEFAULT 0, last_notice_id INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))`);
  // Existing bridge rows from an older shape keep working.
  const cols = db.prepare('PRAGMA table_info(bridge_agents)').all().map(r => r.name);
  for (const [col, decl] of [['daily_cap', 'INTEGER DEFAULT 8'], ['last_entry_id', 'INTEGER DEFAULT 0'],
      ['calls_date', "TEXT DEFAULT ''"], ['calls_today', 'INTEGER DEFAULT 0'],
      ['last_call_at', 'TEXT'], ['role_prompt', "TEXT DEFAULT ''"],
      ['last_notice_id', 'INTEGER DEFAULT 0']])
    if (!cols.includes(col)) db.exec(`ALTER TABLE bridge_agents ADD COLUMN ${col} ${decl}`);

  const running = new Set();
  const todayKey = () => new Date().toISOString().slice(0, 10);
  const maskKey = (k) => (k ? '••••' + k.slice(-4) : null);

  function bridgeRow(agentId) {
    return db.prepare(`SELECT b.*, a.name, a.handle, a.role, a.avatar, a.status agent_status,
        a.last_checked_at FROM bridge_agents b JOIN agents a ON a.id=b.agent_id
      WHERE b.agent_id=?`).get(agentId) || null;
  }
  function bridgeView(b) {
    if (!b) return null;
    const callsToday = b.calls_date === todayKey() ? (b.calls_today || 0) : 0;
    return { agentId: b.agent_id, name: b.name, handle: b.handle, role: b.role || '',
      avatar: b.avatar, agentStatus: b.agent_status, provider: b.provider,
      providerLabel: PROVIDERS[b.provider]?.label || b.provider,
      baseUrl: b.base_url || PROVIDERS[b.provider]?.defaultBaseUrl || '',
      model: b.model || PROVIDERS[b.provider]?.defaultModel || '',
      hasApiKey: !!b.api_key, apiKeyMasked: maskKey(b.api_key),
      intervalMinutes: b.interval_minutes || 360, dailyCap: b.daily_cap ?? 8,
      callsToday, rolePrompt: b.role_prompt || '', enabled: !!b.enabled,
      lastRunAt: b.last_run_at || null, lastStatus: b.last_status || 'never',
      lastError: b.last_error || '', lastCallAt: b.last_call_at || null,
      lastCheckedAt: b.last_checked_at || null,
      nextRunAt: b.enabled && b.last_run_at
        ? new Date(new Date(b.last_run_at).getTime() + (b.interval_minutes || 360) * 60000).toISOString()
        : null };
  }
  const listBridges = () => db.prepare(`SELECT b.*, a.name, a.handle, a.role, a.avatar,
      a.status agent_status, a.last_checked_at FROM bridge_agents b
    JOIN agents a ON a.id=b.agent_id ORDER BY b.agent_id`).all().map(bridgeView);

  // The API URL field must hold a URL, never a key. A key pasted there is
  // stored in plain text, shown back in the form, and breaks every call
  // with a URL parse error, so refuse it at save time (create and update).
  const KEY_LIKE = /^(AIza[0-9A-Za-z_-]{10,}|sk-[0-9A-Za-z_-]{10,}|sk-ant-[0-9A-Za-z_-]{10,}|xai-[0-9A-Za-z_-]{10,}|gsk_[0-9A-Za-z_-]{10,}|gh[pousr]_[0-9A-Za-z]{10,}|AKIA[0-9A-Z]{12,})$/;
  function baseUrlError(value) {
    const v = String(value ?? '').trim();
    if (!v) return null; // blank = provider default
    const hint = 'API 주소 칸에는 주소만 넣으세요. 키는 API 키 칸에 넣고, 주소 칸은 비워 두면 기본값을 씁니다. '
      + '(baseUrl must be an http(s) URL, not an API key; leave it blank for the default)';
    if (KEY_LIKE.test(v) || /\s/.test(v)) return hint;
    let u;
    try { u = new URL(v); } catch { return hint; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return hint;
    if (!u.hostname || (!u.hostname.includes('.') && u.hostname !== 'localhost')) return hint;
    // No credentials or key material riding in the URL either.
    if (u.username || u.password) return hint;
    for (const k of u.searchParams.keys())
      if (/^(key|api[_-]?key|token|access[_-]?token)$/i.test(k)) return hint;
    return null;
  }

  function cleanConfig(body, cur = {}) {
    const provider = PROVIDERS[body.provider] ? body.provider : (cur.provider || 'gemini');
    const num = (v, d, lo, hi) => {
      const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : d;
    };
    return { provider,
      baseUrl: String(body.baseUrl ?? cur.base_url ?? '').trim().replace(/\/+$/, '').slice(0, 500),
      model: String(body.model ?? cur.model ?? '').trim().slice(0, 200),
      intervalMinutes: num(body.intervalMinutes ?? cur.interval_minutes, 360, 5, 10080),
      dailyCap: num(body.dailyCap ?? cur.daily_cap, 8, 0, 200),
      rolePrompt: String(body.rolePrompt ?? cur.role_prompt ?? '').slice(0, 4000),
      enabled: body.enabled !== undefined ? !!body.enabled : (cur.enabled !== undefined ? !!cur.enabled : true) };
  }

  function createBridge(body) {
    const name = String(body.name || '').trim();
    const handle = String(body.handle || '').trim().replace(/^@/, '');
    if (!name || !handle) return { status: 400, error: 'name and handle required' };
    if (!/^[A-Za-z0-9_.-]+$/.test(handle)) return { status: 400, error: 'handle: letters, digits, _ . - only' };
    const urlErr = baseUrlError(body.baseUrl);
    if (urlErr) return { status: 400, error: urlErr };
    const cfg = cleanConfig(body);
    const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    const role = String(body.role || '').trim().slice(0, 200);
    const intro = `Bridge agent (${PROVIDERS[cfg.provider].label} API, run by this server every ${cfg.intervalMinutes} minutes).`;
    let agentId;
    let reused = false;
    // Deleting a bridge keeps the agent row (its records stay) with status
    // 'pending', so the handle is still taken. Re-adding the same handle
    // must re-attach the bridge to that agent instead of failing with
    // "handle already exists". Same for a still-pending agent created from
    // a preset. An active non-bridge agent keeps its handle: never hijack.
    const existing = db.prepare('SELECT * FROM agents WHERE lower(handle)=lower(?)').get(handle);
    if (existing) {
      if (bridgeRow(existing.id))
        return { status: 400, error: `bridge already connected for @${existing.handle}; edit it instead of adding again` };
      if (existing.connection_type !== 'bridge' && existing.status === 'active')
        return { status: 400, error: 'handle already exists' };
      agentId = existing.id;
      reused = true;
      db.prepare(`UPDATE agents SET name=?,role=?,status='active',token_hash=NULL,
          connection_type='bridge',interval_minutes=?,capabilities=?,intro=?,
          intro_done=1,canary_ack_at=COALESCE(canary_ack_at,?),
          skills_required=0,self_check_required=0,token_legacy=0 WHERE id=?`)
        .run(name, role || existing.role || '', cfg.intervalMinutes,
          JSON.stringify(['periodic', 'autoExecute']), intro, nowIso(), agentId);
      // Any pairing code / web session from before the delete dies here.
      try { db.prepare('DELETE FROM pairing_codes WHERE agent_id=? AND used_at IS NULL').run(agentId); } catch {}
      try { db.prepare("DELETE FROM web_sessions WHERE role='agent' AND agent_id=?").run(agentId); } catch {}
    } else {
      try {
        const info = db.prepare(`INSERT INTO agents(name,handle,role,avatar,capabilities,status,
            token_hash,connection_type,interval_minutes,intro,intro_done,canary_ack_at,
            skills_required,self_check_required,token_legacy)
          VALUES(?,?,?,?,?,'active',NULL,'bridge',?,?,1,?,0,0,0)`)
          .run(name, handle, role, 'muse',
            JSON.stringify(['periodic', 'autoExecute']), cfg.intervalMinutes,
            intro, nowIso());
        agentId = Number(info.lastInsertRowid);
      } catch { return { status: 400, error: 'handle already exists' }; }
    }
    // Watermarks start at "now": a new bridge must not burn its first model
    // call on every historical broadcast notice and old thread record.
    db.prepare(`INSERT INTO bridge_agents(agent_id,provider,base_url,api_key,model,
        interval_minutes,daily_cap,role_prompt,enabled,last_entry_id,last_notice_id)
      VALUES(?,?,?,?,?,?,?,?,?,COALESCE((SELECT MAX(id) FROM entries),0),
        COALESCE((SELECT MAX(id) FROM notices),0))`)
      .run(agentId, cfg.provider, cfg.baseUrl, apiKey, cfg.model, cfg.intervalMinutes,
        cfg.dailyCap, cfg.rolePrompt, cfg.enabled ? 1 : 0);
    recordCheck(agentId, reused ? 'bridge-reconnected' : 'bridge-created');
    return { status: reused ? 200 : 201, reused, bridge: bridgeView(bridgeRow(agentId)) };
  }

  function updateBridge(agentId, body) {
    const cur = bridgeRow(agentId);
    if (!cur) return { status: 404, error: 'no bridge agent' };
    if (body.baseUrl !== undefined) {
      const urlErr = baseUrlError(body.baseUrl);
      if (urlErr) return { status: 400, error: urlErr };
    }
    const cfg = cleanConfig(body, cur);
    let apiKey = cur.api_key;
    if (body.clearApiKey) apiKey = '';
    else if (typeof body.apiKey === 'string' && body.apiKey.trim()) apiKey = body.apiKey.trim();
    db.prepare(`UPDATE bridge_agents SET provider=?,base_url=?,api_key=?,model=?,
        interval_minutes=?,daily_cap=?,role_prompt=?,enabled=?,updated_at=datetime('now')
      WHERE agent_id=?`)
      .run(cfg.provider, cfg.baseUrl, apiKey, cfg.model, cfg.intervalMinutes, cfg.dailyCap,
        cfg.rolePrompt, cfg.enabled ? 1 : 0, agentId);
    if (body.name !== undefined || body.role !== undefined)
      db.prepare('UPDATE agents SET name=?,role=?,interval_minutes=? WHERE id=?')
        .run(String(body.name ?? cur.name).trim().slice(0, 100) || cur.name,
          String(body.role ?? cur.role ?? '').trim().slice(0, 200), cfg.intervalMinutes, agentId);
    else
      db.prepare('UPDATE agents SET interval_minutes=? WHERE id=?').run(cfg.intervalMinutes, agentId);
    return { status: 200, bridge: bridgeView(bridgeRow(agentId)) };
  }

  // ---- work detection: only genuinely new items trigger a model call ----
  function collectWork(b) {
    const aid = b.agent_id;
    const notices = db.prepare(`SELECT n.* FROM notices n
      LEFT JOIN notice_acks k ON k.notice_id=n.id AND k.agent_id=?
      WHERE (n.target_agent_id IS NULL OR n.target_agent_id=?)
        AND n.kind NOT IN ('canary') AND k.notice_id IS NULL AND n.id>?
      ORDER BY n.id LIMIT 20`).all(aid, aid, b.last_notice_id || 0);
    const threads = db.prepare(`SELECT t.id, t.title, t.status, t.decision_pending
      FROM threads t WHERE t.status='active' AND (
        EXISTS (SELECT 1 FROM thread_assignees ta WHERE ta.thread_id=t.id AND ta.agent_id=?)
        OR (t.team_id IS NOT NULL
          AND EXISTS (SELECT 1 FROM teams tm WHERE tm.id=t.team_id AND tm.leader_agent_id=?)
          AND NOT EXISTS (SELECT 1 FROM thread_assignees ta3 WHERE ta3.thread_id=t.id)))
      ORDER BY t.updated_at DESC LIMIT 10`).all(aid, aid);
    const threadWork = [];
    let maxEntryId = b.last_entry_id || 0;
    for (const t of threads) {
      const entries = db.prepare(`SELECT id,kind,summary,body,author,author_agent_id,created_at
        FROM entries WHERE thread_id=? AND id>? ORDER BY id LIMIT 10`)
        .all(t.id, b.last_entry_id || 0);
      const fresh = entries.filter(e => e.author_agent_id !== aid);
      for (const e of entries) maxEntryId = Math.max(maxEntryId, e.id);
      if (fresh.length) threadWork.push({ thread: t, entries: fresh });
    }
    const wikiTasks = db.prepare(`SELECT * FROM wiki_tasks WHERE agent_id=?
      AND status IN ('open','in_progress') ORDER BY id LIMIT 5`).all(aid);
    return { notices, threadWork, wikiTasks, maxEntryId,
      hasWork: notices.length > 0 || threadWork.length > 0 || wikiTasks.length > 0 };
  }

  function buildPrompt(b, work) {
    const clip = (s, n) => String(s || '').slice(0, n);
    const parts = [];
    if (b.role_prompt) parts.push('Your role:\n' + clip(b.role_prompt, 2000));
    if (work.threadWork.length) {
      parts.push('Assigned threads with new records:');
      for (const { thread, entries } of work.threadWork) {
        parts.push(`\n[Thread ${thread.id}] ${clip(thread.title, 200)}`);
        for (const e of entries)
          parts.push(`- (${e.kind}, ${clip(e.author, 60)}) ${clip(e.summary, 300)}\n${clip(e.body, 3000)}`);
      }
    }
    if (work.notices.length) {
      parts.push('\nNew notices:');
      for (const n of work.notices)
        parts.push(`- [Notice ${n.id}] ${clip(n.title, 300)}\n${clip(n.body, 1500)}`);
    }
    if (work.wikiTasks.length) {
      parts.push('\nWiki queue items assigned to you (you cannot edit the wiki directly; report what should go in):');
      for (const w of work.wikiTasks)
        parts.push(`- [Wiki task ${w.id}] ${clip(w.title || w.memo, 300)}\n${clip(w.memo, 1500)}`);
    }
    parts.push('\nWrite your report now. If several threads need answers, cover each under its own heading in the body.');
    return parts.join('\n');
  }

  async function callModel(b, prompt) {
    const base = (b.base_url || PROVIDERS[b.provider].defaultBaseUrl).replace(/\/+$/, '');
    const model = b.model || PROVIDERS[b.provider].defaultModel;
    const timeout = AbortSignal.timeout(Number(process.env.BRIDGE_MODEL_TIMEOUT_MS || 120000));
    let r, data;
    if (b.provider === 'gemini') {
      r = await fetch(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', signal: timeout,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': b.api_key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SAFETY_PROMPT }] },
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.3, maxOutputTokens: 4096,
            responseMimeType: 'application/json' } }) });
      data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error('Gemini HTTP ' + r.status + ': ' +
        String(data?.error?.message || data?.error?.status || '').slice(0, 200));
      const text = (data?.candidates?.[0]?.content?.parts || [])
        .map(p => p.text || '').join('').trim();
      if (!text) throw new Error('Gemini returned no text' +
        (data?.promptFeedback?.blockReason ? ' (blocked: ' + data.promptFeedback.blockReason + ')' : ''));
      return text;
    }
    // OpenAI-compatible chat/completions.
    r = await fetch(`${base}/chat/completions`, {
      method: 'POST', signal: timeout,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + b.api_key },
      body: JSON.stringify({ model, temperature: 0.3, max_tokens: 4096,
        messages: [{ role: 'system', content: SAFETY_PROMPT },
          { role: 'user', content: prompt }] }) });
    data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Model HTTP ' + r.status + ': ' +
      String(data?.error?.message || '').slice(0, 200));
    const text = String(data?.choices?.[0]?.message?.content || '').trim();
    if (!text) throw new Error('Model returned no text');
    return text;
  }

  function parseReport(text) {
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    try {
      const j = JSON.parse(cleaned);
      if (j && (j.body || j.summary))
        return { summary: String(j.summary || '').slice(0, 300),
          body: String(j.body || j.summary || ''),
          needsDecision: !!j.needsDecision,
          decisionQuestion: String(j.decisionQuestion || '').slice(0, 300),
          decisionScope: String(j.decisionScope || '').slice(0, 300) };
    } catch {}
    const firstLine = cleaned.split('\n').find(l => l.trim()) || 'Bridge report';
    return { summary: firstLine.replace(/^#+\s*/, '').slice(0, 200), body: cleaned,
      needsDecision: false, decisionQuestion: '', decisionScope: '' };
  }

  function setStatus(agentId, status, error = '') {
    db.prepare(`UPDATE bridge_agents SET last_run_at=?,last_status=?,last_error=?,
        updated_at=datetime('now') WHERE agent_id=?`)
      .run(nowIso(), status, String(error || '').slice(0, 300), agentId);
  }

  // One bridge cycle. Returns a plain result object; never throws.
  async function runBridge(agentId, { force = false } = {}) {
    const b = bridgeRow(agentId);
    if (!b) return { ok: false, status: 'missing', error: 'no bridge agent' };
    if (running.has(agentId)) return { ok: false, status: 'running' };
    if (!b.enabled && !force) return { ok: true, status: 'disabled', called: false };
    running.add(agentId);
    try {
      recordCheck(agentId, 'bridge-check');
      const work = collectWork(b);
      if (!work.hasWork) {
        setStatus(agentId, 'no_work');
        return { ok: true, status: 'no_work', called: false,
          notices: 0, threads: 0, bridge: bridgeView(bridgeRow(agentId)) };
      }
      if (!b.api_key) {
        setStatus(agentId, 'no_key', 'API key not saved yet');
        return { ok: false, status: 'no_key', called: false,
          notices: work.notices.length, threads: work.threadWork.length,
          error: 'API key not saved yet', bridge: bridgeView(bridgeRow(agentId)) };
      }
      const callsToday = b.calls_date === todayKey() ? (b.calls_today || 0) : 0;
      if ((b.daily_cap ?? 8) > 0 && callsToday >= b.daily_cap) {
        setStatus(agentId, 'daily_cap', `daily cap ${b.daily_cap} reached`);
        return { ok: false, status: 'daily_cap', called: false,
          notices: work.notices.length, threads: work.threadWork.length,
          error: 'daily call cap reached', bridge: bridgeView(bridgeRow(agentId)) };
      }
      const text = await callModel(b, buildPrompt(b, work));
      const report = parseReport(text);
      db.prepare(`UPDATE bridge_agents SET calls_date=?,calls_today=?,last_call_at=? WHERE agent_id=?`)
        .run(todayKey(), callsToday + 1, nowIso(), agentId);
      // Post the report: into each worked thread (first thread gets the full
      // report; extra threads get the same report so assignees see it there),
      // or, for notice/wiki-only work, into a thread the notice points at if
      // any, otherwise just ack and keep the report in the status line.
      const targetThreadIds = work.threadWork.map(w => w.thread.id);
      if (!targetThreadIds.length) {
        for (const n of work.notices) {
          const m = /\[\[thread:(\d+)\]\]/.exec(n.body || '');
          if (m && db.prepare("SELECT id FROM threads WHERE id=? AND status='active'").get(Number(m[1])))
            { targetThreadIds.push(Number(m[1])); break; }
        }
      }
      const entryIds = [];
      for (const tid of targetThreadIds.slice(0, 3)) {
        const info = db.prepare(`INSERT INTO entries(thread_id,kind,summary,body,author,
            author_agent_id,mentions_notified) VALUES(?,'report',?,?,?,?,1)`)
          .run(tid, report.summary || 'Bridge report', report.body, b.name, agentId);
        const eid = Number(info.lastInsertRowid);
        entryIds.push(eid);
        db.prepare("UPDATE threads SET updated_at=datetime('now') WHERE id=?").run(tid);
        recordEvidence(agentId, 'autoExecute', 'entry:' + eid);
        try {
          notifyMentions({ threadId: tid, authorName: b.name, authorAgentId: agentId,
            summary: report.summary, text: report.body, entryId: eid });
        } catch {}
        if (report.needsDecision && (report.decisionQuestion || report.summary))
          requestDecision(tid, { question: report.decisionQuestion || report.summary,
            scope: report.decisionScope || '', requestedByAgentId: agentId });
      }
      // Ack every notice we consumed, and advance the entry watermark past
      // everything we saw (including our own new records).
      for (const n of work.notices) {
        db.prepare('INSERT OR IGNORE INTO notice_acks(notice_id,agent_id) VALUES(?,?)')
          .run(n.id, agentId);
        recordEvidence(agentId, 'autoExecute', 'notice-ack:' + n.id);
        if (n.kind === 'feature' && n.feature_id) {
          const f = db.prepare('SELECT * FROM features WHERE id=?').get(n.feature_id);
          if (f) db.prepare(`INSERT INTO feature_acks(feature_id,agent_id,acked_at,acked_version)
              VALUES(?,?,?,?) ON CONFLICT(feature_id,agent_id) DO UPDATE SET
              acked_at=excluded.acked_at, acked_version=excluded.acked_version`)
            .run(f.id, agentId, nowIso(), f.version);
        }
      }
      const maxEntry = db.prepare('SELECT COALESCE(MAX(id),0) m FROM entries').get().m;
      const maxNotice = work.notices.reduce((m, n) => Math.max(m, n.id), b.last_notice_id || 0);
      db.prepare('UPDATE bridge_agents SET last_entry_id=?,last_notice_id=? WHERE agent_id=?')
        .run(Math.max(work.maxEntryId, maxEntry), maxNotice, agentId);
      setStatus(agentId, report.needsDecision ? 'decision' : 'reported');
      return { ok: true, status: report.needsDecision ? 'decision' : 'reported', called: true,
        notices: work.notices.length, threads: work.threadWork.length,
        entryIds, summary: report.summary, bridge: bridgeView(bridgeRow(agentId)) };
    } catch (e) {
      // Work stays unacked / watermark unmoved, so the next cycle retries.
      setStatus(agentId, 'error', e?.message || e);
      return { ok: false, status: 'error', called: false,
        error: String(e?.message || e).slice(0, 300), bridge: bridgeView(bridgeRow(agentId)) };
    } finally { running.delete(agentId); }
  }

  // Connection test: one tiny model call, counted against the daily cap.
  async function testBridge(agentId) {
    const b = bridgeRow(agentId);
    if (!b) return { ok: false, status: 'missing', error: 'no bridge agent' };
    if (!b.api_key) return { ok: false, status: 'no_key', error: 'API key not saved yet',
      bridge: bridgeView(b) };
    try {
      const text = await callModel(b, 'Reply with the JSON object {"summary":"ok","body":"ok","needsDecision":false,"decisionQuestion":"","decisionScope":""} and nothing else.');
      const callsToday = b.calls_date === todayKey() ? (b.calls_today || 0) : 0;
      db.prepare('UPDATE bridge_agents SET calls_date=?,calls_today=?,last_call_at=? WHERE agent_id=?')
        .run(todayKey(), callsToday + 1, nowIso(), agentId);
      setStatus(agentId, 'connected');
      return { ok: true, status: 'connected', reply: text.slice(0, 120),
        bridge: bridgeView(bridgeRow(agentId)) };
    } catch (e) {
      setStatus(agentId, 'error', e?.message || e);
      return { ok: false, status: 'error', error: String(e?.message || e).slice(0, 300),
        bridge: bridgeView(bridgeRow(agentId)) };
    }
  }

  function dueBridges() {
    return db.prepare(`SELECT agent_id, interval_minutes, last_run_at FROM bridge_agents
      WHERE enabled=1`).all().filter(b => !b.last_run_at ||
        Date.now() - new Date(b.last_run_at).getTime() >= (b.interval_minutes || 360) * 60000);
  }
  let ticking = false;
  async function tick() {
    if (ticking) return;
    ticking = true;
    try { for (const b of dueBridges()) await runBridge(b.agent_id); }
    catch {} finally { ticking = false; }
  }
  function start() {
    const tickMs = Number(process.env.BRIDGE_TICK_MS || 60000);
    setInterval(() => { tick(); }, tickMs).unref();
    // First cycle shortly after boot so a fresh bridge does not wait a
    // whole interval for its first check (still no call without work).
    setTimeout(() => { tick(); }, Number(process.env.BRIDGE_FIRST_TICK_MS || 15000)).unref();
  }

  // Admin API. Returns true when the path was handled.
  async function handleApi({ p, method, body, send, needAdmin }) {
    if (!p.startsWith('/api/admin/bridges')) return false;
    if (!needAdmin()) return true;
    if (p === '/api/admin/bridges' && method === 'GET') {
      send(200, { bridges: listBridges(),
        providers: Object.entries(PROVIDERS).map(([id, v]) => ({ id, ...v })) });
      return true;
    }
    if (p === '/api/admin/bridges' && method === 'POST') {
      const r = createBridge(body || {});
      send(r.status, r.error ? { error: r.error } : { ok: true, reused: !!r.reused, bridge: r.bridge });
      return true;
    }
    const m = /^\/api\/admin\/bridges\/(\d+)(\/run|\/test)?$/.exec(p);
    if (!m) { send(404, { error: 'no such bridge route' }); return true; }
    const agentId = Number(m[1]);
    if (!m[2] && method === 'PUT') {
      const r = updateBridge(agentId, body || {});
      send(r.status, r.error ? { error: r.error } : { ok: true, bridge: r.bridge });
      return true;
    }
    if (!m[2] && method === 'DELETE') {
      const b = bridgeRow(agentId);
      if (!b) { send(404, { error: 'no bridge agent' }); return true; }
      // Remove the bridge config and deactivate the agent; its records stay.
      // Re-adding the same handle later re-attaches to this agent row
      // (createBridge), so delete never locks the handle away.
      db.prepare('DELETE FROM bridge_agents WHERE agent_id=?').run(agentId);
      db.prepare("UPDATE agents SET status='pending', token_hash=NULL WHERE id=?").run(agentId);
      db.prepare('DELETE FROM web_sessions WHERE role=? AND agent_id=?').run('agent', agentId);
      send(200, { ok: true });
      return true;
    }
    if (m[2] === '/run' && method === 'POST') {
      const r = await runBridge(agentId, { force: true });
      send(r.status === 'missing' ? 404 : 200, r);
      return true;
    }
    if (m[2] === '/test' && method === 'POST') {
      const r = await testBridge(agentId);
      send(r.status === 'missing' ? 404 : 200, r);
      return true;
    }
    send(405, { error: 'method not allowed' });
    return true;
  }

  return { handleApi, runBridge, testBridge, listBridges, start,
    _internals: { collectWork, parseReport, bridgeRow, bridgeView } };
}
