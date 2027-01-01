// Run with Node 24. No production database, accounts, APIs or model calls.
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'test-ywiky-'));
const base = 'http://127.0.0.1:18874';
const password = randomUUID();
let server, db, cookie;
const tokens = Object.fromEntries(['chief','worker','lead','onboarding'].map(k=>[k,randomUUID()]));
async function start() {
  const loopback = `import http from 'node:http';
    const listen=http.Server.prototype.listen;
    http.Server.prototype.listen=function(port,cb){return listen.call(this,port,'127.0.0.1',cb)};`;
  server = spawn(process.execPath, ['--import','data:text/javascript,'+encodeURIComponent(loopback),'server.js'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { PORT:'18874', DATA_DIR:dir, ADMIN_PASSWORD:password, BRIDGE_FIRST_TICK_MS:'3600000' },
    stdio: ['ignore','pipe','inherit']
  });
  await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{ throw Error('server failed'); })]);
}
async function stop() {
  if (server?.exitCode == null && server?.signalCode == null) { server.kill(); await once(server,'exit'); }
}
async function api(who, path, body, status=200, verb=null) {
  const headers = who==='admin' ? { cookie } : who==='preview'
    ? { cookie, 'x-agentyr-mode':'agent', 'x-agentyr-preview-agent':'1' }
    : { authorization:'Bearer '+tokens[who] };
  const res = await fetch(base+'/api/'+path, { headers:{ ...headers, 'content-type':'application/json' },
    method: verb || (body ? 'POST':'GET'), body: JSON.stringify(body) });
  const data = await res.json();
  assert.equal(res.status,status,who+' '+path+': '+JSON.stringify(data).slice(0,300));
  return data;
}
try {
  await start();
  db = new DatabaseSync(join(dir,'agentyr.db'));
  const login = await fetch(base+'/api/admin/login',{method:'POST',body:JSON.stringify({password})});
  cookie=login.headers.get('set-cookie').split(';')[0];
  for(const [name,token] of Object.entries(tokens))
    db.prepare('INSERT INTO agents(name,handle,status,token_hash,can_record_decisions) VALUES(?,?,?,?,1)')
      .run(name,name,name==='onboarding'?'pending':'active',createHash('sha256').update(token).digest('hex'));
  db.exec(`INSERT INTO projects(id,name) VALUES(1,'A'),(2,'B');
    INSERT INTO teams(id,name,leader_agent_id) VALUES(100,'Audit',3);
    INSERT INTO threads(id,title,project_id,team_id) VALUES(100,'Existing thread',1,100);
    INSERT INTO wiki_docs(project_id,title,body) VALUES(1,'A','original'),(2,'Notes','Do not overwrite');`);
  const cfg={owner:2,team:100,capable:[1,2],enabled:true};
  await api('worker','admin/ywiky',cfg,401,'PUT');
  await api('admin','admin/ywiky',{...cfg,owner:3},400,'PUT');
  assert.equal((await api('admin','admin/ywiky',cfg,200,'PUT')).projects.length,2);
  await api('admin','admin/ywiky',cfg,200,'PUT');
  assert.equal(db.prepare('select count(*) n from wiki_docs').get().n,3);
  await api('admin','projects',{name:'C'},201);
  assert.equal((await api('admin','ywiky')).projects.length,3);
  await api('chief','ywiky/queue',undefined,403);
  await api('preview','ywiky/queue',undefined,403);
  const queued=(await api('worker','ywiky/queue')).projects;
  const verified=queued.map(({projectId,docId,revision})=>({projectId,docId,revision}));
  await api('worker','ywiky/receipt',{verified});
  assert.equal((await api('admin','ywiky')).pending,0);
  const flag='threads/100/flag-decision',decide='threads/100/decide',q={question:'Proceed?',scope:'Local scope only'};
  await api('worker',flag,q);
  await api('admin',decide,{action:'hold'},201);
  assert.deepEqual((await api('lead','ywiky')).audit,[]);
  await api('admin',decide,{action:'reject'},201);
  assert.deepEqual((await api('lead','ywiky')).audit,[]);
  await api('worker',flag,q);
  await api('admin',decide,{action:'approve'},201);
  const noTeam=await api('admin','admin/ywiky',{...cfg,team:null},200,'PUT');
  assert.equal(noTeam.team,null);
  assert.equal(noTeam.audit.length,1);
  assert.deepEqual((await api('lead','ywiky')).audit,[]);
  await api('lead','ywiky/audit/'+noTeam.audit[0].id,{entryId:noTeam.audit[0].entryId,projectId:1},403);
  assert.equal((await api('worker','ywiky/queue')).projects.flatMap(p=>p.items).length,0);
  await api('admin','admin/ywiky',cfg,200,'PUT');
  const list=(await api('lead','ywiky')).audit;
  assert.equal(list.length,1);
  const {id,entryId,projectId}=list[0];
  assert.deepEqual((await api('lead','check')).pending.ywiky.audit,[id]);
  assert.deepEqual((await api('worker','ywiky')).audit,[]);
  const ref='ywiky/audit/'+id,j={entryId,projectId,body:'Unapproved replacement'};
  await api('worker',ref,j,403);
  await api('lead',ref,{...j,projectId:2},409);
  const synced=await api('lead',ref,j,201);
  await api('lead',ref,j,409);
  const notes=db.prepare('SELECT body FROM wiki_docs WHERE id=1').get().body;
  assert.ok(notes.startsWith('original')&&notes.includes('Proceed?')&&!notes.includes('Unapproved replacement'));
  assert.equal(db.prepare('SELECT body FROM wiki_docs WHERE id=2').get().body,'Do not overwrite');
  await api('lead','wiki/docs/1',{body:'bypass'},403,'PUT');
  await api('worker','wiki/sync-proposals',{entryIds:[entryId]},409);
  await api('admin','wiki/sync-proposals/'+synced.proposalId+'/applied',{},409);
  await api('worker','ywiky/receipt',{verified},409);
  assert.equal((await api('admin','ywiky')).pending,1);
  const fresh=(await api('worker','ywiky/queue')).projects;
  assert.equal(fresh.flatMap(p=>p.items).length,1);
  await api('lead','ywiky/receipt',{verified:fresh},403);
  await api('worker','ywiky/receipt',{verified:fresh});
  assert.equal((await api('admin','ywiky')).pending,0);
  assert.equal(db.prepare("select count(*) n from wiki_sync_proposals where status='applied'").get().n,1);
  await stop(); await start();
  assert.equal((await api('worker','ywiky/queue')).projects.length,3);
  await api('admin','admin/ywiky',{...cfg,owner:1},200,'PUT');
  await api('worker','ywiky/queue',undefined,403);
  await api('admin','admin/ywiky',{enabled:false},200,'PUT');
  await api('chief','ywiky/queue',undefined,403);
  console.log('PASS: project reuse, approval, audit identity, revision, receipts, agent change, restart, pause');
} finally {
  await stop(); db?.close(); rmSync(dir,{recursive:true,force:true});
}
