/**
 * ig-data-dir.mjs
 * Where the Instagram pipeline keeps data that must survive a deploy: the metrics
 * database, publish attempts and cost log. It sits OUTSIDE the git checkout on the VPS,
 * because other jobs run `git reset --hard` there and a fresh clone would start empty.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const VPS_HOME = '/home/ubuntu';

/**
 * Path of the data folder, without creating it.
 * @param {Record<string, string|undefined>} [env]
 * @param {(p: string) => boolean} [exists]
 */
export function resolveDataDir(env = process.env, exists = fs.existsSync) {
  if (env.IG_DATA_DIR) return env.IG_DATA_DIR;
  if (exists(VPS_HOME)) return `${VPS_HOME}/ig-data`;
  return path.join(__dirname, 'infra', 'ig-data');   // local runs: gitignored
}

/** The data folder, created on first use and readable only by its owner. */
export function igDataDir() {
  const dir = resolveDataDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
