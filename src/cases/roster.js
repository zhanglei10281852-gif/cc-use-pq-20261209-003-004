import { resolveGeneration } from '../bench/generations.js';

// The duty roster is the operational view of the archive: every trial that
// cannot be confirmed under its own qualification scope is listed with the
// exact gap class and missing evidence. Legacy records are complete under the
// original scope (they simply predate the quality item); second-generation
// records with unreliable/unknown quality or an unrecognized basis stay in
// the re-verification queue instead of being reported as normal.

export const ROSTER_CLASSES = Object.freeze({
  'confirmed-normal': 'Normal condition confirmed under the record scope',
  'confirmed-blocked-reserve': 'Blockage observed and the built-in reserve strategy was accepted',
  'manual-review': 'Verdict is review for a rule mismatch',
  'observation-unreliable': 'Firmware reported the blockage observations as unreliable',
  'quality-unavailable': 'Observation quality signal was unavailable or unknown',
  'unrecognized-basis': 'The reported diagnostic basis cannot be confirmed',
  unreadable: 'Archive could not be read or verified',
});

export function classifyBody(body) {
  const generation = body.verdict.generation ?? 'legacy';
  const diagnostic = body.verdict.diagnostic ?? null;
  if (body.verdict.outcome === 'review') {
    if (diagnostic && diagnostic.basisRecognized === false) return 'unrecognized-basis';
    if (diagnostic?.quality === 'invalid') return 'observation-unreliable';
    if (diagnostic?.quality === 'unknown') return 'quality-unavailable';
    return 'manual-review';
  }
  if (body.condition === 'blocked') return 'confirmed-blocked-reserve';
  return 'confirmed-normal';
}

export async function roster(vault, { generation } = {}) {
  const wantedGeneration = generation === undefined || generation === '' ? null : resolveGeneration(generation);
  const items = [];
  const counts = { total: 0, needsReverification: 0 };
  const byClass = {};
  const byGeneration = { legacy: { total: 0, review: 0 }, next: { total: 0, review: 0 } };

  let after = '';
  for (;;) {
    const batch = await vault.list({ after, limit: 100 });
    for (const entry of batch.items) {
      counts.total += 1;
      if (entry.unreadable) {
        byClass.unreadable = (byClass.unreadable ?? 0) + 1;
        items.push({
          id: entry.id,
          generation: null,
          class: 'unreadable',
          needsReverification: true,
          error: entry.unreadable,
          reasons: [],
          missingEvidence: [],
        });
        counts.needsReverification += 1;
        continue;
      }
      if (entry.unrecognized) {
        byClass['unrecognized-basis'] = (byClass['unrecognized-basis'] ?? 0) + 1;
        items.push({
          id: entry.id,
          generation: null,
          class: 'unrecognized-basis',
          needsReverification: true,
          diagnosticBasis: entry.unrecognized.diagnosticBasis,
          reasons: ['UNRECOGNIZED_DIAGNOSTIC_BASIS'],
          missingEvidence: entry.unrecognized.missingEvidence,
        });
        counts.needsReverification += 1;
        continue;
      }
      const body = await vault.get(entry.id);
      const gen = body.verdict.generation ?? 'legacy';
      byGeneration[gen].total += 1;
      const classKey = classifyBody(body);
      const needsReverification = body.verdict.outcome === 'review';
      if (needsReverification) {
        counts.needsReverification += 1;
        byGeneration[gen].review += 1;
      }
      byClass[classKey] = (byClass[classKey] ?? 0) + 1;
      if (wantedGeneration && gen !== wantedGeneration) continue;
      items.push({
        id: body.id,
        site: body.site,
        condition: body.condition,
        recordedAt: body.recordedAt,
        generation: gen,
        outcome: body.verdict.outcome,
        class: classKey,
        needsReverification,
        reserveUsed: body.verdict.diagnostic?.reserveUsed ??
          (body.condition === 'blocked' && body.capture.samples[1].provider.symbol === 'local_reserve'),
        reasons: body.verdict.concerns.map((concern) => concern.code),
        missingEvidence: body.verdict.diagnostic?.missingEvidence ?? [],
      });
    }
    if (!batch.next) break;
    after = batch.next;
  }

  return {
    store: vault.root,
    generation: wantedGeneration ?? 'all',
    summary: { ...counts, byClass, byGeneration },
    items: items.filter((item) => !wantedGeneration || item.generation === wantedGeneration ||
      item.class === 'unreadable' || item.class === 'unrecognized-basis'),
  };
}
