import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, existsSync, mkdtempSync, rmSync, writeFileSync, utimesSync, symlinkSync, renameSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { readdirSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { CoordinatorState, IntakeConflict } from '../source/backend/coordinator-state.ts';
import { PiSessionIndex } from '../source/backend/pi-session-index.ts';
import { managedEntryType } from '../source/pi-session-marker.ts';

const day = 86400000, start = Math.ceil(Date.now() / 1000) * 1000;
const input = { prompt: 'private', source: 'web', rootAgent: 'assistant', sourceRequestId: 'history' };
const touch = (p, at) => utimesSync(p, at / 1000, at / 1000);
async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'floor-expire-'));
  let db, index;
  async function reopen() {
    await index?.close(); db?.close();
    db = await CoordinatorState.open(join(dir, 'db'));
    index = new PiSessionIndex(dir, join(dir, 'cache'));
  }
  await reopen();
  t.after(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });
  function save(id, marker) {
    const p = join(dir, id + '.jsonl');
    const lines = [{ type: 'session', id, cwd: dir, version: 3 }];
    if (marker) lines.push({ type: 'custom', customType: managedEntryType, data: { v: 1, sessionId: id, ...marker } });
    writeFileSync(p, lines.map(x => JSON.stringify(x) + '\n').join(''));
    touch(p, start); return p;
  }
  function goal() {
    const requestId = db.submit(input).request.id, runId = 'run';
    db.claim(requestId);
    const agents = ['lead','child'].map(id => ({ id, sessionId: id, sessionFile: save(id, {requestId,runId,agentId:id}) }));
    db.checkpoint({requestId, runId, agents, status:'running'}, true);
    db.checkpoint({requestId, runId, agents, status:'blocked'}, false);
    return { requestId, paths: agents.map(a => a.sessionFile) };
  }
  async function close() { await index?.close(); db?.close(); index = db = undefined; }
  return { dir, save, goal, reopen, close, get db(){return db;}, get index(){return index;},
    scan: (days, busy = () => false) => db.history.sweep(index, busy, () => start + days * day),
    state: async id => db.history.view((await index.list()).find(s => s.sessionId === id)) };
}

// @relation(RF-SWT-FLOOR-185, scope=range_start, role=Test)
test('NULL is never due; mark at observation and use elapsed wall time across restart', async t => {
  const f = await fixture(t), path = f.save('pi');
  await f.scan(20 - 1/day); assert.equal((await f.state('pi')).expiringSince, null);
  await f.scan(20); await f.reopen(); await f.scan(30 - 1/day);
  assert.equal((await f.state('pi')).expiringSince, start + 20*day);
  assert.equal((await f.state('pi')).deleteAt, start + 30*day);
  await f.scan(30); assert.ok(!existsSync(path));
  await f.reopen(); assert.deepEqual(await f.index.list(), []);
});
// @relation(RF-SWT-FLOOR-185, scope=range_end)

// @relation(RF-SYST-047, RF-SWT-FLOOR-186, scope=range_start, role=Test)
test('60 days offline: clear direct and child changes before eligibility, honor protection, never backdate', async t => {
  const f = await fixture(t), changed = f.save('changed'), gone = f.save('due'), kept = f.save('kept');
  const { paths, requestId } = f.goal();
  await f.scan(21);
  assert.equal((await f.state('child')).expiringSince, start + 21*day);
  f.db.history.protect((await f.index.list()).find(s => s.sessionId === 'kept'), true);
  for (const p of [changed,paths[1]]) { appendFileSync(p,'{"type":"message"}\n'); touch(p,start+22*day); }
  f.save('new'); await f.reopen(); await f.scan(81);
  assert.equal((await f.state('new')).expiringSince, start+81*day);
  for (const id of ['changed','lead','child','kept']) assert.equal((await f.state(id)).expiringSince,null);
  assert.equal((await f.state('kept')).keepForever,true); assert.ok(!existsSync(gone));
  await f.scan(82); await f.scan(92);
  assert.ok(!existsSync(changed) && paths.every(p => !existsSync(p)) && existsSync(kept));
  assert.equal(f.db.get(requestId),undefined); assert.equal(f.db.workflow('run'),undefined);
  assert.equal(f.db.submit(input).request.id,requestId); assert.deepEqual(f.db.active(),[]);
  assert.throws(() => f.db.submit({...input,prompt:'different'}), IntakeConflict);
});
test('keep applies to every agent; release requires a new warning, busy sessions are deferred', async t => {
  const f = await fixture(t); f.goal(); const p = f.save('ordinary'); await f.scan(22);
  const child = (await f.index.list()).find(s=>s.sessionId==='child');
  f.db.history.protect(child,true); assert.equal((await f.state('lead')).keepForever,true);
  f.db.history.protect(child,false); await f.scan(35, () => true); assert.ok(existsSync(p));
  await f.scan(36); assert.ok((await f.state('lead')).expiringSince >= start+35*day);
});
// @relation(RF-SYST-047, RF-SWT-FLOOR-186, scope=range_end)

