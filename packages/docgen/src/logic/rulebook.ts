import { compareStrings } from '../util/sort.js';
import type { BehaviourEvidence } from './evidence.js';
import type { LogicProject, UnitKey } from './project.js';
import { rulesOf } from './rules.js';
import type { UnitRules } from './rules.js';

export type StatedRules = Omit<UnitRules, 'decisions'>;

/** Decision rules of every handler, and of the functions handlers call. */
export interface RuleBook {
  /** Entry (`POST /refund`) to the units with rules that it uses, its handler first. */
  readonly entries: readonly { readonly entry: string; readonly units: readonly UnitKey[] }[];
  readonly units: ReadonlyMap<UnitKey, StatedRules>;
  /** Entries whose handler was read and makes no decision of its own or in what it calls directly. */
  readonly without: number;
  /** Entries whose handler could not be read. */
  readonly unread: number;
}

export async function collectRules(project: LogicProject, evidence: BehaviourEvidence): Promise<RuleBook> {
  const read = new Map<UnitKey, StatedRules>();
  const rulesAt = async (key: UnitKey): Promise<StatedRules | undefined> => {
    const known = read.get(key);
    if (known !== undefined) return known;
    const found = await project.unit(key);
    if (found === undefined || found.unit.kind === 'class' || found.unit.kind === 'field' || found.unit.kind === 'constant') return undefined;
    const file = await project.file(found.file);
    if (file === undefined) return undefined;
    const { decisions: _decisions, ...rules } = await rulesOf(project, file, found.unit);
    read.set(key, rules);
    return rules;
  };

  const entries: { entry: string; units: UnitKey[] }[] = [];
  let without = 0;
  for (const [entry, roots] of Object.entries(evidence.entries)) {
    const units: UnitKey[] = [];
    // The handler, what it calls, and what that calls: `refund` behind a service method.
    let frontier: readonly UnitKey[] = roots;
    const seen = new Set<UnitKey>(roots);
    for (let depth = 0; depth < 3; depth += 1) {
      const next: UnitKey[] = [];
      for (const key of frontier) {
        const rules = await rulesAt(key);
        if (rules !== undefined && rules.rules.length > 0) units.push(key);
        for (const dep of evidence.units[key]?.deps ?? []) if (!seen.has(dep)) { seen.add(dep); next.push(dep); }
      }
      frontier = next;
    }
    if (units.length === 0) without += 1;
    else entries.push({ entry, units });
  }
  return {
    entries: entries.sort((a, b) => compareStrings(a.entry, b.entry)),
    units: new Map([...read].filter(([, rules]) => rules.rules.length > 0).sort(([a], [b]) => compareStrings(a, b))),
    without,
    unread: Object.keys(evidence.unread).length,
  };
}
