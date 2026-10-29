import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, identity, now, names } from '../source/backend/storage.ts';
import { Registry, validateCatalog } from '../source/backend/registry.ts';
import { Workflow, enqueue, queuedRequests, loadProduction, notDue } from '../source/backend/workflow.ts';
import { observeProvider, PiAdapter } from '../source/backend/pi.ts';
import { createAppServer } from '../source/server.ts';
import { workflowPresentation } from '../source/public/workflow.js';
import { digest } from '../source/backend/journal.ts';
import { validateCheckpoint } from '../source/backend/validation.ts';

const configuration = () => ({ id: identity('config'), personalities: [], extensions: [], sdkVersion: '1.4.0',
  toolCatalogVersion: 'refainery-tools-v3', models: [{id:'default',provider:'openrouter',modelId:'requested-alias',contextWindow:250000}], orchestratorModel:'default' });
const catalog = () => ({ data: [{id:'requested-alias', context_length:300000, pricing:{prompt:'0.000001',completion:'0.000002'}, supported_parameters:['tools']}], total_count:1, links:{next:null} });
const handover = '## Goal\nTest\n## Constraints & Preferences\nNone\n## Progress\n### Done\nVerified\n### In Progress\nNone\n### Blocked\nNone\n## Key Decisions\nNone\n## Next Steps\nNone\n## Critical Context\nNone\n<read-files>\n</read-files>\n<modified-files>\n</modified-files>\n';
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(),'refainery-backend-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  return new Store(root);
}
async function planning(t) {
  const store=await setup(t), request=await enqueue(store,'Preserve this prompt.\n');
  const flow=new Workflow(store,request,configuration());
  flow.state.orchestrator.sessionId='session-orchestrator';flow.state.orchestrator.sessionPath='sessions/orchestrator.jsonl';
  await flow.save();
  await nativeSession(flow, flow.state.orchestrator);
  await flow.beginTurn();return {store,flow,request};
}
async function nativeSession(flow, record) {
  const content = [
    { type: 'session', version: 3, id: record.sessionId, timestamp: now(), cwd: '/workspace' },
    { type: 'message', id: 'first', parentId: null, timestamp: now(), message: { role: 'user', content: 'Fixture prompt', timestamp: Date.now() } },
  ].map(JSON.stringify).join('\n') + '\n';
  await flow.store.document(`${flow.prefix}/${record.sessionPath}`, content);
  await flow.recordSession({ path: record.sessionPath, sessionId: record.sessionId, bytes: Buffer.byteLength(content), sha256: digest(content), leafId: 'first', entries: 1 });
}
const action=(f,id,name,args)=>f.action('orchestrator','session-orchestrator',id,name,args);
const plan = explanation => ({ explanation, plan: [] });
const assignment={personality:'worker',model:'default',title:'Small task',assignment:'Do it',rationale:'Next step'};

test('immutable atomic records and exclusive writer lock',async(t)=>{
  const store=await setup(t);await store.acquire();
  await assert.rejects(new Store(store.root).acquire());
  await store.save('immutable.json',{value:1});await assert.rejects(store.save('immutable.json',{value:2}));
  assert.equal(JSON.parse(await readFile(store.path('immutable.json'),'utf8')).value,1);
  await store.release();await store.acquire();await store.release();
});

test('FIFO intake preserves prompts and unfinished runs block dispatch',async(t)=>{
  const store=await setup(t);const r=await enqueue(store,' x\n');
  assert.equal((await queuedRequests(store))[0].prompt,' x\n');
  const flow=new Workflow(store,r,configuration());await flow.save();
  await assert.rejects(queuedRequests(store),/recovery/);
});

test('role/session authority, idempotent calls and optional plan revision history',async(t)=>{
  const {flow,store}=await planning(t);
  await assert.rejects(flow.action('orchestrator','wrong','p','update_plan',{markdown:'plan'}),/planning/);
  await assert.rejects(flow.action('subagent','worker','p','update_plan',{markdown:'plan'}),/authorized/);
  const saved=await action(flow,'p','update_plan',plan('First'));
  assert.deepEqual(await action(flow,'p','update_plan',plan('First')),saved);
  await assert.rejects(action(flow,'p','update_plan',plan('changed')),/reused/);
  assert.equal(flow.state.plans.length,1);
  await action(flow,'p2','update_plan',plan('Second'));
  assert.equal(flow.readDocument('plans/000001.md'),'# Plan\n\nFirst');
  assert.deepEqual(await names(store.path(flow.prefix, 'plans')), []);
  await action(flow,'a','spawn_agent',assignment);
  assert.equal(flow.state.pendingAction.kind,'assign');
  await assert.rejects(action(flow,'late','update_plan',{markdown:'late'}),/planning/);
});

