import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { WorkflowCheckpoint } from './agent-workflow.ts';
import type { WebDispatch } from './web-dispatch.ts';
import type { SessionFollowups } from './session-followup.ts';
import type { PiSessionIndex, SessionSummary } from './pi-session-index.ts';
import { activeSessions, externalUse, removeMembers, restoreMembers, type Member } from './history-files.ts';

// @relation(RF-SW-FLOOR-201, scope=range_start, role=Implementation)
export function maintainHistory(dispatch: WebDispatch, index: PiSessionIndex, followups: SessionFollowups, invalidate: () => void) {
  let running: Promise<void> | undefined, closed = false;
  const tick = () => {
    if (closed || running || !dispatch.enabled()) return;
    running = dispatch.history?.()?.sweep(index, (key,id) => closed || !dispatch.enabled() ||
      (id ? !!dispatch.historyBusy?.(id) : followups.status(key)==='running'))
      .catch(() => console.warn('FLOOR: history maintenance deferred'))
      .finally(() => { running = undefined; if (!closed) invalidate(); });
  };
  const timer = setInterval(tick, 3600000).unref();
  tick();
  return async () => { closed = true; clearInterval(timer); await running; };
}
// @relation(RF-SW-FLOOR-201, scope=range_end)

const day = 86_400_000;
const keyOf = (s: SessionSummary) => s.managed ? `goal:${s.managed.requestId}` : `pi:${s.sessionId}`;
type Mark = { unit: string; expiringSince: number | null; keep: number; members: string; intent: string | null };
type Busy = (key: string, requestId?: string) => boolean;
type Job = { id: string; run_id: string | null; status: string; received_at: string; updated_at: string;
  checkpoint: string | null; runStatus: string | null };
const activity = (job: Job) => Math.max(Date.parse(job.received_at), Date.parse(job.updated_at));
const terminal = (job: Job) => ['completed','failed','cancelled','interrupted','blocked'].includes(job.status) && job.runStatus !== 'running';
const jobQuery = `SELECT q.id,q.run_id,q.status,q.received_at,q.updated_at,r.checkpoint,r.status AS runStatus
  FROM requests q LEFT JOIN runs r ON r.id=q.run_id AND r.request_id=q.id`;
export const retryDigest = (...fields: unknown[]) => createHash('sha256').update(JSON.stringify(fields)).digest('hex');

/** Owned by the coordinator's single writer. The manifest is a safety check,
 * not a clock: expiringSince alone starts the ten-day warning. */
export class HistoryRetention {
  private db: DatabaseSync;
  private commit: <T>(operation: () => T) => T;
  private marks = new Map<string, Mark>();
  constructor(db: DatabaseSync, commit: <T>(operation: () => T) => T) {
    this.db = db; this.commit = commit;
    db.exec(`CREATE TABLE IF NOT EXISTS history_retention (
      unit TEXT PRIMARY KEY, expiringSince INTEGER, keep INTEGER NOT NULL, members TEXT NOT NULL, intent TEXT,
      CHECK (keep IN (0,1) AND (keep=0 OR expiringSince IS NULL))) STRICT;
      CREATE TABLE IF NOT EXISTS retired_submissions (
      source TEXT, source_key TEXT, id TEXT, fingerprint TEXT, status TEXT, PRIMARY KEY(source,source_key)) STRICT;`);
    for (const row of db.prepare('SELECT * FROM history_retention').all() as Mark[]) this.marks.set(row.unit,row);
  }

  private save(unit: string, mark?: Mark) {
    this.commit(() => {
      if (mark) this.db.prepare('INSERT OR REPLACE INTO history_retention VALUES (?,?,?,?,?)')
        .run(unit,mark.expiringSince,mark.keep,mark.members,mark.intent);
      else this.db.prepare('DELETE FROM history_retention WHERE unit=?').run(unit);
    });
    if (mark) this.marks.set(unit,mark); else this.marks.delete(unit);
  }

  // @relation(RF-SW-FLOOR-203, scope=range_start, role=Implementation)
  view(session: SessionSummary) {
    const row = this.marks.get(keyOf(session));
    const expiringSince = row?.expiringSince ?? null;
    return { expiringSince, keepForever: !!row?.keep, deleteAt: expiringSince === null ? null : expiringSince + 10*day };
  }

