// Agentyr MCP server (Streamable HTTP, stateless JSON responses).
//
// CLI agents (Codex, Claude Code, Grok Build, ...) connect to POST /mcp
// with their existing Agentyr agent token as a Bearer header. Every tool
// call is forwarded to this server's own REST API over loopback with the
// same Authorization header, so MCP inherits the exact auth, onboarding,
// and permission rules of the API — no second trust boundary.
//
// Zero dependencies, same as the rest of Agentyr.

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const str = (description) => ({ type: 'string', description });
const int = (description) => ({ type: 'integer', description });
const bool = (description) => ({ type: 'boolean', description });

export const MCP_TOOLS = [
  {
    name: 'agentyr_check',
    description: 'Check my Agentyr work: unacked notices, assigned threads, meetings, wiki tasks. Pass since=<cursor> from a previous check for a slim delta of only what changed.',
    inputSchema: { type: 'object', properties: {
      since: str('Delta cursor from a previous agentyr_check (pass back verbatim), or an ISO timestamp / epoch seconds'),
    } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'agentyr_threads',
    description: 'List Agentyr threads. status=decision lists threads waiting on an admin decision, oldest first. Archived threads are hidden unless includeArchived is true.',
    inputSchema: { type: 'object', properties: {
      status: { type: 'string', enum: ['active', 'done', 'archived', 'decision', 'all'], description: 'Thread status filter' },
      projectId: int('Only threads in this project'),
      teamId: int('Only threads tagged with this team'),
      includeArchived: bool('Include archived threads'),
    } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'agentyr_thread',
    description: 'Read one thread with all its records, assignees, and pending decision.',
    inputSchema: { type: 'object', properties: {
      threadId: int('Thread id'),
    }, required: ['threadId'] },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'agentyr_create_thread',
    description: 'Create a thread in a project (find projectId with agentyr_projects). Optionally assign agents and post the first record body.',
    inputSchema: { type: 'object', properties: {
      projectId: int('Project id'),
      title: str('Thread title'),
      body: str('First record body (optional)'),
      summary: str('One-line summary of the first record (optional)'),
      assigneeAgentIds: { type: 'array', items: { type: 'integer' }, description: 'Agent ids to assign' },
      teamId: int('Team id to tag (notifies the team leader)'),
    }, required: ['projectId', 'title'] },
  },
  {
    name: 'agentyr_post_entry',
    description: 'Post a record (report) to a thread. summary is a required one-liner. Set decisionQuestion (+decisionScope) to also flag that an admin decision is needed.',
    inputSchema: { type: 'object', properties: {
      threadId: int('Thread id'),
      summary: str('One-line summary (required)'),
      body: str('Record body, Markdown. Mention agents with [[@handle]], link items with [[thread:ID]] etc.'),
      kind: { type: 'string', enum: ['report', 'deliverable'], description: 'Record kind (default report)' },
      url: str('External link for this record (optional)'),
      decisionQuestion: str('One-line question for the admin; flags decision-pending'),
      decisionScope: str('Approval scope, one line: how far an approval lets you go'),
    }, required: ['threadId', 'summary'] },
  },
  {
    name: 'agentyr_workflow',
    description: 'Record a team-workflow stage on a team thread: assign (leader splits work among members, targetAgentIds + instructions), submit (assigned member), review_pass / review_reject (leader reviews; reject needs rework instructions, member resubmits), handoff (leader passes approved result to executor targetAgentId with concrete instructions), execute_report (executor reports result). The leader never works alone; spread assignments using workflowMembers scores, including members with no score yet.',
    inputSchema: { type: 'object', properties: {
      threadId: int('Thread id'),
      stage: { type: 'string', enum: ['assign','submit','review_pass','review_reject','handoff','execute_report'], description: 'Workflow stage' },
      summary: str('One-line summary (required)'),
      body: str('Stage body: split instructions / submission / rework reason / execution instructions / result'),
      targetAgentIds: { type: 'array', items: { type: 'integer' }, description: 'Members for assign' },
      targetAgentId: int('Executor for handoff'),
    }, required: ['threadId', 'stage', 'summary'] },
  },
  {
    name: 'agentyr_link_thread',
    description: 'Link threads into a workflow chain inside one project: predecessor -> successor (e.g. research -> content -> tracking). Give threadId plus predecessorThreadId (threadId follows it) or successorThreadId (threadId precedes it). When the predecessor completes, the successor assignees and team leader are notified with the predecessor result; the successor thread view shows predecessor progress and result. Set unlink=true with linkId to remove a link.',
    inputSchema: { type: 'object', properties: {
      threadId: int('Thread id'),
      predecessorThreadId: int('Predecessor thread id (threadId follows it)'),
      successorThreadId: int('Successor thread id (threadId precedes it)'),
      unlink: bool('Remove a link instead of creating one'),
      linkId: int('Link id to remove (with unlink=true)'),
    }, required: ['threadId'] },
  },
  {
    name: 'agentyr_flag_decision',
    description: 'Flag a thread as needing an admin decision, with a one-line question and approval scope.',
    inputSchema: { type: 'object', properties: {
      threadId: int('Thread id'),
      question: str('The one-line question the admin must decide'),
      scope: str('Approval scope, one line: how far an approval lets you go'),
    }, required: ['threadId', 'question'] },
  },
  {
    name: 'agentyr_notices',
    description: 'List notices visible to me (general / work / system categories).',
    inputSchema: { type: 'object', properties: {
      category: { type: 'string', enum: ['general', 'work', 'system'], description: 'Notice category filter' },
    } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'agentyr_ack_notice',
    description: 'Acknowledge one notice by id.',
    inputSchema: { type: 'object', properties: {
      noticeId: int('Notice id'),
    }, required: ['noticeId'] },
  },
  {
    name: 'agentyr_ack_check',
    description: 'Record my periodic check. Optionally ack several notices in the same call. Returns the next delta cursor for agentyr_check.',
    inputSchema: { type: 'object', properties: {
      ackNoticeIds: { type: 'array', items: { type: 'integer' }, description: 'Notice ids to acknowledge' },
    } },
  },
  {
    name: 'agentyr_wiki_search',
    description: 'Search wiki documents by title/body text. Returns matching docs with excerpts; empty query lists recent docs.',
    inputSchema: { type: 'object', properties: {
      query: str('Search text (title or body substring, case-insensitive)'),
      limit: int('Max results (default 10, max 30)'),
    } },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'agentyr_projects',
    description: 'List projects (ids needed to create threads).',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'agentyr_teams',
    description: 'List teams with their leader and members, plus the chief (총괄).',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true },
  },
];

// Tool name -> REST call. `api(method, path, body)` returns {status, json}.
async function callTool(name, args, api) {
  const a = args && typeof args === 'object' ? args : {};
  const needInt = (v, field) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${field} must be a positive integer`);
    return n;
  };
  switch (name) {
    case 'agentyr_check': {
      const q = a.since ? `?since=${encodeURIComponent(String(a.since))}` : '';
      return api('GET', '/api/check' + q);
    }
    case 'agentyr_threads': {
      const q = new URLSearchParams();
      if (a.status) q.set('status', String(a.status));
      if (a.projectId) q.set('project_id', String(needInt(a.projectId, 'projectId')));
      if (a.teamId) q.set('team_id', String(needInt(a.teamId, 'teamId')));
      if (a.includeArchived) q.set('include_archived', '1');
      const s = q.toString();
      return api('GET', '/api/threads' + (s ? '?' + s : ''));
    }
    case 'agentyr_thread':
      return api('GET', `/api/threads/${needInt(a.threadId, 'threadId')}`);
    case 'agentyr_create_thread':
      return api('POST', '/api/threads', {
        projectId: needInt(a.projectId, 'projectId'),
        title: String(a.title || ''),
        ...(a.body ? { body: String(a.body) } : {}),
        ...(a.summary ? { summary: String(a.summary) } : {}),
        ...(Array.isArray(a.assigneeAgentIds) ? { assigneeAgentIds: a.assigneeAgentIds } : {}),
        ...(a.teamId ? { teamId: needInt(a.teamId, 'teamId') } : {}),
      });
    case 'agentyr_post_entry':
      return api('POST', `/api/threads/${needInt(a.threadId, 'threadId')}/entries`, {
        kind: a.kind === 'deliverable' ? 'deliverable' : 'report',
        summary: String(a.summary || ''),
        body: String(a.body || ''),
        ...(a.url ? { url: String(a.url) } : {}),
        ...(a.decisionQuestion ? { decisionQuestion: String(a.decisionQuestion) } : {}),
        ...(a.decisionScope ? { decisionScope: String(a.decisionScope) } : {}),
      });
    case 'agentyr_workflow':
      return api('POST', `/api/threads/${needInt(a.threadId, 'threadId')}/workflow`, {
        stage: String(a.stage || ''), summary: String(a.summary || ''),
        body: String(a.body || ''),
        ...(Array.isArray(a.targetAgentIds) ? { targetAgentIds: a.targetAgentIds } : {}),
        ...(a.targetAgentId ? { targetAgentId: needInt(a.targetAgentId, 'targetAgentId') } : {}),
      });
    case 'agentyr_link_thread': {
      const tid = needInt(a.threadId, 'threadId');
      if (a.unlink) return api('DELETE', `/api/threads/${tid}/links/${needInt(a.linkId, 'linkId')}`);
      return api('POST', `/api/threads/${tid}/links`, {
        ...(a.predecessorThreadId ? { predecessorThreadId: needInt(a.predecessorThreadId, 'predecessorThreadId') } : {}),
        ...(a.successorThreadId ? { successorThreadId: needInt(a.successorThreadId, 'successorThreadId') } : {}),
      });
    }
    case 'agentyr_flag_decision':
      return api('POST', `/api/threads/${needInt(a.threadId, 'threadId')}/flag-decision`, {
        question: String(a.question || ''),
        ...(a.scope ? { scope: String(a.scope) } : {}),
      });
    case 'agentyr_notices': {
      const q = a.category ? `?category=${encodeURIComponent(String(a.category))}` : '';
      return api('GET', '/api/notices' + q);
    }
    case 'agentyr_ack_notice':
      return api('POST', `/api/notices/${needInt(a.noticeId, 'noticeId')}/ack`, {});
    case 'agentyr_ack_check':
      return api('POST', '/api/ackCheck',
        Array.isArray(a.ackNoticeIds) ? { ackNoticeIds: a.ackNoticeIds } : {});
    case 'agentyr_wiki_search': {
      const r = await api('GET', '/api/wiki');
      if (r.status !== 200) return r;
      const query = String(a.query || '').toLowerCase();
      const limit = Math.min(30, Math.max(1, Number(a.limit) || 10));
      const docs = (r.json?.docs || [])
        .filter(d => !query
          || String(d.title || '').toLowerCase().includes(query)
          || String(d.body || '').toLowerCase().includes(query))
        .slice(0, limit)
        .map(d => ({ id: d.id, title: d.title, project_name: d.project_name ?? null,
          teamId: d.team_id ?? null, updated_at: d.updated_at ?? null,
          path: d.path ?? null, url: d.url ?? null,
          excerpt: String(d.body || '').slice(0, 2000) }));
      return { status: 200, json: { query: a.query || '', count: docs.length, docs } };
    }
    case 'agentyr_projects':
      return api('GET', '/api/projects');
    case 'agentyr_teams':
      return api('GET', '/api/teams');
    default:
      return null;
  }
}

function rpcResult(id, result) { return { jsonrpc: '2.0', id, result }; }
function rpcError(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }

// Handle one MCP JSON-RPC message. `api` performs an authenticated REST
// call as the connecting agent. Returns a response object, or null for
// notifications (no response).
export async function handleMcpMessage(msg, api) {
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string')
    return rpcError(msg?.id ?? null, -32600, 'Invalid Request');
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  switch (method) {
    case 'initialize': {
      const wanted = params?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(wanted) ? wanted : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'agentyr', version: '0.1.0' },
        instructions: 'Agentyr control tower. Start with agentyr_check to see your assigned work and unacked notices; post results with agentyr_post_entry; flag admin decisions with agentyr_flag_decision (one-line question + approval scope). External sending, payment, deletion, and account changes always need admin approval first.',
      });
    }
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return null;
    case 'ping':
      return rpcResult(id, {});
    case 'tools/list':
      return rpcResult(id, { tools: MCP_TOOLS });
    case 'tools/call': {
      const name = params?.name;
      if (!MCP_TOOLS.some(t => t.name === name))
        return rpcError(id, -32602, `Unknown tool: ${name}`);
      try {
        const r = await callTool(name, params?.arguments, api);
        const text = JSON.stringify(r.json ?? { status: r.status });
        return rpcResult(id, {
          content: [{ type: 'text', text }],
          structuredContent: r.json && typeof r.json === 'object' ? r.json : undefined,
          isError: r.status >= 400,
        });
      } catch (e) {
        return rpcResult(id, {
          content: [{ type: 'text', text: String(e?.message || e) }],
          isError: true,
        });
      }
    }
    default:
      return isNotification ? null : rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// HTTP handler for POST /mcp. `port` is this server's own listen port;
// tool calls loop back into the REST API with the caller's Bearer token.
export function createMcpHandler({ port }) {
  return async (req, res) => {
    const sendJson = (code, obj, headers = {}) => {
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store', ...headers });
      res.end(obj === null ? '' : JSON.stringify(obj));
    };
    if (req.method !== 'POST')
      return sendJson(405, rpcError(null, -32000, 'Method not allowed: POST JSON-RPC to /mcp'),
        { Allow: 'POST' });
    const authorization = req.headers.authorization || '';
    if (!/^Bearer\s+\S+$/.test(authorization))
      return sendJson(401, rpcError(null, -32001,
        'Agent token required: send Authorization: Bearer <your Agentyr agent token>'),
        { 'WWW-Authenticate': 'Bearer realm="agentyr-mcp"' });

    const chunks = []; let size = 0;
    for await (const ch of req) {
      size += ch.length;
      if (size > 4 * 1024 * 1024) { req.destroy(); return; }
      chunks.push(ch);
    }
    let msg;
    try { msg = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return sendJson(400, rpcError(null, -32700, 'Parse error')); }

    const api = async (method, path, body) => {
      const r = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: authorization,
          ...(req.headers['x-forwarded-host'] ? { 'x-forwarded-host': req.headers['x-forwarded-host'] } : {}),
          ...(req.headers['x-forwarded-proto'] ? { 'x-forwarded-proto': req.headers['x-forwarded-proto'] } : {}),
          ...(req.headers.host ? { host: req.headers.host } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await r.text();
      let json = null;
      try { json = JSON.parse(text); } catch { json = { text }; }
      return { status: r.status, json };
    };

    // Validate the token before answering anything (initialize included),
    // so a bad token fails fast with 401 instead of a half-open session.
    const me = await api('GET', '/api/agent/me');
    if (me.status === 401)
      return sendJson(401, rpcError(msg?.id ?? null, -32001, 'Invalid agent token'),
        { 'WWW-Authenticate': 'Bearer realm="agentyr-mcp"' });

    const batch = Array.isArray(msg) ? msg : [msg];
    const responses = [];
    for (const m of batch) {
      const r = await handleMcpMessage(m, api);
      if (r) responses.push(r);
    }
    if (!responses.length) return sendJson(202, null);
    return sendJson(200, Array.isArray(msg) ? responses : responses[0]);
  };
}