test('write failure poisons workflow and prevents later actions',async(t)=>{
  const {flow,store}=await planning(t);
  flow.journal.append=async()=>{throw Error('simulated disk failure')};
  await assert.rejects(action(flow,'p','update_plan',plan('plan')));
  await assert.rejects(action(flow,'a','spawn_agent',assignment),/degraded/);
});

async function handback(t, stopReason = 'final-response', { plan: withPlan = true, markdown = handover } = {}) {
  const context=await planning(t);const {flow,store}=context;
  if (withPlan) await action(flow,'plan1','update_plan',plan('Initial plan'));
  await action(flow,'assign','spawn_agent',assignment);await flow.endTurn();
  flow.state.pendingAction=null;flow.state.phase='executing';
  flow.state.tasks[0].attempts.push({id:'attempt-one',title:'Small task',number:1,model:'default',personality:'worker',
    sessionId:'session-worker',sessionPath:'sessions/worker.jsonl',status:'running',startedAt:now(),endedAt:null,
    handover:null,transcript:notDue(),stopReason:null,review:'not-submitted',reviewedAt:null,retryReason:null,planRevision:flow.state.plan});
  await flow.save();
  await nativeSession(flow, flow.state.tasks[0].attempts[0]);
  assert.equal((await flow.action('subagent', 'session-worker', 'goal', 'get_goal', {})).objective, flow.state.goal.objective);
  await assert.rejects(flow.handback('wrong', handover, stopReason));
  await assert.rejects(flow.handback('session-worker', '', stopReason));
  await assert.rejects(flow.action('subagent','session-worker','legacy','finish_task',{markdown:handover,stopReason}),/authorized/);
  await assert.rejects(flow.handback('session-worker', handover, 'completed'), /handback/);
  await assert.rejects(flow.action('subagent','session-worker','scope','update_goal',{status:'complete'}),/authorized/);
  await flow.handback('session-worker', markdown, stopReason);
  assert.equal(flow.state.phase,'stopping-worker');
  const a=flow.state.tasks[0].attempts[0];a.endedAt=now();a.status='completed';
  a.transcript={state:'pending',path:null,error:null};await flow.save();
  flow.state.tasks[0].attempts[0].transcript={state:'saved',path:'sessions/worker.jsonl',error:null};
  flow.state.tasks[0].attempts[0].review='pending';flow.state.phase='awaiting-review';await flow.save();
  return context;
}

test('handover -> new plan -> decision uses real saved documents and no acceptance fiction',async(t)=>{
  const {flow,store}=await handback(t);
  await flow.beginTurn();
  await action(flow,'plan2','update_plan',plan('Done'));
  await action(flow,'finish','update_goal',{status:'complete'});await flow.endTurn();
  assert.equal(flow.state.tasks[0].attempts[0].review,'decided');
  flow.state.orchestrator.transcript={state:'saved',path:'sessions/orchestrator.jsonl',error:null};
  await flow.finishGoal('done');
  assert.equal(flow.state.status,'completed');
  assert.ok(flow.state.endedAt);
  const data=await loadProduction(store), view=workflowPresentation(data);
  assert.equal(data.mode,'production');assert.equal(data.documents.length,3);
  assert.equal(view.operations.outcomes.decided,1);assert.equal(view.operations.outcomes.accepted,0);
  assert.equal(view.runs[0].plans.length,2);assert.equal((await queuedRequests(store)).length,0);
});

test('workers can start without a plan and submit arbitrary nonempty handover Markdown', async t => {
  const markdown = 'Completed the task. Checked the output.';
  const { flow, store } = await handback(t, 'final-response', { plan: false, markdown });
  assert.equal(flow.state.plan, null);
  assert.deepEqual(flow.state.plans, []);
  assert.equal(flow.state.tasks[0].attempts[0].planRevision, null);
  assert.equal(flow.state.decisions[0].plan, null);
  assert.equal(flow.readDocument(flow.state.tasks[0].attempts[0].handover), markdown);
  const data = await loadProduction(store);
  assert.equal(workflowPresentation(data).runs[0].plan, undefined);
  const invalid = structuredClone(flow.state);
  invalid.tasks[0].attempts[0].planRevision = 'plans/missing.md';
  assert.throws(() => validateCheckpoint(invalid), /handback/);
});

