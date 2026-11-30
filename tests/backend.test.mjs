import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, names } from '../source/backend/storage.ts';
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
