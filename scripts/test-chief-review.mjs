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

const dir = mkdtempSync(join(tmpdir(), 'test-chief-'));
const base = 'http://127.0.0.1:18873';
const password = randomUUID();
let server, db, cookie;
const tokens = Object.fromEntries(['chief','worker','lead','onboarding'].map(k=>[k,randomUUID()]));
async function start() {
  const loopback = `import http from 'node:http';
    const listen=http.Server.prototype.listen;
    http.Server.prototype.listen=function(port,cb){return listen.call(this,port,'127.0.0.1',cb)};`;
  server = spawn(process.execPath, ['--import','data:text/javascript,'+encodeURIComponent(loopback),'server.js'], {
    cwd: fileURLToPath(new URL('../', import.meta.url)),
    env: { PORT:'18873', DATA_DIR:dir, ADMIN_PASSWORD:password, BRIDGE_FIRST_TICK_MS:'3600000' },
    stdio: ['ignore','pipe','inherit']
  });
  await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{ throw Error('server failed'); })]);
}
async function stop() {
  if (server?.exitCode == null && server?.signalCode == null) { server.kill(); await once(server,'exit'); }
}
async function api(who, path, body, status=200) {
  const headers = who==='admin' ? { cookie } : who==='preview'
    ? { cookie, 'x-agentyr-mode':'agent', 'x-agentyr-preview-agent':'1' }
    : { authorization:'Bearer '+tokens[who] };
  const res = await fetch(base+'/api/'+path, { headers:{ ...headers, 'content-type':'application/json' },
    method: body ? 'POST':'GET', body: JSON.stringify(body) });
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
  db.exec(`INSERT OR REPLACE INTO settings VALUES('chief_agent_id','1');
    INSERT INTO teams(id,name,leader_agent_id) VALUES(100,'test',3);
    INSERT INTO threads(id,title,team_id) VALUES(100,'case',100),(101,'legacy',100);`);
  const p='threads/100/', flag=p+'flag-decision', q={question:'Proceed?',scope:'One test'};
  const final={action:'approve',sourceNote:'test'};
  const old=await api('worker','threads/101/flag-decision',q);
  assert.equal(old.decisionPending,true);
  db.exec("INSERT OR REPLACE INTO settings VALUES('chief_review_enabled','1')");
  await api('worker','threads/101/decide',final,403);
  assert.equal((await api('admin','threads/101/decide',final,201)).decisionId,old.decisionId);
  const first=await api('worker',flag,q), id=first.decisionId, route=p+'decisions/'+id+'/review';
  assert.equal(first.decisionPending,false);
  assert.equal((await api('admin','dashboard')).counts.decisionPending,0);
  assert.equal((await api('admin','decisions')).decisions.length,0);
  assert.equal((await api('admin','dashboard')).chiefReviews.length,0);
  assert.equal((await api('worker','check')).pending.chiefReviews.length,0);
  assert.equal((await api('chief','dashboard')).chiefReviews[0].id,id);
  const check=await api('chief','check');
  assert.equal(check.pending.chiefReviews[0].id,id);
  const delta=await api('chief','check?since='+encodeURIComponent(check.cursor));
  assert.equal(delta.delta.chiefReviews[0].id,id);
  assert.equal(delta.hasNewWork,true);
  await api('admin',p+'decide',final,409);
  await api('admin',p+'entries',{kind:'decision',body:'oops'},409);
  db.exec("INSERT INTO meetings(id,title,meeting_at) VALUES(100,'test',datetime('now'))");
  await api('admin','meetings/100/decisions',{threadId:100,summary:'oops'},409);
  await api('onboarding',flag,q,403);
  const f={...q,action:'forward',version:1,evidence:'test results',recommendation:'yes'};
  await api('preview',route,f,403);
  await api('lead',route,f,403);
  await api('chief',route,{...f,evidence:''},400);
  assert.equal((await api('worker',flag,q)).decision.review.version,1);
  const report={kind:'report',summary:'other',flagDecision:true};
  assert.equal((await api('lead',p+'entries',report,201)).decisionId,id);
  await api('chief',route,f,409);
  const reviewed=await api('chief',route,{...f,version:2});
  assert.equal(reviewed.decision.id,id);
  assert.equal(reviewed.decision.review.requests.length,2);
  assert.equal(reviewed.decisionPending,true);
  await api('chief',route,{...f,version:2},409);
  await api('chief',p+'decide',final,403);
  await api('admin',p+'decide',{action:'hold'},201);
  const locked=await api('worker',flag,{...q,scope:'more'});
  assert.equal(locked.decisionHeld,true);
  assert.equal(locked.decisionScope,q.scope);
  assert.equal((await api('admin',p+'decide',final,201)).decision.id,id);
  const second=await api('worker',flag,q);
  const back=p+'decisions/'+second.decisionId+'/review';
  const rev={action:'return',version:1};
  await api('chief',back,rev,400);
  assert.equal((await api('chief',back,{...rev,reason:'missing sample'})).decision.status,'returned');
  assert.ok((await api('worker','check')).pending.notices.some(n=>n.body.includes('missing sample')));
  const urgent={...q,urgent:true,urgentReason:'today'};
  await api('worker',flag,urgent,403);
  await api('lead',flag,{...urgent,urgentReason:' '},400);
  const third=await api('worker',flag,q);
  const escalated=await api('lead',flag,urgent);
  assert.equal(escalated.decisionId,third.decisionId);
  assert.equal(escalated.decision.review.route,'urgent');
  await api('admin',p+'decide',final,201);
  const fourth=await api('worker',p+'entries',report,201);
  await stop();
  db.prepare("UPDATE decisions SET requested_at=datetime('now','-61 minutes') WHERE id=?").run(fourth.decisionId);
  await start();
  const recovered=(await api('admin','decisions')).decisions;
  assert.equal(recovered.length,1);
  assert.equal(recovered[0].id,fourth.decisionId);
  assert.equal(recovered[0].review.route,'timeout');
  await api('chief',p+'decisions/'+fourth.decisionId+'/review',f,409);
  assert.equal((await api('admin',p+'decide',final,201)).decision.id,fourth.decisionId);
  assert.equal((await api('admin','decisions')).decisions.length,0);
  db.exec("INSERT OR REPLACE INTO settings VALUES('lead_review_enabled','1')");
  const fifth=await api('worker',flag,q);
  const fifthRoute=p+'decisions/'+fifth.decisionId+'/review';
  assert.equal(fifth.decision.review.stage,'lead');
  assert.equal(fifth.decision.review.dueAt,null);
  assert.equal((await api('lead','check')).pending.leadReviews[0].id,fifth.decisionId);
  assert.equal((await api('worker','check')).pending.reviewRequests[0].id,fifth.decisionId);
  assert.equal((await api('chief','check')).pending.chiefReviews.length,0);
  await api('chief',fifthRoute,f,403);
  await api('preview',fifthRoute,f,403);
  await api('admin',p+'decide',final,409);
  db.prepare("UPDATE decisions SET requested_at=datetime('now','-61 minutes') WHERE id=?").run(fifth.decisionId);
  await stop(); await start();
  assert.equal((await api('admin','decisions')).decisions.length,0);
  assert.equal((await api('lead','check')).pending.leadReviews.length,1);
  const leadForward=await api('lead',fifthRoute,f);
  assert.equal(leadForward.decision.review.stage,'chief');
  assert.ok(Date.parse(leadForward.decision.review.dueAt)>Date.now()+3500000);
  assert.equal(leadForward.decision.review.leadReview.reviewerId,3);
  assert.equal(leadForward.decisionPending,false);
  await api('chief',fifthRoute,f,409);
  const revised=await api('worker',flag,{...q,question:'Changed scope'});
  assert.equal(revised.decision.review.stage,'lead');
  assert.equal(revised.decision.review.history[0].action,'lead_forward');
  await api('lead',fifthRoute,{...f,version:revised.decision.review.version});
  const newQueue=(await api('chief','check')).pending.chiefReviews[0];
  await api('chief',fifthRoute,{action:'return',reason:'Need evidence from leader',version:newQueue.review.version});
  assert.ok((await api('lead','check')).pending.notices.some(n=>n.body.includes('Need evidence from leader')));
  assert.ok((await api('worker','check')).pending.notices.some(n=>n.body.includes('Need evidence from leader')));
  assert.equal((await api('admin','decisions')).decisions.length,0);
  const sixth=await api('worker',flag,q);
  const sixthRoute=p+'decisions/'+sixth.decisionId+'/review';
  await api('lead',sixthRoute,{action:'return',reason:'Missing sample',version:1});
  const seventh=await api('lead',flag,q);
  assert.equal(seventh.decision.review.stage,'chief');
  assert.equal((await api('chief','check')).pending.chiefReviews[0].id,seventh.decisionId);
  const seventhRoute=p+'decisions/'+seventh.decisionId+'/review';
  await api('chief',seventhRoute,f);
  await api('admin',p+'decide',final,201);
  const eighth=await api('worker',flag,q);
  const eighthRoute=p+'decisions/'+eighth.decisionId+'/review';
  await api('lead',eighthRoute,f);
  // Assign new team leader after previous leader forwarded.
  db.exec("UPDATE teams SET leader_agent_id=2 WHERE id=100");
  const reassigned=(await api('chief','check')).pending.chiefReviews[0];
  assert.ok(reassigned);
  assert.equal(reassigned.review.leaderId,2);
  assert.equal(reassigned.review.leadReview,null);
  await api('lead',eighthRoute,{...f,version:reassigned.review.version},403);
  await api('chief',eighthRoute,{...f,version:reassigned.review.version});
  await api('admin',p+'decide',final,201);
  const urgentNew=await api('worker',flag,{...q,urgent:true,urgentReason:'now'});
  assert.equal(urgentNew.decisionPending,true);
  assert.equal(urgentNew.decision.review.route,'urgent');
  await api('admin',p+'decide',final,201);
  db.exec("UPDATE threads SET team_id=NULL WHERE id=100");
  const noTeam=await api('worker',flag,q);
  assert.equal(noTeam.decision.review.stage,'chief');
  const noTeamData={...noTeam.decision.review,chiefAt:new Date(Date.now()-3700000).toISOString()};
  db.prepare("UPDATE decisions SET review_data=? WHERE id=?").run(JSON.stringify(noTeamData),noTeam.decisionId);
  await stop(); await start();
  assert.equal((await api('admin','decisions')).decisions[0].review.route,'timeout');
  // This fixture enables the full workspace workflow in an isolated database.
  db.exec(`INSERT OR REPLACE INTO settings VALUES('single_owner','1');
    INSERT INTO projects(id,name) VALUES(100,'QA');
    UPDATE teams SET leader_agent_id=3 WHERE id=100;
    INSERT INTO teams(id,name) VALUES(101,'Destination');
    INSERT INTO team_slots(id,team_id,title,agent_id) VALUES(100,100,'Testing',2);
    INSERT INTO team_slot_agents(slot_id,agent_id) VALUES(100,2);
    INSERT INTO notices(title,kind) VALUES('Notice A','general'),('Notice B','general');`);
  db.exec("INSERT INTO agents(name,handle,status) VALUES('Unassigned','unassigned','active')");
  const attach={agentId:5,fromTeamId:0,toTeamId:101};
  await api('admin','teams/move-member',attach);
  await api('admin','teams/move-member',attach,409);
  await api('admin','teams/move-member',{...attach,agentId:4},409);
  const beforeMove=await api('admin','teams');
  assert.ok(beforeMove.performance[2].sample>0);
  assert.equal(beforeMove.performance[4].score,null);
  assert.deepEqual((await api('worker','teams')).performance,{});
  const users={title:'Daily',projectId:100,assigneeAgentId:2,reviewerAgentId:3};
  await api('admin','threads',{...users,reviewerAgentId:2},400);
  await api('admin','threads',{...users,assigneeAgentIds:[2,3]},400);
  const task=await api('admin','threads',users,201);
  assert.equal(task.teamId,100);
  const tid=task.id;
  db.prepare('UPDATE threads SET daily_report=1 WHERE id=?').run(tid);
  const state=async()=>(await api('admin','board')).threads.find(x=>x.id===tid).reporting.state;
  assert.equal(await state(),'missing');
  const demoReport=db.prepare("INSERT INTO entries(thread_id,kind,summary,body,author,author_agent_id) VALUES(?,'report','test','Body','tester',?)");
  demoReport.run(tid,3);
  assert.equal(await state(),'missing');
  demoReport.run(tid,2);
  assert.equal(await state(),'reported');
  assert.equal((await api('lead','check')).pending.peerReviews.length,1);
  demoReport.run(tid,3);
  assert.equal((await api('lead','check')).pending.peerReviews.length,0);
  const move={agentId:2,fromTeamId:100,toTeamId:101};
  await api('worker','teams/move-member',move,401);
  await api('admin','teams/move-member',{...move,agentId:3},409);
  await api('admin','teams/move-member',move);
  await api('admin','teams/move-member',move,409);
  const afterMove=(await api('admin','threads/'+tid)).thread;
  assert.equal(afterMove.teamId,100);
  assert.deepEqual(afterMove.assigneeAgentIds,[2]);
  assert.equal(afterMove.reviewerAgentId,3);
  const assign=async (who,assigneeAgentId,reviewerAgentId)=>fetch(base+'/api/threads/'+tid,{
    method:'PUT',headers:{authorization:'Bearer '+tokens[who],'content-type':'application/json'},
    body:JSON.stringify({assigneeAgentId,reviewerAgentId})
  });
  const leadData=(await api('lead','check')).pending;
  assert.ok(leadData.workflow.assignment.includes('assigneeAgentId'));
  assert.equal((await assign('worker',3,2)).status,403);
  assert.equal((await assign('lead',3,3)).status,400);
  assert.equal((await assign('lead',3,2)).status,200);
  assert.equal((await api('admin','threads/'+tid)).thread.ownerAgentId,3);
  assert.equal((await api('admin','threads/'+tid)).thread.reviewerAgentId,2);
  const general=(await api('admin','dashboard')).counts.generalNoticeUnacked;
  assert.equal(general,2);
  for(let i=0;i<46;i++)db.prepare("INSERT INTO notices(title,kind,target_agent_id) VALUES(?,'mention',3)").run('Private '+i);
  assert.equal((await api('admin','dashboard')).counts.generalNoticeUnacked,general);
  assert.equal((await api('admin','notices?category=work&offset=20')).notices.length,20);
  const lastNotice=db.prepare('SELECT MAX(id) id FROM notices').get().id;
  assert.ok(!(await api('worker','notices?category=work&noticeId='+lastNotice)).notices.some(n=>n.id===lastNotice));
  // Membership changes never duplicate work. Full reserve releases only
  // current responsibilities and leaves historic decisions and work intact.
  const routeMove='teams/move-member',previewMove='teams/member-preview/2';
  const copy={agentId:2,fromTeamId:101,toTeamId:100,mode:'copy'};
  const preview=()=>api('admin',previewMove);
  await api('worker',previewMove,undefined,401);
  await api('worker',routeMove,copy,401);
  await api('admin',routeMove,copy);
  await api('admin',routeMove,copy,409);
  assert.deepEqual((await preview()).teamIds.sort(),[100,101]);
  const out={agentId:2,fromTeamId:101,toTeamId:0};
  await api('admin',routeMove,{...out,mode:'copy'},400);
  await api('admin',routeMove,{...out,mode:'reserve'},409);
  await api('admin',routeMove,{...out,mode:'detach',revision:(await preview()).revision});
  assert.deepEqual((await preview()).teamIds,[100]);
  assert.equal((await api('admin','threads/'+tid)).thread.reviewerAgentId,2);
  await api('admin',routeMove,{...copy,fromTeamId:100,toTeamId:101});
  // Rejoining consumes the old card. An old confirmation must never affect
  // either a later card with the same names or the remaining team.
  const parked=async()=>(await api('admin','teams')).reserveCopies;
  const removeCard='teams/remove-reserve-copy';
  assert.deepEqual(await parked(),[]);
  await api('admin',routeMove,{...out,mode:'detach',revision:(await preview()).revision});
  const parkedRow=(await parked()).find(c=>c.agentId===2&&c.fromTeamId===101);
  const removal={copyId:parkedRow.id,agentId:2,fromTeamId:101};
  assert.equal((await api('worker','teams')).reserveCopies,undefined);
  await api('worker',removeCard,removal,401);
  await api('admin',removeCard,{...removal,agentId:3},409);
  await api('admin',routeMove,{...out,fromTeamId:100,mode:'detach',revision:(await preview()).revision},409);
  await api('admin',routeMove,{...copy,fromTeamId:100,toTeamId:101});
  await api('admin',routeMove,{...out,mode:'detach',revision:(await preview()).revision});
  await api('admin',removeCard,removal,409);
  const currentCard={...removal,copyId:(await parked())[0].id};
  await api('admin',removeCard,currentCard);
  await api('admin',removeCard,currentCard,409);
  assert.deepEqual(await parked(),[]);
  assert.deepEqual((await preview()).teamIds,[100]);
  assert.equal((await api('admin','threads/'+tid)).thread.reviewerAgentId,2);
  assert.equal((await api('worker','agent/me')).agent.id,2);
  await api('admin',routeMove,{...copy,fromTeamId:100,toTeamId:101});
  const reserve={...out,mode:'reserve',revision:(await preview()).revision};
  db.exec(`INSERT INTO threads(id,project_id,title,status,assignee_agent_id) VALUES
    (201,100,'active','active',2),(202,100,'history','done',2),(203,100,'multi','active',2);
    INSERT INTO thread_assignees(thread_id,agent_id) VALUES(201,2),(202,2),(203,2),(203,3);
    INSERT INTO standing_orders(thread_id,agent_id,title,status) VALUES(201,2,'ongoing','active'),(202,2,'previous','ended');
    INSERT INTO wiki_tasks(agent_id,status,memo) VALUES(2,'in_progress','current'),(2,'done','past');`);
  await api('admin',routeMove,reserve,409);
  const work=await preview();
  assert.deepEqual([work.assigned,work.reviewing,work.registry,work.wiki],[2,1,1,1]);
  const snapshot=()=>['agents','entries','decisions','threads','wiki_tasks','standing_orders'].map(table=>db.prepare('SELECT count(*) n FROM '+table).get().n);
  const history=snapshot();
  await api('admin',routeMove,{...reserve,revision:work.revision});
  const checkNow=(await api('worker','check')).pending;
  assert.equal(checkNow.workflow.reserve,true);
  assert.deepEqual(await parked(),[]);
  await api('admin',removeCard,currentCard,409);
  assert.deepEqual([checkNow.assignedThreads.length,checkNow.peerReviews.length,checkNow.wikiTasks.length,checkNow.standingOrders.length],[0,0,0,0]);
  assert.equal(db.prepare('SELECT assignee_agent_id id FROM threads WHERE id=203').get().id,3);
  assert.equal(db.prepare('SELECT assignee_agent_id id FROM threads WHERE id=202').get().id,2);
  assert.equal(db.prepare('SELECT assignee_agent_id id FROM threads WHERE id=201').get().id,null);
  assert.equal(db.prepare("SELECT count(*) n FROM standing_orders WHERE status='paused' AND agent_id=0").get().n,1);
  assert.equal(db.prepare("SELECT count(*) n FROM wiki_tasks WHERE status='done' AND agent_id=2").get().n,1);
  assert.deepEqual((await preview()).teamIds,[]);
  assert.deepEqual(snapshot(),history);
  await api('admin',routeMove,{...attach,agentId:2});
  assert.equal((await api('worker','check')).pending.assignedThreads.length,0);
  assert.equal((await preview()).reviewing,0);
  assert.equal((await api('worker','check')).pending.workflow.reserve,undefined);
  console.log('PASS reserve, selective detach, copy, stale preview, current work release and historical records');
  console.log('Ownership, peer and daily reports, permissions, scores, moves, paging and badges passed.');
  console.log('Lead routing, chief timer, reassign, urgent, return and no-team routing passed.');
  console.log('Chief routing, access, merge, return, urgent, restart/timeout and final decision passed.');
} finally {
  await stop();
  db?.close();
  rmSync(dir,{recursive:true,force:true});
}