for (const plan of [false, true]) {
  test(`another worker can be assigned after handover without updating the ${plan ? 'existing' : 'absent'} plan`, async t => {
    const { flow, store } = await handback(t, 'final-response', { plan });
    await flow.beginTurn();
    const receipt = await action(flow, 'verify', 'spawn_agent', { ...assignment, title: 'Verify previous work' });
    assert.deepEqual(await action(flow, 'verify', 'spawn_agent', { ...assignment, title: 'Verify previous work' }), receipt);
    assert.equal(flow.state.tasks.length, 2);
    assert.equal(flow.state.tasks[0].attempts[0].review, 'decided');
    assert.equal(flow.state.pendingAction.kind, 'assign');
    assert.equal(flow.state.decisions.at(-1).plan, flow.state.plan);
    assert.equal(flow.state.plans.length, plan ? 1 : 0);
    assert.equal((await loadProduction(store)).runs[0].checkpoints.at(-1).tasks.length, 2);
  });
}

test('historical tool-catalog checkpoints remain readable', async (t) => {
  const { flow } = await handback(t);
  const old = structuredClone(flow.state);
  old.configuration.toolCatalogVersion = 'refainery-tools-v1';
  delete old.goal;
  old.tasks[0].attempts[0].stopReason = 'completed';
  for (const decision of old.decisions) decision.action = 'assign_subagent';
  for (const receipt of Object.values(old.receipts)) {
    if (receipt.action === 'spawn_agent') receipt.action = 'assign_subagent';
    if (receipt.action === 'finish_task') receipt.action = 'submit_handover';
  }
  assert.doesNotThrow(() => validateCheckpoint(old));
});

for (const stopReason of ['final-response', 'context-limit']) {
  test(`worker ${stopReason} hands back without finishing the request`, async (t) => {
    const { flow, store } = await handback(t, stopReason);
    assert.equal(flow.state.tasks[0].attempts[0].stopReason, stopReason);
    assert.equal(flow.state.status, 'running');
    assert.equal(flow.state.phase, 'awaiting-review');
    assert.equal((await loadProduction(store)).runs.length, 1);
  });
}

for (const outcome of ['complete', 'blocked', 'paused']) {
  for (const afterWorker of [false, true]) {
    test(`${outcome} ${afterWorker ? 'after review' : 'before dispatch'} is persisted honestly`, async (t) => {
      const { flow, store } = await (afterWorker ? handback(t) : planning(t));
      if (afterWorker) await flow.beginTurn();
      const args = { status: outcome }, summary = 'Results and remaining work.';
      await assert.rejects(action(flow, 'old', 'finish_request', args), /authorized/);
      await assert.rejects(action(flow, 'bad', 'update_goal', { status: 'completed' }), /status/);
      const receipt = await action(flow, 'finish', 'update_goal', args);
      assert.deepEqual(await action(flow, 'finish', 'update_goal', args), receipt);
      await assert.rejects(flow.finishGoal(summary), /durable/);
      await flow.endTurn();
      await assert.rejects(flow.finishGoal(summary), /durable/);
      flow.state.orchestrator.transcript = { state: 'saved', path: 'sessions/orchestrator.jsonl', error: null };
      await flow.finishGoal(summary);
      const saved = (await loadProduction(store)).runs[0].checkpoints.at(-1);
      assert.equal(saved.resultSummary, summary);
      assert.equal(saved.pendingAction, null);
      assert.equal(saved.status, { complete: 'completed', blocked: 'blocked', paused: 'paused' }[outcome]);
      assert.equal(saved.goal.status, outcome);
      assert.equal(saved.plans.length, afterWorker ? 1 : 0);
      assert.equal(saved.decisions.at(-1).plan, afterWorker ? saved.plan : null);
      assert.equal(saved.phase, outcome === 'complete' ? 'ended' : 'waiting-for-user');
      assert.equal(saved.endedAt === null, outcome !== 'complete');
      assert.equal(saved.tasks.length, afterWorker ? 1 : 0);
      assert.equal(workflowPresentation(await loadProduction(store)).runs[0].status, saved.status);
      if (outcome !== 'complete') {
        await assert.rejects(queuedRequests(store), /recovery/);
        for (const change of [
          { endedAt: now() }, { resultSummary: null }, { phase: 'ended' },
          { pendingAction: { kind: 'assign' } }, { failure: 'interrupted' },
          { orchestrator: { ...saved.orchestrator, transcript: notDue() } },
        ]) assert.throws(() => validateCheckpoint({ ...saved, ...change }), /boundary/);
      } else assert.deepEqual(await queuedRequests(store), []);
      await assert.rejects(flow.beginTurn(), /not active/);
      await assert.rejects(action(flow, 'late', 'update_plan', { markdown: 'late' }), /not active/);
    });
  }
}

