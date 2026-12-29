/**
 * ig-plan-file.mjs
 * Reads the four-week Instagram plan (plan.json, next to the metrics database).
 * ig-plan.mjs writes it; photo day and the Reel kits only read it.
 *
 * Reading never throws: a missing or damaged plan must not stop a photo day or a kit
 * run. They get the reason to log, and make their own pick.
 */

import fs from 'fs';
import path from 'path';
import { resolveDataDir } from './ig-data-dir.mjs';

export const PLAN_VERSION = 1;

/** Does not create the folder, so a dry run leaves nothing behind. */
export const planPath = () => path.join(resolveDataDir(), 'plan.json');

const isText = (v) => typeof v === 'string' && v !== '';
const isSlot = (s) => [s?.id, s?.day, s?.kind, s?.ideaId].every(isText);
const isWeek = (w) => isText(w?.start) && Array.isArray(w.slots) && w.slots.every(isSlot);
const isPlan = (p) => p?.version === PLAN_VERSION && Array.isArray(p.weeks) && p.weeks.every(isWeek);

/** { plan, problem, damaged }: either the plan, or null and the reason why. */
export function readPlan(file = planPath()) {
  try {
    const plan = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (isPlan(plan)) return { plan, problem: null, damaged: false };
    return { plan: null, problem: 'plan.json does not have the expected shape', damaged: true };
  } catch (err) {
    if (err.code === 'ENOENT') return { plan: null, problem: 'there is no plan.json yet', damaged: false };
    return { plan: null, problem: `plan.json cannot be read: ${err.message}`, damaged: true };
  }
}

/** The slot of one day (YYYY-MM-DD, São Paulo) and kind ("static" or "reel"), or null. */
export function plannedSlot(plan, day, kind) {
  const slots = (plan?.weeks ?? []).flatMap((w) => w.slots);
  return slots.find((s) => s.day === day && s.kind === kind) ?? null;
}

/** Written beside the target and renamed, so a reader never sees half a file. */
export function saveJson(file, value) {
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}
