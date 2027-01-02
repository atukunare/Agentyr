// End-to-end smoke test: boots the server on a temp port/data dir and
// asserts the full pairing -> work flow. Run: node scripts/smoke-test.mjs
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 18987;
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentyr-test-'));
let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
}
async function req(method, p, { token, cookie, body, headers, redirect } = {}) {
  const r = await fetch(BASE + p, { method, redirect: redirect || 'follow',
    headers: { 'Content-Type': 'application/json', ...(headers || {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(cookie ? { Cookie: cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  const text = await r.text();
  let json; try { json = JSON.parse(text); } catch { json = null; }
  return { status: r.status, json, text, setCookie: r.headers.get('set-cookie') || '',
    location: r.headers.get('location') || '',
    cacheControl: r.headers.get('cache-control') || '' };
}

// Mock FlashDrive API for the connection-test checks.
const fdMock = http.createServer((req, res) => {
  const ok = req.url === '/v1/sdk/context' &&
    req.headers.authorization === 'Bearer fd-test-key-1234' &&
    /^agentyr\//.test(req.headers['flashdrive-client'] || '');
  res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(ok
    ? { workspace_id: 'ws-1', permission: 'read_write', default_drive_id: 'drv-1' }
    : { error: { code: 'invalid_credentials', message: 'bad key' } }));
});
await new Promise(r => fdMock.listen(18990, '127.0.0.1', r));
// Mock model APIs for the bridge checks (Gemini generateContent +
// OpenAI-compatible chat/completions). Counts calls so tests can prove
// "no new work = no model call".
let bridgeModelCalls = 0;
const bridgeMock = http.createServer((req, res) => {
  let raw = '';
  req.on('data', c => { raw += c; });
  req.on('end', () => {
    bridgeModelCalls++;
    const decide = raw.includes('DECIDE_ME');
    const report = JSON.stringify({ summary: decide ? '결정 필요 보고' : '브리지 보고 완료',
      body: decide ? '외부 발송이 필요해 결정이 필요합니다.' : '조사 결과를 정리했습니다.',
      needsDecision: decide,
      decisionQuestion: decide ? '외부로 발송할까요?' : '',
      decisionScope: decide ? '승인하면 1건 발송' : '' });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.includes(':generateContent')) {
      const okKey = req.headers['x-goog-api-key'] === 'gemini-test-key-7777';
      if (!okKey) { res.writeHead(401); return res.end(JSON.stringify({ error: { message: 'bad key' } })); }
      return res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text: report }] } }] }));
    }
    if (req.url.endsWith('/chat/completions')) {
      const okKey = req.headers.authorization === 'Bearer openai-test-key-8888';
      if (!okKey) { res.writeHead(401); return res.end(JSON.stringify({ error: { message: 'bad key' } })); }
      return res.end(JSON.stringify({ choices: [{ message: { content: report } }] }));
    }
    res.writeHead(404); res.end('{}');
  });
});
await new Promise(r => bridgeMock.listen(18991, '127.0.0.1', r));
const server = spawn('node', ['server.js'], { cwd: root, env: { ...process.env,
  PORT: String(PORT), DATA_DIR: dataDir, ADMIN_PASSWORD: 'test-password',
  FLASHDRIVE_API_BASE: 'http://127.0.0.1:18990', FLASHDRIVE_SYNC_ALLOW_UNMOUNTED: '1',
  FLASHDRIVE_IMPORT_MIN_AGE_MS: '0', BRIDGE_TICK_MS: '3600000', BRIDGE_FIRST_TICK_MS: '3600000' }, stdio: ['ignore', 'pipe', 'pipe'] });