test('production API serves accepted journal documents; corruption fails closed',async(t)=>{
  const {store,flow}=await handback(t);
  const server=createAppServer(undefined,store);await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}`;
  const result=await (await fetch(base+'/api/v1/preview')).json();
  assert.equal(result.mode,'production');
  const doc=await fetch(base+result.documents.find(d=>d.kind==='markdown').url);
  assert.match(doc.headers.get('content-security-policy'),/sandbox;/);
  assert.equal((await fetch(base+`/production/v1/documents/${flow.state.runId}/sessions/worker.jsonl`)).status,404);
  assert.equal((await fetch(base+`/production/v1/documents/${flow.state.runId}/plans/unknown.md`)).status,404);
  await writeFile(store.path(flow.prefix,'workflow.jsonl'),'invalid\n');
  assert.equal((await fetch(base+'/api/v1/preview')).status,503);
});

test('referenced native sessions support pagination, downloads and HEAD, never arbitrary paths',async(t)=>{
  const {store,flow}=await handback(t);
  const server=createAppServer(undefined,store);await new Promise(r=>server.listen(0,'127.0.0.1',r));
  t.after(()=>new Promise(r=>server.close(r)));
  const base=`http://127.0.0.1:${server.address().port}`;
  const path=`/api/v2/sessions/${flow.state.runId}/session-worker`;
  const response=await fetch(base+path), data=await response.json();
  assert.equal(response.status,200);assert.equal(data.entries.length,1);
  assert.equal(data.header.id,'session-worker');assert.equal(data.nextOffset,null);
  assert.equal((await fetch(base+path+'?offset=1')).status,200);
  for (const query of ['?limit=201','?offset=-1','?offset=2','?limit=0']) assert.equal((await fetch(base+path+query)).status,400);
  assert.equal((await fetch(base+path+'?revision=stale')).status,409);
  assert.equal((await fetch(base+path+'/download?revision=stale')).status,409);
  const download=await fetch(base+path+'/download'), head=await fetch(base+path+'/download',{method:'HEAD'});
  assert.match(download.headers.get('content-disposition'),/attachment/);
  assert.equal(await download.text(),await readFile(store.path(flow.prefix,'sessions/worker.jsonl'),'utf8'));
  assert.equal(head.headers.get('content-type'),download.headers.get('content-type'));assert.equal(await head.text(),'');
  assert.equal((await fetch(base+`/sessions/${flow.state.runId}/session-worker`)).status,200);
  assert.equal((await fetch(base+`/sessions/${flow.state.runId}/unknown`)).status,404);
  assert.equal((await fetch(base+`/production/v1/documents/${flow.state.runId}/pi-private/orchestrator.html`)).status,404);
});

test('missing stopped Pi session is an error, not a transcript-based fallback',async(t)=>{
  const {store,flow}=await handback(t);
  await rm(store.path(flow.prefix,'sessions/worker.jsonl'));
  await assert.rejects(loadProduction(store));
});

test('frozen configuration cannot change between checkpoints',async(t)=>{
  const {flow}=await planning(t);
  flow.state.configuration.models[0].modelId='different-model';
  await assert.rejects(flow.save(),/checkpoint chain/);
});

test('referenced session symlink escape fails closed',async(t)=>{
  const {store,flow}=await planning(t);
  const file=store.path(flow.prefix,'sessions/orchestrator.jsonl');await rm(file);await symlink('/etc/passwd',file);
  await assert.rejects(loadProduction(store),/location/);
});

