/**
 * publish-attempts.mjs
 * What publish-approved.mjs remembers between runs: a container Instagram is still
 * processing, or a publish that was under way when a run ended. One record per Notion
 * card, in a JSON file in the data folder (see ig-data-dir.mjs) so a deploy keeps it.
 */

import fs from 'fs';
import path from 'path';
import { resolveDataDir } from './ig-data-dir.mjs';

const LOCK_STALE_MS = 20 * 60_000;   // longer than any run: one waits at most 5 minutes for a video

function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/** A lock left by a killed run, or by one that has been going for far too long. */
function isStale(file, now) {
  try {
    const { pid, at } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return !isAlive(pid) || now - at > LOCK_STALE_MS;
  } catch {
    // Unreadable: either being written this very moment or damaged. Age decides.
    try { return now - fs.statSync(file).mtimeMs > LOCK_STALE_MS; } catch { return true; }
  }
}

/**
 * Runs `task` unless another publisher run is active, in which case it returns
 * { ran: false }. Two runs at once could both pick the same approved card.
 */
export async function withPublishLock(task, { file = path.join(resolveDataDir(), 'publish.lock'), now = Date.now } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const take = () => fs.writeFileSync(file, JSON.stringify({ pid: process.pid, at: now() }), { flag: 'wx', mode: 0o600 });
  try {
    take();
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (!isStale(file, now())) return { ran: false };
    fs.rmSync(file, { force: true });
    try { take(); } catch (again) { if (again.code === 'EEXIST') return { ran: false }; throw again; }
  }
  try {
    return { ran: true, result: await task() };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

/**
 * @param {string} [file]
 * @returns {{ list(): object[], save(record: { cardId: string }): void, remove(cardId: string): void }}
 */
export function createAttemptStore(file = path.join(resolveDataDir(), 'publish-attempts.json')) {
  // A damaged file is an error, never an empty list: forgetting an unfinished publish
  // is how a card gets sent twice or left waiting for good.
  const list = () => {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') return [];
      throw e;
    }
    try {
      const records = JSON.parse(raw);
      if (!Array.isArray(records)) throw new Error('not a list');
      return records;
    } catch (e) {
      throw new Error(`${file} (publish-attempts) is unreadable: ${e.message}`);
    }
  };

  // Write beside the file and rename, so a killed run cannot leave half a file.
  const write = (records) => {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(records, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  };
  const others = (cardId) => list().filter((r) => r.cardId !== cardId);

  return {
    list,
    save: (record) => write([...others(record.cardId), record]),
    remove: (cardId) => write(others(cardId)),
  };
}