// @relation(RF-SWT-FLOOR-187, scope=range_start, role=Test)
test('a replaced path, damaged transcript, symlink or ambiguous binding cannot be purged', async t => {
  const f = await fixture(t), {paths} = f.goal(), p = f.save('ordinary'), s = f.save('sym'), bad=f.save('damaged');
  appendFileSync(bad,'bad\n'); touch(bad,start); await f.scan(21);
  renameSync(p,p+'.bak'); f.save('ordinary'); rmSync(s); symlinkSync(p,s);
  copyFileSync(paths[1],paths[1]+'.jsonl'); await f.scan(40);
  for (const path of [p,s,bad,...paths]) assert.ok(existsSync(path),path);
});
test('restart after a real process exit during unlink resumes only the original unit', async t => {
  const f = await fixture(t), {requestId} = f.goal();
  await f.scan(21); await f.close();
  const backend = new URL('../source/backend/',import.meta.url);
  const child = spawnSync(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    import {CoordinatorState} from '${backend}coordinator-state.ts';
    import {PiSessionIndex} from '${backend}pi-session-index.ts';
    const dir=process.argv[1], db=await CoordinatorState.open(dir+'/db');
    const unlink=fs.unlinkSync;
    fs.unlinkSync=path=>{unlink(path); if(path.includes('.floor-')) process.exit(73)};
    syncBuiltinESMExports();
    await db.history.sweep(new PiSessionIndex(dir),()=>false,()=>${start+31*day});`,f.dir]);
  assert.equal(child.status,73,child.stderr.toString());
  assert.equal(readdirSync(f.dir).filter(p=>p.startsWith('.floor-')).length,1);
  await f.reopen(); await f.scan(32);
  assert.equal(f.db.get(requestId),undefined);
  assert.deepEqual(readdirSync(f.dir).sort(),['cache','db']);
});

test('a child resumed during an interrupted detach clears the warning and restores the lead', async t => {
  const f = await fixture(t), {paths} = f.goal(); await f.scan(21); await f.close();
  const backend = new URL('../source/backend/',import.meta.url);
  const child = spawnSync(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    import {CoordinatorState} from '${backend}coordinator-state.ts';
    import {PiSessionIndex} from '${backend}pi-session-index.ts';
    const dir=process.argv[1], db=await CoordinatorState.open(dir+'/db');
    const rename=fs.renameSync;
    fs.renameSync=(src,dst)=>{rename(src,dst); if(dst.includes('.floor-')) process.exit(73)};
    syncBuiltinESMExports();
    await db.history.sweep(new PiSessionIndex(dir),()=>false,()=>${start+31*day});`,f.dir]);
  assert.equal(child.status,73,child.stderr.toString());
  const p=paths.find(p=>existsSync(p));
  appendFileSync(p,'{"type":"message"}\n'); touch(p,start+32*day);
  await f.reopen(); await f.scan(33);
  assert.ok(paths.every(p=>existsSync(p))); assert.equal((await f.state('lead')).expiringSince,null);
});

test('new work during final verification wins and clears the warning', async t => {
  const f=await fixture(t), path=f.save('race'); await f.scan(20);
  const verify=f.index.verifyRetention.bind(f.index);
  f.index.verifyRetention=async row=>{
    const ok=await verify(row);
    appendFileSync(path,'{"type":"message"}\n'); touch(path,start+29*day);
    return ok;
  };
  await f.scan(30); await f.scan(31);
  assert.ok(existsSync(path)); assert.equal((await f.state('race')).expiringSince,null);
});

test('recheck membership, Keep Forever and accepted replies after the last async read', async t => {
  for (const race of ['duplicate','keep','reply']) {
    const f=await fixture(t), {paths}=f.goal(); await f.scan(21);
    const verify=f.index.verifyRetention.bind(f.index);
    let checked=0;
    f.index.verifyRetention=async row=>{
      const ok=await verify(row);
      if (++checked===2) {
        if (race==='duplicate') copyFileSync(paths[0],paths[0]+'.jsonl');
        if (race==='keep') f.db.history.protect(row,true);
        if (race==='reply') f.db.reopenForReply({...f.db.workflow('run'),status:'running'}, {id:'reply',fingerprint:'reply'});
      }
      return ok;
    };
    await f.scan(31);
    assert.equal(checked,2); assert.ok(paths.every(p=>existsSync(p)),race);
    if (race!=='duplicate') assert.equal((await f.state('child')).expiringSince,null);
  }
});

test('defer an open transcript and never purge an active request without a session', async t => {
  const f=await fixture(t), path=f.save('open'), id=f.db.submit(input).request.id;
  const other=f.db.submit({...input,sourceRequestId:'cancel'}).request.id;
  const held=f.save('held'), active=openSync(held,'a');
  f.db.cancel(other);
  try {
    await f.scan(21);
    assert.equal((await f.state('held')).expiringSince,null);
  } finally { closeSync(active); }
  const fd=openSync(path,'a');
  try { await f.scan(32); assert.ok(existsSync(path)); } finally { closeSync(fd); }
  assert.equal(f.db.get(other),undefined); assert.equal(f.db.get(id).status,'queued');
  await f.scan(33); assert.ok(!existsSync(path));
});
// @relation(RF-SWT-FLOOR-187, scope=range_end)