test('registry snapshots retain unchanged observations, prices and prior history',async(t)=>{
  const store=await setup(t);let calls=0;
  const reg=new Registry(store,'https://openrouter.ai/api/v1/models',async()=>{calls++;return Response.json(catalog())});
  await reg.start();t.after(()=>reg.stop());const first=reg.current.id;
  await Promise.all([reg.refresh(),reg.refresh()]);
  assert.equal(calls,2);assert.notEqual(reg.current.id,first);
  assert.equal((await names(store.path('registry/snapshots'))).length,2);
  assert.equal(reg.current.models[0].pricing.prompt,'0.000001');
  reg.current.fetchedAt=new Date(Date.now()-3600001).toISOString();assert.equal(reg.reference().registryFreshness,'stale');
});

test('registry failure retains last good catalog and records degraded status',async(t)=>{
  const store=await setup(t);let fail=false;
  const reg=new Registry(store,'https://openrouter.ai/api/v1/models',async()=>{if(fail)throw Error('network');return Response.json(catalog())});
  await reg.refresh();const id=reg.current.id;fail=true;await reg.refresh();
  assert.equal(reg.current.id,id);
  assert.equal(JSON.parse(await readFile(store.path('registry/status.json'),'utf8')).error,'registry-refresh-failed');
});

test('registry rejects partial catalogs and preserves unavailable-price sentinel',async(t)=>{
  assert.throws(()=>validateCatalog({data:[]}));
  assert.throws(()=>validateCatalog({data:[{...catalog().data[0],pricing:{prompt:'nonsense'}}]}));
  assert.equal(validateCatalog({data:[{...catalog().data[0],pricing:{prompt:'-1'}}]})[0].pricing.prompt,'-1');
  const store=await setup(t);
  const reg=new Registry(store,'https://openrouter.ai/api/v1/models',async()=>Response.json({...catalog(),links:{next:'more'}}));
  await reg.refresh();assert.equal(reg.current,null);assert.equal(reg.reference().registryFreshness,'unavailable');
});

test('registry timer refreshes while idle after one hour, not before',async(t)=>{
  const store=await setup(t);let count=0;
  t.mock.timers.enable({apis:['setTimeout']});
  const reg=new Registry(store,'https://openrouter.ai/api/v1/models',async()=>{count++;return Response.json(catalog())});
  await reg.start();t.after(()=>reg.stop());
  t.mock.timers.tick(3599999);assert.equal(count,1);
  t.mock.timers.tick(1);await reg.refresh();assert.equal(count,2);
});

test('registry persistence failure never publishes a new current snapshot',async(t)=>{
  const store=await setup(t);const reg=new Registry(store,'https://openrouter.ai/api/v1/models',async()=>Response.json(catalog()));
  await reg.refresh();const id=reg.current.id;
  store.save=async()=>{throw Error('disk failure')};await reg.refresh();
  assert.equal(reg.current.id,id);
});

test('SDK integration explicitly registers workflow tools without ambient defaults or model calls',async(t)=>{
  const store=await setup(t), request=await enqueue(store,'offline');
  const config=configuration();
  const personality={schemaVersion:1,id:'orchestrator',name:'Orchestrator',role:'orchestrator',instructions:'Offline test',availableTools:['update_plan']};
  config.personalities=[personality];const flow=new Workflow(store,request,config);
  await store.document(`${flow.prefix}/config/extensions/web-search.ts`,'export const createWebSearchExtension = () => () => {};');
  await store.document(`${flow.prefix}/config/extensions/skills.ts`,'export const createSkillsExtension = () => () => {};');
  await store.document(`${flow.prefix}/config/extensions/workflow.ts`, `export const createWorkflowExtension = (Type, allowed, host) => pi => {
    pi.registerTool({name:'update_plan',label:'Plan',description:'Save plan',parameters:Type.Object({markdown:Type.String()}),
      execute:async()=>({content:[{type:'text',text:'offline'}],details:undefined})});
  };`);
  const {mkdir}=await import('node:fs/promises');const workspace=store.path(flow.prefix,'workspace');await mkdir(workspace,{recursive:true});
  const registry={current:{models:[{...catalog().data[0]}]}};
  const adapter=new PiAdapter(store,flow,registry,'requested-alias','not-a-real-key',workspace,0);
  await adapter.initialize();const agent=await adapter.create(personality);t.after(()=>agent.session.dispose());
  assert.deepEqual(agent.session.getActiveToolNames(),['update_plan']);
  for (const name of ['spawn_agent', 'update_goal']) {
    const toolCall = { type: 'toolCall', id: 'terminal', name, arguments: {} };
    const blocked = await agent.session.agent.beforeToolCall({ toolCall,
      assistantMessage: { content: [toolCall, { type: 'toolCall', id: 'plan', name: 'update_plan', arguments: {} }] },
    });
    assert.equal(blocked.block, true);
    const { workflowMessages } = await import('../source/agents/shared.ts');
    assert.equal(blocked.reason, workflowMessages.terminalCallRequired);
  }
  adapter.fatal = true; // Zero now means unlimited; halt explicitly to stay offline.
  await assert.rejects(agent.session.agent.streamFunction(agent.session.model,{messages:[]}),/Run halted/);
  assert.deepEqual(await names(store.path(flow.prefix,'inferences')),[]);
});

