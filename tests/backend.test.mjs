import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, names } from '../source/backend/storage.ts';
import { Registry, validateCatalog } from '../source/backend/registry.ts';
import { observeProvider } from '../source/backend/pi.ts';

const catalog = () => ({ data: [{id:'requested-alias', context_length:300000, pricing:{prompt:'0.000001',completion:'0.000002'}, supported_parameters:['tools']}], total_count:1, links:{next:null} });
async function setup(t) {
  const root = await mkdtemp(join(tmpdir(),'refainery-backend-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  return new Store(root);
}

test('immutable atomic records and exclusive writer lock',async(t)=>{
  const store=await setup(t);await store.acquire();
  await assert.rejects(new Store(store.root).acquire());
  await store.save('immutable.json',{value:1});await assert.rejects(store.save('immutable.json',{value:2}));
  assert.equal(JSON.parse(await readFile(store.path('immutable.json'),'utf8')).value,1);
  await store.release();await store.acquire();await store.release();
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

test('actual identity comes only from provider data; usage/cost are allowlisted',()=>{
  const record={requestedModel:'alias',actualModel:null,actualModelSource:null,providerResponseId:null,providerUsage:null,reportedCost:null};
  observeProvider(record,{choices:[]});assert.equal(record.actualModel,null);
  observeProvider(record,{model:'resolved-model',id:'generation-1',usage:{prompt_tokens:12,completion_tokens:5,cost:0.001,secret:'never persist'}});
  assert.equal(record.requestedModel,'alias');assert.equal(record.actualModel,'resolved-model');
  assert.equal(record.providerResponseId,'generation-1');assert.equal(record.reportedCost.currency,'USD');
  assert.equal('secret' in record.providerUsage,false);
});