  protect(session: SessionSummary, keep: boolean) {
    const unit = keyOf(session), old = this.marks.get(unit);
    if (!session.sessionId || (session.managed && !session.managed.requestId) || old?.intent) return;
    if (!!old?.keep !== keep) this.save(unit, keep ? { unit, keep: 1, expiringSince: null, members: '[]', intent: null } : undefined);
    return this.view(session);
  }

  /** A managed reply and cancellation of its warning commit together. */
  acceptReply<T>(requestId: string, accept: () => T) {
    const unit = `goal:${requestId}`, mark = this.marks.get(unit);
    if (mark?.intent) throw Error('History removal in progress');
    const result = this.commit(() => {
      const receipt = accept();
      if (mark && !mark.keep) this.db.prepare('DELETE FROM history_retention WHERE unit=?').run(unit);
      return receipt;
    });
    if (mark && !mark.keep) this.marks.delete(unit);
    return result;
  }

  /** Reads can discover a write, but never advance the expiration clock. */
  observe(session: SessionSummary, updatedAt?: string) {
    const unit = keyOf(session), row = this.marks.get(unit);
    if (row && row.expiringSince !== null && !row.intent &&
        (session.modified > row.expiringSince || (updatedAt && Date.parse(updatedAt) > row.expiringSince))) this.save(unit);
  }
  // @relation(RF-SW-FLOOR-203, scope=range_end)