test('goal reads preserve the exact objective, enforce identity, and do not create checkpoints', async t => {
  const { flow, request } = await planning(t);
  const number = flow.state.number;
  const goal = await action(flow, 'read-goal', 'get_goal', {});
  assert.deepEqual(goal, { objective: request.prompt, status: 'active' });
  goal.objective = 'Not the original';
  assert.equal(flow.state.goal.objective, request.prompt);
  assert.equal(flow.state.number, number);
  await assert.rejects(flow.action('orchestrator', 'wrong', 'g', 'get_goal', {}), /authorized/);
  await assert.rejects(flow.action('subagent', 'wrong', 'g', 'get_goal', {}), /authorized/);
  await assert.rejects(action(flow, 'g', 'get_goal', { status: 'complete' }), /no arguments/);
  await assert.rejects(action(flow, 'create', 'create_goal', { objective: 'Replacement' }), /authorized/);
  await action(flow, 'complete', 'update_goal', { status: 'complete' });
  assert.equal((await action(flow, 'reread', 'get_goal', {})).status, 'complete');
  assert.equal(flow.state.status, 'running');
  await assert.rejects(action(flow, 'late', 'spawn_agent', assignment), /planning/);
  const changed = structuredClone(flow.state); changed.number++;
  changed.goal.objective = 'Narrower goal';
  assert.throws(() => validateCheckpoint(changed, flow.state), /goal history/);
});

test('workers may read the goal during execution but cannot update it or the plan', async t => {
  const { flow } = await handback(t);
  const attempt = flow.state.tasks[0].attempts[0];
  // A disposed worker cannot use get_goal after its execution ended.
  await assert.rejects(flow.action('subagent', attempt.sessionId, 'stale', 'get_goal', {}), /authorized/);
  for (const name of ['update_goal', 'update_plan', 'spawn_agent', 'finish_task']) {
    await assert.rejects(flow.action('subagent', attempt.sessionId, name, name, {}), /authorized/);
  }
});

test('structured plans reject malformed steps and multiple in-progress steps without saving', async t => {
  const { flow } = await planning(t);
  const number = flow.state.number;
  for (const args of [{ markdown: '# Old plan' }, { plan: [null] }, { plan: [{ step: '', status: 'pending' }] },
    { plan: [{ step: 'X', status: 'complete' }] }, { plan: [], unknown: true },
    { plan: ['X', 'Y'].map(step => ({ step, status: 'in_progress' })) }]) {
    await assert.rejects(action(flow, 'bad-plan', 'update_plan', args));
  }
  assert.equal(flow.state.number, number);
  assert.equal(flow.state.plans.length, 0);
  await action(flow, 'valid-plan', 'update_plan', { plan: [{ step: 'Verify builds', status: 'in_progress' }] });
  assert.match(flow.readDocument(flow.state.plan), /in_progress.*Verify builds/);
});

test('actual identity comes only from provider data; usage/cost are allowlisted',()=>{
  const record={requestedModel:'alias',actualModel:null,actualModelSource:null,providerResponseId:null,providerUsage:null,reportedCost:null};
  observeProvider(record,{choices:[]});assert.equal(record.actualModel,null);
  observeProvider(record,{model:'resolved-model',id:'generation-1',usage:{prompt_tokens:12,completion_tokens:5,cost:0.001,secret:'never persist'}});
  assert.equal(record.requestedModel,'alias');assert.equal(record.actualModel,'resolved-model');
  assert.equal(record.providerResponseId,'generation-1');assert.equal(record.reportedCost.currency,'USD');
  assert.equal('secret' in record.providerUsage,false);
});
