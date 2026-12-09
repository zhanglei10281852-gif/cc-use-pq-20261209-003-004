import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execute } from '../cli.js';
import { sealBody } from '../cases/vault.js';

const directory = await mkdtemp(join(tmpdir(), 'vent-acceptance-'));
const store = join(directory, 'store');

async function trial(id, condition, options = {}) {
  const args = ['run', '--store', store, '--id', id,
    '--site', options.site ?? 'nursery', '--condition', condition];
  if (options.generation) args.push('--generation', options.generation);
  if (options.quality) args.push('--quality', options.quality);
  if (options.basis) args.push('--basis', options.basis);
  return execute(args);
}

function snapshot(body) {
  return {
    id: body.id,
    schema: body.schema,
    generation: body.verdict.generation ?? 'legacy',
    condition: body.condition,
    site: body.site,
    outcome: body.verdict.outcome,
    policy: body.verdict.policy,
    concerns: body.verdict.concerns,
    diagnostic: body.verdict.diagnostic ?? null,
    elapsedMs: body.capture.elapsedMs,
    phases: body.capture.samples.map(({ phase, provider, readings, images, frame, pointer }) => ({
      phase, provider, readings, frame, pointer,
      builds: images.map(({ role, buildId }) => ({ role, buildId })),
    })),
  };
}