  // @relation(RF-SW-FLOOR-201, scope=range_start, role=Implementation)
  async sweep(index: PiSessionIndex, busy: Busy, clock = Date.now) {
    const sessions = await index.list();
    const jobs = this.db.prepare(jobQuery).all() as Job[];
    const byId = new Map(jobs.map(job => [job.id,job]));
    const bound = new Set<string>(), ambiguous = new Set<string>(), counts = new Map<string,number>();
    let active: ReturnType<typeof activeSessions> | undefined;
    const groups = new Map<string,SessionSummary[]>();
    for (const job of jobs) {
      groups.set(`goal:${job.id}`,[]);
      if (job.checkpoint) for (const a of (JSON.parse(job.checkpoint) as WorkflowCheckpoint).agents ?? []) {
        if (!a.sessionId) continue;
        if (bound.has(a.sessionId)) ambiguous.add(a.sessionId);
        bound.add(a.sessionId);
      }
    }
    for (const s of sessions) {
      counts.set(s.sessionId,(counts.get(s.sessionId) ?? 0)+1);
      const key = keyOf(s);
      if (!s.managed && !bound.has(s.sessionId) && !groups.has(key)) groups.set(key,[]);
      groups.get(key)?.push(s);
    }
    for (const row of this.marks.values()) if (row.intent && row.unit.startsWith('pi:') && !groups.has(row.unit)) groups.set(row.unit,[]);
    for (const [unit,rows] of groups) {
      const job = unit.startsWith('goal:') ? byId.get(unit.slice(5)) : undefined;
      const old = this.marks.get(unit);
      if (old?.keep) continue;
      let latest = job ? activity(job) : 0;
      for (const row of rows) latest = Math.max(latest,row.modified);
      if (!Number.isFinite(latest)) continue;
      if (old && old.expiringSince !== null && latest > old.expiringSince) {
        if (old.intent) {
          try { restoreMembers(index.root, JSON.parse(old.members), old.intent); }
          catch { console.warn('FLOOR: interrupted retention needs reconciliation'); continue; }
        }
        this.save(unit);
        continue;
      }
      if ((job && (!terminal(job) || busy('',job.id))) || rows.some(s => !s.sessionId || counts.get(s.sessionId)! > 1 || busy(s.key))) continue;
      const now = clock();
      if (!old && now-latest < 20*day) continue;
      if (old && (old.expiringSince === null || now-old.expiringSince < 10*day)) continue;
      const members: Member[] = rows.map(s => ({ key:s.key, path:index.retentionPath(s) ?? '', id:s.sessionId,
        revision:s.revision, agent:s.managed?.agentId ?? null })).sort((a,b)=>a.key.localeCompare(b.key));
      if (members.some(m=>!m.path)) continue;
      const files: Member[] = old ? JSON.parse(old.members) : members;
      if (files.some(f=>ambiguous.has(f.id))) continue;
      if (job) {
        const run = job.checkpoint ? JSON.parse(job.checkpoint) as WorkflowCheckpoint : null;
        const agents = run?.agents?.filter(a => a.sessionId) ?? [];
        if ((job.run_id && (!run || run.runId !== job.run_id || run.requestId !== job.id || !Array.isArray(run.agents))) ||
            agents.length !== files.length || rows.some(s=>s.managed?.runId !== job.run_id) ||
            files.some(f=>!agents.some(a=>a.id===f.agent && a.sessionId===f.id && (!a.sessionFile || a.sessionFile===join(index.root,f.path))))) continue;
      }
      // @relation(RF-SW-FLOOR-201, scope=range_end)
      // @relation(RF-SW-FLOOR-202, scope=range_start, role=Implementation)
      if (!old) {
        // Only a known open/selected file defers marking. A Pi process with
        // unknown selection conservatively defers deletion in its workspace.
        if (files.length && files.some(f => (active ??= activeSessions(index.root))(f))) continue;
        this.save(unit,{ unit, expiringSince:now, keep:0, members:JSON.stringify(members), intent:null });
        continue;
      }
      if (old.intent ? members.some(m=>!files.some(f=>f.key===m.key && f.revision===m.revision)) : JSON.stringify(members)!==old.members) {
        if (!old.intent) this.save(unit);
        continue;
      }
      try { await this.purge(index,old,job,rows,files,busy,clock); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code?.startsWith('ERR_SQLITE')) throw error;
        // A writer can still change the inode between asynchronous verification
        // and the pinned filesystem check. Never carry that warning forward.
        if (!old.intent && this.marks.get(unit) === old) this.save(unit);
        console.warn('FLOOR: history removal deferred', code ?? 'file changed');
      }
    }
  }
  // @relation(RF-SW-FLOOR-202, scope=range_end)

  // @relation(RF-SW-FLOOR-204, scope=range_start, role=Implementation)
  private async purge(index: PiSessionIndex, mark: Mark, job: Job | undefined, rows: SessionSummary[], files: Member[], busy: Busy, clock: () => number) {
    const workspaces = new Map(rows.map(s=>[s.key,s.cwd]));
    if (externalUse(index.root,files,workspaces)) return;
    for (const session of rows) if (!await index.verifyRetention(session)) return;
    // A new file can duplicate a binding even when every original inode still
    // matches. Re-enumerate after parsing; never authorize from the old list.
    const currentRows = (await index.freshList()).filter(s => keyOf(s)===mark.unit || files.some(f=>f.id===s.sessionId));
    if (currentRows.length !== rows.length || currentRows.some(s=>!rows.some(r=>r.key===s.key && r.revision===s.revision))) {
      if (this.marks.get(mark.unit)===mark && !mark.intent) this.save(mark.unit);
      return;
    }
    // No asynchronous boundary between this decision, the durable intent and the final commit.
    if (this.marks.get(mark.unit)!==mark || mark.expiringSince===null || clock()-mark.expiringSince<10*day ||
        files.some(f=>busy(f.key)) || externalUse(index.root,files,workspaces)) return;
    if (job) {
      const current = this.db.prepare(jobQuery+' WHERE q.id=?').get(job.id) as Job | undefined;
      if (!current || !terminal(current) || busy('',job.id) || current.updated_at!==job.updated_at || current.checkpoint!==job.checkpoint) return;
    }
    const intent = mark.intent ?? randomUUID();
    if (files.length && !removeMembers(index.root,files,intent,!!mark.intent, () => {
      if (!mark.intent) this.save(mark.unit,{...mark,intent});
    })) return;
    // @relation(RF-SW-FLOOR-204, scope=range_end)
    // @relation(RF-SW-FLOOR-205, scope=range_start, role=Implementation)
    const keys = files.map(f=>f.key);
    index.forget(keys);
    this.commit(() => {
      if (job) {
        const row = this.db.prepare('SELECT * FROM requests WHERE id=?').get(job.id)!;
        if (row.source_key) this.db.prepare('INSERT INTO retired_submissions VALUES(?,?,?,?,?)').run(row.source,row.source_key,job.id,
          retryDigest(row.prompt,row.root_agent,row.priority,row.time_bound,row.thinking_overrides),job.status);
        this.db.prepare('DELETE FROM runs WHERE request_id=?').run(job.id);
        this.db.prepare('DELETE FROM requests WHERE id=?').run(job.id);
      }
      this.db.prepare('DELETE FROM session_reads WHERE key IN (SELECT value FROM json_each(?))').run(JSON.stringify(keys));
      this.db.prepare('DELETE FROM history_retention WHERE unit=?').run(mark.unit);
    });
    this.marks.delete(mark.unit);
  }
  // @relation(RF-SW-FLOOR-205, scope=range_end)
}
