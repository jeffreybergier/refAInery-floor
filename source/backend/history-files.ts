import { createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, linkSync, lstatSync, openSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export interface Member {
  key: string; path: string; revision: string; id: string; agent: string | null;
}

// @relation(RF-SW-FLOOR-204, scope=range_start, role=Implementation)
/** External Pi is not a coordinator worker. Defer files with visible open handles
 * or explicit --session selections, in addition to checking the last write. */
export function activeSessions(root: string) {
  const paths = new Set<string>(), selected = new Set<string>(), workspaces = new Set<string>();
  // Without reliable process inspection never authorize native deletion.
  const unknown = () => true;
  if (process.platform !== 'linux') return unknown;
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const dir = `/proc/${pid}`;
      if (statSync(dir).uid !== process.getuid!()) continue;
      const comm = readFileSync(`${dir}/comm`, 'utf8').trim();
      if (!/^(pi\b|node)/i.test(comm)) continue;
      const args = readFileSync(`${dir}/cmdline`, 'utf8').split('\0');
      // An interactive Pi may have resumed a file in memory and closed its fd.
      // If the CLI does not identify it, defer this workspace conservatively.
      const session = args.find((arg,i) => arg && args[i-1] === '--session') ??
        args.find(arg=>arg.startsWith('--session='))?.slice('--session='.length);
      if (session) selected.add(basename(session));
      else if (comm === 'pi') workspaces.add(readlinkSync(`${dir}/cwd`));
      for (const fd of readdirSync(`${dir}/fd`)) {
        try {
          const path = readlinkSync(`${dir}/fd/${fd}`);
          if (path.startsWith(root+'/')) paths.add(path);
        }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      }
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return unknown; }
  }
  return (file: Member, cwd?: string) => paths.has(join(root,file.path)) ||
    (cwd !== undefined && workspaces.has(cwd)) || selected.has(basename(file.path)) ||
    [...selected].some(id => file.id.startsWith(id));
}

export function externalUse(root: string, files: Member[], cwd: Map<string,string>) {
  if (!files.length) return false;
  const active = activeSessions(root);
  return files.some(file => active(file,cwd.get(file.key)));
}

function matches(path: string, file: Member, staged: boolean) {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat) return false;
  const fingerprint = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
  // rename changes ctime; the inode, size and mtime must still match afterwards.
  if (!stat.isFile() || stat.nlink !== 1n || (staged ? !file.revision.startsWith(fingerprint + ':') :
      file.revision !== `${fingerprint}:${stat.ctimeNs}`)) throw Error('Session changed during retention');
  return true;
}

function pinMember(root: string, file: Member, token: string) {
  const { path, key } = file;
  if (realpathSync(root) !== root || !/^[a-f0-9-]{36}$/.test(token) ||
      !/^(?:[^/]+\/)?[^/]+\.jsonl$/.test(path) || path.split('/').some(p => p === '.' || p === '..') ||
      createHash('sha256').update(join(root,path)).digest('hex') !== key) throw Error('Invalid retention member');
  const directory = dirname(join(root,path));
  const dir = openSync(directory, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  const pin = `/proc/self/fd/${dir}`;
  try {
    if (realpathSync(pin) !== directory) throw Error('Session directory changed');
    return { dir, path: join(pin,basename(path)), staged: join(pin,`.floor-${token}-${key}`), file, present: false };
  } catch (error) { closeSync(dir); throw error; }
}

/** A resumed goal wins over an interrupted purge. Put back every still-staged
 * inode without replacing a path that a new writer has already claimed. */
export function restoreMembers(root: string, files: Member[], token: string) {
  for (const file of files) {
    const row = pinMember(root,file,token);
    try {
      if (!matches(row.staged,file,true)) continue;
      linkSync(row.staged,row.path);
      unlinkSync(row.staged);
      fsyncSync(row.dir);
    } finally { closeSync(row.dir); }
  }
}

/** Pin the directory and detach to a private, journaled name before unlinking.
 * Never unlink by the public name after checking it. No await inside the final check. */
export function removeMembers(root: string, files: Member[], token: string, recovering: boolean, begin: () => void) {
  const opened: ReturnType<typeof pinMember>[] = [];
  try {
    for (const file of files) {
      const row = pinMember(root,file,token);
      opened.push(row);
      row.present = matches(row.path, file, false);
      const staged = matches(row.staged, file, true);
      if ((!recovering && (!row.present || staged)) || (row.present && staged)) return false;
    }
    // No deletion intent until every member has passed the same preflight.
    begin();
    for (const row of opened) {
      if (!row.present) continue;
      if (!matches(row.path,row.file,false)) return false;
      renameSync(row.path,row.staged);
      try { if (!matches(row.staged,row.file,true)) return false; }
      catch (error) {
        // Restore a racing replacement without ever clobbering a new writer.
        linkSync(row.staged,row.path); unlinkSync(row.staged); throw error;
      }
      fsyncSync(row.dir);
    }
    for (const row of opened) {
      if (matches(row.staged,row.file,true)) { unlinkSync(row.staged); fsyncSync(row.dir); }
    }
    return true;
  } finally { for (const row of opened) closeSync(row.dir); }
}
// @relation(RF-SW-FLOOR-204, scope=range_end)