try {
  // ---------------------------------------------------------------------------
  // First generation: the originally published acceptance scope is unchanged.
  // ---------------------------------------------------------------------------
  const normal = await trial('normal', 'normal');
  const draft = await trial('draft', 'draft');
  const reserve = await trial('blocked', 'blocked');
  const review = await trial('review', 'normal', { site: 'residence' });
  await trial('repeat', 'normal');
  assert.equal(normal.verdict.outcome, 'accepted');
  assert.equal(draft.verdict.outcome, 'accepted');
  assert.equal(reserve.verdict.outcome, 'expected-reserve');
  assert.equal(review.verdict.outcome, 'review');
  assert.equal(normal.schema, 'vent-trace/case-1');
  assert.equal(reserve.verdict.policy, 'vent-commissioning/1');
  assert.equal(draft.capture.samples[1].provider.role, 'fresh');
  assert.equal(reserve.capture.samples[1].provider.role, 'controller');
  assert.equal(normal.capture.samples[1].images[0].sha256, draft.capture.samples[1].images[0].sha256);
  const recover = await execute(['show', '--store', store, '--id', 'draft']);
  assert.deepEqual(recover, draft);
  const comparisons = [];
  for (const candidate of ['repeat', 'draft', 'review']) {
    comparisons.push(await execute(['compare', '--store', store, '--baseline', 'normal', '--candidate', candidate]));
  }
  assert.deepEqual(comparisons.map(({ result }) => result), ['equivalent', 'incomparable', 'incomparable']);
  const attestation = await execute(['attest', '--store', store, '--id', 'draft']);
  assert.equal(attestation.result, 'confirmed');
  const coverage = await execute(['coverage', '--store', store, '--anchor', 'normal']);
  assert.equal(coverage.disposition, 'incomplete');
  assert.equal(coverage.obligations.filter(({ disposition }) => disposition === 'covered').length, 3);
  const index = await execute(['list', '--store', store, '--limit', '2']);
  assert.equal(index.items.length, 2);
  assert.equal(index.next, 'draft');
  await assert.rejects(trial('normal', 'blocked'), { code: 'CONFLICT' });

  // Old reports looked up by number keep their original conclusion.
  const oldBlockedShow = await execute(['show', '--store', store, '--id', 'blocked']);
  assert.equal(oldBlockedShow.verdict.policy, 'vent-commissioning/1');
  assert.equal(oldBlockedShow.verdict.outcome, 'expected-reserve');
  assert.deepEqual(oldBlockedShow.verdict.concerns, []);
  assert.equal(oldBlockedShow.verdict.diagnostic, undefined);

  // ---------------------------------------------------------------------------
  // Second generation: the same normal and blocked conditions run against the
  // supplier firmware, including the two quality/basis gap scenarios.
  // ---------------------------------------------------------------------------
  const nextNormal = await trial('next-normal', 'normal', { generation: 'next' });
  const nextBlocked = await trial('next-blocked', 'blocked', { generation: 'next' });
  const nextUnreliable = await trial('next-quality-invalid', 'blocked',
    { generation: 'next', quality: 'invalid' });
  const nextUnknown = await trial('next-quality-unknown', 'blocked',
    { generation: 'next', quality: 'unknown' });
  const nextBasisUnknown = await trial('next-basis-unknown', 'blocked',
    { generation: 'next', basis: 'unknown' });

  assert.equal(nextNormal.schema, 'vent-trace/case-2');
  assert.equal(nextNormal.verdict.policy, 'vent-commissioning/2');
  assert.equal(nextNormal.verdict.outcome, 'accepted');
  assert.equal(nextNormal.capture.samples[1].readings.quality, 'valid');
  assert.equal(nextNormal.capture.samples[1].readings.basis, 'vent-diagnosis/blockage-2');
  assert.equal(Object.hasOwn(nextNormal.capture.samples[1].readings, 'frameAbi'), false);
  assert.deepEqual(Object.keys(normal.capture.samples[1].readings).sort(),
    ['ambient', 'duty', 'generation', 'inlet', 'obstructed', 'warmup']);

  // Confirmed blockage on the new firmware: reserve strategy plus valid
  // observations satisfies the new quality acceptance item.
  assert.equal(nextBlocked.verdict.outcome, 'expected-reserve');
  assert.equal(nextBlocked.capture.samples[1].provider.role, 'controller');
  assert.equal(nextBlocked.capture.samples[1].provider.symbol, 'local_reserve');
  assert.equal(nextBlocked.verdict.diagnostic.blockageObserved, true);
  assert.equal(nextBlocked.verdict.diagnostic.reserveUsed, true);
  assert.equal(nextBlocked.verdict.diagnostic.quality, 'valid');
  assert.equal(nextBlocked.verdict.diagnostic.basisRecognized, true);
  assert.deepEqual(nextBlocked.verdict.diagnostic.missingEvidence, []);
  const nextAttestation = await execute(['attest', '--store', store, '--id', 'next-blocked']);
  assert.equal(nextAttestation.result, 'confirmed');

  // Reserve is visibly in use, but unreliable observations cannot satisfy the
  // new quality item: the trial stays in the re-verification queue.
  assert.equal(nextUnreliable.verdict.outcome, 'review');
  assert.equal(nextUnreliable.capture.samples[1].provider.symbol, 'local_reserve');
  assert.equal(nextUnreliable.verdict.diagnostic.reserveUsed, true);
  assert.equal(nextUnreliable.verdict.diagnostic.quality, 'invalid');
  assert.ok(nextUnreliable.verdict.concerns.some((c) =>
    c.code === 'SETTLED_QUALITY' && c.expected === 'valid' && c.observed === 'invalid'));
  assert.ok(nextUnreliable.verdict.diagnostic.missingEvidence.includes('observation-quality'));
  const shownUnreliable = await execute(['show', '--store', store, '--id', 'next-quality-invalid']);
  assert.deepEqual(shownUnreliable, nextUnreliable);

  // Quality signal unavailable/unknown at a blocked checkpoint is the other
  // gap class and must also demand re-verification.
  assert.equal(nextUnknown.verdict.outcome, 'review');
  assert.equal(nextUnknown.verdict.diagnostic.quality, 'unknown');
  assert.equal(nextUnknown.verdict.diagnostic.qualityReported, false);
  assert.ok(nextUnknown.verdict.concerns.some((c) => c.code === 'SETTLED_QUALITY' && c.observed === 'unknown'));
  assert.ok(nextUnknown.verdict.diagnostic.missingEvidence.includes('observation-quality'));

  // An unrecognized diagnostic caliber is its own class; the report names the
  // evidence that cannot be confirmed.
  assert.equal(nextBasisUnknown.verdict.outcome, 'review');
  assert.equal(nextBasisUnknown.verdict.diagnostic.basisRecognized, false);
  assert.equal(nextBasisUnknown.verdict.diagnostic.basis, 'unrecognized:0x007f');
  assert.ok(nextBasisUnknown.verdict.concerns.some((c) => c.code === 'SETTLED_DIAGNOSTIC_BASIS'));
  assert.ok(nextBasisUnknown.verdict.diagnostic.missingEvidence
    .includes('recognized-diagnostic-basis'));
  const shownBasis = await execute(['show', '--store', store, '--id', 'next-basis-unknown']);
  assert.ok(shownBasis.verdict.diagnostic.missingEvidence.length > 0);

  // A sealed report from a caliber the project does not register is still
  // readable via show and explicitly lists the missing evidence.
  const foreignBody = {
    schema: 'vent-trace/case-9',
    id: 'foreign-basis',
    site: 'nursery',
    condition: 'blocked',
    recordedAt: '2026-12-09T00:00:00.000Z',
    capture: { termination: { code: 0, signal: null }, elapsedMs: 1, samples: [] },
    verdict: { policy: 'vent-diagnosis/blockage-9', outcome: 'review', concerns: [] },
  };
  await writeFile(join(store, 'foreign-basis.json'), sealBody(foreignBody));
  const foreignShow = await execute(['show', '--store', store, '--id', 'foreign-basis']);
  assert.equal(foreignShow.status, 'unrecognized-diagnostic-basis');
  assert.equal(foreignShow.recognized, false);
  assert.ok(foreignShow.missingEvidence.includes('recognized-diagnostic-basis'));

  // ---------------------------------------------------------------------------
  // Queries keep each generation inside its own qualification scope.
  // ---------------------------------------------------------------------------
  const legacyCoverageMixed = await execute(['coverage', '--store', store, '--anchor', 'normal']);
  assert.equal(legacyCoverageMixed.scope.generation, 'legacy');
  assert.equal(legacyCoverageMixed.scope.policy, 'vent-commissioning/1');
  assert.equal(legacyCoverageMixed.disposition, 'incomplete');
  assert.equal(legacyCoverageMixed.obligations.filter(({ disposition }) => disposition === 'covered').length, 3);
  assert.ok(legacyCoverageMixed.excluded.every((entry) => entry.reason === 'different-image-set'));
  assert.ok(legacyCoverageMixed.unrecognized.some((entry) => entry.id === 'foreign-basis'));

  const nextCoverage = await execute(['coverage', '--store', store, '--anchor', 'next-normal']);
  assert.equal(nextCoverage.scope.generation, 'next');
  assert.equal(nextCoverage.scope.policy, 'vent-commissioning/2');
  assert.equal(nextCoverage.disposition, 'incomplete');
  assert.ok(nextCoverage.excluded.some((entry) => entry.id === 'normal' &&
    entry.reason === 'different-image-set'));
  const nextNormalSlot = nextCoverage.obligations
    .find(({ site, condition }) => site === 'nursery' && condition === 'normal');
  assert.deepEqual(nextNormalSlot.completed, ['next-normal']);
  assert.equal(nextNormalSlot.disposition, 'covered');
  const nextBlockedSlot = nextCoverage.obligations
    .find(({ site, condition }) => site === 'nursery' && condition === 'blocked');
  assert.deepEqual(nextBlockedSlot.completed, ['next-blocked']);
  assert.deepEqual(nextBlockedSlot.underReview.sort(),
    ['next-basis-unknown', 'next-quality-invalid', 'next-quality-unknown'].sort());
  assert.equal(nextBlockedSlot.disposition, 'review');

  const roster = await execute(['roster', '--store', store]);
  const queueIds = roster.items.filter((item) => item.needsReverification).map((item) => item.id).sort();
  assert.deepEqual(queueIds, ['foreign-basis', 'next-basis-unknown', 'next-quality-invalid',
    'next-quality-unknown', 'review'].sort());
  const badRoster = roster.items.find((item) => item.id === 'next-quality-invalid');
  assert.equal(badRoster.class, 'observation-unreliable');
  assert.ok(badRoster.missingEvidence.includes('observation-quality'));
  const basisRoster = roster.items.find((item) => item.id === 'next-basis-unknown');
  assert.equal(basisRoster.class, 'unrecognized-basis');

  const finalIndex = await execute(['list', '--store', store, '--limit', '100']);
  assert.equal(finalIndex.items.length, 11);

  console.log(JSON.stringify({
    trials: [normal, draft, reserve, review].map(snapshot),
    nextTrials: [nextNormal, nextBlocked, nextUnreliable, nextUnknown, nextBasisUnknown].map(snapshot),
    foreignReport: foreignShow,
    comparisons,
    attestation,
    nextAttestation,
    coverage,
    legacyCoverageMixed,
    nextCoverage,
    roster: { summary: roster.summary, items: roster.items },
    index,
    finalIndex,
  }));
} finally {
  await rm(directory, { recursive: true, force: true });
}
