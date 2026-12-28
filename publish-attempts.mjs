/**
 * publish-attempts.mjs
 * What publish-approved.mjs remembers between runs: a container Instagram is still
 * processing, or a publish that was under way when a run ended. One record per Notion
 * card, in a JSON file in the data folder (see ig-data-dir.mjs) so a deploy keeps it.
 */

import fs from 'fs';
import path from 'path';
import { resolveDataDir } from './ig-data-dir.mjs';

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