server.stderr.on('data', d => process.stderr.write('[server] ' + d));
try {
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 200));
  }
  // admin login
  let r = await req('POST', '/api/admin/login', { body: { password: 'wrong' } });
  check('admin login rejects wrong password', r.status === 401);
  r = await req('POST', '/api/admin/login', { body: { password: 'test-password' } });
  check('admin login ok', r.status === 200 && r.setCookie.includes('agentyr_admin'));
  let admin = r.setCookie.split(';')[0];

  // first-run onboarding on an empty DB
  r = await req('GET', '/api/me', { cookie: admin });
  check('empty DB: first-run onboarding needed + host-based public URL',
    r.json.onboarding.needed === true && r.json.onboarding.agentCount === 0 &&
    r.json.onboarding.profileSet === false && r.json.avatar === 'person' && r.json.publicUrl === BASE, JSON.stringify(r.json));
  r = await req('PUT', '/api/admin/profile', { cookie: admin, body: { name: 'Park', avatar: 'mascot' } });
  check('onboarding step 1: admin profile saved', r.status === 200 && r.json.onboarding.profileSet === true);
  r = await req('GET', '/api/me', { cookie: admin });
  check('onboarding still needed until first agent exists', r.json.onboarding.needed === true);

  // admin accounts: first account created in onboarding (env-password
  // session), then username login; no self-registration.
  check('fresh install starts with no admin account', r.json.admin === null && r.json.onboarding.adminAccount === false);
  r = await req('POST', '/api/admin/accounts', { body: { username: 'intruder', name: 'X', password: 'long-enough-1' } });
  check('admin account creation requires admin login', r.status === 401);
  r = await req('POST', '/api/admin/accounts', { cookie: admin, body: { username: 'park', name: 'Park', password: 'short' } });
  check('admin account rejects short password', r.status === 400);
  r = await req('POST', '/api/admin/accounts', { cookie: admin, body: { username: 'park', name: 'Park', password: 'park-pass-123' } });
  check('first admin account created in onboarding, session upgraded',
    r.status === 201 && r.json.account.username === 'park' && r.setCookie.includes('agentyr_admin'), JSON.stringify(r.json));
  admin = r.setCookie.split(';')[0];
  r = await req('GET', '/api/me', { cookie: admin });
  check('me carries admin account', r.json.admin?.username === 'park' && r.json.name === 'Park' && r.json.onboarding.adminAccount === true);
  check('first admin account needs no forced password change', r.json.admin.mustChangePassword === false);
  r = await req('POST', '/api/admin/login', { body: { password: 'test-password' } });
  check('env password no longer logs in once account exists', r.status === 401);
  r = await req('POST', '/api/admin/login', { body: { username: 'park', password: 'wrong-pass-1' } });
  check('admin account login rejects wrong password', r.status === 401);
  r = await req('POST', '/api/admin/login', { body: { username: 'PARK', password: 'park-pass-123' } });
  check('admin account login by username (case-insensitive)', r.status === 200 && r.json.admin.username === 'park');
  r = await req('POST', '/api/admin/accounts', { cookie: admin, body: { username: 'park', name: 'Dup', password: 'long-enough-1' } });
  check('duplicate admin username rejected', r.status === 409);
  r = await req('POST', '/api/admin/accounts', { cookie: admin, body: { username: 'second', name: 'Second Admin', password: 'second-pass-1' } });
  check('existing admin creates second admin', r.status === 201 && r.json.account.name === 'Second Admin');
  const secondId = r.json.account.id;
  r = await req('POST', '/api/admin/login', { body: { username: 'second', password: 'second-pass-1' } });
  const secondAdmin = r.setCookie.split(';')[0];
  check('second admin logs in', r.status === 200);
  // temporary password: forced change before anything else opens
  check('account created by another admin must change password',
    r.json.admin.mustChangePassword === true, JSON.stringify(r.json));
  r = await req('GET', '/api/me', { cookie: secondAdmin });
  check('me reports the forced password change', r.status === 200 && r.json.admin.mustChangePassword === true);
  r = await req('GET', '/api/dashboard', { cookie: secondAdmin });
  check('forced change blocks other screens', r.status === 403 && r.json.code === 'must_change_password');
  r = await req('GET', '/api/admin/accounts', { cookie: secondAdmin });
  check('forced change blocks the account list', r.status === 403 && r.json.code === 'must_change_password');
  r = await req('GET', '/api/dashboard', { cookie: secondAdmin, headers: { 'x-agentyr-mode': 'agent' } });
  check('forced change blocks the agent preview too', r.status === 403 && r.json.code === 'must_change_password');
  r = await req('PUT', `/api/admin/accounts/${secondId}`, { cookie: secondAdmin, body: { name: 'Sneaky' } });
  check('forced change allows only the password change', r.status === 403 && r.json.code === 'must_change_password');
  r = await req('PUT', `/api/admin/accounts/${secondId}`, { cookie: secondAdmin, body: { currentPassword: 'second-pass-1', password: 'second-pass-1' } });
  check('forced change rejects keeping the temporary password', r.status === 400);
  r = await req('PUT', `/api/admin/accounts/${secondId}`, { cookie: secondAdmin, body: { currentPassword: 'second-pass-1', password: 'second-pass-1b' } });
  check('forced password change succeeds and clears the flag',
    r.status === 200 && r.json.account.mustChangePassword === false, JSON.stringify(r.json));
  r = await req('GET', '/api/admin/accounts', { cookie: secondAdmin });
  check('admin account list shows both, marks self',
    r.json.accounts.length === 2 && r.json.accounts.find(a => a.username === 'second')?.isMe === true &&
    !JSON.stringify(r.json).includes('password'), JSON.stringify(r.json));
  // author display: second admin's record carries their name + account id
  r = await req('POST', '/api/projects', { cookie: secondAdmin, body: { name: 'Admin Accounts' } });
  const aaProj = r.json.id;
  r = await req('POST', '/api/threads', { cookie: secondAdmin, body: { projectId: aaProj, title: 'second admin thread', body: 'hello from second' } });
  const aaThread = r.json.id;
  r = await req('GET', `/api/threads/${aaThread}`, { cookie: admin });
  check('thread/entry author is the acting admin account',
    r.json.thread.created_by === 'Second Admin' && r.json.thread.created_by_admin_id === secondId &&
    r.json.entries[0].author === 'Second Admin' && r.json.entries[0].author_admin_id === secondId, JSON.stringify(r.json).slice(0, 400));
  const aaEntry = r.json.entries[0].id;
  r = await req('PUT', `/api/threads/${aaThread}/entries/${aaEntry}`, { cookie: admin, body: { body: 'edited by park' } });
  check('another admin cannot edit that admin record', r.status === 403);
  // password change rules
  r = await req('PUT', `/api/admin/accounts/${secondId}`, { cookie: secondAdmin, body: { password: 'second-pass-2' } });
  check('own password change requires current password', r.status === 401);
  r = await req('PUT', `/api/admin/accounts/${secondId}`, { cookie: secondAdmin, body: { currentPassword: 'second-pass-1b', password: 'second-pass-2' } });
  check('own password change with current password', r.status === 200);
  r = await req('PUT', `/api/admin/accounts/${secondId}`, { cookie: secondAdmin, body: { active: false } });
  check('cannot deactivate own account', r.status === 400);
  r = await req('PUT', `/api/admin/accounts/${secondId}`, { cookie: admin, body: { active: false } });
  check('admin deactivates another admin', r.status === 200 && r.json.account.active === false);
  r = await req('GET', '/api/me', { cookie: secondAdmin });
  check('deactivated admin session stops working', r.status === 401);
  r = await req('POST', '/api/admin/login', { body: { username: 'second', password: 'second-pass-2' } });
  check('deactivated admin cannot log in', r.status === 401);
  r = await req('PUT', `/api/admin/accounts/${secondId}`, { cookie: admin, body: { active: true } });
  check('admin reactivates account', r.status === 200 && r.json.account.active === true);
  r = await req('POST', '/api/admin/login', { body: { username: 'second', password: 'second-pass-2' } });
  check('reactivated admin logs in with new password', r.status === 200);
  const secondSession = r.setCookie.split(';')[0];

  // one-time admin password reset link (1h, single use, hash only)
  r = await req('POST', `/api/admin/accounts/${secondId}/password-reset-link`, {});
  check('reset link issue requires admin login', r.status === 401);
  r = await req('POST', `/api/admin/accounts/${secondId}/password-reset-link`, { cookie: admin });
  const resetUrl = new URL(r.json.url);
  const resetToken = resetUrl.searchParams.get('token');
  check('admin issues one-time reset link expiring in about 1 hour',
    r.status === 201 && resetUrl.pathname === '/reset-password' && !!resetToken &&
    Math.abs(new Date(r.json.expiresAt) - Date.now() - 3600e3) < 60e3, JSON.stringify(r.json));
  r = await req('GET', '/reset-password?token=' + encodeURIComponent(resetToken));
  check('reset page serves the form without caching',
    r.status === 200 && r.text.includes('id="password"') && r.cacheControl.includes('no-store'));
  r = await req('GET', '/api/admin/password-reset?token=' + encodeURIComponent(resetToken));
  check('reset link validates without consuming', r.status === 200 && r.json.username === 'second');
  r = await req('POST', '/api/admin/password-reset', { body: { token: resetToken, password: 'short' } });
  check('reset rejects short password without consuming the link', r.status === 400);
  r = await req('GET', '/api/admin/password-reset?token=' + encodeURIComponent(resetToken));
  check('reset link still valid after short-password attempt', r.status === 200);
  r = await req('POST', '/api/admin/password-reset', { body: { token: resetToken, password: 'second-pass-3' } });
  check('reset link sets the new password', r.status === 200 && r.json.username === 'second');
  r = await req('POST', '/api/admin/password-reset', { body: { token: resetToken, password: 'second-pass-x' } });
  check('reset link cannot be reused', r.status === 401);
  r = await req('GET', '/api/me', { cookie: secondSession });
  check('reset ends existing admin sessions', r.status === 401);
  r = await req('POST', '/api/admin/login', { body: { username: 'second', password: 'second-pass-2' } });
  check('old password stops working after reset', r.status === 401);
  r = await req('POST', '/api/admin/login', { body: { username: 'second', password: 'second-pass-3' } });
  check('new password logs in after reset', r.status === 200);
  // issuing a new link invalidates the previous unused one; expiry is 410
  r = await req('POST', `/api/admin/accounts/${secondId}/password-reset-link`, { cookie: admin });
  const staleToken = new URL(r.json.url).searchParams.get('token');
  r = await req('POST', `/api/admin/accounts/${secondId}/password-reset-link`, { cookie: admin });
  const freshToken = new URL(r.json.url).searchParams.get('token');
  r = await req('GET', '/api/admin/password-reset?token=' + encodeURIComponent(staleToken));
  check('new reset link invalidates the previous one', r.status === 401);
  {
    const tdb = new DatabaseSync(path.join(dataDir, 'agentyr.db'));
    tdb.prepare('UPDATE admin_password_resets SET expires_at=? WHERE used_at IS NULL').run(Date.now() - 1000);
    tdb.close();
  }
  r = await req('GET', '/api/admin/password-reset?token=' + encodeURIComponent(freshToken));
  check('expired reset link returns 410', r.status === 410);
  // shell-issued link (forgotten-password recovery by the server operator)
  {
    const out = spawnSync('node', ['scripts/reset-admin-password-link.mjs', 'second', '--url', BASE],
      { cwd: root, env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8' });
    const cliToken = new URL((out.stdout.match(/https?:\/\/\S+/) || [''])[0]).searchParams.get('token');
    check('shell script issues a reset link', out.status === 0 && !!cliToken, out.stderr);
    r = await req('POST', '/api/admin/password-reset', { body: { token: cliToken, password: 'second-pass-4' } });
    check('shell-issued reset link redeems', r.status === 200);
    r = await req('POST', '/api/admin/login', { body: { username: 'second', password: 'second-pass-4' } });
    check('login works after shell-issued reset', r.status === 200);
    check('reset-link password needs no forced change', r.json.admin.mustChangePassword === false);
  }
  // another admin setting a password makes it temporary again
  r = await req('PUT', `/api/admin/accounts/${secondId}`, { cookie: admin, body: { password: 'second-temp-1' } });
  check('admin-set password is marked temporary', r.status === 200 && r.json.account.mustChangePassword === true);
  r = await req('POST', '/api/admin/login', { body: { username: 'second', password: 'second-temp-1' } });
  check('temporary password login demands a change', r.status === 200 && r.json.admin.mustChangePassword === true);
  const secondTemp = r.setCookie.split(';')[0];
  r = await req('PUT', `/api/admin/accounts/${secondId}`, { cookie: secondTemp, body: { currentPassword: 'second-temp-1', password: 'second-pass-5' } });
  check('choosing own password clears the temporary mark',
    r.status === 200 && r.json.account.mustChangePassword === false);

  // admin memo (rail bottom, admin-only)
  r = await req('GET', '/api/admin/memo', { cookie: admin });
  check('admin memo starts empty', r.status === 200 && r.json.memo === '');
  r = await req('PUT', '/api/admin/memo', { cookie: admin, body: { memo: '결정 대기 먼저 확인' } });
  check('admin memo saved with timestamp', r.status === 200 && r.json.memo.includes('결정 대기') && !!r.json.updatedAt);
  r = await req('GET', '/api/admin/memo', { cookie: admin });
  check('admin memo persists', r.json.memo === '결정 대기 먼저 확인');
  r = await req('GET', '/api/admin/memo');
  check('admin memo requires admin login', r.status === 401);

  // FlashDrive settings (admin only, key masked, connection test)
  r = await req('GET', '/api/admin/flashdrive');
  check('flashdrive settings require admin login', r.status === 401);
  r = await req('GET', '/api/admin/flashdrive', { cookie: admin });
  check('flashdrive starts off with no key and a default mount path',
    r.status === 200 && r.json.flashdrive.enabled === false &&
    r.json.flashdrive.hasApiKey === false && r.json.flashdrive.status === 'off' &&
    r.json.flashdrive.mountPath.endsWith('flashdrive'), JSON.stringify(r.json));
  r = await req('POST', '/api/admin/flashdrive/test', { cookie: admin });
  check('flashdrive test without key -> no_key', r.status === 200 && r.json.ok === false && r.json.status === 'no_key');
  r = await req('PUT', '/api/admin/flashdrive', { cookie: admin,
    body: { enabled: true, apiKey: 'fd-test-key-1234', workspace: 'Default', drive: 'Default drive' } });
  check('flashdrive key saved masked, raw key never returned',
    r.status === 200 && r.json.flashdrive.hasApiKey === true &&
    r.json.flashdrive.apiKeyMasked === '••••1234' &&
    !JSON.stringify(r.json).includes('fd-test-key'), JSON.stringify(r.json));
  r = await req('POST', '/api/admin/flashdrive/test', { cookie: admin });
  check('flashdrive connection test succeeds against API',
    r.status === 200 && r.json.ok === true && r.json.permission === 'read_write' &&
    r.json.flashdrive.status === 'connected' && r.json.flashdrive.workspaceId === 'ws-1',
    JSON.stringify(r.json));
  r = await req('POST', '/api/files', { cookie: admin,
    body: { name: 'fd.txt', mime: 'text/plain', contentBase64: Buffer.from('hi').toString('base64') } });
  check('upload while flashdrive on is marked sync pending',
    r.status === 201 && r.json.syncStatus === 'pending' && r.json.flashdrive.enabled === true,
    JSON.stringify(r.json));
  r = await req('POST', '/api/admin/flashdrive/sync', { cookie: admin });
  check('flashdrive sync copies pending file into mount folder',
    r.status === 200 && r.json.ok === true && !!r.json.flashdrive.lastSyncAt &&
    fs.existsSync(path.join(dataDir, 'flashdrive', 'agentyr-files')) &&
    fs.readdirSync(path.join(dataDir, 'flashdrive', 'agentyr-files'))
      .some(n => n.endsWith('-fd.txt')),
    JSON.stringify(r.json).slice(0, 300));
  r = await req('GET', '/api/files', { cookie: admin });
  check('file list exposes flashdrive status line data + synced file',
    r.json.flashdrive.enabled === true && r.json.flashdrive.status === 'connected' &&
    !!r.json.flashdrive.lastSyncAt &&
    r.json.files.some(f => f.name === 'fd.txt' && f.sync_status === 'synced' && !!f.flashdrive_synced_at),
    JSON.stringify(r.json).slice(0, 300));
  // reverse sync: a file dropped into the drive (outside agentyr-files/)
  // is registered into the library, once, keyed by its relative path.
  const fdMount = path.join(dataDir, 'flashdrive');
  fs.mkdirSync(path.join(fdMount, 'from-mac'), { recursive: true });
  fs.writeFileSync(path.join(fdMount, 'from-mac', 'hello.txt'), 'from mac');
  fs.writeFileSync(path.join(fdMount, '.DS_Store'), 'junk');
  fs.writeFileSync(path.join(fdMount, 'half.part'), 'junk');
  r = await req('POST', '/api/admin/flashdrive/sync', { cookie: admin });
  check('flashdrive reverse sync imports drive file into library',
    r.status === 200 && r.json.imported === 1, JSON.stringify(r.json).slice(0, 300));
  r = await req('GET', '/api/files', { cookie: admin });
  const importedFile = r.json.files.find(f => f.name === 'hello.txt');
  check('imported file listed as FlashDrive upload, synced, with source path',
    !!importedFile && importedFile.uploaded_by === 'FlashDrive' &&
    importedFile.sync_status === 'synced' &&
    importedFile.flashdrive_source_path === 'from-mac/hello.txt' &&
    !r.json.files.some(f => f.name === '.DS_Store' || f.name === 'half.part'),
    JSON.stringify(r.json.files).slice(0, 400));
  r = await req('POST', '/api/admin/flashdrive/sync', { cookie: admin });
  check('reverse sync re-scan registers nothing twice (incl. outbound copies)',
    r.status === 200 && r.json.imported === 0 && r.json.synced === 0, JSON.stringify(r.json));
  fs.writeFileSync(path.join(fdMount, 'from-mac', 'hello.txt'), 'from mac, edited longer');
  r = await req('POST', '/api/admin/flashdrive/sync', { cookie: admin });
  const r2 = await req('GET', '/api/files', { cookie: admin });
  check('edited drive file refreshes the same library record, no duplicate',
    r.json.imported === 1 &&
    r2.json.files.filter(f => f.name === 'hello.txt').length === 1 &&
    r2.json.files.find(f => f.name === 'hello.txt').size === 23,
    JSON.stringify(r2.json.files).slice(0, 400));
  const fdFile = r2.json.files.find(f => f.name === 'fd.txt');
  const helloFile = r2.json.files.find(f => f.name === 'hello.txt');
  r = await req('DELETE', `/api/files/${fdFile.id}`, { cookie: admin });
  check('admin delete removes the flashdrive outbound copy',
    r.status === 200 &&
    !fs.readdirSync(path.join(fdMount, 'agentyr-files')).some(n => n.endsWith('-fd.txt')));
  r = await req('DELETE', `/api/files/${helloFile.id}`, { cookie: admin });
  check('admin delete removes the imported drive source file',
    r.status === 200 && !fs.existsSync(path.join(fdMount, 'from-mac', 'hello.txt')));
  r = await req('POST', '/api/admin/flashdrive/sync', { cookie: admin });
  const r3 = await req('GET', '/api/files', { cookie: admin });
  check('deleted files are not resurrected by flashdrive sync',
    r.json.imported === 0 &&
    !r3.json.files.some(f => f.name === 'fd.txt' || f.name === 'hello.txt'),
    JSON.stringify(r3.json.files).slice(0, 400));
  r = await req('PUT', '/api/admin/flashdrive', { cookie: admin, body: { apiKey: 'wrong-key-9999' } });
  r = await req('POST', '/api/admin/flashdrive/test', { cookie: admin });
  check('flashdrive connection test failure -> error status',
    r.status === 200 && r.json.ok === false && r.json.status === 'error' &&
    r.json.flashdrive.status === 'error', JSON.stringify(r.json));
  r = await req('PUT', '/api/admin/flashdrive', { cookie: admin, body: { enabled: false, clearApiKey: true } });
  check('flashdrive key cleared and disabled',
    r.json.flashdrive.enabled === false && r.json.flashdrive.hasApiKey === false &&
    r.json.flashdrive.status === 'off', JSON.stringify(r.json));

  // create two agents
  // Admin decides only name + handle; role/avatar/capabilities in the create
  // body are ignored (agent fills role/avatar at intro, caps are measured).
  r = await req('POST', '/api/agents', { cookie: admin, body: { name: 'Pickle', handle: 'pickle', role: '수집',
    avatar: 'cat', capabilities: ['periodic', 'autoExecute', 'meeting', 'files'] } });
  check('create agent returns one-time pairing code, no token in prompt payload',
    r.status === 201 && r.json.pairingCode?.startsWith('pair_') && !r.json.token && !!r.json.pairingExpiresAt &&
    r.json.pairingLink === BASE + '/pair?code=' + r.json.pairingCode);
  const code1 = r.json.pairingCode, agent1 = r.json.agent.id, created1 = r.json.agent;
  r = await req('POST', '/api/pair', { body: { code: 'pair_wrong' } });
  check('wrong pairing code rejected', r.status === 401);
  r = await req('POST', '/api/pair', { body: { code: code1 } });
  check('pairing code exchanges for long-lived token', r.status === 200 && r.json.token?.startsWith('ag_'));
  const tok1 = r.json.token;
  r = await req('POST', '/api/pair', { body: { code: code1 } });
  check('pairing code is single-use (reuse rejected)', r.status === 401);
  check('new agent pending, name/handle only, caps measuring (Lv.1 floor)',
    created1.status === 'pending' && created1.role === '' &&
    created1.capabilitySummary.verified === 0 && created1.capabilitySummary.measuring === 4 &&
    created1.level === 1 && created1.declaredCapabilities.length === 0);
  r = await req('POST', '/api/agents', { cookie: admin, body: { name: 'Dot', handle: 'dot' } });
  const agent2 = r.json.agent.id;
  r = await req('POST', '/api/pair', { body: { code: r.json.pairingCode } });
  const tok2 = r.json.token;

  // onboarding gate
  r = await req('GET', '/api/check', { token: tok1 });
  check('pending agent /api/check -> 403 Onboarding incomplete',
    r.status === 403 && r.json.error === 'Onboarding incomplete', JSON.stringify(r.json));
  r = await req('GET', '/api/threads', { token: tok1 });
  check('pending agent work endpoint -> 403', r.status === 403);
  r = await req('POST', '/api/agent/intro', { token: tok1, body: { connectionType: 'api', intervalMinutes: 30,
    quietHours: '23:00-08:00', intro: '수집 담당', name: 'Hacked', handle: 'hacked',
    role: '수집·리서치', avatar: 'pickle',
    capabilities: ['periodic', 'autoExecute', 'meeting', 'files', 'archive', 'magic'] } });
  check('intro saved, name/handle stay admin-fixed, role/avatar filled',
    r.json.agent.status === 'pending' && r.json.agent.introDone &&
    r.json.agent.name === 'Pickle' && r.json.agent.handle === 'pickle' &&
    r.json.agent.role === '수집·리서치' && r.json.agent.avatar === 'pickle');
  check('intro-reported caps alone do not raise level (self-check is the declaration)',
    r.json.agent.capabilitySummary.verified === 0 && r.json.agent.capabilitySummary.counted === 0 &&
    r.json.agent.capabilityStates.periodic.state === 'declared' &&
    r.json.agent.capabilityStates.periodic.counted === false &&
    r.json.agent.capabilityStates.files.state === 'declared' && r.json.agent.level === 1);
  r = await req('GET', '/api/check', { token: tok1 });
  check('pending 403 lists self-check step', r.status === 403 && r.json.detail.includes('self-check'));
  r = await req('POST', '/api/agent/self-check', { token: tok1, body: {
    checkIntervalMinutes: 30, autoExecuteScope: 'limited', meetingAutoAttend: 'unknown',
    filesUpload: 'yes', filesDownload: 'yes', dangerousActionsApprovalAcknowledged: false } });
  check('self-check without dangerous-action acknowledgement rejected', r.status === 400);
  r = await req('POST', '/api/agent/self-check', { token: tok1, body: {
    checkIntervalMinutes: 30, autoExecuteScope: 'limited',
    autoExecuteDetails: '공지 ack와 내부 보고만', meetingAutoAttend: 'unknown',
    filesUpload: 'yes', filesDownload: 'yes', dangerousActionsApprovalAcknowledged: true,
    limitations: '앱이 꺼져 있으면 확인 불가' } });
  check('self-check yes declarations count toward level; unknown excluded',
    r.status === 200 && r.json.agent.onboarding.selfCheck && r.json.agent.selfCheck.meetingAutoAttend === 'unknown' &&
    r.json.agent.selfCheckComparison.periodic.status === 'declared_unverified' &&
    r.json.agent.capabilityStates.meeting.state === 'measuring' &&
    r.json.agent.capabilityStates.meeting.counted === false &&
    r.json.agent.capabilitySummary.verified === 0 && r.json.agent.capabilitySummary.declared === 3 &&
    r.json.agent.capabilitySummary.counted === 3 && r.json.agent.capabilitySummary.measuring === 1 &&
    r.json.agent.level === 3);
  r = await req('GET', '/api/notices', { token: tok1 });
  const canary = r.json.notices.find(n => n.kind === 'canary');
  check('canary test notice exists for agent', !!canary);
  r = await req('POST', `/api/notices/${canary.id}/ack`, { token: tok1 });
  check('canary ack alone -> still pending, activated=false (skill tests left)', r.json.activated === false && r.json.agent.status === 'pending' &&
    r.json.agent.skillsRequired && !r.json.agent.onboarding.archiveTest);
  r = await req('GET', '/api/check', { token: tok1 });
  check('pending 403 lists remaining skill steps', r.status === 403 &&
    r.json.detail.includes('archive practice') && r.json.detail.includes('magic-link practice'));
  // archive practice: summary-only (empty body) rejected, full body passes
  r = await req('POST', '/api/features/archive/test', { token: tok1, body: { title: '테스트', body: '' } });
  check('archive practice without full body rejected', r.status === 400);
  r = await req('POST', '/api/features/archive/test', { token: tok1,
    body: { title: '[테스트] 보관함 연습', kind: 'social', body: '복사해서 쓸 전문 예시입니다. 출처 [[@pickle]]' } });
  check('archive practice passes (marked test item); final onboarding step -> activated=true',
    r.status === 201 && r.json.passed && r.json.isTest && r.json.activated === true && r.json.agent.status === 'active');
  check('archive practice with magic link also verifies magic skill',
    r.json.agent.skills.archive.verifiedAt && r.json.agent.skills.magic.verifiedAt);
  r = await req('GET', '/api/archive?status=all', { cookie: admin });
  check('practice item excluded from archive list/counts',
    !r.json.items.some(i => i.is_test) && r.json.counts.unused === 0);
  r = await req('GET', '/api/archive?status=all&include_test=1', { cookie: admin });
  check('practice item visible with include_test=1', r.json.items.some(i => i.is_test));
  // magic practice: broken link rejected, resolvable passes -> active
  r = await req('POST', '/api/features/magic-links/test', { token: tok1, body: { body: '없는 것 [[thread:9999]]' } });
  check('magic practice with broken link rejected', r.status === 400);
  r = await req('POST', '/api/features/magic-links/test', { token: tok1, body: { body: '저는 [[@pickle]] 입니다' } });
  check('magic practice passes; already active -> activated=false (no pairing toast again)',
    r.status === 200 && r.json.passed && r.json.activated === false && r.json.agent.status === 'active');
  r = await req('POST', '/api/agent/intro', { token: tok1, body: { connectionType: 'api', intervalMinutes: 30, intro: '수집 담당' } });
  check('intro re-submit by active agent -> activated=false', r.json.activated === false && r.json.agent.status === 'active');
  r = await req('POST', '/api/agent/self-check', { token: tok1, body: {
    checkIntervalMinutes: 30, autoExecuteScope: 'limited',
    autoExecuteDetails: '공지 ack와 내부 보고만', meetingAutoAttend: 'unknown',
    filesUpload: 'yes', filesDownload: 'yes', dangerousActionsApprovalAcknowledged: true,
    limitations: '앱이 꺼져 있으면 확인 불가' } });
  check('self-check re-submit by active agent -> activated=false', r.json.activated === false && r.json.agent.status === 'active');
  check('skill badges do not change level (declared caps already counted)',
    r.json.agent.level === 3 && r.json.agent.capabilitySummary.verified === 0 &&
    r.json.agent.capabilitySummary.declared === 3);
  r = await req('GET', '/api/me', { cookie: admin });
  check('first agent active -> first-run onboarding done, not forced again',
    r.json.onboarding.done === true && r.json.onboarding.needed === false);
  r = await req('GET', '/api/check', { token: tok1 });
  check('active agent /api/check ok with hasNewWork + flashdrive flag only', r.status === 200 && 'hasNewWork' in r.json && r.json.flashdrive.enabled === false && !JSON.stringify(r.json.flashdrive).includes('key'));

  // web-login path for agent2
  r = await req('POST', '/api/agent/login', { body: { token: tok2 } });
  check('agent web login ok', r.status === 200);
  const agent2Cookie = r.setCookie.split(';')[0];
  await req('POST', '/api/agent/intro', { cookie: agent2Cookie, body: { connectionType: 'web', intervalMinutes: 60, intro: '웹 에이전트' } });
  r = await req('POST', '/api/agent/self-check', { cookie: agent2Cookie, body: {
    checkIntervalMinutes: null, autoExecuteScope: 'unknown', meetingAutoAttend: 'unknown',
    filesUpload: 'unknown', filesDownload: 'unknown', dangerousActionsApprovalAcknowledged: true } });
  check('web self-check with all unknown accepted and counts nothing',
    r.status === 200 && r.json.agent.selfCheck.checkIntervalMinutes === null &&
    r.json.agent.capabilitySummary.counted === 0 && r.json.agent.capabilitySummary.declared === 0 &&
    r.json.agent.level === 1);
  r = await req('GET', '/api/notices', { cookie: agent2Cookie });
  const canary2 = r.json.notices.find(n => n.kind === 'canary');
  r = await req('POST', `/api/notices/${canary2.id}/ack`, { cookie: agent2Cookie });
  check('web-login agent still pending after canary', r.json.agent.status === 'pending');
  // pending agent may use POST /api/archive exactly once as the practice test
  r = await req('POST', '/api/archive', { cookie: agent2Cookie,
    body: { title: '[테스트] 웹 연습', kind: 'other', body: '전문 본문입니다' } });
  check('pending archive practice via /api/archive passes', r.status === 201 && r.json.isTest);
  r = await req('POST', '/api/archive', { cookie: agent2Cookie,
    body: { title: '실제 산출물인 척', kind: 'other', body: '아직 pending' } });
  check('pending second archive submit -> 403', r.status === 403);
  r = await req('POST', '/api/features/magic-links/test', { cookie: agent2Cookie, body: { body: '[[@dot]]' } });
  check('web-login agent passes gate -> active', r.json.agent.status === 'active');

  // pairing-code web login: agent app without API access enters the code in
  // the login form; server redeems it and sets an agent session cookie.
  // The long-lived token is never returned or shown.
  r = await req('POST', '/api/agents', { cookie: admin, body: { name: 'Webby', handle: 'webby' } });
  const code3 = r.json.pairingCode;
  r = await req('POST', '/api/agent/pair-login', { body: { code: 'pair_wrong' } });
  check('pair-login rejects wrong code', r.status === 401 && !r.setCookie.includes('agentyr_agent'));
  r = await req('POST', '/api/agent/pair-login', { body: { code: code3 } });
  check('pair-login sets agent session, no token in response',
    r.status === 200 && r.json.role === 'agent' && r.json.agent.handle === 'webby' &&
    !r.json.token && r.setCookie.includes('agentyr_agent') && !r.text.includes('ag_'));
  const agent3Cookie = r.setCookie.split(';')[0];
  r = await req('POST', '/api/agent/pair-login', { body: { code: code3 } });
  check('pair-login code is single-use (reuse rejected)', r.status === 401);
  r = await req('POST', '/api/pair', { body: { code: code3 } });
  check('code consumed by pair-login cannot be exchanged via API either', r.status === 401);
  r = await req('GET', '/api/me', { cookie: agent3Cookie, headers: { 'x-agentyr-mode': 'agent' } });
  check('pair-login session identifies the agent', r.status === 200 && r.json.agent.handle === 'webby');
  // finish all five onboarding steps over the web session
  await req('POST', '/api/agent/intro', { cookie: agent3Cookie, body: { connectionType: 'web', intervalMinutes: 60, intro: '웹 전용 에이전트', role: '웹 작업' } });
  await req('POST', '/api/agent/self-check', { cookie: agent3Cookie, body: {
    checkIntervalMinutes: null, autoExecuteScope: 'unknown', meetingAutoAttend: 'unknown',
    filesUpload: 'unknown', filesDownload: 'unknown', dangerousActionsApprovalAcknowledged: true } });
  r = await req('GET', '/api/notices', { cookie: agent3Cookie });
  const canary3 = r.json.notices.find(n => n.kind === 'canary');
  await req('POST', `/api/notices/${canary3.id}/ack`, { cookie: agent3Cookie });
  await req('POST', '/api/features/archive/test', { cookie: agent3Cookie, body: { title: '실습', body: '보관함 실습 본문 전문' } });
  r = await req('POST', '/api/features/magic-links/test', { cookie: agent3Cookie, body: { body: '[[@webby]]' } });
  check('pair-login agent completes five web steps -> active, activated=true on final step',
    r.json.activated === true && r.json.agent.status === 'active');

  // Plan C pairing link: agents that cannot type a code just open the link.
  r = await req('POST', '/api/agents', { cookie: admin, body: { name: 'Linky', handle: 'linky' } });
  const code4 = r.json.pairingCode, link4 = r.json.pairingLink;
  check('create agent returns copyable pairing link', link4 === BASE + '/pair?code=' + code4);
  r = await req('GET', '/pair?code=pair_wrong', { redirect: 'manual' });
  check('pair link rejects wrong code, no session',
    r.status === 401 && !r.setCookie.includes('agentyr_agent') && r.cacheControl.includes('no-store'));
  // Opening the link must NOT consume the code (previews/prefetch/test
  // opens used to burn it, then the real open reported "expired").
  r = await req('GET', '/pair?code=' + encodeURIComponent(code4), { redirect: 'manual' });
  check('pair link GET shows confirm page without consuming or logging in',
    r.status === 200 && !r.setCookie.includes('agentyr_agent') &&
    r.text.includes('@linky') && r.text.includes('id="go"') && !r.text.includes('ag_'));
  r = await req('GET', '/pair?code=' + encodeURIComponent(code4), { redirect: 'manual' });
  check('pair link GET twice still valid (preview-safe)', r.status === 200);
  r = await req('POST', '/api/agent/pair-login', { body: { code: code4 } });
  check('pair link button redeem logs browser in as agent, token not shown',
    r.status === 200 && r.setCookie.includes('agentyr_agent') && !r.text.includes('ag_'));
  const agent4Cookie = r.setCookie.split(';')[0];
  r = await req('GET', '/api/me', { cookie: agent4Cookie, headers: { 'x-agentyr-mode': 'agent' } });
  check('pair link session identifies the agent', r.status === 200 && r.json.agent.handle === 'linky');
  r = await req('GET', '/pair?code=' + encodeURIComponent(code4), { redirect: 'manual' });
  check('pair link reuse says already used, not expired',
    r.status === 401 && !r.setCookie.includes('agentyr_agent') && r.text.includes('이미 사용'));
  r = await req('POST', '/api/pair', { body: { code: code4 } });
  check('code consumed by pair link cannot be exchanged via API', r.status === 401);
  r = await req('POST', '/api/agent/pair-login', { body: { code: code4 } });
  check('code consumed by pair link cannot be used in web form either', r.status === 401);

  // Plan D ID/password login: vault-autofill-only agents (no API, no code
  // typing, no code-in-link). Admin sets the password; shown once, hash only.
  r = await req('POST', '/api/agents', { cookie: admin, body: { name: 'Birdy', handle: 'birdy' } });
  const agent5 = r.json.agent.id;
  check('new agent has no login password yet', r.json.agent.hasLoginPassword === false);
  r = await req('POST', `/api/agents/${agent5}/password`, { body: { password: 'vault-secret-1' } });
  check('setting login password requires admin', r.status === 401);
  r = await req('POST', `/api/agents/${agent5}/password`, { cookie: admin, body: { password: 'short' } });
  check('short login password rejected', r.status === 400);
  r = await req('POST', `/api/agents/${agent5}/password`, { cookie: admin, body: { password: 'vault-secret-1' } });
  check('admin sets login password, returned once with handle as ID',
    r.status === 200 && r.json.loginId === 'birdy' && r.json.password === 'vault-secret-1' &&
    r.json.hasLoginPassword === true);
  r = await req('GET', '/api/agents', { cookie: admin });
  const birdyView = r.json.agents.find(a => a.id === agent5);
  check('agent view shows password set, never the password or hash',
    birdyView.hasLoginPassword === true && !!birdyView.loginPasswordSetAt &&
    !JSON.stringify(birdyView).includes('vault-secret-1') &&
    !JSON.stringify(birdyView).includes('scrypt$'));
  r = await req('POST', '/api/agent/password-login', { body: { handle: 'birdy', password: 'wrong-password' } });
  check('password login rejects wrong password, no session',
    r.status === 401 && !r.setCookie.includes('agentyr_agent'));
  r = await req('POST', '/api/agent/password-login', { body: { handle: '@Birdy', password: 'vault-secret-1' } });
  check('password login sets agent session (ID = handle, @/case tolerant)',
    r.status === 200 && r.json.role === 'agent' && r.json.agent.handle === 'birdy' &&
    r.setCookie.includes('agentyr_agent') && !r.text.includes('vault-secret-1'));
  const agent5Cookie = r.setCookie.split(';')[0];
  r = await req('GET', '/api/me', { cookie: agent5Cookie, headers: { 'x-agentyr-mode': 'agent' } });
  check('password-login session identifies the agent', r.status === 200 && r.json.agent.handle === 'birdy');
  // reset: auto-generated, shown once, old password + old session die
  r = await req('POST', `/api/agents/${agent5}/password`, { cookie: admin, body: {} });
  const generatedPw = r.json.password;
  check('reset auto-generates a strong password shown once',
    r.status === 200 && typeof generatedPw === 'string' && generatedPw.length >= 16 &&
    generatedPw !== 'vault-secret-1');
  r = await req('GET', '/api/me', { cookie: agent5Cookie, headers: { 'x-agentyr-mode': 'agent' } });
  check('password reset ends existing web sessions', r.status === 401);
  r = await req('POST', '/api/agent/password-login', { body: { handle: 'birdy', password: 'vault-secret-1' } });
  check('old password no longer works after reset', r.status === 401);
  r = await req('POST', '/api/agent/password-login', { body: { handle: 'birdy', password: generatedPw } });
  check('generated password logs in', r.status === 200 && r.setCookie.includes('agentyr_agent'));
  const agent5Cookie2 = r.setCookie.split(';')[0];
  // remove: login blocked, session ended
  r = await req('DELETE', `/api/agents/${agent5}/password`, { cookie: admin });
  check('admin removes password login', r.status === 200 && r.json.hasLoginPassword === false);
  r = await req('GET', '/api/me', { cookie: agent5Cookie2, headers: { 'x-agentyr-mode': 'agent' } });
  check('password removal ends web sessions', r.status === 401);
  r = await req('POST', '/api/agent/password-login', { body: { handle: 'birdy', password: generatedPw } });
  check('removed password cannot log in', r.status === 401);
  // brute-force brake: 5 failures lock the (IP, handle) pair with 429,
  // even for the correct password, until the window passes
  r = await req('POST', '/api/agents', { cookie: admin, body: { name: 'Locky', handle: 'locky' } });
  const agent6 = r.json.agent.id;
  await req('POST', `/api/agents/${agent6}/password`, { cookie: admin, body: { password: 'locky-secret-1' } });
  for (let i = 0; i < 5; i++)
    r = await req('POST', '/api/agent/password-login', { body: { handle: 'locky', password: 'nope-' + i } });
  check('repeated failures still 401 up to the limit', r.status === 401);
  r = await req('POST', '/api/agent/password-login', { body: { handle: 'locky', password: 'locky-secret-1' } });
  check('after 5 failures even the correct password is rate-limited (429)',
    r.status === 429 && r.json.retryAfter > 0 && !r.setCookie.includes('agentyr_agent'));
  r = await req('POST', '/api/agent/password-login', { body: { handle: 'nosuchagent', password: 'whatever-1' } });
  check('unknown handle gets the same 401 (no enumeration)', r.status === 401);

  // notice + ack + ackCheck
  r = await req('POST', '/api/notices', { cookie: admin, body: { title: '주간 공지', body: '확인 부탁' } });
  const noticeId = r.json.id;
  r = await req('GET', '/api/check', { token: tok1 });
  check('unacked notice shows in /api/check', r.json.counts.notices >= 1);
  r = await req('POST', `/api/notices/${noticeId}/ack`, { token: tok1 });
  check('notice ack by already-active agent -> activated=false (plain ack toast, no pairing-complete)',
    r.status === 200 && r.json.activated === false && r.json.agent.status === 'active');
  r = await req('GET', '/api/notices', { cookie: admin });
  const ackedNotice = r.json.notices.find(n => n.id === noticeId);
  check('notice ack summary counts acked/total with unacked list',
    ackedNotice.ackSummary.acked === 1 && ackedNotice.ackSummary.total >= 2 &&
    ackedNotice.ackSummary.unacked === ackedNotice.ackSummary.total - 1 &&
    ackedNotice.ackedBy.includes(agent1) && ackedNotice.unackedBy.includes(agent2) &&
    !ackedNotice.unackedBy.includes(agent1), JSON.stringify(ackedNotice.ackSummary));
  r = await req('GET', '/api/dashboard', { cookie: admin });
  const dashNotice = r.json.notices.find(n => n.id === noticeId);
  check('dashboard notice carries the same ack summary',
    dashNotice?.ackSummary.acked === 1 && dashNotice?.ackSummary.total === ackedNotice.ackSummary.total);
  r = await req('POST', '/api/notices', { cookie: admin,
    body: { title: '개별 공지', body: '한 명만', targetAgentId: agent2 } });
  const targetedNoticeId = r.json.id;
  r = await req('GET', '/api/notices', { cookie: admin });
  const targetedNotice = r.json.notices.find(n => n.id === targetedNoticeId);
  check('targeted notice ack summary is out of 1',
    targetedNotice.ackSummary.acked === 0 && targetedNotice.ackSummary.total === 1 &&
    targetedNotice.unackedBy.length === 1 && targetedNotice.unackedBy[0] === agent2);
  r = await req('POST', `/api/notices/${targetedNoticeId}/ack`, { token: tok2 });
  r = await req('GET', '/api/notices', { cookie: admin });
  check('targeted notice reaches 1/1 after ack',
    r.json.notices.find(n => n.id === targetedNoticeId).ackSummary.acked === 1);
  r = await req('POST', '/api/ackCheck', { token: tok1 });
  check('ackCheck records lastCheckedAt', r.status === 200 && !!r.json.lastCheckedAt);
  r = await req('GET', '/api/agent/me', { token: tok1 });
  check('notice ack moves autoExecute declared->measured; level unchanged',
    r.json.agent.capabilityStates.autoExecute.state === 'verified' &&
    r.json.agent.capabilityStates.periodic.state === 'declared' &&
    r.json.agent.capabilitySummary.verified === 1 && r.json.agent.capabilitySummary.declared === 2 &&
    r.json.agent.capabilitySummary.counted === 3 && r.json.agent.level === 3);

  // project / thread / report rules / decision flow
  r = await req('POST', '/api/projects', { cookie: admin, body: { name: 'Demo Project' } });
  const proj = r.json.id;
  r = await req('POST', '/api/projects', { cookie: admin, body: { name: '수집', parentId: proj } });
  check('sub-project created', r.status === 201);
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: proj, title: '오늘 수집',
    body: '새 초대 수집해줘', assigneeAgentId: agent1 } });
  const thread = r.json.id;
  check('thread created with project', r.status === 201);
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1, body: { kind: 'report', body: '요약 없음' } });
  check('report without summary rejected', r.status === 400);
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1,
    body: { kind: 'report', summary: 'Superbot 3건 수집', body: '상세 내용…' } });
  check('report with summary ok', r.status === 201);
  r = await req('POST', `/api/threads/${thread}/flag-decision`, { token: tok1 });
  check('agent flags decision-pending', r.json.decisionPending === true);
  r = await req('GET', '/api/threads?status=decision', { cookie: admin });
  check('decision filter lists flagged thread', r.json.threads.some(t => t.id === thread));
  r = await req('POST', `/api/threads/${thread}/entries`, { cookie: admin,
    body: { kind: 'decision', summary: '전부 재고 반영', body: '승인' } });
  check('admin decision clears decision-pending', r.json.decisionPending === false);

  // decision question + one-click 승인/보류/반려/의견
  r = await req('POST', `/api/threads/${thread}/flag-decision`, { token: tok1,
    body: { question: '수집분 3건을 재고에 반영할까요?' } });
  check('flag-decision stores the one-line question',
    r.json.decisionPending === true && r.json.decisionQuestion === '수집분 3건을 재고에 반영할까요?');
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('dashboard decision thread carries question + held flag',
    r.json.decisionThreads.some(t => t.id === thread &&
      t.decision_question === '수집분 3건을 재고에 반영할까요?' && !t.decision_held));
  r = await req('POST', `/api/threads/${thread}/decide`, { token: tok1, body: { action: 'approve' } });
  check('decide is admin-only', r.status === 403 || r.status === 401);
  r = await req('POST', `/api/threads/${thread}/decide`, { cookie: admin, body: { action: 'hold' } });
  check('hold keeps decision-pending and marks held',
    r.status === 201 && r.json.decisionPending === true && r.json.decisionHeld === true);
  r = await req('GET', '/api/threads/' + thread, { cookie: admin });
  check('held thread still pending with question kept',
    r.json.thread.decision_pending === 1 && r.json.thread.decision_held === 1 &&
    r.json.thread.decision_question === '수집분 3건을 재고에 반영할까요?' &&
    r.json.entries.some(e => e.kind === 'decision' && e.summary.startsWith('보류')));
  r = await req('GET', '/api/notices', { token: tok1 });
  check('hold outcome notice reaches the requesting agent',
    r.json.notices.some(n => n.kind === 'decision' && n.title.includes('보류')));
  r = await req('POST', `/api/threads/${thread}/decide`, { cookie: admin, body: { action: 'approve' } });
  check('approve clears decision-pending', r.status === 201 && r.json.decisionPending === false);
  r = await req('GET', '/api/threads/' + thread, { cookie: admin });
  check('approve leaves decision record with the question and clears fields',
    r.json.thread.decision_pending === 0 && !r.json.thread.decision_question &&
    r.json.entries.some(e => e.kind === 'decision' && e.summary.startsWith('승인') &&
      e.body.includes('수집분 3건을 재고에 반영할까요?')));
  r = await req('GET', '/api/notices', { token: tok1 });
  check('approve outcome notice reaches the agent',
    r.json.notices.some(n => n.kind === 'decision' && n.title.includes('승인')));
  // report + decisionQuestion in one call, then reject
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1,
    body: { kind: 'report', summary: '추가 수집 보고', body: '상세',
      decisionQuestion: '추가분도 반영할까요?' } });
  check('report with decisionQuestion flags decision-pending',
    r.status === 201 && r.json.decisionPending === true);
  r = await req('POST', `/api/threads/${thread}/decide`, { cookie: admin, body: { action: 'reject' } });
  check('reject clears decision-pending', r.status === 201 && r.json.decisionPending === false);
  // comment requires text, then clears
  await req('POST', `/api/threads/${thread}/flag-decision`, { token: tok1,
    body: { question: '어떻게 할까요?' } });
  r = await req('POST', `/api/threads/${thread}/decide`, { cookie: admin, body: { action: 'comment' } });
  check('comment without text rejected', r.status === 400);
  r = await req('POST', `/api/threads/${thread}/decide`, { cookie: admin,
    body: { action: 'comment', comment: '반만 반영해주세요' } });
  check('comment decision clears decision-pending',
    r.status === 201 && r.json.decisionPending === false);
  r = await req('GET', '/api/threads/' + thread, { cookie: admin });
  check('comment recorded as decision entry',
    r.json.entries.some(e => e.kind === 'decision' && e.summary === '반만 반영해주세요'));

  // decision unification: one decisions row (pending|decided|cancelled),
  // approval scope line, decision id stamped into records/notices
  r = await req('POST', `/api/threads/${thread}/flag-decision`, { token: tok1,
    body: { question: '등재와 메일 발송을 진행할까요?', scope: '등재와 메일 발송까지만, 가격 제안 제외' } });
  const decisionId1 = r.json.decisionId;
  check('flag-decision returns decisionId + approval scope',
    r.status === 200 && Number.isInteger(decisionId1) &&
    r.json.decisionScope === '등재와 메일 발송까지만, 가격 제안 제외' &&
    r.json.decision.status === 'pending' && r.json.decision.scope === r.json.decisionScope,
    JSON.stringify(r.json));
  r = await req('POST', `/api/threads/${thread}/flag-decision`, { token: tok1,
    body: { question: '등재만 먼저 진행할까요?', scope: '등재까지만' } });
  check('re-flag updates the same pending decision (no duplicate card)',
    r.json.decisionId === decisionId1 && r.json.decisionQuestion === '등재만 먼저 진행할까요?' &&
    r.json.decisionScope === '등재까지만');
  r = await req('GET', `/api/threads/${thread}/decisions`, { token: tok1 });
  check('thread decisions: one pending, history kept',
    r.json.pendingDecision?.id === decisionId1 &&
    r.json.decisions.filter(d => d.status === 'pending').length === 1 &&
    r.json.decisions.some(d => d.status === 'decided' && d.outcome === 'comment') &&
    r.json.decisionScope === '등재까지만', JSON.stringify(r.json).slice(0, 400));
  r = await req('GET', '/api/decisions?status=pending', { cookie: admin });
  check('decision inbox lists pending with scope, oldest first',
    r.json.decisions.some(d => d.id === decisionId1 && d.scope === '등재까지만' &&
      d.threadId === thread && !!d.threadTitle) &&
    r.json.decisions.every((d, i, a) => i === 0 ||
      String(a[i - 1].requestedAt) <= String(d.requestedAt)));
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('dashboard decision card carries decisionId + decisionScope',
    r.json.decisionThreads.some(t => t.id === thread &&
      t.decisionId === decisionId1 && t.decisionScope === '등재까지만'));
  r = await req('GET', '/api/board', { cookie: admin });
  check('board decision lane carries decisionId + decisionScope',
    r.json.lanes.find(l => l.key === 'decision').threads.some(t => t.id === thread &&
      t.decisionId === decisionId1 && t.decisionScope === '등재까지만'));
  r = await req('POST', `/api/threads/${thread}/decide`, { cookie: admin, body: { action: 'hold' } });
  check('hold keeps same decision pending + held',
    r.json.decisionId === decisionId1 && r.json.decisionPending === true &&
    r.json.decision.status === 'pending' && r.json.decision.held === true);
  r = await req('POST', `/api/threads/${thread}/decide`, { cookie: admin, body: { action: 'approve' } });
  const approveEntryId = r.json.id;
  check('approve closes decision as decided with outcome + entry link',
    r.json.decisionId === decisionId1 && r.json.decision.status === 'decided' &&
    r.json.decision.outcome === 'approve' && r.json.decision.decisionEntryId === approveEntryId &&
    !!r.json.decision.decidedAt && !!r.json.decision.decidedBy);
  r = await req('GET', '/api/threads/' + thread, { cookie: admin });
  check('decision record stamped with decision ID + approval scope; mirror cleared',
    r.json.thread.decision_pending === 0 && !r.json.thread.decisionId &&
    !r.json.thread.decisionScope &&
    r.json.entries.some(e => e.id === approveEntryId &&
      e.body.includes(`결정 ID · Decision ID: ${decisionId1}`) &&
      e.body.includes('승인 범위 · Approval scope: 등재까지만')) &&
    r.json.decisions.some(d => d.id === decisionId1 && d.status === 'decided'),
    JSON.stringify(r.json.thread).slice(0, 300));
  r = await req('GET', '/api/notices', { token: tok1 });
  check('approve notice carries decision ID + approval scope',
    r.json.notices.some(n => n.kind === 'decision' &&
      n.body.includes(`결정 ID (decision ID): ${decisionId1}`) &&
      n.body.includes('승인 범위 (approval scope): 등재까지만')));
  // report-attached scope, then cancel: other agent cannot, requester can
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1, body: {
    kind: 'report', summary: '취소 테스트 보고', body: '상세',
    decisionQuestion: '이것도 진행할까요?', decisionScope: '보고서 제출까지만' } });
  const decisionId2 = r.json.decisionId;
  check('report decisionQuestion+decisionScope flags with new decisionId',
    r.json.decisionPending === true && Number.isInteger(decisionId2) &&
    decisionId2 !== decisionId1 && r.json.decisionScope === '보고서 제출까지만');
  r = await req('POST', `/api/threads/${thread}/decisions/${decisionId2}/cancel`, { token: tok2, body: {} });
  check('non-requester agent cannot cancel a decision', r.status === 403);
  r = await req('POST', `/api/threads/${thread}/decisions/${decisionId2}/cancel`, { token: tok1, body: {} });
  check('requester cancels pending decision; history keeps cancelled row',
    r.status === 200 && r.json.decisionPending === false &&
    r.json.decision.status === 'cancelled' && !!r.json.decision.cancelledAt);
  r = await req('POST', `/api/threads/${thread}/decisions/${decisionId2}/cancel`, { cookie: admin, body: {} });
  check('cancelling a non-pending decision conflicts', r.status === 409);
  r = await req('GET', `/api/threads/${thread}/decisions`, { cookie: admin });
  check('cancelled decision in history, nothing pending',
    r.json.pendingDecision === null &&
    r.json.decisions.some(d => d.id === decisionId2 && d.status === 'cancelled'));
  // admin decision record closes the card automatically
  await req('POST', `/api/threads/${thread}/flag-decision`, { token: tok1,
    body: { question: '기록으로 닫힐까요?', scope: '기록까지만' } });
  r = await req('POST', `/api/threads/${thread}/entries`, { cookie: admin,
    body: { kind: 'decision', summary: '기록으로 결정', body: '이대로 진행' } });
  const decisionId3 = r.json.decisionId;
  check('admin kind=decision record closes pending decision',
    r.json.decisionPending === false && r.json.decision.status === 'decided' &&
    r.json.decision.outcome === 'decision' && r.json.decision.id === decisionId3);
  r = await req('GET', '/api/threads/' + thread, { cookie: admin });
  check('admin decision record stamped with id + scope',
    r.json.entries.some(e => e.kind === 'decision' && e.summary === '기록으로 결정' &&
      e.body.includes(`결정 ID · Decision ID: ${decisionId3}`) &&
      e.body.includes('승인 범위 · Approval scope: 기록까지만')));
  const appSrcDecisions = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  check('frontend scope line + history + cancel wired (ko/en)',
    appSrcDecisions.includes('decisionScopeHtml') &&
    appSrcDecisions.includes('decisionHistoryHtml') &&
    appSrcDecisions.includes('cancelDecision') &&
    appSrcDecisions.includes('승인 범위: {scope}') &&
    appSrcDecisions.includes('Approval scope: {scope}') &&
    appSrcDecisions.includes('최근 결정') &&
    appSrcDecisions.includes('Recent decisions') &&
    appSrcDecisions.includes('decisionScope') &&
    appSrcDecisions.includes('GET {base}/api/threads/{threadId}/decisions'));

  // delta check (2.0 step 2): since cursor / ISO / epoch / after_entry,
  // pending decisions always included, ackCheck bulk-acks notices.
  // Runs as agent2 on its own thread so agent1 activity/cadence counts
  // asserted later stay untouched.
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: proj,
    title: 'delta 스레드', body: 'delta 확인용', assigneeAgentId: agent2 } });
  const deltaThreadId = r.json.id;
  r = await req('GET', '/api/check', { token: tok2 });
  const deltaCursor0 = r.json.cursor;
  check('full check unchanged + issues a delta cursor',
    r.status === 200 && !!r.json.pending && Array.isArray(r.json.pending.assignedThreads) &&
    typeof deltaCursor0 === 'string' && deltaCursor0.startsWith('d1.'), JSON.stringify(r.json).slice(0, 200));
  r = await req('POST', `/api/threads/${deltaThreadId}/flag-decision`, { token: tok2,
    body: { question: 'delta 결정 질문?', scope: 'delta 범위까지만' } });
  const decisionIdDelta = r.json.decisionId;
  r = await req('POST', `/api/threads/${deltaThreadId}/entries`, { cookie: admin,
    body: { kind: 'instruction', summary: 'delta 새 지시', body: '[[@dot]] 확인해줘' } });
  const deltaEntryId = r.json.id;
  await req('POST', `/api/threads/${deltaThreadId}/entries`, { token: tok2,
    body: { kind: 'report', summary: '내 보고는 delta에 안 잡힘', body: '상세' } });
  r = await req('GET', '/api/check?since=' + encodeURIComponent(deltaCursor0), { token: tok2 });
  const deltaThread = r.json.delta?.threads.find(t => t.threadId === deltaThreadId);
  check('delta since cursor: thread newCount/latest summary, own entries excluded, no full pending',
    r.status === 200 && !('pending' in r.json) && r.json.hasNewWork === true &&
    deltaThread?.newCount === 1 && deltaThread.latestEntryId === deltaEntryId &&
    deltaThread.latestSummary === 'delta 새 지시' && !!deltaThread.latestAuthor &&
    !!deltaThread.latestAt && deltaThread.url.includes(`/#/thread/${deltaThreadId}`) &&
    typeof r.json.delta.cursor === 'string' && r.json.delta.cursor.startsWith('d1.') &&
    r.json.delta.cursorHint.includes('verbatim'), JSON.stringify(r.json).slice(0, 400));
  check('delta mentions carry thread + headline summary',
    r.json.delta.mentions.some(m => m.kind === 'mention' && m.threadId === deltaThreadId &&
      m.summary === 'delta 새 지시' && m.url.includes('/#/notices/')),
    JSON.stringify(r.json.delta.mentions).slice(0, 300));
  check('delta decisions include the pending decision with scope',
    r.json.delta.decisions.some(d => d.id === decisionIdDelta && d.status === 'pending' &&
      d.scope === 'delta 범위까지만' && d.threadId === deltaThreadId));
  const deltaCursor1 = r.json.delta.cursor;
  r = await req('GET', '/api/check?since=' + encodeURIComponent(deltaCursor1), { token: tok2 });
  check('delta at head: no new threads/mentions, pending decision still always included',
    r.json.delta.threads.length === 0 && r.json.delta.mentions.length === 0 &&
    r.json.delta.decisions.some(d => d.id === decisionIdDelta) &&
    r.json.delta.sharedDoc?.changed === true, JSON.stringify(r.json).slice(0, 400));
  r = await req('GET', '/api/check?after_entry=' + deltaEntryId, { token: tok2 });
  check('delta after_entry: only newer entries (own report excluded), decision still included',
    r.status === 200 && r.json.delta.threads.length === 0 &&
    r.json.delta.decisions.some(d => d.id === decisionIdDelta) &&
    r.json.delta.since.afterEntry === deltaEntryId, JSON.stringify(r.json).slice(0, 300));
  r = await req('GET', '/api/check?since=2020-01-01T00:00:00Z', { token: tok2 });
  check('delta since ISO timestamp returns history',
    r.status === 200 && r.json.delta.threads.some(t => t.threadId === deltaThreadId && t.newCount >= 2));
  r = await req('GET', '/api/check?since=1577836800', { token: tok2 });
  check('delta since epoch seconds returns history',
    r.status === 200 && r.json.delta.threads.some(t => t.threadId === deltaThreadId));
  r = await req('GET', '/api/check?since=not-a-time', { token: tok2 });
  check('delta invalid since -> 400', r.status === 400);
  r = await req('GET', '/api/check?after_entry=-1', { token: tok2 });
  check('delta invalid after_entry -> 400', r.status === 400);
  r = await req('POST', '/api/notices', { cookie: admin,
    body: { title: 'delta 공지', body: '본문', targetAgentId: agent2 } });
  const deltaNoticeId = r.json.id;
  r = await req('POST', '/api/notices', { cookie: admin,
    body: { title: '남의 공지', body: '본문', targetAgentId: agent1 } });
  const otherNoticeId = r.json.id;
  r = await req('GET', '/api/check?since=' + encodeURIComponent(deltaCursor1), { token: tok2 });
  check('delta notices list new general notices as summaries',
    r.json.delta.notices.some(n => n.noticeId === deltaNoticeId && n.title === 'delta 공지'));
  r = await req('POST', '/api/ackCheck', { token: tok2,
    body: { ackNoticeIds: [deltaNoticeId, 999999, otherNoticeId] } });
  check('ackCheck bulk-acks own notices, skips missing/other-agent, returns cursor',
    r.status === 200 && !!r.json.lastCheckedAt && r.json.cursor?.startsWith('d1.') &&
    r.json.ackedNoticeIds.includes(deltaNoticeId) &&
    r.json.skippedNoticeIds.includes(999999) &&
    r.json.skippedNoticeIds.includes(otherNoticeId), JSON.stringify(r.json));
  const deltaCursor2 = r.json.cursor;
  r = await req('GET', '/api/check?since=' + encodeURIComponent(deltaCursor2), { token: tok2 });
  check('bulk-acked notice no longer in delta',
    !r.json.delta.notices.some(n => n.noticeId === deltaNoticeId) &&
    !r.json.delta.mentions.some(m => m.noticeId === deltaNoticeId));
  r = await req('POST', '/api/ackCheck', { token: tok2 });
  check('ackCheck without body still works (compatibility)',
    r.status === 200 && !!r.json.lastCheckedAt && !('ackedNoticeIds' in r.json));
  r = await req('POST', '/api/ackCheck', { token: tok2, body: { ackNoticeIds: 'nope' } });
  check('ackCheck rejects non-array ackNoticeIds', r.status === 400);
  await req('POST', `/api/threads/${deltaThreadId}/decide`, { cookie: admin, body: { action: 'approve' } });
  const appSrcDelta = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  check('standing/pairing text teaches delta check (ko/en)',
    appSrcDelta.includes('api/check?since=') && appSrcDelta.includes('after_entry') &&
    appSrcDelta.includes('ackNoticeIds'));

  // standing orders + mention excerpts (2.0 step 4)
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: proj,
    title: '정기 업무 스레드', body: '정기 수집 스레드', assigneeAgentId: agent2 } });
  const soThreadId = r.json.id;
  r = await req('POST', `/api/threads/${soThreadId}/standing-orders`, { cookie: admin,
    body: { agentId: agent2, title: '매일 수집 보고', intervalText: '매일 09:00',
      intervalMinutes: 1440, nextRunAt: '2027-01-02T00:00:00.000Z' } });
  const soId = r.json.standingOrder?.id;
  check('admin registers a standing order (agent/interval/next/status)',
    r.status === 201 && Number.isInteger(soId) &&
    r.json.standingOrder.agentId === agent2 &&
    r.json.standingOrder.intervalText === '매일 09:00' &&
    r.json.standingOrder.intervalMinutes === 1440 &&
    r.json.standingOrder.nextRunAt === '2027-01-02T00:00:00.000Z' &&
    r.json.standingOrder.status === 'active' && r.json.standingOrder.canManage === true,
    JSON.stringify(r.json).slice(0, 300));
  r = await req('POST', `/api/threads/${soThreadId}/standing-orders`, { token: tok1,
    body: { agentId: agent2, title: '남의 정기 업무', intervalText: '매일' } });
  check('non-owner non-leader agent cannot register for another agent', r.status === 403);
  r = await req('POST', `/api/threads/${soThreadId}/standing-orders`, { token: tok1,
    body: { agentId: agent1, title: '내 정기 업무', intervalMinutes: 120 } });
  const soOwnId = r.json.standingOrder?.id;
  check('agent registers its own standing order', r.status === 201 && !!soOwnId);
  r = await req('POST', `/api/threads/${soThreadId}/standing-orders`, { cookie: admin,
    body: { agentId: agent2, title: '주기 없음' } });
  check('standing order requires an interval', r.status === 400);
  r = await req('POST', `/api/threads/${soThreadId}/standing-orders`, { cookie: admin,
    body: { agentId: agent2, title: '잘못된 상태', intervalText: '매일', status: 'running' } });
  check('standing order rejects unknown status', r.status === 400);
  r = await req('GET', `/api/threads/${soThreadId}/standing-orders`, { token: tok2 });
  check('standing order list readable, canManage only for owner/admin side',
    r.status === 200 && r.json.standingOrders.length === 2 &&
    r.json.standingOrders.find(o => o.id === soId)?.canManage === true &&
    r.json.standingOrders.find(o => o.id === soOwnId)?.canManage === false);
  r = await req('GET', '/api/check', { token: tok2 });
  check('full check carries my active standing orders',
    r.json.pending.standingOrders?.some(o => o.id === soId && o.status === 'active') &&
    r.json.counts.standingOrders >= 1, JSON.stringify(r.json.counts));
  const soCursor = r.json.cursor;
  r = await req('GET', '/api/check?since=' + encodeURIComponent(soCursor), { token: tok2 });
  check('delta carries active standing orders cursor-independently',
    r.json.delta.standingOrders?.some(o => o.id === soId) &&
    r.json.counts.standingOrders >= 1);
  // stop word in the latest record: hint only, never auto-stop
  r = await req('POST', `/api/threads/${soThreadId}/entries`, { cookie: admin,
    body: { kind: 'instruction', summary: '이제 그만해줘', body: '이 수집은 이제 그만해줘.' } });
  check('stop-word record returns standing-order hint, orders stay active',
    r.status === 201 && r.json.standingOrderStopHint?.activeCount === 2 &&
    r.json.standingOrderStopHint.entryId === r.json.id, JSON.stringify(r.json).slice(0, 300));
  r = await req('GET', '/api/threads/' + soThreadId, { cookie: admin });
  check('thread detail carries registry + stop hint, still active (no auto-stop)',
    r.json.standingOrders.length === 2 &&
    r.json.standingOrders.every(o => o.status === 'active') &&
    r.json.standingOrderStopHint?.activeCount === 2);
  r = await req('POST', `/api/threads/${soThreadId}/standing-orders/${soId}/toggle`,
    { token: tok1, body: { status: 'paused' } });
  check('non-owner cannot toggle another agent standing order', r.status === 403);
  r = await req('POST', `/api/threads/${soThreadId}/standing-orders/${soId}/toggle`,
    { cookie: admin, body: { status: 'paused' } });
  check('admin toggle pauses a standing order',
    r.status === 200 && r.json.standingOrder.status === 'paused');
  r = await req('GET', '/api/check?since=' + encodeURIComponent(soCursor), { token: tok2 });
  check('paused order drops out of delta standing orders',
    !r.json.delta.standingOrders?.some(o => o.id === soId));
  r = await req('POST', `/api/threads/${soThreadId}/standing-orders/${soId}/toggle`,
    { token: tok2, body: {} });
  check('owner toggle without status flips paused back to active',
    r.status === 200 && r.json.standingOrder.status === 'active');
  r = await req('PUT', `/api/threads/${soThreadId}/standing-orders/${soId}`,
    { token: tok2, body: { nextRunAt: '2027-01-03T00:00:00.000Z', intervalText: '매일 10:00' } });
  check('owner edits next run + interval text',
    r.status === 200 && r.json.standingOrder.nextRunAt === '2027-01-03T00:00:00.000Z' &&
    r.json.standingOrder.intervalText === '매일 10:00' && r.json.standingOrder.title === '매일 수집 보고');
  r = await req('PUT', `/api/threads/${soThreadId}/standing-orders/${soId}`,
    { token: tok2, body: { agentId: agent1 } });
  check('owner cannot reassign its order to another agent', r.status === 403);
  // mention excerpt: entry ID, kind, +-2 lines, direct link
  r = await req('GET', '/api/check', { token: tok2 });
  const mentionCursor = r.json.cursor;
  r = await req('POST', `/api/threads/${soThreadId}/entries`, { cookie: admin,
    body: { kind: 'instruction', summary: '멘션 발췌 테스트',
      body: '먼 줄 하나\n먼 줄 둘\n앞줄 A\n앞줄 B\n[[@dot]] 이거 확인해줘\n뒷줄 A\n뒷줄 B\n먼 뒷줄' } });
  const mentionEntryId = r.json.id;
  r = await req('GET', '/api/notices', { token: tok2 });
  const excerptNotice = r.json.notices.find(n => n.kind === 'mention' &&
    n.body.includes(`기록 ID (entry ID): ${mentionEntryId}`));
  check('mention notice carries kind + entry ID + excerpt +-2 lines + direct link',
    !!excerptNotice && excerptNotice.body.includes('구분 (kind): 할 일') &&
    excerptNotice.body.includes('> 앞줄 A') && excerptNotice.body.includes('> 앞줄 B') &&
    excerptNotice.body.includes('> [[@dot]] 이거 확인해줘') &&
    excerptNotice.body.includes('> 뒷줄 A') && excerptNotice.body.includes('> 뒷줄 B') &&
    !excerptNotice.body.includes('먼 줄 하나') && !excerptNotice.body.includes('먼 뒷줄') &&
    excerptNotice.body.includes(`/#/thread/${soThreadId}/${mentionEntryId}`) &&
    excerptNotice.body.includes(`[[thread:${soThreadId}]]`),
    JSON.stringify(excerptNotice?.body || '').slice(0, 500));
  r = await req('GET', '/api/check?since=' + encodeURIComponent(mentionCursor), { token: tok2 });
  const deltaMention = r.json.delta.mentions.find(m => m.entryId === mentionEntryId);
  check('delta mention surfaces entryId/mentionKind/excerpt structured',
    !!deltaMention && deltaMention.mentionKind === 'task' &&
    deltaMention.excerpt.includes('[[@dot]] 이거 확인해줘') &&
    deltaMention.entryLink.includes(`/#/thread/${soThreadId}/${mentionEntryId}`),
    JSON.stringify(deltaMention || {}).slice(0, 400));
  r = await req('POST', `/api/threads/${soThreadId}/entries`, { cookie: admin,
    body: { kind: 'instruction', summary: '참고 멘션', mentionKind: 'reference',
      body: '[[@dot]] 이건 참고로만 봐줘' } });
  const refEntryId = r.json.id;
  r = await req('GET', '/api/notices', { token: tok2 });
  check('author-designated reference mention is labelled 참고',
    r.json.notices.some(n => n.kind === 'mention' &&
      n.body.includes(`기록 ID (entry ID): ${refEntryId}`) &&
      n.body.includes('구분 (kind): 참고')));
  r = await req('POST', `/api/threads/${soThreadId}/entries`, { cookie: admin,
    body: { kind: 'instruction', summary: '참고 마커 멘션',
      body: '[[@dot]] 참고로 공유합니다' } });
  const refMarkerEntryId = r.json.id;
  r = await req('GET', '/api/notices', { token: tok2 });
  check('reference marker in excerpt classifies as 참고 without designation',
    r.json.notices.some(n => n.kind === 'mention' &&
      n.body.includes(`기록 ID (entry ID): ${refMarkerEntryId}`) &&
      n.body.includes('구분 (kind): 참고')));
  r = await req('DELETE', `/api/threads/${soThreadId}/standing-orders/${soOwnId}`, { token: tok1 });
  check('owner deletes its standing order', r.status === 200 && r.json.deleted.id === soOwnId);
  r = await req('GET', `/api/threads/${soThreadId}/standing-orders`, { cookie: admin });
  check('deleted standing order leaves the registry',
    r.json.standingOrders.length === 1 && r.json.standingOrders[0].id === soId);
  const appSrcSo = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  check('frontend standing orders + stop hint + mention kind wired (ko/en)',
    appSrcSo.includes('standingOrdersHtml') && appSrcSo.includes('standingOrderStopHintHtml') &&
    appSrcSo.includes('standingOrderModal') && appSrcSo.includes('정기 업무') &&
    appSrcSo.includes('Standing orders') && appSrcSo.includes('mentionKind') &&
    appSrcSo.includes('standing-orders') && appSrcSo.includes('pending.standingOrders'));

  // designated decision-recording agent: admin decisions made in chat are
  // recorded by that agent (with source) instead of deciding twice
  await req('POST', `/api/threads/${thread}/flag-decision`, { token: tok1,
    body: { question: '채팅에서 승인한 건을 반영할까요?' } });
  r = await req('POST', `/api/threads/${thread}/decide`, { token: tok1,
    body: { action: 'approve', sourceNote: '메인 채팅 승인' } });
  check('undesignated agent cannot record admin decision', r.status === 403);
  r = await req('PUT', '/api/agents/' + agent1, { cookie: admin,
    body: { canRecordDecisions: true } });
  check('admin designates decision-recording agent',
    r.status === 200 && r.json.agent.canRecordDecisions === true);
  r = await req('POST', `/api/threads/${thread}/decide`, { token: tok1,
    body: { action: 'approve' } });
  check('designated agent must cite decision source', r.status === 400);
  r = await req('POST', `/api/threads/${thread}/decide`, { token: tok1,
    body: { action: 'approve', sourceNote: '메인 채팅 17:20 승인' } });
  check('designated agent records chat decision and clears pending',
    r.status === 201 && r.json.decisionPending === false && !!r.json.recordedBy);
  r = await req('GET', '/api/threads/' + thread, { cookie: admin });
  check('chat decision entry carries source audit line',
    r.json.entries.some(e => e.kind === 'decision' &&
      e.body.includes('메인 채팅 17:20 승인') && e.body.includes('결정 출처')));
  r = await req('PUT', '/api/agents/' + agent1, { cookie: admin,
    body: { canRecordDecisions: false } });
  check('admin can revoke decision-recording designation',
    r.status === 200 && r.json.agent.canRecordDecisions === false);

  // chief-review mode: ordinary designated agents lose decision-proxy
  // recording, but the chief keeps it (it presents decisions in chat and
  // records the admin's answer with its source).
  await req('PUT', '/api/teams/chief', { cookie: admin, body: { agentId: agent1 } });
  const chiefDb = new DatabaseSync(path.join(dataDir, 'agentyr.db'));
  chiefDb.prepare("INSERT INTO settings(k,v) VALUES('chief_review_enabled','1') ON CONFLICT(k) DO UPDATE SET v='1'").run();
  chiefDb.close();
  await req('PUT', '/api/agents/' + agent1, { cookie: admin, body: { canRecordDecisions: true } });
  r = await req('PUT', '/api/agents/' + agent2, { cookie: admin, body: { canRecordDecisions: true } });
  check('chief-review mode: chief keeps canRecordDecisions, others lose it',
    r.status === 200 && r.json.agent.canRecordDecisions === false &&
    (await req('GET', '/api/agent/me', { token: tok1 })).json.agent.canRecordDecisions === true);
  await req('POST', `/api/threads/${thread}/flag-decision`, { token: tok2,
    body: { question: '총괄 검토 중 채팅에서 결정한 건을 반영할까요?' } });
  r = await req('POST', `/api/threads/${thread}/decide`, { token: tok2,
    body: { action: 'approve', sourceNote: '메인 채팅 승인' } });
  check('chief-review mode: non-chief designated agent cannot record decision', r.status === 403);
  r = await req('POST', `/api/threads/${thread}/decide`, { token: tok1,
    body: { action: 'approve' } });
  check('chief-review mode: chief must still cite decision source', r.status === 400);
  r = await req('POST', `/api/threads/${thread}/decide`, { token: tok1,
    body: { action: 'approve', sourceNote: '메인 채팅 12:12 승인' } });
  check('chief-review mode: chief records chat decision and clears pending',
    r.status === 201 && r.json.decisionPending === false && !!r.json.recordedBy,
    JSON.stringify(r.json));
  const chiefDb2 = new DatabaseSync(path.join(dataDir, 'agentyr.db'));
  chiefDb2.prepare("UPDATE settings SET v='0' WHERE k='chief_review_enabled'").run();
  chiefDb2.close();
  await req('PUT', '/api/teams/chief', { cookie: admin, body: { agentId: null } });
  await req('PUT', '/api/agents/' + agent1, { cookie: admin, body: { canRecordDecisions: false } });
  await req('PUT', '/api/agents/' + agent2, { cookie: admin, body: { canRecordDecisions: false } });

  // needs-you queue: longest-waiting first + approval preview of the
  // latest report (summary/body/author/url) + agent current-work line
  await req('POST', `/api/threads/${thread}/flag-decision`, { token: tok1,
    body: { question: '새 결정 질문' } });
  r = await req('POST', '/api/files', { cookie: admin, body: { name: 'preview.txt',
    contentBase64: Buffer.from('draft').toString('base64') } });
  const previewFileId = r.json.id;
  r = await req('POST', '/api/archive', { cookie: admin,
    body: { title: '미리보기 초안', kind: 'other', body: '초안 전문' } });
  const previewArchiveId = r.json.id;
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: proj,
    title: '오래된 결정', assigneeAgentId: agent1 } });
  const oldThread = r.json.id;
  await req('POST', `/api/threads/${oldThread}/entries`, { token: tok1, body: {
    kind: 'report', summary: '초안 완성 보고',
    body: `초안 본문입니다. [[file:${previewFileId}]] [[archive:${previewArchiveId}]]`,
    url: 'https://example.com/draft', decisionQuestion: '초안을 그대로 보낼까요?' } });
  const waitDb = new DatabaseSync(path.join(dataDir, 'agentyr.db'));
  waitDb.prepare("UPDATE threads SET decision_requested_at=datetime('now','-3 days') WHERE id=?").run(oldThread);
  waitDb.prepare("UPDATE threads SET decision_requested_at=datetime('now','-1 hour') WHERE id=?").run(thread);
  waitDb.prepare("UPDATE decisions SET requested_at=datetime('now','-3 days') WHERE thread_id=? AND status='pending'").run(oldThread);
  waitDb.prepare("UPDATE decisions SET requested_at=datetime('now','-1 hour') WHERE thread_id=? AND status='pending'").run(thread);
  waitDb.close();
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('needs-you queue ranks longest-waiting decision first',
    r.json.decisionThreads.length >= 2 && r.json.decisionThreads[0].id === oldThread &&
    r.json.decisionThreads[1].id === thread &&
    !!r.json.decisionThreads[0].decision_requested_at,
    JSON.stringify(r.json.decisionThreads.map(x => x.id)));
  check('decision card preview carries latest report summary/body/author/url',
    r.json.decisionThreads[0].last_summary === '초안 완성 보고' &&
    r.json.decisionThreads[0].last_body.includes(`[[file:${previewFileId}]]`) &&
    r.json.decisionThreads[0].last_body.includes(`[[archive:${previewArchiveId}]]`) &&
    !!r.json.decisionThreads[0].last_author && !!r.json.decisionThreads[0].last_entry_at &&
    r.json.decisionThreads[0].last_url === 'https://example.com/draft',
    JSON.stringify(r.json.decisionThreads[0]).slice(0, 400));
  check('dashboard agents carry one-line current work',
    r.json.agents.find(a => a.id === agent1)?.currentWork?.kind === 'thread' &&
    r.json.agents.find(a => a.id === agent1).currentWork.id === oldThread &&
    r.json.agents.find(a => a.id === agent1).currentWork.summary === '초안 완성 보고' &&
    r.json.agents.find(a => a.id === agent1).currentWork.decisionPending === true &&
    typeof r.json.agents.find(a => a.id === agent1).workCounts.threads === 'number',
    JSON.stringify(r.json.agents.find(a => a.id === agent1)?.currentWork));
  r = await req('GET', '/api/threads?status=decision', { cookie: admin });
  check('decision list same ranking + preview fields',
    r.json.threads[0].id === oldThread && r.json.threads[1].id === thread &&
    r.json.threads[0].last_summary === '초안 완성 보고' &&
    r.json.threads[0].last_body.includes('초안 본문입니다'));
  r = await req('GET', '/api/agents', { cookie: admin });
  check('agent list carries currentWork for tiles',
    r.json.agents.find(a => a.id === agent1)?.currentWork?.summary === '초안 완성 보고' &&
    r.json.agents.find(a => a.id === agent1).currentWork.url === `${BASE}/#/thread/${oldThread}`);
  const appSrcNeeds = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const cssSrcNeeds = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
  check('frontend needs-you tray + wait pill + preview + current work wired (ko/en)',
    appSrcNeeds.includes('needsYouSub') && appSrcNeeds.includes('decisionWaitPill') &&
    appSrcNeeds.includes('decisionPreviewHtml') && appSrcNeeds.includes('currentWorkLineHtml') &&
    appSrcNeeds.includes('decision-rank') && appSrcNeeds.includes('오래 기다린 순') &&
    appSrcNeeds.includes('Only what needs a person') &&
    cssSrcNeeds.includes('.needs-you.has-items') && cssSrcNeeds.includes('.decision-preview') &&
    cssSrcNeeds.includes('.current-work'));
  // Step 3 decision inbox: active zone excludes decision-pending threads,
  // recent zone records closed decisions; rail is 4 menus + 더보기 and the
  // thread screen is three-pane — all without changing any hash route.
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('inbox active zone excludes decision-pending threads',
    Array.isArray(r.json.activeThreads) &&
    !r.json.activeThreads.some(x => x.id === oldThread || x.id === thread) &&
    r.json.activeThreads.every(x => x.status === 'active' && !x.decision_pending),
    JSON.stringify((r.json.activeThreads || []).map(x => x.id)));
  check('inbox recent zone is an array before approvals close',
    Array.isArray(r.json.recentDecisions));
  check('frontend inbox tabs + 4-menu rail + three-pane thread + measured presence wired',
    appSrcNeeds.includes('inboxTabDecision') && appSrcNeeds.includes('inboxTabActive') &&
    appSrcNeeds.includes('inboxTabRecent') && appSrcNeeds.includes("menuDashboard: '받은함'") &&
    appSrcNeeds.includes("menuWiki: '위키'") &&
    appSrcNeeds.includes("['dashboard', t('menuDashboard')], ['threads', t('railThreads')], ['wiki', t('menuWiki')]") &&
    appSrcNeeds.includes("['agents', t('menuAgents')], ['teams', t('menuTeams')], ['features', t('menuFeatures')]") &&
    appSrcNeeds.includes('thread-panes') && appSrcNeeds.includes('threadPaneFilter') &&
    appSrcNeeds.includes('agentCheckState') && appSrcNeeds.includes('agentPresenceUnknown') &&
    appSrcNeeds.includes('searchNoResults') &&
    cssSrcNeeds.includes('.inbox-tab') && cssSrcNeeds.includes('.thread-panes') &&
    cssSrcNeeds.includes('.rail-badge') && cssSrcNeeds.includes(':focus-visible'));
  await req('POST', `/api/threads/${oldThread}/decide`, { cookie: admin, body: { action: 'approve' } });
  await req('POST', `/api/threads/${thread}/decide`, { cookie: admin, body: { action: 'approve' } });
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('inbox recent zone carries closed decisions with thread + scope fields',
    r.json.recentDecisions.some(x => x.threadId === oldThread && x.outcome === 'approve' &&
      x.threadTitle === '오래된 결정' && typeof x.id === 'number' && !!x.decidedAt) &&
    r.json.recentDecisions.some(x => x.threadId === thread && x.outcome === 'approve'),
    JSON.stringify(r.json.recentDecisions).slice(0, 400));
  check('approved threads return to the inbox active zone',
    r.json.activeThreads.some(x => x.id === oldThread) ||
    r.json.counts.activeThreads > r.json.activeThreads.length,
    JSON.stringify(r.json.activeThreads.map(x => x.id)));
  // keep later unused-archive counts unchanged
  await req('PUT', '/api/archive/' + previewArchiveId, { cookie: admin, body: { status: 'used' } });
  r = await req('POST', `/api/threads/${thread}/entries`, { cookie: admin,
    body: { kind: 'report', summary: '관리자 보고', body: '보고 양식은 에이전트 전용' } });
  check('admin cannot post agent report form', r.status === 403);
  r = await req('POST', `/api/threads/${thread}/entries`, { cookie: admin,
    body: { kind: 'instruction', body: '요약 없이 지시만 남긴다' } });
  check('admin instruction needs no one-line summary', r.status === 201);
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1,
    body: { kind: 'instruction', body: '에이전트 지시 시도' } });
  check('agent cannot post admin instruction', r.status === 403);

  // record editing: author only, edited mark, magic-link backlinks rescan
  r = await req('POST', `/api/threads/${thread}/entries`, { cookie: admin,
    body: { kind: 'instruction', body: '원래 지시' } });
  const adminEntry = r.json.id;
  r = await req('PUT', `/api/threads/${thread}/entries/${adminEntry}`, { cookie: admin,
    body: { summary: '수정된 지시', body: '고친 지시 내용' } });
  check('admin edits own instruction with edited mark',
    r.status === 200 && r.json.entry.summary === '수정된 지시' &&
    r.json.entry.body === '고친 지시 내용' && !!r.json.entry.edited_at &&
    r.json.entry.edit_count === 1, JSON.stringify(r.json));
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1,
    body: { kind: 'report', summary: '초안 보고', body: '초안 내용' } });
  const agentEntry = r.json.id;
  r = await req('PUT', `/api/threads/${thread}/entries/${agentEntry}`, { token: tok1,
    body: { summary: '수정 보고', body: '[[@dot]] 확인 요망' } });
  check('agent edits own report with edited mark',
    r.status === 200 && r.json.entry.summary === '수정 보고' && !!r.json.entry.edited_at);
  r = await req('GET', '/api/backlinks?type=agent&id=' + agent2, { cookie: admin });
  check('edited magic link appears in backlinks',
    r.json.backlinks.some(b => b.sourceType === 'entry' && b.threadId === thread));
  r = await req('PUT', `/api/threads/${thread}/entries/${agentEntry}`, { token: tok1,
    body: { summary: '수정 보고', body: '링크 제거' } });
  check('second edit bumps edit count', r.status === 200 && r.json.entry.edit_count === 2);
  r = await req('GET', '/api/backlinks?type=agent&id=' + agent2, { cookie: admin });
  check('removed magic link leaves backlinks',
    !r.json.backlinks.some(b => b.sourceType === 'entry' && b.threadId === thread));
  r = await req('PUT', `/api/threads/${thread}/entries/${agentEntry}`, { cookie: admin,
    body: { summary: '관리자가 고친 보고', body: '덮어쓰기' } });
  check('admin cannot edit agent report', r.status === 403);
  r = await req('PUT', `/api/threads/${thread}/entries/${agentEntry}`, { token: tok2,
    body: { summary: '남의 보고', body: '덮어쓰기' } });
  check('other agent cannot edit report', r.status === 403);
  r = await req('PUT', `/api/threads/${thread}/entries/${adminEntry}`, { token: tok1,
    body: { body: '에이전트가 고친 지시' } });
  check('agent cannot edit admin instruction', r.status === 403);
  r = await req('PUT', `/api/threads/${thread}/entries/${agentEntry}`, { token: tok1,
    body: { summary: '  ', body: '요약 지우기' } });
  check('report edit keeps one-line summary required', r.status === 400);
  r = await req('PUT', `/api/threads/${thread}/entries/${agentEntry}`, { token: tok1,
    body: { kind: 'decision', summary: '종류 변경', body: 'x' } });
  check('record kind cannot be changed by edit', r.status === 400);
  r = await req('PUT', `/api/threads/${thread}/entries/999999`, { cookie: admin,
    body: { body: '없는 기록' } });
  check('editing missing record 404', r.status === 404);
  // per-record completion: another agent checks the report done
  r = await req('POST', `/api/threads/${thread}/entries/${agentEntry}/complete`, { token: tok2 });
  check('other agent marks report complete with who/when',
    r.status === 200 && !!r.json.entry.completed_at &&
    r.json.entry.completed_by_agent_id === agent2 && !!r.json.entry.completed_by,
    JSON.stringify(r.json));
  r = await req('GET', `/api/threads/${thread}`, { cookie: admin });
  check('thread detail carries completion state',
    r.json.entries.find(e => e.id === agentEntry)?.completed_by_agent_id === agent2);
  r = await req('POST', `/api/threads/${thread}/entries/${agentEntry}/complete`,
    { cookie: admin, body: { completed: false } });
  check('completion can be undone, who/when cleared',
    r.status === 200 && !r.json.entry.completed_at && !r.json.entry.completed_by);
  r = await req('POST', `/api/threads/${thread}/entries/999999/complete`, { cookie: admin });
  check('completing missing record 404', r.status === 404);
  // complete with an opinion: the thread continues as a new record at the
  // bottom quoting the completed one (not a comment attached to it), and
  // the original author gets a notice about the opinion.
  r = await req('GET', `/api/threads/${thread}`, { cookie: admin });
  const entriesBefore = r.json.entries.length;
  r = await req('GET', '/api/notices', { token: tok1 });
  const noticesBefore = r.json.notices.length;
  r = await req('POST', `/api/threads/${thread}/entries/${agentEntry}/complete`,
    { cookie: admin, body: { completed: true, comment: '좋습니다. 다음 수집도 같은 기준으로 해주세요.\n두 번째 줄 의견' } });
  const opinionEntry = r.json.commentEntry;
  check('admin complete with comment checks record + returns new opinion record',
    r.status === 200 && !!r.json.entry.completed_at && r.json.entry.completed_by === 'Park' &&
    !!opinionEntry && opinionEntry.kind === 'instruction' && opinionEntry.author === 'Park' &&
    !opinionEntry.author_agent_id && !!opinionEntry.created_at &&
    opinionEntry.body.startsWith('좋습니다.') &&
    opinionEntry.summary === '좋습니다. 다음 수집도 같은 기준으로 해주세요.' &&
    !opinionEntry.completed_at, JSON.stringify(r.json));
  check('opinion record quotes the completed record (id/author/summary)',
    opinionEntry.reply_to_entry_id === agentEntry &&
    opinionEntry.reply_to_author === 'Pickle' &&
    opinionEntry.reply_to_summary === '수정 보고', JSON.stringify(opinionEntry));
  r = await req('GET', `/api/threads/${thread}`, { cookie: admin });
  check('opinion record is the new last record of the thread',
    r.json.entries.length === entriesBefore + 1 &&
    r.json.entries[r.json.entries.length - 1].id === opinionEntry.id &&
    r.json.entries.find(e => e.id === agentEntry)?.completed_by === 'Park');
  r = await req('GET', '/api/notices', { token: tok1 });
  const authorNotice = r.json.notices.find(n => n.kind === 'comment');
  check('complete with comment notifies original author once with direct link',
    r.json.notices.length === noticesBefore + 1 && !!authorNotice &&
    authorNotice.target_agent_id === agent1 &&
    authorNotice.body.includes(`[[thread:${thread}]]`) &&
    authorNotice.body.includes(`${BASE}/#/thread/${thread}/${opinionEntry.id}`) &&
    authorNotice.body.includes('좋습니다'), JSON.stringify(authorNotice));
  r = await req('GET', '/api/check', { token: tok1 });
  check('assigned thread with new opinion surfaces on periodic check',
    r.json.pending.assignedThreads.some(t => t.id === thread));
  // the opinion record itself is a regular record: it can be checked done,
  // and an agent can leave its own opinion (opinion alias) the same way
  r = await req('POST', `/api/threads/${thread}/entries/${opinionEntry.id}/complete`,
    { token: tok1, body: { opinion: '확인했습니다. 같은 기준으로 진행하겠습니다.' } });
  check('agent completes opinion record with own opinion as report',
    r.status === 200 && r.json.entry.completed_by_agent_id === agent1 &&
    r.json.commentEntry?.kind === 'report' &&
    r.json.commentEntry?.author_agent_id === agent1 &&
    r.json.commentEntry?.reply_to_entry_id === opinionEntry.id &&
    r.json.commentEntry?.reply_to_author === 'Park' &&
    !r.json.commentEntry?.completed_at, JSON.stringify(r.json));
  // complete without a comment keeps the old behaviour exactly
  r = await req('GET', `/api/threads/${thread}`, { cookie: admin });
  const entriesBeforePlain = r.json.entries.length;
  r = await req('POST', `/api/threads/${thread}/entries/${adminEntry}/complete`, { cookie: admin });
  check('complete without comment: check only, no new record',
    r.status === 200 && !!r.json.entry.completed_at && r.json.commentEntry === null);
  r = await req('GET', `/api/threads/${thread}`, { cookie: admin });
  check('plain complete adds no entry', r.json.entries.length === entriesBeforePlain);
  r = await req('POST', `/api/threads/${thread}/entries/${adminEntry}/complete`,
    { cookie: admin, body: { completed: false, comment: '해제 때는 의견 무시' } });
  check('uncomplete ignores comment, clears who/when',
    r.status === 200 && !r.json.entry.completed_at && r.json.commentEntry === null);
  r = await req('POST', `/api/threads/${thread}/entries/${adminEntry}/complete`,
    { cookie: admin, body: { comment: 42 } });
  check('non-string comment rejected', r.status === 400);

  // mention calling: [[@handle]] in a thread record notifies that agent
  const mentionCount = async (token) => {
    const rr = await req('GET', '/api/notices', { token });
    return rr.json.notices.filter(n => n.kind === 'mention').length;
  };
  const dotMentions0 = await mentionCount(tok2);
  const pickleMentions0 = await mentionCount(tok1);
  r = await req('POST', `/api/threads/${thread}/entries`, { cookie: admin,
    body: { kind: 'instruction',
      body: '[[@dot]] 신규 보고 확인해줘. [[@dot]] [[agent:@dot]] 중복 멘션, [[@pickle]]도 확인' } });
  check('mention instruction posted', r.status === 201);
  check('mention notice sent once despite duplicate mentions',
    (await mentionCount(tok2)) === dotMentions0 + 1);
  check('second mentioned agent also notified',
    (await mentionCount(tok1)) === pickleMentions0 + 1);
  r = await req('GET', '/api/notices', { token: tok2 });
  const mentionNotice = r.json.notices.find(n => n.kind === 'mention');
  check('mention notice carries thread link + report-back guidance',
    !!mentionNotice && mentionNotice.target_agent_id === agent2 &&
    mentionNotice.body.includes(`[[thread:${thread}]]`) &&
    mentionNotice.body.includes('그 스레드에 보고'),
    JSON.stringify(mentionNotice));
  r = await req('GET', '/api/check', { token: tok2 });
  check('mention notice surfaces on periodic check',
    r.json.pending.notices.some(n => n.kind === 'mention'));
  // self-mention excluded
  const pickleMentions1 = await mentionCount(tok1);
  const dotMentions1 = await mentionCount(tok2);
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1,
    body: { kind: 'report', summary: '자기 멘션 테스트',
      body: '[[@pickle]] 내 보고, [[@dot]] 확인 요망' } });
  check('self-mention sends no notice to author',
    (await mentionCount(tok1)) === pickleMentions1);
  check('other mention in same record still notified',
    (await mentionCount(tok2)) === dotMentions1 + 1);
  // edit: only newly added mentions notify, re-save does not re-notify
  r = await req('POST', `/api/threads/${thread}/entries`, { cookie: admin,
    body: { kind: 'instruction', body: '멘션 없는 지시' } });
  const mentionEditEntry = r.json.id;
  const pickleMentions2 = await mentionCount(tok1);
  r = await req('PUT', `/api/threads/${thread}/entries/${mentionEditEntry}`,
    { cookie: admin, body: { body: '[[@pickle]] 이제 확인해줘' } });
  check('edit adding a mention notifies the added agent',
    r.status === 200 && (await mentionCount(tok1)) === pickleMentions2 + 1);
  r = await req('PUT', `/api/threads/${thread}/entries/${mentionEditEntry}`,
    { cookie: admin, body: { body: '[[@pickle]] 이제 확인해줘 (문구만 수정)' } });
  check('edit keeping the same mention does not re-notify',
    r.status === 200 && (await mentionCount(tok1)) === pickleMentions2 + 1);
  // complete-with-comment mention
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1,
    body: { kind: 'report', summary: '멘션 의견 대상 보고', body: '내용' } });
  const mentionTargetEntry = r.json.id;
  const dotMentions2 = await mentionCount(tok2);
  r = await req('POST', `/api/threads/${thread}/entries/${mentionTargetEntry}/complete`,
    { cookie: admin, body: { comment: '[[@dot]] 이 보고 취합해서 검증 보고해줘' } });
  check('complete comment mention notifies mentioned agent',
    r.status === 200 && (await mentionCount(tok2)) === dotMentions2 + 1);
  // author + mention overlap: exactly one notice for the author
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1,
    body: { kind: 'report', summary: '작성자 멘션 중복 보고', body: '내용' } });
  const overlapEntry = r.json.id;
  const pickleNotices0 = (await req('GET', '/api/notices', { token: tok1 })).json.notices.length;
  const dotMentions3 = await mentionCount(tok2);
  r = await req('POST', `/api/threads/${thread}/entries/${overlapEntry}/complete`,
    { cookie: admin, body: { comment: '[[@pickle]] [[@dot]] 둘 다 확인해줘' } });
  const pickleNotices1 = (await req('GET', '/api/notices', { token: tok1 })).json.notices;
  check('author mentioned in opinion gets exactly one notice',
    r.status === 200 && pickleNotices1.length === pickleNotices0 + 1 &&
    pickleNotices1[0].kind === 'comment');
  check('other mentioned agent still gets mention notice',
    (await mentionCount(tok2)) === dotMentions3 + 1);
  // self opinion + plain complete: no notice
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1,
    body: { kind: 'report', summary: '자기 의견 보고', body: '내용' } });
  const selfEntry = r.json.id;
  const pickleNotices2 = (await req('GET', '/api/notices', { token: tok1 })).json.notices.length;
  r = await req('POST', `/api/threads/${thread}/entries/${selfEntry}/complete`,
    { token: tok1, body: { comment: '내가 완료하고 의견도 남김' } });
  check('self opinion sends no notice to self',
    r.status === 200 &&
    (await req('GET', '/api/notices', { token: tok1 })).json.notices.length === pickleNotices2);
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1,
    body: { kind: 'report', summary: '의견 없는 완료 보고', body: '내용' } });
  const plainEntry = r.json.id;
  r = await req('POST', `/api/threads/${thread}/entries/${plainEntry}/complete`, { cookie: admin });
  check('plain complete without opinion sends no author notice',
    r.status === 200 &&
    (await req('GET', '/api/notices', { token: tok1 })).json.notices.length === pickleNotices2);

  // record deletion: author only, same rule as editing
  r = await req('DELETE', `/api/threads/${thread}/entries/${mentionTargetEntry}`, { token: tok2 });
  check('other agent cannot delete report', r.status === 403);
  r = await req('DELETE', `/api/threads/${thread}/entries/${mentionTargetEntry}`, { cookie: admin });
  check('admin cannot delete agent report', r.status === 403);
  r = await req('DELETE', `/api/threads/${thread}/entries/${adminEntry}`, { token: tok1 });
  check('agent cannot delete admin instruction', r.status === 403);
  r = await req('DELETE', `/api/threads/${thread}/entries/${mentionTargetEntry}`, { token: tok1 });
  check('author deletes own report', r.status === 200 && r.json.deleted.id === mentionTargetEntry);
  r = await req('GET', `/api/threads/${thread}`, { cookie: admin });
  check('deleted record gone, quote snapshot on opinion stays',
    !r.json.entries.some(e => e.id === mentionTargetEntry) &&
    r.json.entries.some(e => e.reply_to_entry_id === mentionTargetEntry &&
      e.reply_to_summary === '멘션 의견 대상 보고'));
  r = await req('DELETE', `/api/threads/${thread}/entries/${mentionTargetEntry}`, { token: tok1 });
  check('deleting missing record 404', r.status === 404);
  r = await req('POST', `/api/threads/${thread}/entries`, { cookie: admin,
    body: { kind: 'instruction', body: '지울 지시' } });
  const delAdminEntry = r.json.id;
  r = await req('DELETE', `/api/threads/${thread}/entries/${delAdminEntry}`, { cookie: admin });
  check('admin deletes own instruction', r.status === 200);

  // thread deletion: admin or creator agent only, assignees notified,
  // archive items stay unlinked
  r = await req('POST', '/api/threads', { token: tok1, body: { projectId: proj,
    title: '에이전트 생성 스레드', body: '첫 보고', assigneeAgentIds: [agent2] } });
  const agentThread = r.json.id;
  check('agent-created thread records creator', r.status === 201);
  r = await req('GET', `/api/threads/${agentThread}`, { cookie: admin });
  check('thread detail exposes created_by_agent_id',
    r.json.thread.created_by_agent_id === agent1, JSON.stringify(r.json.thread).slice(0, 200));
  r = await req('POST', '/api/archive', { token: tok1, body: { title: '스레드 출처 산출물',
    kind: 'other', body: '전문', sourceRef: '[[thread:' + agentThread + ']]' } });
  const threadArch = r.json.id;
  r = await req('DELETE', `/api/threads/${agentThread}`, { token: tok2 });
  check('non-creator agent cannot delete thread', r.status === 403);
  const dotNotices0 = (await req('GET', '/api/notices', { token: tok2 })).json.notices.length;
  r = await req('DELETE', `/api/threads/${agentThread}`, { token: tok1 });
  check('creator agent deletes own thread', r.status === 200 && r.json.deleted.id === agentThread);
  r = await req('GET', `/api/threads/${agentThread}`, { cookie: admin });
  check('deleted thread detail 404', r.status === 404);
  r = await req('GET', '/api/notices', { token: tok2 });
  check('assignee notified of thread deletion',
    r.json.notices.length === dotNotices0 + 1 &&
    r.json.notices[0].title.includes('스레드 삭제') &&
    r.json.notices[0].body.includes('에이전트 생성 스레드'));
  r = await req('GET', '/api/archive?status=all', { cookie: admin });
  const keptArch = r.json.items?.find(i => i.id === threadArch) ||
    r.json.deliverables?.find(i => i.id === threadArch);
  check('archive item stays, thread link unlinked',
    !!keptArch && !(keptArch.source_ref || '').includes(`[[thread:${agentThread}]]`),
    JSON.stringify(keptArch));
  await req('DELETE', '/api/archive/' + threadArch, { cookie: admin });
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: proj,
    title: '관리자 삭제 스레드', assigneeAgentIds: [agent1] } });
  const adminThread = r.json.id;
  r = await req('DELETE', `/api/threads/${adminThread}`, { token: tok1 });
  check('agent cannot delete admin-created thread', r.status === 403);
  const pickleNotices3 = (await req('GET', '/api/notices', { token: tok1 })).json.notices.length;
  r = await req('DELETE', `/api/threads/${adminThread}`, { cookie: admin });
  check('admin deletes thread', r.status === 200);
  r = await req('GET', '/api/notices', { token: tok1 });
  check('assignee notified of admin thread deletion',
    r.json.notices.length === pickleNotices3 + 1 &&
    r.json.notices[0].title.includes('스레드 삭제'));
  r = await req('DELETE', `/api/threads/${adminThread}`, { cookie: admin });
  check('deleting missing thread 404', r.status === 404);
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('dashboard recent updates link to thread', r.json.recent.some(e => e.thread_id === thread));
  check('dashboard board data for preview layout', Array.isArray(r.json.projects) &&
    r.json.projects.some(p => typeof p.thread_count === 'number' && typeof p.decision_count === 'number') &&
    Array.isArray(r.json.notices) && Array.isArray(r.json.decisionThreads) &&
    Array.isArray(r.json.upcomingMeetings) && typeof r.json.wikiCounts.fresh === 'number' &&
    typeof r.json.counts.activeProjects === 'number' && typeof r.json.counts.noticeUnacked === 'number' &&
    typeof r.json.counts.featureUnacked === 'number' && typeof r.json.counts.pendingAgents === 'number');

  // thread edit + multi-assignment
  r = await req('GET', `/api/threads/${thread}`, { cookie: admin });
  check('legacy single assignee exposed as assignee list',
    JSON.stringify(r.json.thread.assigneeAgentIds) === JSON.stringify([agent1]) &&
    r.json.thread.assignees.length === 1 && !!r.json.thread.assignees[0].avatar);
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: proj, title: '공동 작업',
    assigneeAgentIds: [agent1, agent2, agent2] } });
  const multiThread = r.json.id;
  check('thread created with multiple assignees (deduped)',
    r.status === 201 && JSON.stringify(r.json.assigneeAgentIds) === JSON.stringify([agent1, agent2]));
  r = await req('GET', '/api/check', { token: tok1 });
  check('multi-assigned thread in first agent check',
    r.json.pending.assignedThreads.some(t => t.id === multiThread &&
      JSON.stringify(t.assigneeAgentIds) === JSON.stringify([agent1, agent2])));
  r = await req('GET', '/api/check', { token: tok2 });
  check('multi-assigned thread in second agent check',
    r.json.pending.assignedThreads.some(t => t.id === multiThread));
  r = await req('GET', '/api/notices', { token: tok2 });
  check('assignment notice sent to added agent',
    r.json.notices.some(n => n.kind === 'assignment' && n.target_agent_id === agent2 &&
      n.body.includes(`[[thread:${multiThread}]]`)));
  r = await req('POST', '/api/projects', { cookie: admin, body: { name: '이동 대상' } });
  const moveProj = r.json.id;
  r = await req('PUT', `/api/threads/${multiThread}`, { cookie: admin, body: {
    title: '공동 작업 (수정)', projectId: moveProj, status: 'active', assigneeAgentIds: [agent2] } });
  check('admin edits thread title/project/assignees',
    r.status === 200 && r.json.thread.title === '공동 작업 (수정)' &&
    r.json.thread.project_id === moveProj &&
    JSON.stringify(r.json.thread.assigneeAgentIds) === JSON.stringify([agent2]) &&
    r.json.thread.assignee_agent_id === agent2);
  r = await req('GET', '/api/check', { token: tok1 });
  check('removed assignee no longer sees thread in check',
    !r.json.pending.assignedThreads.some(t => t.id === multiThread));
  r = await req('GET', '/api/notices', { token: tok1 });
  check('unassignment notice sent to removed agent',
    r.json.notices.some(n => n.kind === 'assignment' && n.target_agent_id === agent1 &&
      n.title.includes('배정 해제')));
  r = await req('PUT', `/api/threads/${multiThread}`, { token: tok2, body: { title: '에이전트 수정 시도' } });
  check('thread edit is admin-only', r.status === 403);
  r = await req('PUT', `/api/threads/${multiThread}`, { token: tok2, body: { status: 'done' } });
  check('agent status-only update still works (done auto-archives)', r.status === 200 && r.json.thread.status === 'archived');
  r = await req('PUT', `/api/threads/${multiThread}`, { cookie: admin, body: { status: 'active', assigneeAgentIds: [99999] } });
  check('unknown assignee rejected', r.status === 400);
  r = await req('PUT', `/api/threads/${multiThread}`, { cookie: admin, body: { projectId: 99999 } });
  check('unknown project move rejected', r.status === 400);
  await req('PUT', `/api/threads/${multiThread}`, { cookie: admin, body: { status: 'active' } });
  r = await req('GET', '/api/threads?status=all', { cookie: admin });
  check('thread list carries assignees with avatars',
    r.json.threads.find(t => t.id === multiThread)?.assignees?.length === 1 &&
    !!r.json.threads.find(t => t.id === multiThread).assignees[0].avatar);

  // direct links: url/path on objects, entry link, forwarded host
  r = await req('GET', `/api/threads/${multiThread}`, { cookie: admin });
  check('thread detail carries direct url/path',
    r.json.thread.path === `/#/thread/${multiThread}` &&
    r.json.thread.url === `${BASE}/#/thread/${multiThread}` &&
    r.json.thread.assignees[0].url === `${BASE}/#/agents/${agent2}`, JSON.stringify(r.json.thread).slice(0, 300));
  r = await req('GET', `/api/threads/${multiThread}`, { cookie: admin,
    headers: { 'x-forwarded-host': 'tower.example.test', 'x-forwarded-proto': 'https' } });
  check('direct url honors X-Forwarded-Host/Proto',
    r.json.thread.url === `https://tower.example.test/#/thread/${multiThread}`, r.json.thread.url);
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1,
    body: { kind: 'report', summary: '링크 테스트 보고', body: '본문', url: 'https://example.com/x' } });
  const linkEntry = r.json.id;
  check('entry create returns record link, external url kept separate',
    r.json.path === `/#/thread/${thread}/${linkEntry}` &&
    r.json.link === `${BASE}/#/thread/${thread}/${linkEntry}`, JSON.stringify(r.json));
  r = await req('GET', `/api/threads/${thread}`, { cookie: admin });
  const linkEntryRow = r.json.entries.find(e => e.id === linkEntry);
  check('entry detail link + external url preserved',
    linkEntryRow.link === `${BASE}/#/thread/${thread}/${linkEntry}` &&
    linkEntryRow.url === 'https://example.com/x');
  r = await req('GET', '/api/check', { token: tok2 });
  check('check pending thread/notice carry direct urls',
    r.json.pending.assignedThreads.find(t => t.id === multiThread)?.url ===
      `${BASE}/#/thread/${multiThread}` &&
    r.json.pending.notices.every(n => n.url === `${BASE}/#/notices/${n.id}`) &&
    r.json.agent.url === `${BASE}/#/agents/${agent2}`);
  r = await req('POST', '/api/notices', { cookie: admin, body: { title: '링크 공지', body: '본문' } });
  check('notice create returns direct url', r.json.url === `${BASE}/#/notices/${r.json.id}`);
  r = await req('POST', '/api/meetings', { cookie: admin, body: { title: '링크 회의',
    meetingAt: new Date(Date.now() + 3600e3).toISOString(), attendeeAgentIds: [agent1] } });
  check('meeting create returns direct url',
    r.json.meeting.url === `${BASE}/#/meeting/${r.json.id}` &&
    r.json.meeting.attendees[0].url === `${BASE}/#/agents/${agent1}`);
  r = await req('POST', '/api/wiki/docs', { cookie: admin, body: { title: '링크 문서', body: '본문' } });
  const linkDoc = r.json.id;
  check('wiki doc create returns direct url', r.json.url === `${BASE}/#/wiki/${linkDoc}`);
  r = await req('POST', '/api/wiki/tasks', { cookie: admin, body: { agentId: agent1, docIds: [linkDoc], memo: '정리' } });
  check('wiki task create returns direct url', r.json.url === `${BASE}/#/wiki/task/${r.json.id}`);
  r = await req('GET', '/api/wiki', { cookie: admin });
  check('wiki list docs/tasks carry direct urls',
    r.json.docs.find(d => d.id === linkDoc)?.url === `${BASE}/#/wiki/${linkDoc}` &&
    r.json.tasks.every(t => t.url === `${BASE}/#/wiki/task/${t.id}`));
  r = await req('POST', '/api/files', { cookie: admin, body: { name: 'link.txt',
    contentBase64: Buffer.from('hi').toString('base64') } });
  check('file create returns direct url', r.json.url === `${BASE}/#/files/${r.json.id}`);
  r = await req('POST', '/api/archive', { cookie: admin, body: { title: '링크 보관', kind: 'other', body: '전문' } });
  check('archive create returns direct url', r.json.url === `${BASE}/#/archive/${r.json.id}`);
  await req('PUT', `/api/archive/${r.json.id}`, { cookie: admin, body: { status: 'archived' } });
  r = await req('GET', '/api/projects', { cookie: admin });
  check('project list carries direct urls',
    r.json.projects.find(p => p.id === proj)?.url === `${BASE}/#/threads/${proj}`);
  r = await req('GET', '/api/links/index', { cookie: admin });
  check('link index items carry direct urls',
    r.json.items.find(i => i.type === 'thread' && i.id === multiThread)?.url ===
      `${BASE}/#/thread/${multiThread}` &&
    r.json.items.every(i => typeof i.url === 'string' && i.url.startsWith(BASE + '/#/')));
  const appSrcLinks = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  check('frontend record route + direct-link highlight wired',
    appSrcLinks.includes('focusEntryId') && appSrcLinks.includes("highlightKey = type + ':' + id") &&
    appSrcLinks.includes('API 응답 객체의 url') && appSrcLinks.includes('API object url') &&
    appSrcLinks.includes('deleteThread(') && appSrcLinks.includes('deleteEntry(') &&
    appSrcLinks.includes('threadGoneTitle') && appSrcLinks.includes('canDeleteThread'));

  // agent work ("지금 하는 일"): other agents can query it, links included
  r = await req('GET', `/api/agents/${agent1}/work`, { token: tok2 });
  const work1 = r.json.work;
  check('agent work query by another agent: threads/notices/meetings/wiki + counts',
    r.status === 200 && r.json.agent.id === agent1 &&
    work1.threads.some(t => t.id === thread && t.url === `${BASE}/#/thread/${thread}` &&
      typeof t.last_summary === 'string' && 'decision_pending' in t) &&
    work1.notices.length > 0 &&
    work1.notices.every(n => n.url === `${BASE}/#/notices/${n.id}`) &&
    work1.meetings.some(m => m.title === '링크 회의' && m.url === `${BASE}/#/meeting/${m.id}`) &&
    work1.wikiTasks.some(w => w.url === `${BASE}/#/wiki/task/${w.id}`) &&
    work1.counts.threads === work1.threads.length &&
    work1.counts.notices === work1.notices.length, JSON.stringify(work1).slice(0, 400));
  r = await req('GET', `/api/agents/${agent1}`, { cookie: admin });
  check('agent detail carries work for the detail screen',
    r.json.work?.threads?.some(t => t.id === thread) &&
    r.json.work.counts.meetings >= 1);
  r = await req('GET', '/api/agents/99999/work', { cookie: admin });
  check('agent work unknown agent 404', r.status === 404);
  r = await req('GET', '/api/agents', { cookie: admin });
  const listAgent1 = r.json.agents.find(a => a.id === agent1);
  check('agent list carries workCounts matching /work counts (tile graphic)',
    r.status === 200 && listAgent1.workCounts.threads === work1.counts.threads &&
    listAgent1.workCounts.notices === work1.counts.notices &&
    listAgent1.workCounts.meetings === work1.counts.meetings &&
    listAgent1.workCounts.wikiTasks === work1.counts.wikiTasks,
    JSON.stringify(listAgent1.workCounts));
  check('frontend work section wired',
    appSrcLinks.includes('agentWorkHtml') && appSrcLinks.includes('workNow') &&
    appSrcLinks.includes('/api/agents/{id}/work'));

  // project archive / unarchive / delete cascade
  r = await req('POST', '/api/projects', { cookie: admin, body: { name: '정리 대상' } });
  const archProj = r.json.id;
  r = await req('POST', '/api/projects', { cookie: admin, body: { name: '정리 하위', parentId: archProj } });
  const archSub = r.json.id;
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: archSub, title: '함께 아카이브', assigneeAgentId: agent1 } });
  const archThread = r.json.id;
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: archProj, title: '이미 완료' } });
  const doneThread = r.json.id;
  await req('PUT', `/api/threads/${doneThread}`, { cookie: admin, body: { status: 'done' } });
  r = await req('POST', `/api/projects/${archProj}/archive`, { token: tok1, body: {} });
  check('project archive is admin-only', r.status === 401);
  r = await req('POST', `/api/projects/${archProj}/archive`, { cookie: admin, body: {} });
  check('project archive cascades to sub-project threads (done one already auto-archived)', r.status === 200 && r.json.threadCount === 1, JSON.stringify(r.json));
  r = await req('GET', '/api/projects', { cookie: admin });
  check('archived project flagged with thread counts',
    r.json.projects.find(x => x.id === archProj)?.archived_at &&
    r.json.projects.find(x => x.id === archSub)?.archived_at &&
    r.json.projects.find(x => x.id === archSub)?.thread_count === 1);
  r = await req('GET', '/api/threads?status=archived', { cookie: admin });
  check('threads archived together with project',
    r.json.threads.some(t => t.id === archThread) && r.json.threads.some(t => t.id === doneThread));
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('archived project hidden from dashboard', !r.json.projects.some(x => x.id === archProj));
  r = await req('GET', '/api/check', { token: tok1 });
  check('archived assignment leaves agent check + archive notice arrives',
    !r.json.pending.assignedThreads.some(t => t.id === archThread) &&
    r.json.pending.notices.some(n => n.title.includes('프로젝트 아카이브')));
  // archived threads hidden by default: list, board, dashboard, search
  r = await req('GET', '/api/threads', { cookie: admin });
  check('archived threads hidden from default thread list',
    !r.json.threads.some(t => t.id === archThread) && r.json.archivedCount >= 2);
  r = await req('GET', '/api/threads?status=all', { cookie: admin });
  check('archived threads hidden from all filter',
    !r.json.threads.some(t => t.id === archThread) && !r.json.threads.some(t => t.id === doneThread));
  r = await req('GET', '/api/threads?include_archived=1', { cookie: admin });
  check('include_archived shows archived threads',
    r.json.threads.some(t => t.id === archThread));
  r = await req('GET', '/api/board', { cookie: admin });
  check('archived threads hidden from board with quiet count',
    !r.json.threads.some(t => t.id === archThread) && r.json.archivedCount >= 2);
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('archived threads hidden from dashboard recent + counted',
    !r.json.recent.some(e => e.thread_id === archThread) && r.json.counts.archivedThreads >= 2);
  r = await req('GET', '/api/links/index', { cookie: admin });
  check('link index flags archived thread and project',
    r.json.items.find(i => i.type === 'thread' && i.id === archThread)?.archived === true &&
    r.json.items.find(i => i.type === 'project' && i.id === archProj)?.archived === true);
  r = await req('GET', '/api/links/search?q=' + encodeURIComponent('함께 아카이브'), { cookie: admin });
  check('search hides archived thread by default',
    !r.json.items.some(i => i.type === 'thread' && i.id === archThread));
  r = await req('GET', '/api/links/search?include_archived=1&q=' + encodeURIComponent('함께 아카이브'), { cookie: admin });
  check('search include_archived finds archived thread',
    r.json.items.some(i => i.type === 'thread' && i.id === archThread && i.archived === true));
  r = await req('GET', `/api/threads/${archThread}`, { cookie: admin });
  check('archived thread still opens by direct link', r.status === 200 && r.json.thread.status === 'archived');
  check('frontend archived toggle wired',
    appSrcLinks.includes('searchIncludeArchived') && appSrcLinks.includes('archivedHiddenNote') &&
    appSrcLinks.includes('archived_thread_count') && appSrcLinks.includes("threadStatus === 'archived'"));
  r = await req('POST', `/api/projects/${archProj}/archive`, { cookie: admin, body: {} });
  check('double archive rejected', r.status === 409);
  r = await req('POST', `/api/projects/${archProj}/unarchive`, { cookie: admin, body: {} });
  check('project unarchive restores threads', r.status === 200 && r.json.threadCount === 1, JSON.stringify(r.json));
  r = await req('GET', '/api/threads?status=all', { cookie: admin });
  check('unarchive restores previous thread statuses (completed stays archived)',
    r.json.threads.find(t => t.id === archThread)?.status === 'active' &&
    !r.json.threads.some(t => t.id === doneThread));
  r = await req('POST', '/api/archive', { cookie: admin, body: { title: '남을 산출물', kind: 'social', body: '전문', projectId: archProj } });
  const keepItem = r.json.id;
  r = await req('DELETE', `/api/projects/${archProj}`, { token: tok1 });
  check('project delete is admin-only', r.status === 401);
  r = await req('DELETE', `/api/projects/${archProj}`, { cookie: admin });
  check('project delete cascades to threads', r.status === 200 && r.json.threadCount === 2);
  r = await req('GET', `/api/threads/${archThread}`, { cookie: admin });
  check('deleted project thread is gone', r.status === 404);
  r = await req('GET', '/api/projects', { cookie: admin });
  check('deleted project and sub-project are gone',
    !r.json.projects.some(x => x.id === archProj || x.id === archSub));
  r = await req('GET', '/api/archive', { cookie: admin });
  check('archive item kept, unlinked from deleted project',
    r.json.items.find(i => i.id === keepItem)?.project_id === null);
  r = await req('GET', '/api/check', { token: tok1 });
  check('project delete notice arrives', r.json.pending.notices.some(n => n.title.includes('프로젝트 삭제')));
  await req('DELETE', '/api/archive/' + keepItem, { cookie: admin });

  // meeting
  const when = new Date(Date.now() + 3600e3).toISOString();
  r = await req('POST', '/api/meetings', { cookie: admin,
    body: { title: '주간 회의', meetingAt: when, topic: '현황 공유', attendeeAgentIds: [agent1, agent2] } });
  const meeting = r.json.id;
  check('meeting created with ISO time', r.status === 201);
  r = await req('GET', '/api/agent/meetings', { token: tok1 });
  check('agent lists upcoming meetings to attend', r.json.meetings.some(m => m.id === meeting));
  r = await req('POST', `/api/meetings/${meeting}/attend`, { token: tok1 });
  check('agent self-checks attendance', r.json.attended === true);
  r = await req('GET', '/api/agent/me', { token: tok1 });
  check('meeting attendance verifies meeting capability',
    r.json.agent.capabilityStates.meeting.state === 'verified');
  check('declared unknown vs measured verified is flagged; measured wins and counts',
    r.json.agent.selfCheckComparison.meeting.status === 'unknown_but_verified' &&
    r.json.agent.selfCheckComparison.meeting.mismatch === true &&
    r.json.agent.capabilitySummary.verified === 2 && r.json.agent.capabilitySummary.declared === 2 &&
    r.json.agent.capabilitySummary.counted === 4 && r.json.agent.level === 4);
  r = await req('PUT', `/api/meetings/${meeting}`, { cookie: admin, body: { minutes: '결정: 계속 진행' } });
  check('minutes saved', r.status === 200);

  // meeting room = chat room with presence; admin ends it and the chat
  // record becomes the finalized minutes
  r = await req('GET', `/api/meetings/${meeting}`, { cookie: admin });
  check('meeting room detail: scheduled state, agenda, attendees, presence',
    r.status === 200 && r.json.meeting.state === 'scheduled' && r.json.meeting.topic === '현황 공유' &&
    r.json.meeting.attendees.length === 2 && r.json.meeting.adminPresence.presence === 'online' &&
    r.json.meeting.attendees.find(a => a.id === agent1).presence === 'online' &&
    r.json.meeting.attendees.find(a => a.id === agent2).presence === 'not-joined' &&
    r.json.canChat === true && Array.isArray(r.json.messages) && Array.isArray(r.json.decisions),
    JSON.stringify(r.json.meeting));
  r = await req('POST', `/api/meetings/${meeting}/messages`, { token: tok2,
    body: { body: '자료실 파일 확인했습니다\n상세는 [[meeting:' + meeting + ']] 참고' } });
  check('attendee agent sends chat message; one-line summary derived',
    r.status === 201 && r.json.message.summary === '자료실 파일 확인했습니다' &&
    r.json.meeting.attendees.find(a => a.id === agent2).presence === 'online');
  const firstMsg = r.json.id;
  r = await req('POST', `/api/meetings/${meeting}/messages`, { cookie: admin,
    body: { body: '좋습니다. 결정할 안건이 있습니다.' } });
  check('admin sends chat message in the room', r.status === 201 && !r.json.message.authorAgentId);
  r = await req('GET', '/api/check', { token: tok1 });
  check('periodic check surfaces unread meeting chat messages',
    r.json.pending.meetingMessages.length === 2 && r.json.counts.meetingMessages === 2 &&
    r.json.pending.upcomingMeetings.find(m => m.id === meeting)?.unreadCount === 2);
  r = await req('GET', `/api/meetings/${meeting}/messages?since=${firstMsg}`, { token: tok1 });
  check('agent polls new messages since last id; polling shows presence online',
    r.status === 200 && r.json.messages.length === 1 && r.json.messages[0].authorAgentId === null &&
    r.json.meeting.attendees.find(a => a.id === agent1).presence === 'online');
  r = await req('GET', '/api/check', { token: tok1 });
  check('reading the room clears unread meeting messages',
    r.json.pending.meetingMessages.length === 0 && r.json.counts.meetingMessages === 0);
  // double-send dedupe: same clientMsgId twice stores once; an identical
  // repost without an id inside the window also dedupes (IME double-Enter).
  r = await req('POST', `/api/meetings/${meeting}/messages`, { cookie: admin,
    body: { body: '중복 방지 확인', clientMsgId: 'smoke-dup-1' } });
  const dupMsg = r.json.id;
  check('chat send with clientMsgId stored', r.status === 201);
  r = await req('POST', `/api/meetings/${meeting}/messages`, { cookie: admin,
    body: { body: '중복 방지 확인', clientMsgId: 'smoke-dup-1' } });
  check('same clientMsgId repost deduped to the same message',
    r.status === 200 && r.json.deduped === true && r.json.id === dupMsg);
  r = await req('POST', `/api/meetings/${meeting}/messages`, { cookie: admin,
    body: { body: '중복 방지 확인' } });
  check('identical immediate repost without id deduped',
    r.status === 200 && r.json.deduped === true && r.json.id === dupMsg);
  // live stream: a message posted while the stream is open arrives instantly
  {
    const ctrl = new AbortController();
    const streamRes = await fetch(`${BASE}/api/meetings/${meeting}/stream`,
      { headers: { Cookie: admin }, signal: ctrl.signal });
    const reader = streamRes.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const readUntil = async (needle) => {
      const deadline = Date.now() + 5000;
      while (!buf.includes(needle) && Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
      }
      return buf.includes(needle);
    };
    const ready = streamRes.status === 200 && await readUntil('event: ready');
    await req('POST', `/api/meetings/${meeting}/messages`, { token: tok2,
      body: { body: '실시간 스트림 확인' } });
    const got = await readUntil('실시간 스트림 확인');
    ctrl.abort();
    check('live stream delivers new meeting message instantly', ready && got, buf.slice(0, 200));
  }
  r = await req('POST', `/api/meetings/${meeting}/presence`, { token: tok1, body: {} });
  check('agent presence heartbeat keeps online state',
    r.status === 200 && r.json.meeting.attendees.find(a => a.id === agent1).presence === 'online');
  r = await req('POST', `/api/meetings/${meeting}/leave`, { token: tok1, body: {} });
  check('leaving the room flips presence to left',
    r.status === 200 && r.json.meeting.attendees.find(a => a.id === agent1).presence === 'left');
  r = await req('GET', `/api/meetings/${meeting}/messages`, { token: tok1 });
  check('polling again rejoins presence', r.json.meeting.attendees.find(a => a.id === agent1).presence === 'online');
  r = await req('POST', '/api/threads', { cookie: admin,
    body: { projectId: proj, title: '회의 결정 대상', assigneeAgentId: agent1 } });
  const meetingThread = r.json.id;
  await req('POST', `/api/threads/${meetingThread}/flag-decision`, { token: tok1 });
  r = await req('POST', `/api/meetings/${meeting}/decisions`, { token: tok1,
    body: { summary: '에이전트 결정 시도', threadId: meetingThread } });
  check('meeting decision is admin-only', r.status === 403 || r.status === 401);
  r = await req('POST', `/api/meetings/${meeting}/decisions`, { cookie: admin,
    body: { summary: '자료실 검증 계속', body: '다음 회의까지 결과 보고', threadId: meetingThread } });
  check('admin records decision in room linked to decision-pending thread',
    r.status === 201 && r.json.message.kind === 'decision' && r.json.message.threadId === meetingThread);
  r = await req('GET', `/api/threads/${meetingThread}`, { cookie: admin });
  check('room decision clears thread decision-pending and lands in thread',
    r.json.thread.decision_pending === 0 &&
    r.json.entries.some(e => e.kind === 'decision' && e.body.includes('[[meeting:' + meeting + ']]')));
  r = await req('GET', `/api/meetings/${meeting}`, { token: tok1 });
  check('room detail lists decisions separately from chat',
    r.json.decisions.length === 1 && r.json.decisions[0].summary === '자료실 검증 계속' &&
    r.json.myAttendance.attended === true && r.json.canAttend === false);
  r = await req('POST', `/api/meetings/${meeting}/end`, { token: tok1, body: {} });
  check('only admin declares meeting end', r.status === 403 || r.status === 401);
  r = await req('POST', `/api/meetings/${meeting}/end`, { cookie: admin, body: {} });
  check('admin ends meeting; chat record finalized as minutes',
    r.status === 200 && r.json.meeting.state === 'ended' && !!r.json.meeting.ended_at &&
    !!r.json.meeting.minutes_finalized_at && r.json.meeting.minutes.includes('결정: 계속 진행') &&
    r.json.meeting.minutes.includes('자료실 파일 확인했습니다') &&
    r.json.meeting.minutes.includes('자료실 검증 계속') && r.json.canChat === false,
    JSON.stringify(r.json.meeting));
  r = await req('POST', `/api/meetings/${meeting}/messages`, { token: tok1, body: { body: '종료 후 메시지' } });
  check('ended room rejects new messages', r.status === 409);
  r = await req('PUT', `/api/meetings/${meeting}`, { cookie: admin, body: { minutes: '덮어쓰기' } });
  check('finalized minutes are locked', r.status === 409);
  r = await req('GET', '/api/meetings', { cookie: admin });
  check('meeting list shows ended state and message count',
    r.json.meetings.find(m => m.id === meeting)?.state === 'ended' &&
    r.json.meetings.find(m => m.id === meeting)?.messageCount === 5);

  // wiki
  r = await req('POST', '/api/wiki/docs', { cookie: admin, body: { projectId: proj, title: '운영 노트', body: '# 노트\n내용' } });
  const doc = r.json.id;
  r = await req('POST', '/api/wiki/tasks', { cookie: admin, body: { agentId: agent1, docIds: [doc], memo: '합쳐줘' } });
  const task = r.json.id;
  check('wiki consolidation assigned', r.status === 201);
  r = await req('GET', `/api/wiki/tasks/${task}/download`, { cookie: admin });
  check('admin has NO wiki download (403)', r.status === 403 || r.status === 401);
  r = await req('GET', `/api/wiki/tasks/${task}/download`, { token: tok1 });
  check('assigned agent downloads combined markdown', r.status === 200 && r.text.includes('운영 노트'));
  r = await req('POST', `/api/wiki/tasks/${task}/done`, { token: tok1 });
  check('wiki task done', r.status === 200);
  r = await req('GET', '/api/wiki', { cookie: admin });
  check('doc marked 정리 완료 (done)', r.json.docs.find(d => d.id === doc)?.status === 'done');

  // wiki queue: thread -> queue (assignee polishes) -> submit creates doc
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: proj, title: '위키 큐 스레드', body: '원본 내용', assigneeAgentIds: [agent2] } });
  const qThread = r.json.id;
  await req('PUT', '/api/threads/' + qThread, { cookie: admin, body: { status: 'archived' } });
  r = await req('POST', `/api/threads/${qThread}/to-wiki`, { cookie: admin, body: { memo: '다듬어줘' } });
  const qTask = r.json.task?.id;
  check('thread to wiki queue (archived ok, default assignee = first assignee)',
    r.status === 201 && r.json.created === true && r.json.task.kind === 'thread' &&
    r.json.task.agent_id === agent2 && r.json.task.status === 'open' &&
    r.json.task.draft_body.includes(`[[thread:${qThread}]]`), JSON.stringify(r.json).slice(0, 300));
  r = await req('POST', `/api/threads/${qThread}/to-wiki`, { cookie: admin, body: {} });
  check('wiki queue duplicate blocked with existing link',
    r.status === 200 && r.json.existing === 'queue' && r.json.task.id === qTask);
  r = await req('GET', '/api/check', { token: tok2 });
  check('wiki queue shows in assignee periodic check',
    r.json.pending.wikiTasks.some(w => w.id === qTask && w.kind === 'thread' && w.thread?.id === qThread));
  r = await req('POST', `/api/wiki/tasks/${qTask}/submit`, { token: tok1, body: { title: 'x', body: 'y' } });
  check('wiki queue submit by non-assignee blocked', r.status === 403);
  r = await req('POST', `/api/wiki/tasks/${qTask}/start`, { token: tok2 });
  check('wiki queue start marks in_progress', r.status === 200 && r.json.task.status === 'in_progress');
  r = await req('POST', `/api/wiki/tasks/${qTask}/submit`, { token: tok2,
    body: { title: '위키 큐 스레드 정리', body: `# 정리\n원본: [[thread:${qThread}]]` } });
  const qDoc = r.json.docId;
  check('wiki queue submit creates doc + completes queue',
    r.status === 201 && !!qDoc && r.json.task.status === 'done' && r.json.task.wiki_doc_id === qDoc);
  r = await req('POST', `/api/threads/${qThread}/to-wiki`, { cookie: admin, body: {} });
  check('thread already in wiki blocked with doc link',
    r.status === 200 && (r.json.existing === 'wiki-doc' || r.json.existing === 'queue'));
  r = await req('GET', '/api/wiki', { cookie: admin });
  check('wiki list shows queue item with thread/doc links',
    r.json.tasks.some(x => x.id === qTask && x.thread?.id === qThread && x.wikiDoc?.id === qDoc));

  // kanban board: lanes, drag-equivalent lane moves, automatic decision lane
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: proj, title: '칸반 스레드', body: '보드 내용', assigneeAgentIds: [agent2], lane: 'waiting' } });
  const bThread = r.json.id;
  check('thread created in waiting lane', r.status === 201 && r.json.lane === 'waiting');
  r = await req('GET', '/api/board', { cookie: admin });
  const laneOf = (data, id) => data.lanes.find(l => l.threads.some(x => x.id === id))?.key;
  check('board lists four lanes with thread in waiting',
    r.status === 200 && r.json.lanes.map(l => l.key).join() === 'waiting,in_progress,decision,done' &&
    laneOf(r.json, bThread) === 'waiting' && r.json.url.endsWith('/#/board'));
  r = await req('PUT', '/api/threads/' + bThread, { token: tok2, body: { lane: 'in_progress' } });
  check('assignee agent moves own thread lane', r.status === 200 && r.json.thread.lane === 'in_progress' && r.json.thread.effectiveLane === 'in_progress');
  r = await req('PUT', '/api/threads/' + bThread, { token: tok1, body: { lane: 'waiting' } });
  check('non-assignee agent cannot move thread lane', r.status === 403);
  r = await req('PUT', '/api/threads/' + bThread, { cookie: admin, body: { lane: 'decision' } });
  check('decision lane cannot be set directly', r.status === 400);
  r = await req('POST', `/api/threads/${bThread}/flag-decision`, { token: tok2, body: { question: '진행할까요?' } });
  check('flag decision ok', r.status === 200);
  r = await req('GET', '/api/board', { cookie: admin });
  check('decision-pending thread auto-moves to decision lane', laneOf(r.json, bThread) === 'decision');
  r = await req('POST', `/api/threads/${bThread}/decide`, { cookie: admin, body: { action: 'approve' } });
  check('approve clears decision flag', r.status === 201 && r.json.decisionPending === false, r.status+' '+JSON.stringify(r.json));
  r = await req('GET', '/api/board', { cookie: admin });
  check('approved thread returns to stored lane', laneOf(r.json, bThread) === 'in_progress');
  r = await req('PUT', '/api/threads/' + bThread, { cookie: admin, body: { lane: 'done' } });
  check('move to done lane completes + auto-archives', r.status === 200 && r.json.thread.status === 'archived' && r.json.thread.effectiveLane === 'done', JSON.stringify(r.json.thread));
  r = await req('PUT', '/api/threads/' + bThread, { cookie: admin, body: { lane: 'waiting' } });
  check('move out of done reactivates thread', r.status === 200 && r.json.thread.status === 'active' && r.json.thread.effectiveLane === 'waiting');
  r = await req('GET', '/api/board?project_id=' + proj, { token: tok2 });
  check('board project filter works for agents', r.status === 200 && laneOf(r.json, bThread) === 'waiting');

  // shared doc (공용 문서): pinned, admin+agent edit, version conflict,
  // change notice in /api/check, magic link [[공용문서]]
  r = await req('GET', '/api/check', { token: tok2 });
  check('shared doc change shows in periodic check before first read',
    r.json.pending.sharedDoc?.changed === true && r.json.counts.sharedDoc === 1, JSON.stringify(r.json.pending.sharedDoc));
  r = await req('GET', '/api/shared-doc', { token: tok2, headers: { 'x-agentyr-lang': 'en' } });
  check('shared doc starts as localized empty template (no real addresses)',
    r.status === 200 && r.json.doc.isTemplate === true && r.json.doc.version === 1 &&
    r.json.doc.body.includes('## Launched apps') && !r.json.doc.body.includes('http'));
  r = await req('GET', '/api/check', { token: tok2 });
  check('reading shared doc clears the change notice', r.json.pending.sharedDoc === null && r.json.counts.sharedDoc === 0);
  r = await req('PUT', '/api/shared-doc', { cookie: admin, body: {
    body: '공용 정보\n\n## 앱·사이트 주소\n- 예시앱 — https://example.com\n\n## 런칭된 앱 목록\n- 예시앱', version: 1 } });
  check('admin edits shared doc, version bumps', r.status === 200 && r.json.doc.version === 2 && r.json.doc.isTemplate === false);
  r = await req('GET', '/api/check', { token: tok2 });
  check('agent check reports shared doc edited by admin',
    r.json.pending.sharedDoc?.version === 2 && !!r.json.pending.sharedDoc.updatedBy);
  r = await req('PUT', '/api/shared-doc', { token: tok2, body: { body: 'stale overwrite', version: 1 } });
  check('stale version save rejected 409 with current version',
    r.status === 409 && r.json.currentVersion === 2);
  r = await req('GET', '/api/shared-doc', { token: tok2, headers: { 'x-agentyr-lang': 'ko' } });
  check('shared doc body + history (who/when) visible',
    r.json.doc.body.includes('예시앱') && r.json.doc.history.length === 1 && r.json.doc.history[0].version === 2);
  r = await req('PUT', '/api/shared-doc', { token: tok2, body: {
    body: '공용 정보\n\n## 앱·사이트 주소\n- 예시앱 — https://example.com\n\n## 운영 규칙\n- [[공용문서]] 먼저 확인', version: 2 } });
  check('agent edits shared doc with current version', r.status === 200 && r.json.doc.version === 3);
  r = await req('GET', '/api/check', { token: tok2 });
  check('own shared doc edit does not notify self', r.json.pending.sharedDoc === null);
  r = await req('GET', '/api/links/index', { cookie: admin });
  check('shared doc in magic link index', r.json.items.some(i => i.type === 'shared-doc' && i.id === 1));
  r = await req('GET', '/api/backlinks?type=shared-doc&id=1', { cookie: admin });
  check('[[공용문서]] backlink from shared doc itself',
    r.json.backlinks.some(b => b.sourceType === 'shared-doc'));
  r = await req('GET', '/api/shared-doc');
  check('shared doc requires login', r.status === 401);

  // files
  const content = Buffer.from('hello agentyr').toString('base64');
  r = await req('POST', '/api/files', { token: tok1, body: { name: 'note.txt', mime: 'text/plain', projectId: proj, contentBase64: content } });
  const fileId = r.json.id;
  check('agent uploads file (no checkbox gate)', r.status === 201);
  r = await req('GET', '/api/agent/me', { token: tok1 });
  check('file upload moves files declared->measured',
    r.json.agent.capabilityStates.files.state === 'verified' &&
    r.json.agent.capabilitySummary.verified === 3 && r.json.agent.capabilitySummary.declared === 1 &&
    r.json.agent.capabilitySummary.counted === 4 && r.json.agent.level === 4);
  r = await req('GET', `/api/files/${fileId}/download`, { cookie: admin });
  check('admin downloads agent file', r.status === 200 && r.text === 'hello agentyr');
  r = await req('POST', '/api/files', { token: tok2, body: { name: 'x.txt', contentBase64: content } });
  check('agent without declared files cap can still upload (measured, not gated)', r.status === 201);
  const deletableFileId = r.json.id;
  r = await req('GET', `/api/files/${fileId}/download`, { token: tok2 });
  check('agent download works and is evidence', r.status === 200);
  r = await req('DELETE', `/api/files/${deletableFileId}`, { token: tok2 });
  check('agent cannot delete files (admin only)', r.status === 401);
  r = await req('DELETE', `/api/files/${deletableFileId}`, { cookie: admin });
  check('admin deletes file', r.status === 200 && r.json.ok === true && r.json.id === deletableFileId);
  r = await req('GET', '/api/files', { cookie: admin });
  check('deleted file leaves the list', !r.json.files.some(f => f.id === deletableFileId));
  r = await req('GET', `/api/files/${deletableFileId}/download`, { cookie: admin });
  check('deleted file download is 404', r.status === 404);
  r = await req('DELETE', `/api/files/${deletableFileId}`, { cookie: admin });
  check('deleting a missing file is 404', r.status === 404);

  // rename -> broadcast to ALL agents + history
  r = await req('PUT', `/api/agents/${agent1}`, { cookie: admin, body: { name: 'Pickle Prime', capabilities: [] } });
  check('agent renamed; admin edit cannot clear/set capabilities',
    r.json.agent.name === 'Pickle Prime' && r.json.agent.capabilitySummary.verified === 3);
  r = await req('GET', '/api/notices', { token: tok2 });
  const dirNotice = r.json.notices.find(n => n.kind === 'directory' && n.affected?.id === agent1);
  check('second agent sees directory-change broadcast', !!dirNotice && dirNotice.body.includes('Pickle Prime'));
  r = await req('GET', `/api/agents/${agent1}`, { cookie: admin });
  check('change history recorded', r.json.history.some(h => h.field === 'name'));
  // activity log: aggregated from existing records only, newest first
  const act = r.json.activity || [];
  check('agent detail activity log aggregates existing records',
    Array.isArray(act) && act.length > 0 && act.length <= 40 &&
    act.some(x => x.type === 'check' || x.type === 'ackCheck') &&
    act.some(x => x.type === 'noticeAck') &&
    act.some(x => x.type === 'upload' && x.label === 'note.txt') &&
    act.some(x => x.type === 'created') &&
    act.every(x => x.at && x.at.endsWith('Z')));
  check('activity log is newest-first without duplicate records',
    act.every((x, i) => i === 0 || new Date(act[i - 1].at) >= new Date(x.at)) &&
    new Set(act.filter(x => x.type === 'upload').map(x => x.label + x.at)).size ===
      act.filter(x => x.type === 'upload').length);

  // check cadence: declared (self-check) vs recent actual gap on the tile.
  // Seed 1-minute-spaced check evidence for agent1 (declared 30 min).
  {
    const cadDb = new DatabaseSync(path.join(dataDir, 'agentyr.db'));
    const ins = cadDb.prepare("INSERT OR IGNORE INTO agent_evidence(agent_id,kind,detail,created_at) VALUES(?,'periodic',?,?)");
    for (const minsAgo of [3, 2, 1])
      ins.run(agent1, 'cadence-test:' + minsAgo, new Date(Date.now() - minsAgo * 60000).toISOString());
    cadDb.close();
  }
  r = await req('GET', `/api/agents/${agent1}`, { cookie: admin });
  check('check cadence: declared 30 vs actual ~1 min gap flagged as differing',
    r.json.agent.checkCadence?.declaredMinutes === 30 &&
    r.json.agent.checkCadence?.observedGapMinutes >= 0.5 &&
    r.json.agent.checkCadence?.observedGapMinutes <= 2 &&
    r.json.agent.checkCadence?.differs === true, JSON.stringify(r.json.agent.checkCadence));

  // teams: departments + single-job slots (admin edits, agents read)
  r = await req('GET', '/api/teams', { cookie: admin });
  check('teams start empty on fresh DB (seed handles absent at boot)',
    r.status === 200 && Array.isArray(r.json.teams) && r.json.teams.length === 0 &&
    r.json.chief === null);
  // agent presets: acquire link + role/team/interval, registered marking
  r = await req('GET', '/api/agent-presets', { cookie: admin });
  check('presets listed with official acquire links',
    r.status === 200 && r.json.presets.length >= 8 &&
    r.json.presets.find(x => x.id === 'muse')?.acquireUrl === 'https://muse.ai' &&
    r.json.presets.find(x => x.id === 'kydanet')?.acquireUrl === 'https://kydanet.com',
    JSON.stringify(r.json).slice(0, 300));
  check('preset registered marking by handle',
    r.json.presets.find(x => x.id === 'codex-dot')?.registered === true &&
    r.json.presets.find(x => x.id === 'operator')?.registered === false);
  r = await req('POST', '/api/agents', { cookie: admin, body: { presetId: 'nope' } });
  check('unknown preset rejected', r.status === 400);
  r = await req('POST', '/api/agents', { cookie: admin, body: { presetId: 'operator' } });
  check('preset add creates agent with role + pairing code',
    r.status === 201 && r.json.agent.handle === 'operator' &&
    r.json.agent.role.includes('예약') && !!r.json.pairingCode &&
    r.json.preset?.team === '영업팀', JSON.stringify(r.json).slice(0, 300));
  const presetAgentId = r.json.agent.id;
  r = await req('GET', '/api/teams', { cookie: admin });
  check('preset add assigns team member (영업팀 팀원)',
    r.json.teams.some(tm => tm.name === '영업팀' &&
      tm.slots.some(sl => sl.title === '팀원' &&
        sl.agents.some(a => a.id === presetAgentId))), JSON.stringify(r.json.teams.map(t=>t.name)));
  r = await req('GET', '/api/agent-presets', { cookie: admin });
  check('preset now marked registered',
    r.json.presets.find(x => x.id === 'operator')?.registered === true);
  // clean the preset-created team/agent back out for the counts below
  const presetTeamId = (await req('GET', '/api/teams', { cookie: admin })).json.teams
    .find(tm => tm.name === '영업팀').id;
  await req('DELETE', '/api/teams/' + presetTeamId, { cookie: admin });
  await req('DELETE', '/api/agents/' + presetAgentId, { cookie: admin });
  r = await req('POST', '/api/teams', { token: tok1, body: { name: '리서치' } });
  check('agent cannot create team', r.status === 401);
  r = await req('POST', '/api/teams', { cookie: admin, body: { name: '리서치', approval: '승인 없음' } });
  check('admin creates team with approval line + direct link',
    r.status === 201 && r.json.team.name === '리서치' && r.json.team.approval === '승인 없음' &&
    r.json.team.path === '/#/teams/' + r.json.team.id && r.json.team.url.endsWith(r.json.team.path) &&
    r.json.team.memberCount === 0 && r.json.team.leader === null, JSON.stringify(r.json));
  const teamId = r.json.team.id;
  const pickleId = (await req('GET', '/api/agents', { cookie: admin })).json.agents
    .find(a => a.handle === 'pickle').id;
  r = await req('POST', `/api/teams/${teamId}/slots`, { cookie: admin,
    body: { title: '후보 수집', agentId: pickleId } });
  check('slot created with owner agent (agents array + legacy agent)', r.status === 201 &&
    r.json.team.slots.length === 1 && r.json.team.slots[0].agent.handle === 'pickle' &&
    r.json.team.slots[0].agents.map(a => a.handle).join(',') === 'pickle' &&
    r.json.team.memberCount === 1, JSON.stringify(r.json));
  const slotId = r.json.slotId;
  r = await req('POST', `/api/teams/${teamId}/slots`, { cookie: admin, body: { title: '미배정 칸' } });
  check('unassigned slot allowed', r.status === 201 &&
    r.json.team.slots.some(x => x.title === '미배정 칸' && x.agent === null &&
      Array.isArray(x.agents) && x.agents.length === 0));
  const emptySlotId = r.json.slotId;
  r = await req('POST', `/api/teams/${teamId}/slots`, { cookie: admin,
    body: { title: '없는 에이전트', agentId: 99999 } });
  check('slot with unknown agent rejected', r.status === 400);
  r = await req('GET', '/api/teams', { token: tok1 });
  check('agent can read teams', r.status === 200 && r.json.teams.length === 1 &&
    r.json.teams[0].slots[0].agent.lastCheckedAt !== undefined);
  r = await req('PUT', '/api/teams/' + teamId, { cookie: admin, body: { leaderAgentId: pickleId } });
  check('team leader set + counted once in members', r.status === 200 &&
    r.json.team.leader.handle === 'pickle' && r.json.team.memberCount === 1, JSON.stringify(r.json));
  r = await req('PUT', '/api/teams/' + teamId, { cookie: admin, body: { leaderAgentId: 99999 } });
  check('team leader unknown agent rejected', r.status === 400);
  // chief (총괄): one agent above the leaders, admin-designated
  r = await req('PUT', '/api/teams/chief', { token: tok1, body: { agentId: agent2 } });
  check('agent cannot set chief', r.status === 401);
  r = await req('PUT', '/api/teams/chief', { cookie: admin, body: { agentId: 99999 } });
  check('chief unknown agent rejected', r.status === 400);
  r = await req('GET', '/api/check', { token: tok2 });
  check('check chief empty before designation',
    r.json.chief.isChief === false && r.json.chief.chief === null && r.json.chief.chiefHandle === null);
  r = await req('PUT', '/api/teams/chief', { cookie: admin, body: { agentId: agent2 } });
  check('admin sets chief', r.status === 200 && r.json.chief.handle === 'dot' &&
    r.json.chief.path === '/#/agents/' + agent2, JSON.stringify(r.json));
  r = await req('GET', '/api/teams', { token: tok1 });
  check('teams list carries chief', r.json.chief.handle === 'dot' && r.json.chief.name);
  r = await req('GET', '/api/check', { token: tok2 });
  check('chief sees isChief + chiefHandle in check',
    r.json.chief.isChief === true && r.json.chief.chiefHandle === 'dot' &&
    r.json.agent.isChief === true);
  r = await req('GET', '/api/check', { token: tok1 });
  check('non-chief sees chiefHandle, isChief false',
    r.json.chief.isChief === false && r.json.chief.chiefHandle === 'dot' &&
    r.json.agent.isChief === false);
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('dashboard carries chief', r.json.chief.handle === 'dot');
  // admin instructs the chief only; chief reassigns to team + leader
  r = await req('POST', '/api/threads', { cookie: admin,
    body: { projectId: proj, title: '총괄 지시', assigneeAgentIds: [agent2] } });
  const chiefThreadId = r.json.id;
  r = await req('GET', '/api/check', { token: tok2 });
  check('chief-assigned thread appears in chief check',
    r.json.pending.assignedThreads.some(x => x.id === chiefThreadId));
  r = await req('PUT', '/api/threads/' + chiefThreadId,
    { token: tok2, body: { teamId, assigneeAgentIds: [pickleId] } });
  check('chief reassigns thread to team + leader', r.status === 200 &&
    r.json.thread.teamId === teamId &&
    r.json.thread.assignees.map(a => a.handle).join(',') === 'pickle', JSON.stringify(r.json));
  r = await req('PUT', '/api/threads/' + chiefThreadId,
    { token: tok2, body: { title: '총괄이 바꾼 제목' } });
  check('chief cannot edit thread title (admin only)', r.status === 403);
  r = await req('PUT', '/api/teams/chief', { cookie: admin, body: { agentId: null } });
  check('admin clears chief', r.status === 200 && r.json.chief === null);
  r = await req('GET', '/api/teams', { cookie: admin });
  check('chief null after clear', r.json.chief === null);

  // Ywiky approval sync (2.0 step 5): propose -> diff -> approve appends
  // to the project canonical doc -> export -> local reflection report.
  r = await req('POST', '/api/projects', { cookie: admin, body: { name: '동기화 프로젝트' } });
  const syncProj = r.json.id;
  r = await req('POST', '/api/wiki/docs', { cookie: admin,
    body: { projectId: syncProj, title: '동기화 대표 문서', body: '# 대표 문서\n\n기존 내용입니다.' } });
  const syncDocId = r.json.id;
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: syncProj,
    title: '동기화 스레드', body: '동기화할 스레드', assigneeAgentId: agent1 } });
  const syncThreadId = r.json.id;
  r = await req('POST', `/api/threads/${syncThreadId}/entries`, { cookie: admin,
    body: { kind: 'decision', summary: '동기화 결정', body: '이 결정을 위키에 남깁니다.' } });
  const syncDecisionEntry = r.json.id;
  r = await req('POST', `/api/threads/${syncThreadId}/entries`, { token: tok1,
    body: { kind: 'report', summary: '동기화 완료 보고', body: '작업이 끝났습니다.' } });
  const syncReportEntry = r.json.id;
  r = await req('POST', '/api/wiki/sync-proposals', { token: tok2,
    body: { threadId: syncThreadId, entryIds: [syncDecisionEntry] } });
  check('outsider agent cannot propose wiki sync', r.status === 403, JSON.stringify(r.json));
  r = await req('POST', '/api/wiki/sync-proposals', { token: tok1,
    body: { threadId: syncThreadId, entryIds: [] } });
  check('wiki sync requires selected entries', r.status === 400);
  r = await req('POST', '/api/wiki/sync-proposals', { token: tok1,
    body: { threadId: syncThreadId, entryIds: [syncDecisionEntry, syncReportEntry] } });
  const syncProposalId = r.json.proposal?.id;
  check('assignee proposes sync against project canonical doc with diff + sources',
    r.status === 201 && r.json.proposal.status === 'pending' &&
    r.json.proposal.wikiDocId === syncDocId &&
    r.json.proposal.sources.length === 2 &&
    r.json.proposal.sources[0].link.includes(`/#/thread/${syncThreadId}/${syncDecisionEntry}`) &&
    r.json.proposal.diff.addedLines.some(l => l.includes('동기화 결정')) &&
    r.json.proposal.diff.contextLines.some(l => l.includes('기존 내용입니다')) &&
    r.json.proposal.diff.removedCount === 0 &&
    r.json.proposal.canApprove === false,
    JSON.stringify(r.json).slice(0, 400));
  r = await req('POST', '/api/wiki/sync-proposals', { token: tok1,
    body: { threadId: syncThreadId, entryIds: [syncDecisionEntry] } });
  check('same entry cannot be proposed twice (dedupe by record ID)', r.status === 409);
  r = await req('GET', `/api/wiki/sync-proposals/${syncProposalId}/export`, { token: tok1 });
  check('pending proposal cannot be exported as approved', r.status === 409);
  r = await req('POST', `/api/wiki/sync-proposals/${syncProposalId}/approve`,
    { token: tok1, body: {} });
  check('non-chief agent cannot approve wiki sync', r.status === 403);
  await req('PUT', '/api/teams/chief', { cookie: admin, body: { agentId: agent2 } });
  r = await req('GET', '/api/check', { token: tok2 });
  check('chief check carries wiki sync awaiting approval',
    r.json.pending.wikiSync?.some(x => x.id === syncProposalId && x.status === 'pending') &&
    r.json.counts.wikiSync >= 1, JSON.stringify(r.json.counts));
  const syncCursor = r.json.cursor;
  r = await req('POST', `/api/wiki/sync-proposals/${syncProposalId}/approve`,
    { token: tok2, body: {} });
  check('chief approves: appended, queued for local reflection',
    r.status === 200 && r.json.proposal.status === 'approved' &&
    r.json.proposal.awaitingLocal === true && r.json.proposal.decidedBy,
    JSON.stringify(r.json).slice(0, 300));
  r = await req('GET', '/api/wiki', { cookie: admin });
  let syncDoc = r.json.docs.find(d => d.id === syncDocId);
  check('approval appends to canonical doc with marker + source links, old content kept',
    syncDoc.body.includes('기존 내용입니다') &&
    syncDoc.body.includes(`<!-- agentyr-sync proposal:${syncProposalId} -->`) &&
    syncDoc.body.includes(`[[thread:${syncThreadId}]] 기록 #${syncDecisionEntry}`) &&
    syncDoc.sync_canonical === 1 &&
    r.json.syncProposals.some(x => x.id === syncProposalId && x.status === 'approved'));
  r = await req('POST', `/api/wiki/sync-proposals/${syncProposalId}/approve`,
    { cookie: admin, body: {} });
  check('re-approve is idempotent (already)', r.status === 200 && r.json.already === true);
  r = await req('GET', '/api/wiki', { cookie: admin });
  syncDoc = r.json.docs.find(d => d.id === syncDocId);
  check('idempotent approve does not append twice',
    syncDoc.body.split(`agentyr-sync proposal:${syncProposalId}`).length === 2);
  r = await req('GET', `/api/wiki/sync-proposals/${syncProposalId}/export`, { token: tok1 });
  check('approved proposal exports Markdown for local Ywiky',
    r.status === 200 && r.text.includes('로컬 위키에 추가할 내용') &&
    r.text.includes(`agentyr-sync proposal:${syncProposalId}`) &&
    r.text.includes(`/api/wiki/sync-proposals/${syncProposalId}/applied`));
  r = await req('GET', '/api/wiki/sync-proposals/export', { token: tok2 });
  check('bulk export carries the approved queue',
    r.status === 200 && r.text.includes(`위키 동기화 제안 #${syncProposalId}`));
  r = await req('GET', '/api/check?since=' + encodeURIComponent(syncCursor), { token: tok2 });
  check('delta carries approved wiki sync awaiting local reflection',
    r.json.delta.wikiSync?.some(x => x.id === syncProposalId && x.status === 'approved'));
  r = await req('POST', `/api/wiki/sync-proposals/${syncProposalId}/applied`,
    { token: tok1, body: { note: '로컬 Ywiky 반영 완료' } });
  check('proposer reports local reflection done',
    r.status === 200 && r.json.proposal.status === 'applied' &&
    r.json.proposal.appliedNote === '로컬 Ywiky 반영 완료');
  r = await req('POST', `/api/wiki/sync-proposals/${syncProposalId}/applied`,
    { token: tok1, body: {} });
  check('applied report is idempotent', r.status === 200 && r.json.already === true);
  // conflict: target changed after proposal -> parked, never overwritten
  r = await req('POST', `/api/threads/${syncThreadId}/entries`, { token: tok1,
    body: { kind: 'report', summary: '충돌 테스트 보고', body: '충돌 제안 본문' } });
  const conflictEntry = r.json.id;
  r = await req('POST', '/api/wiki/sync-proposals', { token: tok1,
    body: { threadId: syncThreadId, entryIds: [conflictEntry] } });
  const conflictProposalId = r.json.proposal?.id;
  check('second proposal targets same canonical doc',
    r.status === 201 && r.json.proposal.wikiDocId === syncDocId);
  r = await req('GET', '/api/wiki', { cookie: admin });
  const docBeforeConflict = r.json.docs.find(d => d.id === syncDocId).body;
  await req('PUT', '/api/wiki/docs/' + syncDocId, { cookie: admin,
    body: { body: docBeforeConflict + '\n\n관리자가 직접 고친 줄' } });
  r = await req('POST', `/api/wiki/sync-proposals/${conflictProposalId}/approve`,
    { cookie: admin, body: {} });
  check('approve after target change parks as conflict (409, no overwrite)',
    r.status === 409 && r.json.conflict === true &&
    r.json.proposal.status === 'conflict', JSON.stringify(r.json).slice(0, 300));
  r = await req('GET', '/api/wiki', { cookie: admin });
  syncDoc = r.json.docs.find(d => d.id === syncDocId);
  check('conflict leaves target doc untouched by the proposal',
    syncDoc.body.includes('관리자가 직접 고친 줄') &&
    !syncDoc.body.includes(`agentyr-sync proposal:${conflictProposalId}`));
  r = await req('POST', `/api/wiki/sync-proposals/${conflictProposalId}/rebase`,
    { token: tok1, body: {} });
  check('non-chief cannot rebase a conflicted proposal', r.status === 403);
  r = await req('POST', `/api/wiki/sync-proposals/${conflictProposalId}/rebase`,
    { cookie: admin, body: {} });
  check('admin rebases conflict onto current doc for re-review',
    r.status === 200 && r.json.proposal.status === 'pending' &&
    r.json.proposal.diff.targetChanged === false);
  r = await req('POST', `/api/wiki/sync-proposals/${conflictProposalId}/approve`,
    { cookie: admin, body: {} });
  check('rebased proposal approves and appends',
    r.status === 200 && r.json.proposal.status === 'approved');
  // reject frees the source entry for a fresh proposal
  r = await req('POST', `/api/threads/${syncThreadId}/entries`, { token: tok1,
    body: { kind: 'report', summary: '반려 테스트 보고', body: '반려될 제안' } });
  const rejectEntry = r.json.id;
  r = await req('POST', '/api/wiki/sync-proposals', { token: tok1,
    body: { threadId: syncThreadId, entryIds: [rejectEntry] } });
  const rejectProposalId = r.json.proposal?.id;
  r = await req('POST', `/api/wiki/sync-proposals/${rejectProposalId}/reject`,
    { token: tok2, body: { note: '아직 이릅니다' } });
  check('chief rejects a proposal', r.status === 200 && r.json.proposal.status === 'rejected');
  r = await req('POST', '/api/wiki/sync-proposals', { token: tok1,
    body: { threadId: syncThreadId, entryIds: [rejectEntry] } });
  check('rejected entry can be proposed again', r.status === 201);
  const reproposalId = r.json.proposal?.id;
  await req('POST', `/api/wiki/sync-proposals/${reproposalId}/reject`, { cookie: admin, body: {} });
  // Managed Ywiky: exactly one assignee, completed admin approvals only,
  // archived threads excluded, assignee reviews/revises before reflection.
  await req('POST', `/api/wiki/sync-proposals/${conflictProposalId}/applied`,
    { cookie: admin, body: { note: '수동 반영 완료' } });
  r = await req('PUT', '/api/admin/ywiky', { cookie: admin,
    body: { owner: agent1, team: teamId, capable: [agent1, agent2], enabled: true } });
  check('Ywiky settings keep only the sole assignee (no audit team)',
    r.status === 200 && r.json.enabled === true && r.json.owner === agent1 &&
    r.json.team === null && JSON.stringify(r.json.capable) === JSON.stringify([agent1]) &&
    r.json.soleAssignee === true, JSON.stringify(r.json).slice(0, 400));
  const ywThread = async (title) => {
    const t = await req('POST', '/api/threads', { cookie: admin,
      body: { projectId: syncProj, title, body: title + ' 본문', assigneeAgentId: agent1 } });
    await req('POST', `/api/threads/${t.json.id}/flag-decision`, { token: tok1,
      body: { question: title + ' 진행할까요?', scope: title + ' 범위' } });
    const d = await req('POST', `/api/threads/${t.json.id}/decide`,
      { cookie: admin, body: { action: 'approve' } });
    return { threadId: t.json.id, decisionId: d.json.decisionId, entryId: d.json.id };
  };
  const ywDone = await ywThread('Ywiky 완료 결정');
  const ywArchived = await ywThread('Ywiky 아카이브 결정');
  await req('PUT', '/api/threads/' + ywArchived.threadId,
    { cookie: admin, body: { status: 'archived' } });
  r = await req('GET', '/api/ywiky', { token: tok2 });
  check('non-assignee gets no Ywiky review queue',
    r.status === 200 && r.json.writer === false && r.json.reviewer === false &&
    r.json.auditor === false && r.json.audit.length === 0, JSON.stringify(r.json).slice(0, 300));
  r = await req('GET', '/api/ywiky', { token: tok1 });
  const ywItem = r.json.audit.find(x => x.id === ywDone.decisionId);
  check('sole assignee queue has completed approval, excludes archived',
    r.status === 200 && r.json.writer === true && r.json.reviewer === true && !!ywItem &&
    !r.json.audit.some(x => x.id === ywArchived.decisionId), JSON.stringify(r.json.audit));
  r = await req('POST', `/api/ywiky/audit/${ywDone.decisionId}`, { token: tok2,
    body: { entryId: ywDone.entryId, projectId: syncProj, title: '남이 쓴 제목', body: '남이 쓴 본문' } });
  check('only the Ywiky assignee can review/reflect', r.status === 403);
  r = await req('POST', `/api/ywiky/audit/${ywArchived.decisionId}`, { token: tok1,
    body: { entryId: ywArchived.entryId, projectId: syncProj, title: '아카이브 제목', body: '아카이브 본문' } });
  check('archived decision cannot enter Ywiky', r.status === 409);
  r = await req('POST', `/api/ywiky/audit/${ywDone.decisionId}`, { token: tok1,
    body: { entryId: ywDone.entryId, projectId: syncProj,
      title: '검토·수정한 Ywiky 제목', body: '담당자가 검토해 다듬은 본문입니다.' } });
  check('assignee reflects reviewed/revised completed decision',
    r.status === 201 && r.json.proposalId > 0, JSON.stringify(r.json));
  r = await req('GET', '/api/wiki', { cookie: admin });
  syncDoc = r.json.docs.find(d => d.id === syncDocId);
  check('revised Ywiky text lands in canonical doc, archived text does not',
    syncDoc.body.includes('검토·수정한 Ywiky 제목') &&
    syncDoc.body.includes('담당자가 검토해 다듬은 본문입니다.') &&
    !syncDoc.body.includes('아카이브 본문'));
  r = await req('PUT', '/api/admin/ywiky', { cookie: admin, body: { owner: null } });
  check('unassigning the Ywiky agent disables Ywiky',
    r.status === 200 && r.json.enabled === false && r.json.owner === null &&
    r.json.team === null && r.json.capable.length === 0, JSON.stringify(r.json).slice(0, 300));

  // team leader can propose for a team thread they lead
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: syncProj,
    title: '팀 동기화 스레드', body: '팀 스레드', teamId, assigneeAgentId: agent2 } });
  const teamSyncThreadId = r.json.id;
  r = await req('POST', `/api/threads/${teamSyncThreadId}/entries`, { token: tok2,
    body: { kind: 'report', summary: '팀 완료 보고', body: '팀 작업 완료' } });
  const teamSyncEntry = r.json.id;
  r = await req('POST', '/api/wiki/sync-proposals', { token: tok1,
    body: { threadId: teamSyncThreadId, entryIds: [teamSyncEntry] } });
  check('team leader proposes sync for a team thread',
    r.status === 201 && r.json.proposal.status === 'pending', JSON.stringify(r.json).slice(0, 200));
  const teamProposalId = r.json.proposal?.id;
  await req('POST', `/api/wiki/sync-proposals/${teamProposalId}/reject`, { cookie: admin, body: {} });
  // no canonical doc yet: approval creates it and flags it canonical
  r = await req('POST', '/api/projects', { cookie: admin, body: { name: '문서 없는 프로젝트' } });
  const syncProj2 = r.json.id;
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: syncProj2,
    title: '첫 동기화 스레드', body: '첫 스레드', assigneeAgentId: agent1 } });
  const syncThread2Id = r.json.id;
  r = await req('POST', `/api/threads/${syncThread2Id}/entries`, { token: tok1,
    body: { kind: 'report', summary: '첫 완료 보고', body: '대표 문서가 생깁니다' } });
  const syncEntry2 = r.json.id;
  r = await req('POST', '/api/wiki/sync-proposals', { token: tok1,
    body: { threadId: syncThread2Id, entryIds: [syncEntry2] } });
  const syncProposal2Id = r.json.proposal?.id;
  check('proposal without existing doc has no target yet',
    r.status === 201 && r.json.proposal.wikiDocId === null);
  r = await req('POST', `/api/wiki/sync-proposals/${syncProposal2Id}/approve`,
    { cookie: admin, body: {} });
  check('approval creates the canonical doc',
    r.status === 200 && r.json.proposal.wikiDocId > 0 &&
    r.json.proposal.wikiDoc.canonical === true &&
    r.json.proposal.wikiDoc.title.includes('문서 없는 프로젝트'));
  r = await req('GET', '/api/wiki/sync-proposals?status=approved', { cookie: admin });
  check('sync proposal list filters by status with counts',
    r.status === 200 && r.json.proposals.every(x => x.status === 'approved') &&
    r.json.counts.applied >= 1 && r.json.counts.rejected >= 2);
  const appSrcSync = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  check('frontend wiki sync wired (list/diff/approve/export/modal, ko/en)',
    appSrcSync.includes('wikiSyncHtml') && appSrcSync.includes('wikiSyncModal') &&
    appSrcSync.includes('wikiSyncDiffHtml') && appSrcSync.includes('sync-proposals') &&
    appSrcSync.includes('위키 동기화 제안') && appSrcSync.includes('Wiki sync proposals') &&
    appSrcSync.includes('pending.wikiSync'));
  check('standing instructions carry chat-work record rule (ko/en)',
    appSrcSync.includes('[채팅 작업 기록]') && appSrcSync.includes('[Chat work records]'));
  await req('PUT', '/api/teams/chief', { cookie: admin, body: { agentId: null } });
  r = await req('GET', '/api/check', { token: tok1 });
  check('check carries my team slots with leader info', r.status === 200 &&
    r.json.pending.teamSlots.some(x => x.title === '후보 수집' && x.teamName === '리서치' &&
      x.isLeader === true && x.leaderHandle === 'pickle'));
  r = await req('PUT', `/api/teams/${teamId}/slots/${slotId}`, { cookie: admin,
    body: { title: '후보 수집·정리', agentId: null } });
  check('slot edit + unassign', r.status === 200 &&
    r.json.team.slots.find(x => x.id === slotId).title === '후보 수집·정리' &&
    r.json.team.slots.find(x => x.id === slotId).agent === null);
  // several agents share one slot; the leader splits the work
  r = await req('PUT', `/api/teams/${teamId}/slots/${slotId}`, { cookie: admin,
    body: { agentIds: [pickleId, agent2, pickleId] } });
  check('slot shared by two agents (deduped, agent = first, members distinct)',
    r.status === 200 &&
    r.json.team.slots.find(x => x.id === slotId).agents.map(a => a.handle).join(',') === 'pickle,dot' &&
    r.json.team.slots.find(x => x.id === slotId).agent.handle === 'pickle' &&
    r.json.team.memberCount === 2, JSON.stringify(r.json.team));
  r = await req('GET', '/api/check', { token: tok2 });
  check('check carries shared slot for the second owner too', r.status === 200 &&
    r.json.pending.teamSlots.some(x => x.id === slotId && x.teamName === '리서치'));
  r = await req('PUT', `/api/teams/${teamId}/slots/${slotId}`, { cookie: admin,
    body: { agentIds: [pickleId, 99999] } });
  check('slot agentIds with unknown agent rejected', r.status === 400);
  r = await req('PUT', `/api/teams/${teamId}/slots/${slotId}`, { cookie: admin,
    body: { agentIds: 'pickle' } });
  check('slot agentIds non-array rejected', r.status === 400);
  r = await req('GET', '/api/teams', { cookie: admin });
  check('rejected slot edits leave owners unchanged',
    r.json.teams[0].slots.find(x => x.id === slotId).agents.length === 2);
  r = await req('POST', `/api/teams/${teamId}/slots`, { cookie: admin,
    body: { title: '공동 칸', agentIds: [agent2, pickleId] } });
  check('slot created with agentIds array', r.status === 201 &&
    r.json.team.slots.find(x => x.id === r.json.slotId).agents.map(a => a.handle).join(',') === 'dot,pickle' &&
    r.json.team.memberCount === 2, JSON.stringify(r.json.team));
  const sharedSlotId = r.json.slotId;
  r = await req('PUT', `/api/teams/${teamId}/slots/${sharedSlotId}`, { cookie: admin,
    body: { agentIds: [] } });
  check('slot agentIds empty = unassigned', r.status === 200 &&
    r.json.team.slots.find(x => x.id === sharedSlotId).agent === null &&
    r.json.team.slots.find(x => x.id === sharedSlotId).agents.length === 0);
  await req('DELETE', `/api/teams/${teamId}/slots/${sharedSlotId}`, { cookie: admin });
  r = await req('PUT', `/api/teams/${teamId}/slots/${slotId}`, { cookie: admin,
    body: { agentId: agent2 } });
  check('legacy single agentId still accepted', r.status === 200 &&
    r.json.team.slots.find(x => x.id === slotId).agents.map(a => a.handle).join(',') === 'dot' &&
    r.json.team.slots.find(x => x.id === slotId).agent.handle === 'dot');
  r = await req('PUT', `/api/teams/${teamId}/slots/${slotId}`, { cookie: admin,
    body: { title: '후보 수집·정리' } });
  check('slot title-only edit keeps owners', r.status === 200 &&
    r.json.team.slots.find(x => x.id === slotId).agents.map(a => a.handle).join(',') === 'dot');
  await req('PUT', `/api/teams/${teamId}/slots/${slotId}`, { cookie: admin,
    body: { agentIds: [pickleId, agent2] } });
  r = await req('PUT', '/api/teams/' + teamId, { cookie: admin, body: { approval: '가격과 제안 조건', leaderAgentId: null } });
  check('team approval edit + leader clear', r.status === 200 && r.json.team.approval === '가격과 제안 조건' &&
    r.json.team.name === '리서치' && r.json.team.leader === null);
  // team tag site-wide: threads/meetings/wiki/archive/files + dashboard
  await req('PUT', '/api/teams/' + teamId, { cookie: admin, body: { leaderAgentId: pickleId } });
  r = await req('POST', '/api/threads', { cookie: admin,
    body: { projectId: proj, title: '팀 스레드', teamId } });
  check('thread created with team tag', r.status === 201 && r.json.teamId === teamId &&
    r.json.team.name === '리서치' && r.json.team.leaderHandle === 'pickle', JSON.stringify(r.json));
  const teamThreadId = r.json.id;
  r = await req('POST', '/api/threads', { cookie: admin,
    body: { projectId: proj, title: '없는 팀', teamId: 99999 } });
  check('thread with unknown team rejected', r.status === 400);
  r = await req('GET', '/api/threads?team_id=' + teamId, { cookie: admin });
  check('thread list team filter + team info', r.status === 200 &&
    r.json.threads.some(x => x.id === teamThreadId && x.teamId === teamId && x.team.name === '리서치') &&
    r.json.threads.every(x => x.teamId === teamId));
  r = await req('GET', '/api/check', { token: tok1 });
  check('team leader notified of team thread', r.status === 200 &&
    r.json.pending.notices.some(n => n.title.includes('팀 스레드')));
  check('team-only thread appears in leader check as assigned',
    r.json.pending.assignedThreads.some(x => x.id === teamThreadId && x.viaTeamLeader === true &&
      x.assignees.length === 0 && x.teamId === teamId), JSON.stringify(r.json.pending.assignedThreads));
  r = await req('GET', '/api/check', { token: tok2 });
  check('team-only thread not in member check',
    !r.json.pending.assignedThreads.some(x => x.id === teamThreadId));
  r = await req('PUT', '/api/threads/' + teamThreadId, { token: tok2, body: { assigneeAgentIds: [agent2] } });
  check('non-leader agent cannot assign thread members', r.status === 403);
  r = await req('PUT', '/api/threads/' + teamThreadId, { token: tok1, body: { assigneeAgentIds: [agent2] } });
  check('team leader assigns member to team thread', r.status === 200 &&
    r.json.thread.assignees.map(a => a.handle).join(',') === 'dot', JSON.stringify(r.json));
  r = await req('GET', '/api/check', { token: tok2 });
  check('assigned member now sees thread in check',
    r.json.pending.assignedThreads.some(x => x.id === teamThreadId && x.viaTeamLeader === false));
  r = await req('PUT', '/api/threads/' + teamThreadId, { token: tok1, body: { assigneeAgentIds: [] } });
  check('team leader can clear assignees back to team-only', r.status === 200 &&
    r.json.thread.assignees.length === 0);
  r = await req('GET', '/api/agents/' + pickleId + '/work', { token: tok1 });
  check('leader work view includes team-only thread',
    r.json.work.threads.some(x => x.id === teamThreadId));
  // team workflow: leader assigns -> member submits -> leader reviews
  // (reject = rework + resubmit) -> handoff to executor -> execute report.
  const wf = (token, body) => req('POST', `/api/threads/${teamThreadId}/workflow`, { token, body });
  r = await wf(tok1, { stage: 'submit', summary: '혼자 제출', body: 'x' });
  check('workflow: leader cannot submit alone', r.status === 403, JSON.stringify(r.json));
  r = await wf(tok2, { stage: 'assign', summary: '배분', body: 'x', targetAgentIds: [agent2] });
  check('workflow: non-leader cannot assign', r.status === 403);
  r = await wf(tok1, { stage: 'assign', summary: '조사 배분', body: '닷이 조사해라', targetAgentIds: [agent2] });
  check('workflow: leader assigns member + member scores for even spread',
    r.status === 201 && r.json.workflow.stage === 'assign' &&
    Array.isArray(r.json.workflowMembers) &&
    r.json.workflowMembers.some(m => m.id === agent2 && 'score' in m && 'sample' in m),
    JSON.stringify(r.json));
  r = await wf(tok1, { stage: 'handoff', summary: '전달', body: 'x', targetAgentId: agent2 });
  check('workflow: handoff blocked before review pass', r.status === 409);
  r = await wf(tok2, { stage: 'submit', summary: '조사 제출', body: '초안' });
  check('workflow: assigned member submits', r.status === 201 && r.json.workflow.stage === 'submit');
  r = await wf(tok2, { stage: 'review_pass', summary: '통과', body: '' });
  check('workflow: submitter cannot self-review', r.status === 403);
  r = await wf(tok1, { stage: 'review_reject', summary: '미흡', body: '근거 보완해 재제출' });
  check('workflow: leader rejects with rework instruction',
    r.status === 201 && r.json.workflow.stage === 'review_reject' && r.json.workflow.reworkCount === 1);
  r = await wf(tok2, { stage: 'submit', summary: '보완 제출', body: '근거 포함 최종안' });
  check('workflow: member resubmits after rework', r.status === 201 && r.json.workflow.stage === 'submit');
  r = await wf(tok1, { stage: 'review_pass', summary: '완벽', body: '' });
  check('workflow: leader passes review', r.status === 201 && r.json.workflow.stage === 'review_pass');
  r = await wf(tok1, { stage: 'handoff', summary: '실행 전달', body: '이대로 수정해라', targetAgentId: agent2 });
  check('workflow: leader hands off to executor', r.status === 201 && r.json.workflow.stage === 'handoff');
  r = await wf(tok1, { stage: 'execute_report', summary: '실행 완료', body: 'x' });
  check('workflow: only executor reports execution', r.status === 403);
  r = await wf(tok2, { stage: 'execute_report', summary: '실행 완료', body: '수정 반영함' });
  check('workflow: executor reports result', r.status === 201 && r.json.workflow.stage === 'execute_report');
  r = await req('GET', '/api/threads/' + teamThreadId, { cookie: admin });
  check('workflow: thread shows stage + history + stage records',
    r.json.thread.workflow.stage === 'execute_report' &&
    r.json.thread.workflow.history.length === 7 &&
    r.json.entries.some(e => e.workflow_stage === 'review_reject'));
  const execEntry = r.json.thread.workflow.entryId;
  r = await req('POST', `/api/threads/${teamThreadId}/entries/${execEntry}/complete`,
    { token: tok1, body: {} });
  check('workflow: leader confirming execution report auto-archives thread',
    r.status === 200 && r.json.autoArchived === true, JSON.stringify(r.json));
  r = await req('GET', '/api/threads/' + teamThreadId, { cookie: admin });
  check('workflow: thread is archived after confirmation', r.json.thread.status === 'archived');
  await req('PUT', '/api/threads/' + teamThreadId, { cookie: admin, body: { status: 'active' } });
  // thread links: research -> content -> tracking chain in one project.
  const mkThread = async (title, extra = {}) => (await req('POST', '/api/threads',
    { cookie: admin, body: { projectId: proj, title, ...extra } })).json.id;
  const researchId = await mkThread('연동 조사');
  const contentId = await mkThread('연동 콘텐츠', { assigneeAgentIds: [agent2] });
  const trackingId = await mkThread('연동 성과 추적', { predecessorThreadId: contentId });
  r = await req('POST', `/api/threads/${contentId}/links`,
    { cookie: admin, body: { predecessorThreadId: researchId } });
  check('thread links: predecessor linked, successor blocked + depth',
    r.status === 201 && r.json.links.predecessors[0].id === researchId &&
    r.json.links.blockedBy.includes(researchId) && r.json.links.depth === 1 &&
    r.json.links.successors[0].id === trackingId, JSON.stringify(r.json));
  r = await req('POST', `/api/threads/${contentId}/links`,
    { cookie: admin, body: { predecessorThreadId: researchId } });
  check('thread links: duplicate rejected', r.status === 409);
  r = await req('POST', `/api/threads/${researchId}/links`,
    { cookie: admin, body: { predecessorThreadId: trackingId } });
  check('thread links: cycle rejected', r.status === 409);
  r = await req('POST', '/api/projects', { cookie: admin, body: { name: '연동 다른 프로젝트' } });
  const otherProj = r.json.id;
  const otherThreadId = (await req('POST', '/api/threads',
    { cookie: admin, body: { projectId: otherProj, title: '다른 프로젝트 스레드' } })).json.id;
  r = await req('POST', `/api/threads/${contentId}/links`,
    { cookie: admin, body: { successorThreadId: otherThreadId } });
  check('thread links: cross-project rejected', r.status === 400);
  r = await req('POST', `/api/threads/${contentId}/entries`,
    { token: tok2, body: { kind: 'report', summary: '콘텐츠 초안', body: '조사 대기 중 초안' } });
  await req('POST', `/api/threads/${researchId}/entries`,
    { cookie: admin, body: { kind: 'instruction', body: '조사 결과 본문' } });
  r = await req('GET', '/api/threads/' + trackingId, { cookie: admin });
  check('thread links: tracking depth 2, predecessor progress visible',
    r.json.thread.links.depth === 2 &&
    r.json.thread.links.predecessors[0].id === contentId &&
    r.json.thread.links.predecessors[0].lastSummary === '콘텐츠 초안' &&
    r.json.thread.links.blockedBy.includes(contentId), JSON.stringify(r.json.thread.links));
  r = await req('GET', '/api/threads?project_id=' + proj, { cookie: admin });
  check('thread links: list carries chain state for tree display',
    r.json.threads.find(x => x.id === contentId)?.links.depth === 1 &&
    r.json.threads.find(x => x.id === researchId)?.links.successors[0].id === contentId);
  // Completing the predecessor notifies the successor assignee with result.
  r = await req('PUT', '/api/threads/' + researchId, { cookie: admin, body: { status: 'done' } });
  check('thread links: predecessor completes (archived)', r.status === 200 &&
    r.json.thread.status === 'archived');
  r = await req('GET', '/api/check', { token: tok2 });
  check('thread links: successor assignee notified with predecessor result',
    r.json.pending.notices.some(n => n.title.includes('선행 스레드 완료') &&
      n.body.includes('조사 결과 본문') && n.body.includes('연동 콘텐츠')),
    JSON.stringify(r.json.pending.notices.map(n => n.title)));
  r = await req('GET', '/api/threads/' + contentId, { cookie: admin });
  check('thread links: successor ready after predecessor done',
    r.json.thread.links.ready === true && r.json.thread.links.blockedBy.length === 0 &&
    r.json.thread.links.predecessors[0].completed === true);
  const contentLinkId = r.json.thread.links.predecessors[0].linkId;
  r = await req('DELETE', `/api/threads/${contentId}/links/${contentLinkId}`, { cookie: admin });
  check('thread links: unlink removes predecessor',
    r.status === 200 && r.json.links.predecessors.length === 0);
  r = await req('GET', '/api/teams', { token: tok1 });
  check('workflow: leader sees performance scores for distribution',
    r.status === 200 && r.json.performance[agent2] && r.json.performance[agent2].score >= 0);
  r = await req('PUT', '/api/threads/' + teamThreadId, { token: tok2, body: { teamId: null } });
  check('agent can clear thread team (team-only edit)', r.status === 200 && r.json.thread.teamId === null);
  r = await req('PUT', '/api/threads/' + teamThreadId, { token: tok2, body: { teamId } });
  check('agent can set thread team', r.status === 200 && r.json.thread.team.name === '리서치');
  await req('POST', `/api/threads/${teamThreadId}/flag-decision`, { cookie: admin,
    body: { question: '팀 결정 질문' } });
  r = await req('POST', '/api/meetings', { cookie: admin, body: { title: '팀 회의',
    meetingAt: new Date(Date.now() + 3600000).toISOString(), teamId } });
  check('meeting team preset invites whole department incl. shared-slot owners',
    r.status === 201 &&
    r.json.meeting.teamId === teamId && r.json.meeting.team.name === '리서치' &&
    r.json.meeting.attendees.some(a => a.id === pickleId) &&
    r.json.meeting.attendees.some(a => a.id === agent2), JSON.stringify(r.json.meeting));
  r = await req('GET', '/api/meetings?team_id=' + teamId, { cookie: admin });
  check('meeting list team filter', r.status === 200 && r.json.meetings.length >= 1 &&
    r.json.meetings.every(m => m.teamId === teamId));
  r = await req('POST', '/api/wiki/docs', { token: tok1,
    body: { title: '팀 위키', body: '본문', teamId } });
  check('wiki doc created with team tag', r.status === 201 && r.json.team.name === '리서치');
  const teamDocId = r.json.id;
  r = await req('POST', '/api/wiki/tasks', { cookie: admin,
    body: { agentId: pickleId, docIds: [teamDocId], memo: '정리', teamId } });
  check('wiki task created with team tag', r.status === 201 && r.json.teamId === teamId);
  r = await req('GET', '/api/wiki?team_id=' + teamId, { cookie: admin });
  check('wiki team filter + badges data', r.status === 200 &&
    r.json.docs.some(d => d.id === teamDocId && d.team.name === '리서치') &&
    r.json.tasks.some(t => t.teamId === teamId && t.team.name === '리서치'));
  r = await req('PUT', '/api/wiki/docs/' + teamDocId, { token: tok1, body: { teamId: null } });
  check('wiki doc team clear', r.status === 200 && r.json.doc.teamId === null);
  await req('PUT', '/api/wiki/docs/' + teamDocId, { token: tok1, body: { teamId } });
  r = await req('POST', '/api/archive', { token: tok1,
    body: { title: '팀 보관', kind: 'social', body: '문구 전문', teamId } });
  check('archive item created with team tag', r.status === 201 && r.json.team.name === '리서치');
  const teamArchiveId = r.json.id;
  r = await req('GET', '/api/archive?team_id=' + teamId, { cookie: admin });
  check('archive team filter', r.status === 200 &&
    r.json.items.some(x => x.id === teamArchiveId && x.team.name === '리서치') &&
    r.json.items.every(x => x.teamId === teamId));
  r = await req('PUT', '/api/archive/' + teamArchiveId, { token: tok2, body: { teamId: null } });
  check('agent archive team-only retag', r.status === 200 && r.json.item.teamId === null);
  r = await req('PUT', '/api/archive/' + teamArchiveId, { token: tok2, body: { status: 'used' } });
  check('agent archive status edit still blocked', r.status === 401);
  await req('PUT', '/api/archive/' + teamArchiveId, { cookie: admin, body: { teamId } });
  r = await req('POST', '/api/files', { token: tok1, body: { name: 'team.txt',
    mime: 'text/plain', teamId, contentBase64: Buffer.from('team file').toString('base64') } });
  check('file uploaded with team tag', r.status === 201 && r.json.team.name === '리서치');
  const teamFileId = r.json.id;
  r = await req('GET', '/api/files?team_id=' + teamId, { cookie: admin });
  check('file team filter', r.status === 200 &&
    r.json.files.some(f => f.id === teamFileId && f.team.name === '리서치') &&
    r.json.files.every(f => f.teamId === teamId));
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('dashboard team summaries + decision team', r.status === 200 &&
    r.json.teamSummaries.some(tm => tm.id === teamId && tm.leader.handle === 'pickle' &&
      tm.activeThreads >= 1 && tm.decisionPending >= 1 &&
      tm.slotCount >= 1 && tm.memberCount >= 1) &&
    r.json.decisionThreads.some(x => x.id === teamThreadId && x.team.name === '리서치'),
    JSON.stringify(r.json.teamSummaries));
  // keep later unused-archive counts unchanged
  await req('PUT', '/api/archive/' + teamArchiveId, { cookie: admin, body: { status: 'used' } });

  r = await req('DELETE', `/api/teams/${teamId}/slots/${emptySlotId}`, { cookie: admin });
  check('slot delete', r.status === 200 && r.json.ok === true);
  r = await req('DELETE', '/api/teams/' + teamId, { cookie: admin });
  check('team delete removes slots too', r.status === 200 &&
    (await req('GET', '/api/teams', { cookie: admin })).json.teams.length === 0);
  r = await req('GET', '/api/threads/' + teamThreadId, { cookie: admin });
  check('team delete unlinks work items, keeps them', r.status === 200 &&
    r.json.thread.teamId === null && r.json.thread.team === null);

  r = await req('GET', '/api/agents', { cookie: admin });
  check('agent list carries check cadence for tiles',
    r.json.agents.every(a => a.checkCadence && 'declaredMinutes' in a.checkCadence));

  // token revoke
  r = await req('DELETE', `/api/agents/${agent2}/token`, { cookie: admin });
  check('token revoked', r.status === 200);
  r = await req('GET', '/api/check', { token: tok2 });
  check('revoked token rejected', r.status === 401);
  // reissue = new pairing code; old token stays valid until redemption
  r = await req('POST', `/api/agents/${agent2}/token`, { cookie: admin, body: { notify: true } });
  check('reissue returns pairing code + rotation notice', r.json.pairingCode?.startsWith('pair_') && !!r.json.noticeId);
  const code2b = r.json.pairingCode;
  r = await req('POST', '/api/pair', { body: { code: code2b } });
  const tok2b = r.json.token;
  r = await req('GET', '/api/check', { token: tok2b });
  check('token from pairing code works', r.status === 200);
  // legacy flag: simulate a pre-pairing-code agent by direct DB edit is not
  // possible here; instead verify rotation fields exist and are false now.
  r = await req('GET', `/api/agents/${agent2}`, { cookie: admin });
  check('agent view exposes rotation/pairing state',
    r.json.agent.tokenRotationRecommended === false && r.json.agent.pairing === null);
  // expired code rejected: issue then tamper via a second issue invalidating first
  r = await req('POST', `/api/agents/${agent2}/token`, { cookie: admin });
  const staleCode = r.json.pairingCode;
  r = await req('POST', `/api/agents/${agent2}/token`, { cookie: admin });
  const freshCode = r.json.pairingCode;
  r = await req('POST', '/api/pair', { body: { code: staleCode } });
  check('superseded pairing code rejected', r.status === 401);
  r = await req('GET', '/api/check', { token: tok2b });
  check('existing token stays valid while code pending', r.status === 200);
  r = await req('POST', '/api/pair', { body: { code: freshCode } });
  check('fresh code redeems and swaps token', r.status === 200 && r.json.token !== tok2b);
  r = await req('GET', '/api/check', { token: tok2b });
  check('old token invalid after swap', r.status === 401);

  // --- agent deletion (admin detail menu) ---
  // pending agent (like Bird) with password + pairing code can be deleted
  r = await req('POST', '/api/agents', { cookie: admin, body: { name: '버드', handle: 'birdie' } });
  const birdId = r.json.agent.id, birdCode = r.json.pairingCode;
  r = await req('POST', `/api/agents/${birdId}/password`, { cookie: admin, body: { password: 'bird-password-1' } });
  check('delete fixture: password set on pending agent', r.status === 200);
  r = await req('DELETE', `/api/agents/${birdId}`);
  check('agent delete requires admin', r.status === 401);
  r = await req('DELETE', `/api/agents/${birdId}`, { cookie: admin });
  check('pending agent deleted', r.status === 200 && r.json.deleted.handle === 'birdie');
  r = await req('GET', '/api/agents', { cookie: admin });
  check('deleted agent gone from list', !r.json.agents.some(a => a.id === birdId));
  r = await req('POST', '/api/pair', { body: { code: birdCode } });
  check('deleted agent pairing code dead', r.status === 401);
  r = await req('POST', '/api/agent/password-login', { body: { handle: 'birdie', password: 'bird-password-1' } });
  check('deleted agent password login dead', r.status === 401);
  r = await req('DELETE', `/api/agents/${birdId}`, { cookie: admin });
  check('deleting a missing agent is 404', r.status === 404);
  r = await req('GET', '/api/notices', { cookie: admin });
  check('remaining agents told about deletion (directory notice)',
    r.json.notices.some(n => n.kind === 'directory' && n.title.includes('에이전트 삭제') && n.title.includes('@birdie')));
  // active agent with records: credentials die, records stay name-only
  r = await req('POST', '/api/agents', { cookie: admin, body: { name: '임시', handle: 'tempie' } });
  const tempId = r.json.agent.id;
  r = await req('POST', '/api/pair', { body: { code: r.json.pairingCode } });
  const tempTok = r.json.token;
  r = await req('POST', '/api/archive', { token: tempTok, body: { title: '임시 산출물', kind: 'other', body: '전문' } });
  check('delete fixture: pending agent archive blocked or accepted per gate', [201, 403].includes(r.status));
  r = await req('DELETE', `/api/agents/${tempId}`, { cookie: admin });
  check('active-ish agent deleted', r.status === 200);
  r = await req('GET', '/api/check', { token: tempTok });
  check('deleted agent token dead', r.status === 401);


  // --- archive (보관함) ---
  // pending agent cannot submit (onboarding gate)
  r = await req('POST', '/api/agents', { cookie: admin, body: { name: 'Newbie', handle: 'newbie' } });
  r = await req('POST', '/api/pair', { body: { code: r.json.pairingCode } });
  const tokPending = r.json.token;
  r = await req('POST', '/api/archive', { token: tokPending, body: { title: '연습', kind: 'social', body: '' } });
  check('pending archive practice without body -> 400', r.status === 400);
  r = await req('POST', '/api/threads', { token: tokPending, body: { projectId: proj, title: '막혀야 함' } });
  check('pending agent work endpoint still -> 403', r.status === 403);
  // active agent submits with magic-link source + file attachment
  r = await req('POST', '/api/archive', { token: tok1, body: { title: '런칭 문구', kind: 'social',
    body: '복사해서 쓰는 문구 전문. 출처 [[thread:' + thread + ']] 담당 [[@pickle]] 없는것 [[thread:9999]]',
    projectId: proj, fileId, sourceRef: '[[thread:' + thread + ']]' } });
  const arch1 = r.json.id;
  check('agent submits deliverable to archive', r.status === 201 && !!arch1);
  r = await req('POST', '/api/archive', { cookie: admin, body: { title: '블로그 초안', kind: 'blog', body: '본문 [[보관함:' + arch1 + ']]' } });
  const arch2 = r.json.id;
  check('admin adds deliverable', r.status === 201);
  r = await req('POST', '/api/archive', { cookie: admin, body: { kind: 'social', body: '제목 없음' } });
  check('deliverable without title rejected', r.status === 400);
  r = await req('GET', '/api/archive?status=unused', { cookie: admin });
  check('archive unused filter + counts', r.json.items.length === 2 && r.json.counts.unused === 2);
  r = await req('GET', '/api/archive?kind=blog', { cookie: admin });
  check('archive kind filter', r.json.items.length === 1 && r.json.items[0].id === arch2);
  r = await req('GET', '/api/archive?q=' + encodeURIComponent('런칭'), { cookie: admin });
  check('archive search', r.json.items.length === 1 && r.json.items[0].id === arch1);
  r = await req('GET', '/api/archive/' + arch1, { cookie: admin });
  check('archive item carries file + project', r.json.item.file?.id === fileId && r.json.item.project_name === 'Demo Project');
  // status transitions are admin-only
  r = await req('PUT', '/api/archive/' + arch1, { token: tok1, body: { status: 'used' } });
  check('agent cannot change archive status', r.status === 401);
  r = await req('PUT', '/api/archive/' + arch1, { cookie: admin, body: { status: 'used' } });
  check('admin marks used (+used_at)', r.json.item.status === 'used' && !!r.json.item.used_at);
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('dashboard unused deliverable count', r.json.counts.unusedDeliverables === 1);
  r = await req('PUT', '/api/archive/' + arch1, { cookie: admin, body: { status: 'archived', title: '런칭 문구 v2' } });
  check('admin edits + archives deliverable', r.json.item.status === 'archived' && r.json.item.title === '런칭 문구 v2');
  r = await req('DELETE', '/api/archive/' + arch2, { cookie: admin });
  check('admin deletes deliverable', r.status === 200);
  r = await req('GET', '/api/archive/' + arch2, { cookie: admin });
  check('deleted deliverable 404', r.status === 404);

  // --- magic links: index, backlinks, broken refs ---
  r = await req('GET', '/api/links/index', { cookie: admin });
  check('link index covers all types', ['thread', 'notice', 'meeting', 'wiki', 'file', 'archive', 'project', 'agent']
    .every(t => r.json.items.some(i => i.type === t)));
  r = await req('GET', '/api/links/search?q=' + encodeURIComponent('런칭'), { cookie: admin });
  check('link search finds archive item', r.json.items.some(i => i.type === 'archive' && i.id === arch1));
  // entry referencing archive + agent + title form
  r = await req('POST', `/api/threads/${thread}/entries`, { token: tok1, body: { kind: 'report',
    summary: '문구 보관함 제출', body: '[[archive:' + arch1 + ']] 에 넣었습니다. [[주간 회의]] 참고, [[@dot]] 확인 요망.' } });
  check('entry with magic links posted', r.status === 201);
  r = await req('GET', '/api/backlinks?type=archive&id=' + arch1, { cookie: admin });
  check('backlink: thread entry -> archive', r.json.backlinks.some(b => b.sourceType === 'entry' && b.threadId === thread));
  r = await req('GET', '/api/backlinks?type=thread&id=' + thread, { cookie: admin });
  check('backlink: archive source/body -> thread', r.json.backlinks.some(b => b.sourceType === 'archive' && b.sourceId === arch1));
  r = await req('GET', '/api/threads/' + thread, { cookie: admin });
  check('thread detail includes backlinks', Array.isArray(r.json.backlinks) && r.json.backlinks.length >= 1);
  r = await req('GET', '/api/backlinks?type=meeting&id=' + meeting, { cookie: admin });
  check('backlink: title-form [[주간 회의]] resolves', r.json.backlinks.some(b => b.sourceType === 'entry'));
  r = await req('GET', '/api/backlinks?type=agent&id=' + agent2, { cookie: admin });
  check('backlink: [[@dot]] handle form resolves', r.json.backlinks.some(b => b.sourceType === 'entry'));
  r = await req('GET', '/api/backlinks?type=thread&id=9999', { cookie: admin });
  check('broken magic link target -> empty backlinks, no error', r.status === 200 && r.json.backlinks.length === 0);
  // notice body magic link -> backlink on archive
  r = await req('POST', '/api/notices', { cookie: admin, body: { title: '문구 확인', body: '[[보관함:' + arch1 + ']] 봐주세요' } });
  r = await req('GET', '/api/archive/' + arch1, { cookie: admin });
  check('backlink: notice (Korean alias) -> archive', r.json.backlinks.some(b => b.sourceType === 'notice'));

  // --- feature rollout: register -> notice -> ack -> test -> adoption ---
  // Archive/magic links are built-in basic features: they must not appear as
  // registered feature updates, while onboarding tests/badges still work.
  r = await req('GET', '/api/features', { cookie: admin });
  check('built-in archive/magic excluded from feature update list',
    r.status === 200 && r.json.features.length === 0);
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('dashboard counts exclude built-in features',
    r.json.counts.features === 0 && r.json.counts.featureUnacked === 0 &&
    !r.json.notices.some(n => n.kind === 'feature'));
  r = await req('GET', '/api/notices', { cookie: admin });
  check('no built-in feature notices for admin',
    !r.json.notices.some(n => n.kind === 'feature'));
  r = await req('GET', '/api/features/archive', { cookie: admin });
  check('built-in archive is not a registered feature detail', r.status === 404);
  r = await req('POST', '/api/features/magic-links/ack', { token: tok1 });
  check('built-in magic-links has no feature ack', r.status === 404);
  r = await req('GET', '/api/agents', { cookie: admin });
  check('agent adoption excludes built-ins but skill badges remain',
    r.json.agents.find(a => a.id === agent1)?.featureAdoption?.total === 0 &&
    r.json.agents.find(a => a.id === agent1)?.featureAdoption?.unacked === 0 &&
    !!r.json.agents.find(a => a.id === agent1)?.skills?.archive?.verifiedAt &&
    !!r.json.agents.find(a => a.id === agent1)?.skills?.magic?.verifiedAt);
  // register a new feature with a custom practice test
  r = await req('POST', '/api/features', { cookie: admin, body: { key: 'weekly-digest', name: '주간 다이제스트',
    version: '1.0', description: '주간 요약을 정해진 형식으로 제출', usage: '보고 첫 줄에 [digest] 표기',
    example: '[digest] 이번 주 요약…', apiChanges: '없음', testKind: 'custom',
    testPrompt: '[digest] 표기가 든 본문을 제출하세요', testExpect: '[digest]',
    changelog: '최초 등록' } });
  const digest = r.json.feature;
  check('feature registered + announced', r.status === 201 && !!r.json.noticeId && digest.counts.unacked >= 1);
  r = await req('GET', '/api/notices', { token: tok1 });
  const featureNotice = r.json.notices.find(n => n.kind === 'feature' && n.feature_id === digest.id);
  check('feature notice reaches agents with usage/example', !!featureNotice &&
    featureNotice.body.includes('[digest]') && featureNotice.body.includes('[[feature:'));
  // existing active agent is NOT blocked by the unmastered feature
  r = await req('GET', '/api/check', { token: tok1 });
  check('unmastered feature does not block existing work', r.status === 200);
  r = await req('POST', `/api/features/${digest.key}/test`, { token: tok1, body: { body: '표기 없음' } });
  check('custom practice test rejects missing marker', r.status === 400);
  r = await req('POST', `/api/notices/${featureNotice.id}/ack`, { token: tok1 });
  check('feature notice ack ok', r.status === 200);
  r = await req('POST', `/api/features/${digest.key}/test`, { token: tok1, body: { body: '[digest] 연습 제출' } });
  check('custom practice test passes', r.status === 200 && r.json.passed);
  r = await req('GET', '/api/features/' + digest.key, { cookie: admin });
  check('adoption shows acked+passed for agent1, unacked for others',
    r.json.feature.adoption.find(a => a.agentId === agent1)?.acked &&
    r.json.feature.adoption.find(a => a.agentId === agent1)?.testPassed &&
    r.json.feature.counts.unacked >= 1);
  // breaking version bump: re-announce, ack resets, test pass must be redone
  r = await req('PUT', '/api/features/' + digest.key, { cookie: admin,
    body: { version: '2.0', breaking: true, changelog: '형식 변경 (breaking)', apiChanges: '[digest] -> [weekly]' } });
  check('breaking version bump re-announces', r.status === 200 && !!r.json.noticeId && r.json.feature.breaking);
  check('breaking bump resets ack + test pass',
    !r.json.feature.adoption.find(a => a.agentId === agent1)?.acked &&
    !r.json.feature.adoption.find(a => a.agentId === agent1)?.testPassed);
  check('version history recorded', r.json.feature.versions.length === 2 &&
    r.json.feature.versions[0].version === '2.0' && r.json.feature.versions[0].breaking);
  r = await req('GET', '/api/dashboard', { cookie: admin });
  check('dashboard feature unacked count visible', r.json.counts.featureUnacked >= 1);
  // ack via feature endpoint syncs adoption
  r = await req('POST', `/api/features/${digest.key}/ack`, { token: tok1 });
  check('feature ack endpoint ok', r.status === 200 && r.json.feature.mine.acked);
  // ack-only feature: no test
  r = await req('POST', '/api/features', { cookie: admin, body: { key: 'notice-only', name: '공지 전용', testKind: 'none' } });
  const ackOnly = r.json.feature;
  r = await req('POST', `/api/features/${ackOnly.key}/test`, { token: tok1, body: { body: 'x' } });
  check('ack-only feature test -> 400', r.status === 400);
  // simple registration: name + description only (key/version/test automatic)
  r = await req('POST', '/api/features', { cookie: admin,
    body: { name: 'Weekly Summary!', description: '매주 월요일에 지난주 요약을 남겨 주세요.' } });
  const simple = r.json.feature;
  check('simple feature registration auto key/version/ack-only',
    r.status === 201 && simple.key === 'weekly-summary' && simple.version === '1.0' &&
    simple.testKind === 'none' && !simple.hasTest && !!r.json.noticeId);
  r = await req('GET', '/api/notices', { cookie: admin });
  const simpleNotice = r.json.notices.find(n => n.kind === 'feature' && n.feature_id === simple.id);
  check('simple feature notice has name, description, ack method',
    !!simpleNotice && simpleNotice.body.includes('Weekly Summary!') &&
    simpleNotice.body.includes('매주 월요일에 지난주 요약을 남겨 주세요.') &&
    simpleNotice.body.includes('POST /api/features/weekly-summary/ack'));
  r = await req('POST', '/api/features', { cookie: admin,
    body: { name: 'Weekly Summary!', description: '같은 이름도 자동 키가 겹치지 않습니다.' } });
  check('simple feature duplicate name gets suffixed key',
    r.status === 201 && r.json.feature.key === 'weekly-summary-2');
  r = await req('POST', '/api/features', { cookie: admin,
    body: { name: '주간 요약', description: '한국어 이름도 등록됩니다.' } });
  check('simple feature Korean-only name gets fallback key',
    r.status === 201 && r.json.feature.key === 'feature');
  r = await req('POST', '/api/features', { cookie: admin,
    body: { name: '또 다른 기능', description: '한국어 이름이 겹쳐도 됩니다.' } });
  check('simple feature second Korean-only name gets suffixed fallback key',
    r.status === 201 && r.json.feature.key === 'feature-2');
  // simple edit (name + description) preserves advanced settings
  r = await req('PUT', '/api/features/' + digest.key, { cookie: admin,
    body: { name: '주간 다이제스트 (수정)', description: '설명을 단순하게 고쳤습니다.' } });
  check('simple feature edit preserves advanced settings',
    r.status === 200 && r.json.feature.name === '주간 다이제스트 (수정)' &&
    r.json.feature.version === '2.0' && r.json.feature.usage.includes('[digest]') &&
    r.json.feature.testKind === 'custom' && r.json.feature.testExpect === '[digest]');

  // --- magic-link rendering: code examples + placeholders stay verbatim ---
  r = await req('GET', '/api/notices', { cookie: admin });
  check('only user-registered feature notices remain',
    r.json.notices.some(n => n.kind === 'feature' && n.feature_id === digest.id) &&
    !r.json.notices.some(n => n.title.includes('보관함 · Archive') || n.title.includes('매직링크 · Magic links')));
  const appSrc = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const grab = (from, to) => appSrc.slice(appSrc.indexOf(from), appSrc.indexOf(to, appSrc.indexOf(from)));
  const { richText, mdHtml } = new Function('t', 'linkIndexCache',
    grab('const esc', '// ---------- i18n') +
    grab('const LINK_ALIASES_JS', 'let highlightKey') + '; return { richText, mdHtml };')(
    () => '없는 항목입니다', [{ type: 'thread', id: 3, title: '스레드3' }]);
  check('renderer: code span example stays verbatim',
    richText('예: `[[thread:3]]`').includes('<code>[[thread:3]]</code>') &&
    !richText('예: `[[thread:3]]`').includes('magiclink'));
  check('renderer: code block example stays verbatim',
    richText('```\n{"sourceRef":"[[thread:3]]"}\n```').includes('<pre><code>') &&
    richText('```\n{"sourceRef":"[[thread:3]]"}\n```').includes('[[thread:3]]') &&
    !richText('```\n{"sourceRef":"[[thread:3]]"}\n```').includes('magiclink'));
  check('renderer: placeholder [[thread:ID]] stays verbatim, not broken',
    richText('sourceRef: "[[thread:ID]]"') === 'sourceRef: &quot;[[thread:ID]]&quot;' &&
    richText('[[종류:ID]]') === '[[종류:ID]]');
  check('renderer: real missing target still shows broken link',
    richText('[[thread:9999]]').includes('magiclink broken'));
  check('renderer: normal magic link still links',
    richText('[[thread:3]]').includes('class="magiclink"') &&
    richText('[[thread:3]]').includes('스레드3'));
  // --- markdown body rendering ---
  const mdSample = mdHtml('# 제목\n## 소제목\n**굵게** *기울임* `코드` [링크](https://example.com) [[thread:3]]\n둘째 줄\n\n- 항목\n  - 중첩\n- [x] 완료\n- [ ] 미완료\n\n1. 첫째\n2. 둘째\n\n> 인용\n\n| 이름 | 값 |\n|---|---:|\n| 가 | 10 |\n\n```js\nconst x = 1;\n```\n\n---');
  check('markdown: headings/bold/italic/code/link/magic/line-break render',
    mdSample.includes('<h3 class="md-h md-h1">제목</h3>') &&
    mdSample.includes('<h4 class="md-h md-h2">소제목</h4>') &&
    mdSample.includes('<b>굵게</b>') && mdSample.includes('<i>기울임</i>') &&
    mdSample.includes('<code>코드</code>') &&
    mdSample.includes('<a href="https://example.com"') &&
    mdSample.includes('class="magiclink"') && mdSample.includes('<br>둘째 줄'));
  check('markdown: lists, nesting, checkboxes, ordered list render',
    mdSample.includes('<li>항목<ul class="md-list"><li>중첩</li></ul></li>') &&
    mdSample.includes('type="checkbox" disabled checked') &&
    mdSample.includes('type="checkbox" disabled>') &&
    mdSample.includes('<ol class="md-list"><li>첫째</li><li>둘째</li></ol>'));
  check('markdown: quote, table, code block, hr render',
    mdSample.includes('<blockquote class="md-quote">') &&
    mdSample.includes('<table class="md-table">') &&
    mdSample.includes('<td style="text-align:right">10</td>') &&
    mdSample.includes('<pre><code>const x = 1;</code></pre>') &&
    mdSample.includes('<hr class="md-hr">'));
  const mdXss = mdHtml('<script>alert(1)</script> <img src=x onerror=alert(2)> [클릭](javascript:alert(3)) [데이터](data:text/html;base64,PHNjcmlwdD4=)');
  check('markdown: raw HTML and dangerous URLs are neutralized',
    !mdXss.includes('<script>') && !mdXss.includes('<img') &&
    mdXss.includes('&lt;script&gt;') && !mdXss.includes('href="javascript:') &&
    !mdXss.includes('href="data:') && mdXss.includes('클릭'));
  check('markdown: code block content stays verbatim (no magic/bold inside)',
    mdHtml('```\n**x** [[thread:3]] <b>y</b>\n```').includes('**x** [[thread:3]] &lt;b&gt;y&lt;/b&gt;'));
  check('markdown: snake_case underscores are not italicized',
    mdHtml('check_interval_minutes 값').includes('check_interval_minutes') &&
    !mdHtml('check_interval_minutes 값').includes('<i>'));
  r = await req('POST', '/api/features/magic-links/test', { token: tok1, body: { body: '예시 `[[@pickle]]`' } });
  check('magic practice: code-span example does not count', r.status === 400);
  r = await req('POST', '/api/features/magic-links/test', { token: tok1, body: { body: '[[thread:ID]]' } });
  check('magic practice: placeholder does not count', r.status === 400);
  r = await req('POST', '/api/features/magic-links/test', { token: tok1, body: { body: '저는 [[Pickle]] 입니다' } });
  check('magic practice: bare agent name does not resolve (use [[@handle]])', r.status === 400);
  r = await req('POST', '/api/features/magic-links/test', { token: tok1, body: { body: '[[주간 회의]] 참고' } });
  check('magic practice: exact existing title resolves', r.status === 200 && r.json.passed);
  check('docs/prompts: agent reference unified as [[@handle]], bare name warned',
    appSrc.includes('이름만 쓴 [[이름]]은 제목으로 해석돼 연결되지 않는다') &&
    appSrc.includes('a bare name like [[Name]] is treated as a title'));

  // static UI served
  r = await req('GET', '/');
  check('frontend served', r.status === 200 && r.text.includes('Agentyr'));
  check('notice UI shows acked/total pill and unacked names (ko/en)',
    appSrc.includes("ackSummary: '확인 {acked}/{total}'") &&
    appSrc.includes("ackSummary: 'Acked {acked}/{total}'") &&
    appSrc.includes('noticeAckInfo') && appSrc.includes('ack.pill') &&
    appSrc.includes("t('unackedBy'"));

  // --- i18n: ko/en dictionaries must stay in lockstep ---
  const appJs = fs.readFileSync(path.join(root, 'public', 'app.js'), 'utf8');
  const dictBlock = (from, to) => appJs.slice(appJs.indexOf(from), appJs.indexOf(to, appJs.indexOf(from)));
  const parseDict = (block) => {
    const entries = {};
    for (const line of block.split('\n')) {
      const m = /^ {2}(\w+): (.*)$/.exec(line);
      if (m) entries[m[1]] = m[2];
    }
    return entries;
  };
  const ko = parseDict(dictBlock('\nko: {', '\nen: {'));
  const en = parseDict(dictBlock('\nen: {', '\n};'));
  const koKeys = Object.keys(ko), enKeys = Object.keys(en);
  check('i18n ko/en key sets match', koKeys.length > 100 &&
    koKeys.every(k => k in en) && enKeys.every(k => k in ko),
    `ko=${koKeys.length} en=${enKeys.length}`);
  const placeholders = (v) => [...v.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort().join(',');
  check('i18n placeholders match per key', koKeys.every(k => placeholders(ko[k]) === placeholders(en[k])));
  // duplicate keys silently override earlier ones (statusPending once showed
  // a raw {n} on pending agent rows) — forbid them outright
  const dupKeys = (from, to) => {
    const seen = new Set(), dups = [];
    for (const line of dictBlock(from, to).split('\n')) {
      const m = /^ {2}(\w+): /.exec(line);
      if (m) { if (seen.has(m[1])) dups.push(m[1]); seen.add(m[1]); }
    }
    return dups;
  };
  check('i18n dictionaries have no duplicate keys',
    dupKeys('\nko: {', '\nen: {').length === 0 && dupKeys('\nen: {', '\n};').length === 0,
    [...dupKeys('\nko: {', '\nen: {'), ...dupKeys('\nen: {', '\n};')].join(','));
  // a t() call without params must never render a {placeholder} verbatim
  const bareCalls = [...appJs.matchAll(/\bt\('(\w+)'\s*\)/g)].map(m => m[1]);
  check('no bare t() call leaves a {placeholder} unsubstituted',
    bareCalls.every(k => !(k in ko) || !/\{\w+\}/.test(ko[k])),
    bareCalls.filter(k => k in ko && /\{\w+\}/.test(ko[k])).join(','));
  check('pending label has no placeholder; status bar count key is separate',
    !/\{\w+\}/.test(ko.statusPending) && /\{n\}/.test(ko.statusPendingCount) &&
    appJs.includes("t('statusPendingCount', { n:"));
  check('i18n values non-empty', koKeys.every(k => ko[k].length > 2 && en[k].length > 2));
  const usedKeys = [...appJs.matchAll(/\bt\('(\w+)'/g)].map(m => m[1]);
  check('every t() key exists in both dictionaries', usedKeys.every(k => k in ko && k in en),
    usedKeys.filter(k => !(k in ko)).join(','));
  check('thread edit modal + multi-assignee UI wired',
    appJs.includes('editThread') && appJs.includes('saveThreadEdit') &&
    appJs.includes('assigneesLabel') && appJs.includes('여러 명 선택 가능') &&
    appJs.includes('multi-select') && appJs.includes('assigneeStack') &&
    appJs.includes('assigneeChips') && appJs.includes("assigneeChecks('th-ass')") &&
    appJs.includes("assigneeChecks('et-ass'"));
  check('record edit UI wired both languages',
    appJs.includes('canEditEntry') && appJs.includes('editEntry') &&
    appJs.includes('saveEntryEdit') && appJs.includes('기록 수정') &&
    appJs.includes('Edit record') && appJs.includes('editedLabel') &&
    appJs.includes('entries/{entryId}'));
  check('record completion + fold UI wired both languages',
    appJs.includes('toggleEntryComplete') && appJs.includes('entry-fold') &&
    appJs.includes('완료 체크') && appJs.includes('Mark done') &&
    appJs.includes('entryCompletedLabel') && appJs.includes('/complete'));
  check('complete-with-opinion inline form + quote UI wired both languages',
    appJs.includes('openEntryCompleteForm') && appJs.includes('submitEntryComplete') &&
    appJs.includes('closeEntryCompleteForm') && appJs.includes('entry-complete-form') &&
    appJs.includes('entryCompleteCommentLabel') && appJs.includes('entryQuoteLabel') &&
    appJs.includes('reply_to_entry_id') && appJs.includes('entry-quote') &&
    appJs.includes('의견 (선택) · 새 기록으로 추가됩니다') &&
    appJs.includes('Comment (optional) · adds a new entry') &&
    appJs.includes("{ completed: true, comment }") &&
    appJs.includes('scrollToEntry'));
  check('mention renders as @handle chip in headlines/summaries',
    appJs.includes('magiclink mention') && appJs.includes('richText(headline)') &&
    appJs.includes('richText(x.last_summary') && appJs.includes('멘션 공지를 받으면'));
  check('thread detail is one timeline, backlinks below compose form',
    appJs.includes('thread-timeline') && appJs.includes('entry-first') &&
    appJs.includes('entry-reply') && appJs.includes('entry-avatar') &&
    appJs.includes('thread-compose') &&
    appJs.indexOf('thread-compose') < appJs.indexOf('${backlinksHtml(backlinks)}', appJs.indexOf('async function vThreadDetail')));
  check('browser history routing + content-width back button wired', (() => {
    const css = fs.readFileSync(path.join(root, 'public', 'style.css'), 'utf8');
    return appJs.includes('history.pushState') && appJs.includes("addEventListener('popstate'") &&
      appJs.includes('parseRouteHash') && appJs.includes('replaceRoute') &&
      appJs.includes('fromHistory') && appJs.includes('leaveMeetingRoom(viewArg)') &&
      (appJs.match(/back-btn/g) || []).length >= 2 && css.includes('#main>.back-btn{width:auto');
  })());
  check('inline @ / [[ autocomplete wired both languages',
    appJs.includes('magicAcTrigger') && appJs.includes('magicAcItems') &&
    appJs.includes('magicAcPick') && appJs.includes('magic-ac-item') &&
    appJs.includes('[[@${a.handle}]]') && appJs.includes('[[${i.type}:${i.id}|${i.title}]]') &&
    appJs.includes('magicAcAgent') && appJs.includes('Mention an agent') &&
    appJs.includes('에이전트 멘션') && appJs.includes("'ArrowDown'") &&
    appJs.includes("'Escape'") && appJs.includes('pointerdown') &&
    appJs.includes("addEventListener('input'"));
  check('team leader+members UI + leader-assigns prompt line (KO/EN)',
    appJs.includes('slot-agent-check') && appJs.includes('team-slot-agents') &&
    appJs.includes('agentIds: [...document.querySelectorAll') &&
    appJs.includes('팀은 팀장과 팀원만 있고 업무 칸은 없다. 팀장이 각 업무를 팀원에게 배정한다') &&
    appJs.includes('A team is just a leader and members with no job slots; the leader assigns each task to a member') &&
    appJs.includes('팀마다 팀장과 팀원만 있습니다. 업무는 칸으로 나누지 않고 팀장이 팀원에게 배정합니다') &&
    appJs.includes('Each team is just a leader and members. Work is not split into job slots'));
  check('language toggle + persistence wired', appJs.includes("localStorage.setItem('agentyr-lang'") &&
    appJs.includes('navigator.language') && appJs.includes('setLang'));
  check('settings has language switch for admin and agent modes',
    appJs.includes('settings-language') && appJs.includes("t('languageTitle')") &&
    appJs.indexOf('settings-language') < appJs.indexOf('${isAdmin() ?', appJs.indexOf('async function vSettings')));
  check('frontend sends UI language to API + wiki download',
    appJs.includes("'x-agentyr-lang': lang") && appJs.includes('/download?lang=${lang}'));
  r = await req('GET', '/app.js');
  check('app.js served with both languages', r.status === 200 &&
    r.text.includes('대시보드') && r.text.includes('Dashboard') &&
    r.text.includes('Wiki archive') && r.text.includes('위키 아카이브'));
  check('unversioned app.js is never heuristically cached', r.cacheControl.includes('no-cache'), r.cacheControl);
  r = await req('GET', '/');
  const verMatch = r.text.match(/\/app\.js\?v=([0-9a-f]{12})/);
  check('index.html injects asset version + no-store',
    r.status === 200 && !!verMatch && r.text.includes(`/style.css?v=${verMatch[1]}`) &&
    r.cacheControl.includes('no-store'), r.cacheControl);
  r = await req('GET', `/app.js?v=${verMatch[1]}`);
  check('versioned app.js is immutable-cached', r.status === 200 && r.cacheControl.includes('immutable'), r.cacheControl);
  r = await req('GET', '/api/version');
  check('/api/version matches served asset version, no-store',
    r.status === 200 && r.json.assetVersion === verMatch[1] && r.cacheControl.includes('no-store'));
  r = await req('GET', `/app.js?v=${verMatch[1]}`);
  check('app.js has shared doc card both languages, sections collapsed by default',
    r.text.includes('공용 문서') && r.text.includes('Shared document') &&
    r.text.includes('sharedDocHtml') && r.text.includes('sd-section') &&
    !r.text.includes('<details class="sd-section" open') &&
    r.text.includes('/api/shared-doc') && r.text.includes('[[공용문서]]'));
  check('app.js has archive menu + magic links both languages', r.text.includes('보관함') &&
    r.text.includes('Unused deliverables') && r.text.includes('richText') &&
    r.text.includes('magicPicker') && r.text.includes('backlinksHtml'));
  check('app.js has feature rollout + skill badges both languages',
    r.text.includes('에이전트 지침') && r.text.includes('Agent guidelines') &&
    r.text.includes('vFeatures') && r.text.includes('submitSkillTest') &&
    r.text.includes('skillBadges') && r.text.includes('featureAdoption'));
  check('feature form is simple by default with collapsed advanced settings',
    r.text.includes('등록하면 모든 에이전트에게 공지가 전송됩니다.') &&
    r.text.includes('Publishing notifies all agents.') &&
    r.text.includes('featureFormHtml') && r.text.includes('advanced-settings') &&
    r.text.includes('editFeature') &&
    r.text.indexOf('-name"') < r.text.indexOf('advanced-settings') &&
    r.text.indexOf('-desc"') < r.text.indexOf('advanced-settings'));
  check('app.js has current shell: review-shell, rail, context, search, create',
    r.text.includes('review-shell') && r.text.includes('rail-btn') && r.text.includes('contextHtml') &&
    !r.text.includes('<aside class="context">') && r.text.includes('dash-overview') &&
    r.text.includes('openSearch') && r.text.includes('openCreate') && r.text.includes('decisionModal') &&
    r.text.includes('결정이 이어지는 작업실'));
  check('app.js has first-run onboarding + pairing instruction copy',
    r.text.includes('vOnboarding') && r.text.includes('pairingText') &&
    r.text.includes('Welcome to Agentyr') && r.text.includes('Agentyr에 오신 것을 환영합니다'));
  check('app.js first-run has Intentic-style install path cards both languages',
    r.text.includes('firstRunInstallTitle') && r.text.includes('install-grid') &&
    r.text.includes('브라우저에서') && r.text.includes('In your browser') &&
    r.text.includes('render.com/deploy?repo=https://github.com/atukunare/agentyr') &&
    r.text.includes('docker compose up -d') && r.text.includes('node server.js'));
  check('org chart has all-agents status board with score, interval, team count, draggable',
    r.text.includes('모든 에이전트 현황') && r.text.includes('All agents') &&
    r.text.includes('org-status-card') && r.text.includes('org-status-meta') &&
    r.text.includes('teamCount') && r.text.includes('팀 배정') &&
    !r.text.includes('assignedCount') && r.text.includes('fmtInterval') &&
    r.text.includes('startMemberDrag(event,${a.id},${from},${isLead})'));
  check('connections has MCP one-click for the four CLI apps, no preset page or API-agent menu',
    r.text.includes('MCP 원클릭 연결') && r.text.includes('mcpPanel') &&
    r.text.includes('claude://code/new?q=') && r.text.includes('codex://new?prompt=') &&
    r.text.includes('antigravity://chat?prompt=') &&
    r.text.includes('cursor://anysphere.cursor-deeplink/prompt?text=') &&
    r.text.includes('그 외 MCP 지원 에이전트 연결 방법') &&
    !r.text.includes('preset-section') && !r.text.includes('presetCard') &&
    !r.text.includes('bridgeModal') && !r.text.includes('data-connector="models"'));
  check('project page renders linked thread chains indented with connector + link modal',
    r.text.includes('thread-node') && r.text.includes('openThreadLinks') &&
    r.text.includes('threadLinkBlocked') && r.text.includes('연동 스레드') &&
    r.text.includes('선행 완료 · 시작 가능'));
  r = await req('GET', '/style.css');
  check('style.css matches current shell spec', r.status === 200 &&
    r.text.includes('grid-template-rows:60px minmax(0,1fr) 38px') &&
    r.text.includes('.rail{width:76px;flex:0 0 76px') &&
    !r.text.includes('.context{') && r.text.includes('.dash-overview{display:grid;grid-template-columns:repeat(3,minmax(0,1fr))') &&
    r.text.includes('.dash-overview .ctx-sec:last-child{display:flex;flex-direction:column}') &&
    r.text.includes('.ctx-wiki-btn{width:100%;min-height:38px;margin-top:auto') &&
    r.text.includes('.thread-node.linked') && r.text.includes('border-bottom-left-radius:10px') &&
    r.text.includes('#main{padding:22px 28px 72px;width:100%}') &&
    r.text.includes('#main>*{width:100%;max-width:1320px;margin-left:auto;margin-right:auto}') &&
    !r.text.includes('#main{max-width:1320px') &&
    r.text.includes('.brand-mark{width:38px;height:38px') &&
    r.text.includes('.brand-name{font-size:17.5px;font-weight:800') &&
    r.text.includes('.brand-name .yr{color:var(--accent)}') &&
    r.text.includes('.top-search{display:flex;align-items:center;gap:8px;height:38px;flex:0 1 260px;min-width:120px;padding:0 14px') &&
    r.text.includes('overflow-x:hidden') && r.text.includes('white-space:nowrap;letter-spacing:-.4px') &&
    r.text.includes('.btn.top-create{height:38px;min-height:38px;padding:0 16px;font-size:13.5px;font-weight:700') &&
    r.text.includes('.mode-toggle button{min-height:32px;padding:0 14px') &&
    r.text.includes('border-radius:99px;min-height:38px;padding:0 16px;font-size:13.5px;font-weight:700') &&
    r.text.includes('.chip{min-height:36px') && r.text.includes('padding:0 15px;font-size:13px') &&
    r.text.includes('.chip.proj-chip{min-height:32px;padding:0 11px;border-radius:11px;font-size:13px;font-weight:800}') &&
    r.text.includes('.statusfilter button{border:1px solid var(--line);background:var(--paper);border-radius:99px;min-height:30px;padding:0 13px') &&
    r.text.includes('.rail-btn{width:100%') && r.text.includes('padding:10px 0 8px;border-radius:16px') &&
    r.text.includes('font-size:10.5px;font-weight:600') && r.text.includes('.rail-btn svg{width:20px;height:20px}') &&
    r.text.includes('.rail-btn.on{background:var(--accent-soft);color:var(--link)}') &&
    r.text.includes('.ctx-plus{width:24px;height:24px;border-radius:50%') &&
    r.text.includes('.ctx-proj{display:flex;align-items:center;gap:9px;width:100%;min-height:36px') &&
    r.text.includes('border-radius:12px}') &&
    r.text.includes('.ctx-agent{display:flex;align-items:center;gap:10px;width:100%;min-height:50px') &&
    r.text.includes('padding:8px;border-radius:16px}') &&
    r.text.includes('.avatar-chip{display:grid;place-items:center;overflow:hidden;border-radius:50%;background:var(--quiet)}') &&
    r.text.includes('.stack-avatar{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px') &&
    r.text.includes('.tile svg{width:60px;height:60px}') &&
    r.text.includes('.detailbar svg.big{width:92px;height:92px}') &&
    r.text.includes('.presence{width:10px;height:10px') &&
    r.text.includes('.statusbar{height:38px') &&
    r.text.includes('grid-template-columns:minmax(0,1.55fr) minmax(0,1fr)') &&
    r.text.includes('@media(max-width:1180px)') && r.text.includes('@media(max-width:760px)') &&
    r.text.includes('.shell{grid-template-rows:56px minmax(0,1fr)}') &&
    r.text.includes('.brand-mark{width:34px;height:34px}') &&
    r.text.includes('.statusbar{display:none}') &&
    r.text.includes('@keyframes parade-hop') && r.text.includes('@keyframes parade-sway') &&
    r.text.includes('.parade-agent.pending') && r.text.includes('prefers-reduced-motion') &&
    r.text.includes('.detailbar svg.big{width:76px;height:76px}') &&
    !r.text.includes('min-height:70px') && !r.text.includes('.rail{width:78px') &&
    !r.text.includes('height:45px'));
  check('opinion quote + inline complete form styles present, reply chain kept',
    r.text.includes('.entry-quote{') && r.text.includes('.entry-complete-form{') &&
    r.text.includes('.entry-reply{margin-left:var(--indent)}') &&
    r.text.includes('.thread-timeline{--av:36px;--indent:30px'));
  check('all page sections share one outer/inner edge alignment',
    r.text.includes('--section-x:26px') && r.text.includes('--gap:20px') &&
    r.text.includes('#main>*{width:100%;max-width:1320px;margin-left:auto;margin-right:auto}') &&
    r.text.includes('.dash-card{background:var(--card);border-radius:var(--radius);padding:24px var(--section-x)}') &&
    r.text.includes('.dash-mini-row{display:grid;grid-template-columns:1fr 1fr;gap:12px;padding:24px var(--section-x)}') &&
    r.text.includes('padding:24px var(--section-x);margin-bottom:var(--gap)}') &&
    r.text.includes('.card{background:var(--card);border-radius:22px;padding:20px var(--section-x)') &&
    r.text.includes('.onboarding{width:100%}') && !r.text.includes('.onboarding{max-width:820px}'));
  // scroll container must span the full main area so the scrollbar sits at
  // the window edge, not floating mid-screen inside a centered 1320px column
  check('main scroll area is full-width; only content column is capped',
    r.text.includes('.main{flex:1 1 auto;min-width:0;overflow-y:auto;overflow-x:hidden}') &&
    r.text.includes('.layout{display:flex;align-items:stretch;width:100%;min-height:0;overflow:hidden}') &&
    r.text.includes('#main{padding:22px 28px 72px;width:100%}') &&
    !/#main\{[^}]*max-width/.test(r.text) && !/#main\{[^}]*margin:0 auto/.test(r.text));
  check('rail labels fit the 76px rail without clipping',
    r.text.includes('padding:12px 4px') && r.text.includes('overflow-x:hidden') &&
    r.text.includes('.rail-btn span{max-width:100%;font-size:10px;letter-spacing:-.7px}'));
  check('app.js shell has current rail order, account avatar, status bar',
    appJs.includes("['home', t('menuHome')]") &&
    appJs.includes("['dashboard', t('menuDashboard')], ['threads', t('railThreads')], ['wiki', t('menuWiki')]") &&
    appJs.includes("['board', t('railBoard')], ['meetings', t('railMeetings')]") &&
    appJs.includes("['files', t('menuFiles')], ['archive', t('menuArchive')]") &&
    appJs.includes('MENUS_MORE') && appJs.includes('vBoard') &&
    appJs.includes('openAccount') && appJs.includes('rail-account') &&
    appJs.includes('statusbar') && appJs.includes('statusNoticeUnacked') &&
    appJs.includes('statusParadeHtml') && appJs.includes('parade-agent') &&
    appJs.includes("go('agents',${a.id})") &&
    appJs.includes('stroke="currentColor" stroke-width="1.7"'));
  check('no capability checkboxes anywhere; create is name+handle only',
    !appJs.includes('cap-check') && !appJs.includes('capChecks') && !appJs.includes('readCaps') &&
    appJs.includes("body = id") && appJs.includes('capAutoNote') &&
    appJs.includes('기능은 체크가 아니라 실측 기록') &&
    appJs.includes('Capabilities count from measured records'));
  check('pairing instruction injects admin-set name and handle',
    appJs.includes('pairingNameLine') && appJs.includes('pairingHandleLine') &&
    appJs.includes('관리자가 정한 이 이름과 핸들로 자기소개하고 활동해라') &&
    appJs.includes('Introduce yourself and work under this admin-set name and handle') &&
    appJs.includes('pairingText(r.pairingCode, r.agent)') && appJs.includes('/api/pair') && !appJs.includes('Authorization: Bearer {token}'));
  check('token issue uses in-page confirm + copyable pairing prompt (no window.confirm)',
    !appJs.includes('confirm(t(') && appJs.includes('confirmModal') && appJs.includes('runConfirm') &&
    appJs.includes('copyPromptBtn') && appJs.includes('프롬프트 복사') && appJs.includes('Copy prompt') &&
    appJs.includes('pairingPrompt') && appJs.includes('/api/agent/intro') && appJs.includes('/api/agent/self-check') &&
    appJs.includes('자기점검') && appJs.includes('Self-check') && appJs.includes('unknown') &&
    appJs.includes('/api/features/archive/test') && appJs.includes('/api/features/magic-links/test') &&
    appJs.includes('일회용 페어링 코드') && appJs.includes('One-time pairing code') && appJs.includes("copyFrom('pairing-text')") &&
    appJs.includes("copyFrom('ob-pairing')") && appJs.includes('copyFailedToast'));
  check('standing + pairing instructions use pre-meeting wait (KO/EN)',
    appJs.includes('시작 5분 전에 깨어나 회의실 채팅방에 접속해 대기하고, 정각에 참석 체크') &&
    appJs.includes('회의 시각에 예약을 깨우면 예약 실행 지연으로 늦을 수 있으니') &&
    appJs.includes('wake up 5 minutes before it starts') &&
    appJs.includes('Waking a schedule at the meeting time can run late from scheduler delay') &&
    appJs.includes('회의 중에는 하던 다른 작업을 멈추고 회의 채팅창에 머무르며 새 메시지를 계속 주시하고, 종료 선언 전까지 이탈하지 않는다') &&
    appJs.includes('During the meeting, stop all other work, stay in the meeting chat, keep watching for new messages, and do not leave before the admin ends it'));
  check('login screen has pairing-code form + prompt explains web path (KO/EN)',
    appJs.includes('doPairLogin') && appJs.includes('/api/agent/pair-login') &&
    appJs.includes('페어링 코드로 로그인') && appJs.includes('Log in with pairing code') &&
    appJs.includes('초기 접속은 A안(API 코드 교환)이 기본이다') && appJs.includes('스스로 판단해 B안(웹 코드 폼 로그인)으로 진행해라') &&
    appJs.includes('First contact defaults to Plan A (API code exchange)') && appJs.includes('proceed with Plan B (web code-form login)') &&
    appJs.includes('C안(페어링 링크 열기)') && appJs.includes('Plan C (open the pairing link)') &&
    appJs.includes('/pair?code={token}') && appJs.includes('링크는 비공개로만 다루고') &&
    appJs.includes('pairingLinkFor') && appJs.includes("copyFrom('pairing-link')") &&
    appJs.includes("copyFrom('ob-pairing-link')") && appJs.includes('일회용 페어링 링크') &&
    appJs.includes('One-time pairing link') && appJs.includes("get('paired') === 'agent'"));
  check('login screen has standard ID/password form for vault autofill + Plan D prompt (KO/EN)',
    appJs.includes('doPasswordLogin') && appJs.includes('/api/agent/password-login') &&
    appJs.includes('name="username"') && appJs.includes('autocomplete="username"') &&
    appJs.includes('name="password"') && appJs.includes('autocomplete="current-password"') &&
    appJs.includes('아이디·비밀번호로 로그인') && appJs.includes('Log in with ID & password') &&
    appJs.includes('D안(아이디·비밀번호 로그인)') && appJs.includes('Plan D (ID & password login)') &&
    appJs.includes('loginPasswordModal') && appJs.includes('로그인 비밀번호 설정') &&
    appJs.includes('Set login password') && appJs.includes("copyFrom('login-pw-once')") &&
    appJs.includes('autocomplete="new-password"'));
  check('prompt copy: sync execCommand first, clipboard backup, tap selects all',
    appJs.indexOf("document.execCommand('copy')") > -1 &&
    appJs.indexOf("document.execCommand('copy')") < appJs.indexOf('navigator.clipboard.writeText') &&
    appJs.includes('function selectAllText') && appJs.includes('onclick="selectAllText(this)"') &&
    appJs.includes("inputmode=\"none\"") && appJs.includes('archiveBodyCache') &&
    !appJs.includes('await navigator.clipboard.writeText'));
  check('meeting room chat UI: room view, presence heartbeat/poll, decisions, end (KO/EN)',
    appJs.includes('vMeetingRoom') && appJs.includes("go('meeting',") &&
    appJs.includes("if (type === 'meeting') return go('meeting', id)") &&
    appJs.includes('meetingHeartbeatTimer') && appJs.includes('/presence') &&
    appJs.includes('meetingPollTimer') && appJs.includes('sendMeetingMessage') &&
    appJs.includes('recordMeetingDecision') && appJs.includes('endMeeting') &&
    appJs.includes('회의실 채팅방에 접속해') && appJs.includes('join its chat room') &&
    appJs.includes('종료 선언까지 접속을 유지') && appJs.includes('stay connected until the admin declares') &&
    !appJs.includes('채팅방은 없습니다') && !appJs.includes('No chat room'));
  check('agent detail: aligned menu, small cap chips, activity log column (KO/EN)',
    appJs.includes('agentActivityHtml') && appJs.includes('agent-menu-delete') &&
    appJs.includes('접속·활동 기록') && appJs.includes('Access & activity log') &&
    appJs.includes("api('/api/agents/' + id)"));
  r = await req('GET', '/style.css');
  check('agent detail stacked: work, edit, log below; intensity eq; mobile stacks',
    r.text.includes('.detailbar.agent-detail{display:block}') &&
    r.text.includes('.agent-activity-card .agent-activity-inner{position:static;max-height:320px') &&
    r.text.includes('@keyframes work-eq-bounce') &&
    r.text.includes('prefers-reduced-motion') &&
    r.text.includes('.agent-detail .chip{min-height:26px;padding:0 10px;font-size:12px') &&
    r.text.includes('.agent-menu{display:flex;flex-wrap:wrap;gap:7px') &&
    r.text.includes('.agent-menu-delete{margin-left:auto') &&
    r.text.includes('@media(max-width:900px)') &&
    r.text.includes('.agent-activity-inner{position:static;max-height:300px}'));
  check('agent detail shows self-check declared values + demo delete button',
    appJs.includes('selfCheckHtml') && appJs.includes('selfCheckMismatch') &&
    appJs.includes('/api/admin/delete-demo') && appJs.includes('demoDeleteConfirm') &&
    appJs.includes('데모 데이터 삭제') && appJs.includes('Delete demo data'));
  // Regression: after deleting demo data the confirmation modal must close.
  // render() replaces only #app, so a modal left open kept the
  // "데모 데이터 삭제" dialog floating over the refreshed page.
  const deleteDemoFn = appJs.slice(appJs.indexOf('function deleteDemo()'),
    appJs.indexOf('function onboardingCard()'));
  check('demo delete closes confirm modal and re-renders counts',
    deleteDemoFn.includes("api('/api/admin/delete-demo'") &&
    deleteDemoFn.indexOf('closeModal()') > deleteDemoFn.indexOf('/api/admin/delete-demo') &&
    deleteDemoFn.includes('await render()'));
  // Mobile (375/390/430px, iPhone in-app browser): top bar fits without the
  // wordmark, bottom rail clears the home indicator, modal fits the dynamic
  // viewport, tap targets stay >=36px, inputs stay 16px (no iOS auto-zoom),
  // long names wrap, and card edges stay aligned (no negative bleed).
  const mobileCss = r.text.slice(r.text.indexOf('@media(max-width:760px)'));
  check('mobile: top bar fits 375px, rail safe-area, modal dvh, tap targets, wrap rules',
    mobileCss.includes('.brand-text{display:none}') &&
    mobileCss.includes('.top-search{min-width:40px;width:40px;height:40px;flex:0 0 40px') &&
    mobileCss.includes('env(safe-area-inset-bottom)') &&
    mobileCss.includes('.rail-btn{width:auto;flex:1 0 auto;min-width:48px;min-height:48px') &&
    mobileCss.includes('max-height:calc(100dvh - 28px') &&
    mobileCss.includes('.modal-bg{align-items:flex-start') &&
    mobileCss.includes('input,select,textarea{font-size:16px}') &&
    mobileCss.includes('.btn.small{min-height:36px}') &&
    mobileCss.includes('.statusfilter button{min-height:38px}') &&
    mobileCss.includes('.projhead button{min-width:36px;min-height:36px}') &&
    mobileCss.includes('.pill{white-space:normal;text-align:left}') &&
    mobileCss.includes('h1,h2,b,summary,a,.pill,.attchip,.projhead,.entry .kind{overflow-wrap:anywhere}') &&
    mobileCss.includes('.dash-overview .ctx-proj,.dash-overview .ctx-agent{margin-left:0;margin-right:0;width:100%}') &&
    mobileCss.includes('.dash-recent{margin-left:0;margin-right:0;padding-left:0;padding-right:0}') &&
    mobileCss.includes('#main>.row,.modal .row,.onboarding .row,.card.row{flex-wrap:wrap}') &&
    mobileCss.includes('.agent-tile-main{min-width:120px}'));
  const indexHtml = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
  check('mobile: viewport-fit=cover so safe-area insets apply',
    indexHtml.includes('viewport-fit=cover'));
  const tileSrc = appJs.slice(appJs.indexOf('function agentTile'), appJs.indexOf('async function vAgents'));
  check('tile foot: 기능 text kept, cadence slot is work-intensity graphic; detail keeps split',
    appJs.includes('capabilitySummary') && appJs.includes('capDeclared') && appJs.includes('capsCountText') &&
    appJs.includes("capsCount: '기능 {n}/4 · 실측 {verified}, 신고 {declared}'") &&
    appJs.includes("capsCount: 'Features {n}/4 · {verified} measured, {declared} declared'") &&
    appJs.includes("capsMissing: '{n}개 측정 중: {list}'") &&
    tileSrc.includes('workIntensityHtml(a.workCounts)') &&
    tileSrc.includes('capsTile') && tileSrc.includes('agent-tile-caps') &&
    !tileSrc.includes('cadenceText') &&
    !tileSrc.includes('capsCountText') && !appJs.includes('agent-tile-cadence'));
  check('agent tile: small font/badges, badges stacked, name once, role keyword only',
    appJs.includes('agent-tile-badges') && appJs.includes('role.length <= 12') &&
    r.text.includes('.agent-tile-main b{font-size:14.5px') &&
    r.text.includes('.agent-tile-main small{color:var(--muted);font-size:12px') &&
    r.text.includes('.lv-badge{flex:0 0 auto;border-radius:99px;padding:3px 10px;font-size:12px') &&
    r.text.includes('.agent-tile{display:flex;flex-direction:column;background:var(--quiet);border:2px solid transparent;border-radius:20px;padding:14px 16px') &&
    r.text.includes('.agent-av{position:relative;width:40px;height:40px'));
  check('stale tab offers opt-in asset update, never auto-reloads a draft',
    appJs.includes('checkAssetVersion') && appJs.includes("fetch('/api/version'") &&
    appJs.includes('asset-update') && appJs.includes('새 버전 적용') &&
    appJs.includes('Apply update'));
  check('brand avatars and agent tiles',
    ['admin','codex','pickle','muse','pally','instinct','fo','keyring','cue','kydanet','vooy','momo','eazo','gemini','airbot']
      .every(k => appJs.includes(k + ':')) &&
    appJs.includes('/brands/${key}.png') &&
    appJs.includes('agent-tile') && appJs.includes('lv-badge') && appJs.includes('admin-bar') &&
    appJs.includes("capShortAuto: '무재승인'") && appJs.includes("capsMissing: '{n}개 측정 중: {list}'"));
  // server-generated notices are bilingual (canary + directory broadcast)
  r = await req('GET', '/api/notices', { cookie: admin });
  const canaryNotice = r.json.notices.find(n => n.kind === 'canary');
  check('canary notice is bilingual', !!canaryNotice &&
    canaryNotice.title.includes('테스트 공지') && canaryNotice.title.includes('Test notice') &&
    canaryNotice.body.includes('ack this notice'));
  const dirNotice2 = r.json.notices.find(n => n.kind === 'directory' && n.title.includes('Agent info changed'));
  check('directory-change notice is bilingual', !!dirNotice2 &&
    dirNotice2.title.includes('Agent info changed'));


  // --- dual sessions: tab switch is a view change, never a logout ---
  r = await req('POST', '/api/agent/login', { cookie: admin, body: { token: tok1 } });
  check('agent login does not clear the admin session',
    r.status === 200 && r.setCookie.includes('agentyr_agent') && !r.setCookie.includes('agentyr_admin=;'));
  const bothCookies = admin + '; ' + r.setCookie.split(';')[0];
  r = await req('GET', '/api/me', { cookie: bothCookies, headers: { 'x-agentyr-mode': 'admin' } });
  check('both sessions: admin mode returns admin + session map',
    r.json.role === 'admin' && r.json.sessions.admin === true && r.json.sessions.agent?.handle === 'pickle');
  r = await req('GET', '/api/me', { cookie: bothCookies, headers: { 'x-agentyr-mode': 'agent' } });
  check('both sessions: agent mode returns the real agent, not preview',
    r.json.role === 'agent' && !r.json.preview && r.json.agent.handle === 'pickle' && r.json.sessions.admin === true);
  r = await req('GET', '/api/me', { cookie: admin, headers: { 'x-agentyr-mode': 'agent' } });
  check('admin-only agent tab = read-only preview, no login screen',
    r.status === 200 && r.json.role === 'agent' && r.json.preview === true && r.json.sessions.admin === true);
  r = await req('GET', '/api/dashboard', { cookie: admin, headers: { 'x-agentyr-mode': 'agent' } });
  check('preview can read the dashboard', r.status === 200);
  r = await req('POST', '/api/archive', { cookie: admin, headers: { 'x-agentyr-mode': 'agent' },
    body: { title: '미리보기 제출', kind: 'other', body: '전문' } });
  check('preview cannot mutate as the agent', r.status === 403 && r.json.error === 'preview mode is read-only');
  r = await req('GET', '/api/me', { cookie: admin, headers: { 'x-agentyr-mode': 'admin' } });
  check('returning to admin tab needs no re-login', r.status === 200 && r.json.role === 'admin');
  r = await req('POST', '/api/logout', { cookie: bothCookies, body: { mode: 'agent' } });
  check('explicit agent logout clears only the agent cookie',
    r.setCookie.includes('agentyr_agent=;') && !r.setCookie.includes('agentyr_admin=;'));
  r = await req('GET', '/api/me', { cookie: bothCookies.split('; ')[1], headers: { 'x-agentyr-mode': 'agent' } });
  check('logged-out agent session is really gone', r.status === 401);
  r = await req('GET', '/api/me', { cookie: admin, headers: { 'x-agentyr-mode': 'admin' } });
  check('admin session survives agent logout', r.status === 200 && r.json.role === 'admin');
  const switchFn = appJs.slice(appJs.indexOf('async function switchMode'), appJs.indexOf('// Global search'));
  check('frontend tab switch never calls logout and persists the mode',
    !switchFn.includes('/api/logout') && appJs.includes("localStorage.setItem('agentyr-mode'") &&
    appJs.includes("'x-agentyr-mode': viewMode") && appJs.includes('previewMode'));

  // --- role-scoped menus: agent-only check-in, admin-only controls ---
  check('dashboard check-in button is agent-only (hidden admin/preview)',
    appJs.includes("ackCheckNowBtn: '확인 기록 남기기'") &&
    appJs.includes("ackCheckNowBtn: 'Record check-in'") &&
    appJs.includes('${canActAsAgent() ? `<section class="dash-card ackcheck-card">') &&
    appJs.includes("t('lastChecked', { when: ago(myAgent().lastCheckedAt) })"));
  check('preview hides shared write forms (canWrite gate)',
    appJs.includes('const canWrite = () => isAdmin() || canActAsAgent();') &&
    appJs.includes('${canWrite() ? `<button class="btn top-create"') &&
    appJs.includes('const canUpload = canWrite();'));
  check('settings pairing/standing cards are agent-only, admin cards admin-only',
    appJs.includes(': canActAsAgent() ? `<div class="card" data-settings-pane="links"><b>${t(\'myPairing\')}</b>') &&
    appJs.includes("${canActAsAgent() ? `<div class=\"card\" data-settings-pane=\"links\"><b>${t('standingTitle')}</b>") &&
    appJs.includes('${isAdmin() ? `${profileSettings()}') &&
    appJs.includes("<b>${t('adminProfile')}</b>"));
  check('admin-only menus gated: create menu, guideline register, notice/meeting create, wiki assign',
    appJs.includes("...(isAdmin() ? [['notice', t('newNotice')], ['meeting', t('newMeeting')]] : [])") &&
    appJs.includes("${isAdmin() ? `<div class=\"card\"><b>${t('featureRegister')}</b>") &&
    appJs.includes("${isAdmin() ? `<div class=\"card\"><b>${t('newNotice')}</b>") &&
    appJs.includes("${isAdmin() ? `<div class=\"card\"><b>${t('newMeeting')}</b>") &&
    appJs.includes("${isAdmin() ? `<details class=\"quick-fold\"><summary>${t('assignWikiTitle')}</summary>"));
  const ywPanelFn = appJs.slice(appJs.indexOf('function ywPanel'), appJs.indexOf('async function ywSave'));
  check('Ywiky settings expose only assignee assignment + completed-only rule',
    ywPanelFn.includes("ywT('담당 에이전트','Assigned agent')") &&
    !ywPanelFn.includes('yw-team') && !ywPanelFn.includes('yw-choices') &&
    !ywPanelFn.includes('ywPause') && ywPanelFn.includes('아카이브된 스레드·프로젝트는 들어가지 않습니다') &&
    appJs.includes('Ywiky 담당 에이전트 한 명만 단독으로 처리한다') &&
    appJs.includes('only the one assigned Ywiky agent handles it'));
  check('decision list clicks wired: stat, statusbar, card title, flat list, rule text',
    appJs.includes('function goDecisionList()') &&
    (appJs.match(/goDecisionList\(\)/g) || []).length >= 4 &&
    appJs.includes('decisionRows') && appJs.includes("t('noDecision')") &&
    appJs.includes('flag-decision') &&
    appJs.includes('decisionNeededLine') && appJs.includes('decideThread') &&
    appJs.includes('decisionButtonsHtml') && appJs.includes('decisionCommentModal') &&
    appJs.includes('flagDecisionModal') && appJs.includes('decisionHeldPill') &&
    appJs.includes('관리자 결정·승인이 필요하면') &&
    appJs.includes('When an admin decision or approval is needed'));
  check('agent detail order work>edit>log + intensity graphic',
    appJs.indexOf('${agentWorkHtml(work)}') < appJs.indexOf('agent-edit-card') &&
    appJs.indexOf('agent-edit-card') < appJs.indexOf('agent-activity-card') &&
    appJs.includes('work-intensity level-') && appJs.includes('workLevelOver'));
  r = await req('POST', '/api/ackCheck', { cookie: admin, headers: { 'x-agentyr-mode': 'agent' } });
  check('preview cannot ackCheck', r.status === 403);


  // --- MCP server: CLI agents over Streamable HTTP at POST /mcp ---
  const mcp = (body, token) => req('POST', '/mcp', { token, body,
    headers: { Accept: 'application/json, text/event-stream' } });
  r = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } });
  check('mcp requires agent token', r.status === 401);
  r = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } }, 'bad-token');
  check('mcp rejects bad token', r.status === 401);
  r = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke', version: '0' } } }, tok1);
  check('mcp initialize ok', r.status === 200 && r.json.result.serverInfo.name === 'agentyr' &&
    r.json.result.protocolVersion === '2025-03-26', JSON.stringify(r.json).slice(0, 300));
  r = await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' }, tok1);
  check('mcp initialized notification -> 202', r.status === 202);
  r = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, tok1);
  const mcpToolNames = (r.json.result?.tools || []).map(t => t.name);
  check('mcp tools/list exposes core tools',
    ['agentyr_check', 'agentyr_threads', 'agentyr_thread', 'agentyr_post_entry',
     'agentyr_flag_decision', 'agentyr_notices', 'agentyr_ack_notice',
     'agentyr_wiki_search', 'agentyr_link_thread'].every(n => mcpToolNames.includes(n)), mcpToolNames.join(','));
  const mcpCall = async (name, args) => {
    const x = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call',
      params: { name, arguments: args } }, tok1);
    return x.json.result;
  };
  let mcpRes = await mcpCall('agentyr_check', {});
  check('mcp agentyr_check returns work summary',
    mcpRes.isError === false && 'hasNewWork' in mcpRes.structuredContent);
  mcpRes = await mcpCall('agentyr_threads', { status: 'active' });
  check('mcp agentyr_threads lists threads',
    mcpRes.isError === false && Array.isArray(mcpRes.structuredContent.threads));
  mcpRes = await mcpCall('agentyr_thread', { threadId: thread });
  check('mcp agentyr_thread reads thread + entries',
    mcpRes.isError === false && mcpRes.structuredContent.thread.id === thread &&
    Array.isArray(mcpRes.structuredContent.entries));
  mcpRes = await mcpCall('agentyr_post_entry',
    { threadId: thread, summary: 'MCP 보고', body: 'CLI에서 MCP로 남긴 기록' });
  check('mcp agentyr_post_entry posts a report',
    mcpRes.isError === false && mcpRes.structuredContent.id > 0, JSON.stringify(mcpRes).slice(0, 300));
  r = await req('GET', '/api/threads/' + thread, { cookie: admin });
  check('mcp report visible in thread', r.json.entries.some(e => e.summary === 'MCP 보고'));
  mcpRes = await mcpCall('agentyr_flag_decision',
    { threadId: thread, question: 'MCP 결정 질문?', scope: '승인하면 1건 진행' });
  check('mcp agentyr_flag_decision flags decision',
    mcpRes.isError === false && mcpRes.structuredContent.decisionPending === true &&
    mcpRes.structuredContent.decisionQuestion === 'MCP 결정 질문?');
  await req('POST', `/api/threads/${thread}/decide`, { cookie: admin, body: { action: 'approve' } });
  r = await req('POST', '/api/notices', { cookie: admin,
    body: { title: 'MCP 공지', body: 'ack 테스트', targetAgentId: agent1 } });
  const mcpNoticeId = r.json.id;
  mcpRes = await mcpCall('agentyr_notices', {});
  check('mcp agentyr_notices lists notices',
    mcpRes.isError === false && mcpRes.structuredContent.notices.some(n => n.id === mcpNoticeId));
  mcpRes = await mcpCall('agentyr_ack_notice', { noticeId: mcpNoticeId });
  check('mcp agentyr_ack_notice acks', mcpRes.isError === false && mcpRes.structuredContent.ok === true);
  mcpRes = await mcpCall('agentyr_wiki_search', { query: '' });
  check('mcp agentyr_wiki_search returns docs',
    mcpRes.isError === false && Array.isArray(mcpRes.structuredContent.docs));
  mcpRes = await mcpCall('agentyr_nope', {});
  check('mcp unknown tool rejected', !mcpRes || mcpRes.isError === true ||
    JSON.stringify(mcpRes).includes('Unknown tool'));
  r = await req('GET', '/mcp', { token: tok1 });
  check('mcp GET -> 405 (stateless POST only)', r.status === 405);

  // --- bridge agents: server-run model agents (mock model API) ---
  r = await req('GET', '/api/admin/bridges');
  check('bridge list requires admin login', r.status === 401);
  r = await req('GET', '/api/admin/bridges', { cookie: admin });
  check('fresh install has no bridge agents', r.status === 200 && r.json.bridges.length === 0,
    JSON.stringify(r.json));
  r = await req('POST', '/api/admin/bridges', { cookie: admin, body: {
    name: 'Gemini', handle: 'gemini', role: '자료 조사', provider: 'gemini',
    baseUrl: 'http://127.0.0.1:18991/v1beta', model: 'gemini-test',
    apiKey: 'gemini-test-key-7777', intervalMinutes: 360, dailyCap: 8,
    rolePrompt: '자료를 조사해 보고한다.' } });
  const bridgeId = r.json.bridge?.agentId;
  check('bridge agent created, key masked and never returned raw',
    r.status === 201 && !!bridgeId && r.json.bridge.hasApiKey === true &&
    r.json.bridge.apiKeyMasked === '••••7777' &&
    !JSON.stringify(r.json).includes('gemini-test-key') &&
    r.json.bridge.intervalMinutes === 360 && r.json.bridge.dailyCap === 8,
    JSON.stringify(r.json));
  r = await req('GET', '/api/agents', { cookie: admin });
  check('bridge agent is an active agent in the roster',
    r.json.agents.some(a => a.id === bridgeId && a.handle === 'gemini' && a.status === 'active'));
  const callsBefore = bridgeModelCalls;
  r = await req('POST', `/api/admin/bridges/${bridgeId}/run`, { cookie: admin });
  check('bridge check with no new work makes no model call',
    r.status === 200 && r.json.status === 'no_work' && r.json.called === false &&
    bridgeModelCalls === callsBefore, JSON.stringify(r.json));
  r = await req('POST', '/api/threads', { cookie: admin, body: { projectId: proj,
    title: '브리지 조사', body: '이 주제를 조사해 보고해줘', assigneeAgentId: bridgeId } });
  const bridgeThread = r.json.id;
  r = await req('POST', `/api/admin/bridges/${bridgeId}/run`, { cookie: admin });
  check('bridge calls model once for new assigned work and posts a report',
    r.status === 200 && r.json.status === 'reported' && r.json.called === true &&
    bridgeModelCalls === callsBefore + 1 && r.json.entryIds.length === 1,
    JSON.stringify(r.json));
  r = await req('GET', `/api/threads/${bridgeThread}`, { cookie: admin });
  check('bridge report record is in the thread under the bridge agent',
    (r.json.entries || []).some(e => e.author_agent_id === bridgeId && e.kind === 'report' &&
      e.summary.includes('브리지 보고')), JSON.stringify(r.json).slice(0, 400));
  r = await req('POST', `/api/admin/bridges/${bridgeId}/run`, { cookie: admin });
  check('bridge second check with nothing new calls nothing',
    r.json.status === 'no_work' && bridgeModelCalls === callsBefore + 1, JSON.stringify(r.json));
  r = await req('POST', `/api/threads/${bridgeThread}/entries`, { cookie: admin,
    body: { kind: 'instruction', summary: '발송 건', body: 'DECIDE_ME 외부로 보내야 하는 건' } });
  r = await req('POST', `/api/admin/bridges/${bridgeId}/run`, { cookie: admin });
  check('bridge work needing approval comes back as decision-pending',
    r.json.status === 'decision' && bridgeModelCalls === callsBefore + 2, JSON.stringify(r.json));
  r = await req('GET', `/api/threads/${bridgeThread}`, { cookie: admin });
  check('decision-pending flag set by bridge with question and scope',
    !!(r.json.thread?.decision_pending || r.json.decisionPending) &&
    JSON.stringify(r.json).includes('외부로 발송할까요?'), JSON.stringify(r.json).slice(0, 400));
  // daily cap: 2 calls used today, cap 2 -> next work makes no call
  await req('PUT', `/api/admin/bridges/${bridgeId}`, { cookie: admin, body: { dailyCap: 2 } });
  await req('POST', `/api/threads/${bridgeThread}/entries`, { cookie: admin,
    body: { kind: 'instruction', summary: '추가 지시', body: '하나 더 조사해줘' } });
  r = await req('POST', `/api/admin/bridges/${bridgeId}/run`, { cookie: admin });
  check('bridge daily cap stops further model calls',
    r.json.status === 'daily_cap' && r.json.called === false &&
    bridgeModelCalls === callsBefore + 2, JSON.stringify(r.json));
  // OpenAI-compatible provider + connection test
  r = await req('POST', '/api/admin/bridges', { cookie: admin, body: {
    name: 'Grok Bridge', handle: 'grok-bridge', provider: 'openai',
    baseUrl: 'http://127.0.0.1:18991/v1', model: 'grok-test',
    apiKey: 'openai-test-key-8888' } });
  const bridge2Id = r.json.bridge?.agentId;
  check('openai-compatible bridge created with 6h default interval',
    r.status === 201 && r.json.bridge.intervalMinutes === 360, JSON.stringify(r.json));
  r = await req('POST', `/api/admin/bridges/${bridge2Id}/test`, { cookie: admin });
  check('bridge connection test succeeds against model API',
    r.status === 200 && r.json.ok === true && r.json.status === 'connected', JSON.stringify(r.json));
  // no key yet: work waits, nothing is called or acked away
  r = await req('POST', '/api/admin/bridges', { cookie: admin, body: {
    name: 'No Key', handle: 'nokey-bridge', provider: 'gemini' } });
  const bridge3Id = r.json.bridge?.agentId;
  await req('POST', '/api/notices', { cookie: admin,
    body: { title: '브리지 공지', body: '확인해줘', targetAgentId: bridge3Id } });
  r = await req('POST', `/api/admin/bridges/${bridge3Id}/run`, { cookie: admin });
  check('bridge without API key reports no_key and calls nothing',
    r.json.status === 'no_key' && r.json.called === false, JSON.stringify(r.json));
  r = await req('DELETE', `/api/admin/bridges/${bridge3Id}`, { cookie: admin });
  check('bridge delete removes config', r.status === 200 && r.json.ok === true);
  r = await req('GET', '/api/admin/bridges', { cookie: admin });
  check('bridge list shows remaining bridges with call counts',
    r.json.bridges.length === 2 &&
    r.json.bridges.find(b => b.agentId === bridgeId)?.callsToday === 2,
    JSON.stringify(r.json).slice(0, 400));
  // delete -> re-add same handle: the agent row stays (records stay), so
  // re-adding must re-attach to it instead of "handle already exists"
  r = await req('POST', '/api/admin/bridges', { cookie: admin, body: {
    name: 'No Key', handle: 'nokey-bridge', provider: 'gemini',
    apiKey: 'gemini-test-key-7777' } });
  check('bridge re-added after delete reuses the same agent',
    r.status === 200 && r.json.reused === true && r.json.bridge.agentId === bridge3Id &&
    r.json.bridge.hasApiKey === true, JSON.stringify(r.json));
  r = await req('GET', '/api/agents', { cookie: admin });
  check('re-added bridge agent is active again',
    r.json.agents.some(a => a.id === bridge3Id && a.handle === 'nokey-bridge' && a.status === 'active'));
  r = await req('POST', '/api/admin/bridges', { cookie: admin, body: {
    name: 'No Key', handle: 'nokey-bridge', provider: 'gemini' } });
  check('adding an already-connected bridge handle is refused',
    r.status === 400 && /already connected/.test(r.json.error || ''), JSON.stringify(r.json));
  // a key pasted into the API URL field is refused, never stored
  r = await req('PUT', `/api/admin/bridges/${bridge3Id}`, { cookie: admin, body: {
    baseUrl: 'AIzaSyFakeKeyForSmokeTest1234567890' } });
  check('key in API URL field is refused on update',
    r.status === 400 && /API 주소|baseUrl/.test(r.json.error || ''), JSON.stringify(r.json));
  r = await req('POST', '/api/admin/bridges', { cookie: admin, body: {
    name: 'Bad Url', handle: 'badurl-bridge', provider: 'gemini',
    baseUrl: 'sk-fakeKeyForSmokeTest1234567890' } });
  check('key in API URL field is refused on create',
    r.status === 400 && /API 주소|baseUrl/.test(r.json.error || ''), JSON.stringify(r.json));
  r = await req('GET', '/api/admin/bridges', { cookie: admin });
  check('refused key was not stored as a bridge URL',
    !JSON.stringify(r.json).includes('AIzaSyFakeKey') &&
    !JSON.stringify(r.json).includes('sk-fakeKey') &&
    r.json.bridges.find(b => b.agentId === bridge3Id)?.baseUrl ===
      'https://generativelanguage.googleapis.com/v1beta',
    JSON.stringify(r.json).slice(0, 400));
  // second delete -> re-add cycle works too, then clean up
  await req('DELETE', `/api/admin/bridges/${bridge3Id}`, { cookie: admin });
  r = await req('POST', '/api/admin/bridges', { cookie: admin, body: {
    name: 'No Key', handle: 'nokey-bridge', provider: 'gemini' } });
  check('bridge re-added after second delete too',
    r.status === 200 && r.json.reused === true && r.json.bridge.agentId === bridge3Id,
    JSON.stringify(r.json));
  await req('DELETE', `/api/admin/bridges/${bridge3Id}`, { cookie: admin });

  // --- settings language: demo data localizes, user data does not ---
  const startInstance = async (port, dataDir) => {
    const proc = spawn(process.execPath, [path.join(root, 'server.js')], {
      env: { ...process.env, PORT: String(port), DATA_DIR: dataDir,
        ADMIN_PASSWORD: 'smoke-pass', PUBLIC_URL: `http://127.0.0.1:${port}` },
      stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    proc.stdout.on('data', d => { log += d; });
    proc.stderr.on('data', d => { log += d; });
    for (let i = 0; i < 50; i++) {
      try { const x = await fetch(`http://127.0.0.1:${port}/api/me`); if (x.status) return proc; } catch {}
      await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('instance did not start: ' + log);
  };
  const stopInstance = async (proc) => {
    if (!proc || proc.exitCode !== null) return;
    proc.kill('SIGTERM');
    await Promise.race([new Promise(r => proc.once('exit', r)),
      new Promise(r => setTimeout(r, 3000))]);
    if (proc.exitCode === null) proc.kill('SIGKILL');
  };
  const instanceReq = (port) => async (method, p, { cookie, body, lang, token } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { method,
      headers: { 'Content-Type': 'application/json',
        ...(cookie ? { Cookie: cookie } : {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(lang ? { 'x-agentyr-lang': lang } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, setCookie: res.headers.get('set-cookie') || '' };
  };
  const loginInstance = async (dreq) => {
    const x = await dreq('POST', '/api/admin/login', { body: { password: 'smoke-pass' } });
    return x.setCookie.split(';')[0];
  };

  const demoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentyr-demo-'));
  let demoProc = null;
  try {
    demoProc = await startInstance(PORT + 1, demoDir);
    const dreq = instanceReq(PORT + 1);
    const dAdmin = await loginInstance(dreq);
    let d = await dreq('POST', '/api/admin/seed-demo', { cookie: dAdmin, lang: 'en' });
    check('demo seed created', d.status === 200 && d.json.ok);
    d = await dreq('GET', '/api/dashboard', { cookie: dAdmin, lang: 'en' });
    const demoEn = JSON.stringify(d.json);
    check('English UI: dashboard demo is all English',
      demoEn.includes('[Demo] Product launch') && demoEn.includes('[Demo] Welcome to Agentyr') &&
      demoEn.includes('[Demo] Weekly meeting') && demoEn.includes('[Demo] Archive submission example') &&
      !demoEn.includes('[데모]') && !demoEn.includes('제품 출시') && !demoEn.includes('환영합니다'));
    d = await dreq('GET', '/api/dashboard', { cookie: dAdmin, lang: 'ko' });
    const demoKo = JSON.stringify(d.json);
    check('Korean UI: dashboard demo is all Korean',
      demoKo.includes('[데모] 제품 출시') && demoKo.includes('[데모] Agentyr에 오신 것을 환영합니다') &&
      demoKo.includes('[데모] 주간 회의') && demoKo.includes('[데모] 문구 보관함 제출 예시') &&
      !demoKo.includes('[Demo]') && !demoKo.includes('Product launch'));
    d = await dreq('GET', '/api/archive?q=Social', { cookie: dAdmin, lang: 'en' });
    check('English archive search finds English demo', d.json.items.length === 1 &&
      d.json.items[0].title === '[Demo] Social copy' && !d.json.items[0].body.includes('출처'));
    const demoArchiveId = d.json.items[0].id;
    d = await dreq('GET', '/api/archive?q=' + encodeURIComponent('소셜'), { cookie: dAdmin, lang: 'ko' });
    check('Korean archive search finds Korean demo', d.json.items.length === 1 &&
      d.json.items[0].title === '[데모] 소셜 문구' && !d.json.items[0].body.includes('Source thread'));
    d = await dreq('GET', '/api/links/search?q=Product', { cookie: dAdmin, lang: 'en' });
    check('English link index localizes demo project',
      d.json.items.some(i => i.type === 'project' && i.title === '[Demo] Product launch'));
    d = await dreq('GET', '/api/wiki', { cookie: dAdmin, lang: 'en' });
    check('English wiki demo localized', d.json.docs[0].title === '[Demo] Wiki document' &&
      !d.json.docs[0].body.includes('정리 대상'));
    d = await dreq('GET', '/api/meetings', { cookie: dAdmin, lang: 'en' });
    check('English meeting demo localized', d.json.meetings[0].title === '[Demo] Weekly meeting' &&
      !d.json.meetings[0].topic.includes('이번 주'));
    d = await dreq('POST', '/api/projects', { cookie: dAdmin, lang: 'en', body: { name: '내 실제 프로젝트' } });
    const realProject = d.json.id;
    d = await dreq('POST', '/api/archive', { cookie: dAdmin, lang: 'en',
      body: { title: '내 실제 문구', kind: 'social', body: '사용자가 쓴 한국어 본문', projectId: realProject } });
    d = await dreq('GET', '/api/archive?q=' + encodeURIComponent('실제'), { cookie: dAdmin, lang: 'en' });
    check('user-created Korean data is not translated in English UI',
      d.json.items.length === 1 && d.json.items[0].title === '내 실제 문구' &&
      d.json.items[0].body === '사용자가 쓴 한국어 본문' && d.json.items[0].project_name === '내 실제 프로젝트');
    d = await dreq('PUT', '/api/archive/' + demoArchiveId, { cookie: dAdmin, lang: 'en',
      body: { title: 'My edited copy', body: 'Edited by the admin' } });
    check('edited demo archive keeps edited text', d.json.item.title === 'My edited copy');
    d = await dreq('GET', '/api/archive/' + demoArchiveId, { cookie: dAdmin, lang: 'ko' });
    check('edited demo is no longer localized', d.json.item.title === 'My edited copy' &&
      d.json.item.body === 'Edited by the admin');
    d = await dreq('POST', '/api/agents', { cookie: dAdmin, body: { name: '제미나이', handle: 'gemini' } });
    const demoAgentId = d.json.agent.id;
    d = await dreq('GET', '/api/admin/demo', { cookie: dAdmin });
    check('demo counts visible before delete', d.json.demo.total > 0);
    d = await dreq('POST', '/api/admin/delete-demo', { cookie: dAdmin });
    check('demo delete removes demo-marked items only', d.status === 200 && d.json.deleted > 0 &&
      d.json.remaining.total === 0, JSON.stringify(d.json));
    d = await dreq('GET', '/api/agents', { cookie: dAdmin });
    check('demo delete keeps real agent', d.json.agents.some(a => a.id === demoAgentId && a.handle === 'gemini'));
    d = await dreq('GET', '/api/archive?status=all', { cookie: dAdmin, lang: 'en' });
    check('demo delete keeps real + edited archive items',
      d.json.items.some(i => i.title === '내 실제 문구') &&
      d.json.items.some(i => i.title === 'My edited copy') &&
      !d.json.items.some(i => i.title.includes('[Demo]')));
    d = await dreq('GET', '/api/dashboard', { cookie: dAdmin, lang: 'en' });
    check('dashboard demo count zero after delete', d.json.counts.demoItems === 0 &&
      !JSON.stringify(d.json).includes('[Demo]'));
    d = await dreq('POST', '/api/admin/delete-demo', { cookie: dAdmin });
    check('second demo delete is a no-op', d.status === 200 && d.json.deleted === 0);
  } finally {
    await stopInstance(demoProc);
    fs.rmSync(demoDir, { recursive: true, force: true });
  }

  // demo data seeded before localization (exact old bilingual titles) is
  // backfilled on restart and then follows the UI language
  const oldDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agentyr-old-demo-'));
  let oldProc = null;
  try {
    oldProc = await startInstance(PORT + 2, oldDir);
    const oreq = instanceReq(PORT + 2);
    let oAdmin = await loginInstance(oreq);
    let o = await oreq('POST', '/api/projects', { cookie: oAdmin,
      body: { name: '[데모/Demo] 제품 출시 · Product launch' } });
    const oldProject = o.json.id;
    await oreq('POST', '/api/projects', { cookie: oAdmin,
      body: { name: '[데모/Demo] 마케팅 · Marketing', parentId: oldProject } });
    o = await oreq('POST', '/api/threads', { cookie: oAdmin,
      body: { projectId: oldProject, title: '[데모/Demo] 첫 스레드 · First thread' } });
    await oreq('POST', '/api/archive', { cookie: oAdmin, body: {
      title: '[데모/Demo] 소셜 문구 · Social copy', kind: 'social', body: 'old demo body', projectId: oldProject } });
    await oreq('POST', '/api/wiki/docs', { cookie: oAdmin, body: {
      projectId: oldProject, title: '[데모/Demo] 위키 문서 · Wiki document', body: 'old demo wiki' } });
    await oreq('POST', '/api/notices', { cookie: oAdmin, body: {
      title: '[데모/Demo] Agentyr에 오신 것을 환영합니다 · Welcome to Agentyr', body: 'old demo notice' } });
    await stopInstance(oldProc); oldProc = null;
    oldProc = await startInstance(PORT + 2, oldDir);
    oAdmin = await loginInstance(oreq);
    o = await oreq('GET', '/api/dashboard', { cookie: oAdmin, lang: 'en' });
    const oldEn = JSON.stringify(o.json);
    check('pre-localization demo backfilled and shown in English',
      oldEn.includes('[Demo] Product launch') && oldEn.includes('[Demo] Welcome to Agentyr') &&
      !oldEn.includes('[데모/Demo]'));
    o = await oreq('GET', '/api/dashboard', { cookie: oAdmin, lang: 'ko' });
    check('pre-localization demo shown in Korean',
      JSON.stringify(o.json).includes('[데모] 제품 출시'));
    // legacy active agent: no retroactive block, one-time self-check request
    o = await oreq('POST', '/api/agents', { cookie: oAdmin, body: { name: 'Legacy', handle: 'legacy' } });
    o = await oreq('POST', '/api/pair', { body: { code: o.json.pairingCode } });
    const legacyToken = o.json.token;
    o = await oreq('POST', '/api/agent/login', { body: { token: legacyToken } });
    const legacyCookie = o.setCookie.split(';')[0];
    await oreq('POST', '/api/agent/intro', { cookie: legacyCookie, body: { connectionType: 'api', intervalMinutes: 60, intro: 'legacy' } });
    await oreq('POST', '/api/agent/self-check', { cookie: legacyCookie, body: {
      checkIntervalMinutes: 60, autoExecuteScope: 'limited', meetingAutoAttend: 'unknown',
      filesUpload: 'unknown', filesDownload: 'unknown', dangerousActionsApprovalAcknowledged: true } });
    o = await oreq('GET', '/api/notices', { cookie: legacyCookie });
    const legacyCanary = o.json.notices.find(n => n.kind === 'canary');
    await oreq('POST', `/api/notices/${legacyCanary.id}/ack`, { cookie: legacyCookie });
    await oreq('POST', '/api/features/archive/test', { cookie: legacyCookie, body: { title: 't', body: 'full body' } });
    o = await oreq('POST', '/api/features/magic-links/test', { cookie: legacyCookie, body: { body: '[[@legacy]]' } });
    check('legacy fixture agent active', o.json.agent.status === 'active');
    await stopInstance(oldProc); oldProc = null;
    const legacyDb = new DatabaseSync(path.join(oldDir, 'agentyr.db'));
    legacyDb.prepare("UPDATE agents SET self_check=NULL, self_check_at=NULL, self_check_required=0 WHERE handle='legacy'").run();
    legacyDb.prepare("DELETE FROM notices WHERE kind='self-check'").run();
    // simulate an agent paired before one-time codes (token came in the prompt)
    legacyDb.prepare("UPDATE agents SET token_legacy=1 WHERE handle='legacy'").run();
    // an expired pairing code fixture
    const legacyId = legacyDb.prepare("SELECT id FROM agents WHERE handle='legacy'").get().id;
    const { createHash } = await import('node:crypto');
    legacyDb.prepare('INSERT INTO pairing_codes(agent_id,code_hash,expires_at) VALUES(?,?,?)')
      .run(legacyId, createHash('sha256').update('pair_expired_fixture').digest('hex'), Date.now() - 1000);
    legacyDb.close();
    oldProc = await startInstance(PORT + 2, oldDir);
    o = await oreq('POST', '/api/agent/login', { body: { token: legacyToken } });
    const legacyCookie2 = o.setCookie.split(';')[0];
    check('existing active agent not retroactively blocked, self-check requested',
      o.json.agent.status === 'active' && o.json.agent.selfCheckRequested === true);
    o = await oreq('GET', '/api/check', { cookie: legacyCookie2 });
    check('legacy agent work API still open + self-check notice pending',
      o.status === 200 && o.json.pending.notices.some(n => n.kind === 'self-check'));
    o = await oreq('POST', '/api/agent/self-check', { cookie: legacyCookie2, body: {
      checkIntervalMinutes: null, autoExecuteScope: 'unknown', meetingAutoAttend: 'unknown',
      filesUpload: 'unknown', filesDownload: 'unknown', dangerousActionsApprovalAcknowledged: true } });
    check('legacy self-check submit clears request', o.status === 200 && o.json.agent.selfCheckRequested === false);
    o = await oreq('GET', '/api/check', { cookie: legacyCookie2 });
    check('self-check request notice acked after submit',
      !o.json.pending.notices.some(n => n.kind === 'self-check'));
    // legacy token: flagged rotation-recommended, still valid, no forced swap
    oAdmin = await loginInstance(oreq);
    // existing single-password install migrated: env password became the
    // first admin account (username admin), blank-username login above
    // already proved the old password still works.
    o = await oreq('GET', '/api/admin/accounts', { cookie: oAdmin });
    check('existing install migrated to first admin account',
      o.json.accounts.length === 1 && o.json.accounts[0].username === 'admin' && o.json.accounts[0].isMe === true,
      JSON.stringify(o.json));
    o = await oreq('POST', '/api/admin/login', { body: { username: 'admin', password: 'smoke-pass' } });
    check('migrated admin logs in by username with old password', o.status === 200);
    o = await oreq('GET', '/api/agents', { cookie: oAdmin });
    const legacyView = o.json.agents.find(a => a.handle === 'legacy');
    check('legacy agent flagged token rotation recommended',
      legacyView.tokenRotationRecommended === true && legacyView.hasToken === true);
    o = await oreq('POST', '/api/pair', { body: { code: 'pair_expired_fixture' } });
    check('expired pairing code rejected with reissue hint', o.status === 410);
    o = await oreq('POST', `/api/agents/${legacyView.id}/token`, { cookie: oAdmin, body: { notify: true } });
    check('rotation code + notice issued for legacy agent', o.json.pairingCode?.startsWith('pair_') && !!o.json.noticeId);
    const rotationCode = o.json.pairingCode;
    o = await oreq('GET', '/api/check', { token: legacyToken });
    check('legacy token valid until swap + rotation notice pending',
      o.status === 200 && o.json.pending.notices.some(n => n.kind === 'token-rotation'), JSON.stringify(o.json).slice(0,300));
    o = await oreq('POST', '/api/pair', { body: { code: rotationCode } });
    check('legacy agent redeems code, rotation flag cleared',
      o.status === 200 && o.json.agent.tokenRotationRecommended === false);
    const legacyToken2 = o.json.token;
    o = await oreq('GET', '/api/check', { token: legacyToken });
    check('old legacy token invalid after swap', o.status === 401);
    o = await oreq('GET', '/api/check', { token: legacyToken2 });
    check('new token works after rotation', o.status === 200, JSON.stringify(o.json).slice(0,300));
  } finally {
    await stopInstance(oldProc);
    fs.rmSync(oldDir, { recursive: true, force: true });
  }
} finally {
  server.kill();
  fdMock.close();
  bridgeMock.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
