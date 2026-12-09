import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { execute } from '../src/cli.js';
import { withBench } from '../src/bench/build.js';
import { GENERATIONS, resolveGeneration } from '../src/bench/generations.js';
import { inspectInventory, parseInventory } from '../src/binary/inventory.js';
import { captureRun } from '../src/capture/session.js';
import { coverage } from '../src/cases/coverage.js';
import { roster } from '../src/cases/roster.js';
import { makeCase, sealBody, Vault } from '../src/cases/vault.js';
import { decodeFrame, readFrameAbi } from '../src/evidence/frame.js';
import { assess } from '../src/evidence/verdict.js';

const day = '2026-12-09T00:00:00.000Z';
const hold = Promise.withResolvers();
let legacyBench;
let nextBench;
let legacyLifetime;
let nextLifetime;
const capture = {};
const cases = {};

async function withVault(callback) {
  const root = await mkdtemp(join(tmpdir(), 'vent-generation-'));
  try {
    await callback(new Vault(join(root, 'archive')), root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

before(async () => {
  const readyLegacy = Promise.withResolvers();
  const readyNext = Promise.withResolvers();
  legacyLifetime = withBench(async (bench) => {
    legacyBench = bench;
    readyLegacy.resolve();
    await hold.promise;
  }, { generation: 'legacy' });
  nextLifetime = withBench(async (bench) => {
    nextBench = bench;
    readyNext.resolve();
    await hold.promise;
  }, { generation: 'next' });
  legacyLifetime.catch((error) => readyLegacy.reject(error));
  nextLifetime.catch((error) => readyNext.reject(error));
  await Promise.all([readyLegacy.promise, readyNext.promise]);

  capture['g-legacy-normal'] = await captureRun(legacyBench, 'normal');
  capture['g-legacy-blocked'] = await captureRun(legacyBench, 'blocked');
  capture['g-next-normal'] = await captureRun(nextBench, 'normal');
  capture['g-next-blocked'] = await captureRun(nextBench, 'blocked');
  capture['g-next-bad'] = await captureRun(nextBench, 'blocked',
    { injections: { quality: 'invalid' } });
  capture['g-next-unknown'] = await captureRun(nextBench, 'blocked',
    { injections: { quality: 'unknown' } });
  capture['g-next-basis'] = await captureRun(nextBench, 'blocked',
    { injections: { basis: 'unknown' } });

  const plan = [
    ['g-legacy-normal', 'nursery', 'normal'],
    ['g-legacy-blocked', 'nursery', 'blocked'],
    ['g-next-normal', 'nursery', 'normal'],
    ['g-next-blocked', 'nursery', 'blocked'],
    ['g-next-bad', 'nursery', 'blocked'],
    ['g-next-unknown', 'nursery', 'blocked'],
    ['g-next-basis', 'nursery', 'blocked'],
  ];
  for (const [id, site, condition] of plan) {
    cases[id] = makeCase({ id, site, condition, capture: capture[id], recordedAt: day });
  }
});

after(async () => {
  hold.resolve();
  await Promise.allSettled([legacyLifetime, nextLifetime]);
});

test('generation registry names the two benches and accepts operational aliases', () => {
  assert.equal(resolveGeneration(undefined), 'legacy');
  assert.equal(resolveGeneration(''), 'legacy');
  for (const value of ['legacy', 'old', 'v1', 'gen1', 'first', 'LEGACY']) {
    assert.equal(resolveGeneration(value), 'legacy', value);
  }
  for (const value of ['next', 'new', 'v2', 'gen2', 'second', 'supplier', 'NEXT']) {
    assert.equal(resolveGeneration(value), 'next', value);
  }
  assert.throws(() => resolveGeneration('future'), { code: 'INPUT' });
  assert.equal(GENERATIONS.legacy.policy, 'vent-commissioning/1');
  assert.equal(GENERATIONS.legacy.schema, 'vent-trace/case-1');
  assert.equal(GENERATIONS.next.policy, 'vent-commissioning/2');
  assert.equal(GENERATIONS.next.schema, 'vent-trace/case-2');
  assert.deepEqual(GENERATIONS.legacy.artifacts.map(({ name }) => name),
    ['quiet.so', 'fresh.so', 'controller']);
  assert.deepEqual(GENERATIONS.next.artifacts.map(({ name }) => name),
    ['quiet.so', 'fresh.so', 'controller-next']);
});

test('both benches expose three distinct roles and the shared libraries stay artifact-identical', () => {
  const legacyReport = inspectInventory(legacyBench);
  const nextReport = inspectInventory(nextBench);
  assert.equal(legacyReport.generation, 'legacy');
  assert.equal(nextReport.generation, 'next');
  assert.equal(nextReport.frameAbi, 2);
  assert.deepEqual(legacyReport.images.map(({ role }) => role), ['quiet', 'fresh', 'controller']);
  assert.deepEqual(nextReport.images.map(({ role }) => role), ['quiet', 'fresh', 'controller']);
  const legacyController = legacyReport.images.find(({ role }) => role === 'controller');
  const nextController = nextReport.images.find(({ role }) => role === 'controller');
  assert.equal(legacyController.symbols.find(({ name }) => name === 'live_state').size, '0x28');
  assert.notEqual(legacyController.buildId, nextController.buildId);
  assert.notEqual(legacyController.sha256, nextController.sha256);
  for (const role of ['quiet', 'fresh']) {
    const left = legacyReport.images.find(({ role: r }) => r === role);
    const right = nextReport.images.find(({ role: r }) => r === role);
    assert.equal(left.sha256, right.sha256);
    assert.equal(left.buildId, right.buildId);
  }
  assert.equal(parseInventory(nextBench).length, 3);
});

test('frame decoding keeps ABI-1 readings unchanged and adds quality/basis for ABI-2', () => {
  const legacyRaw = Buffer.from(capture['g-legacy-blocked'].samples[1].raw, 'hex');
  assert.equal(readFrameAbi(legacyRaw), 1);
  const legacySettled = decodeFrame(legacyRaw);
  assert.equal(Object.hasOwn(legacySettled, 'quality'), false);
  assert.equal(Object.hasOwn(legacySettled, 'basis'), false);
  assert.deepEqual(Object.keys(legacySettled).sort(),
    ['ambient', 'duty', 'generation', 'inlet', 'obstructed', 'pointer', 'warmup']);
  assert.equal(legacySettled.obstructed, true);

  const nextRaw = Buffer.from(capture['g-next-blocked'].samples[1].raw, 'hex');
  assert.equal(readFrameAbi(nextRaw), 2);
  const good = decodeFrame(nextRaw);
  assert.equal(good.quality, 'valid');
  assert.equal(good.basis, 'vent-diagnosis/blockage-2');
  assert.deepEqual(Object.keys(good).sort(),
    ['ambient', 'basis', 'duty', 'generation', 'inlet', 'obstructed', 'pointer', 'quality', 'warmup']);

  const bad = decodeFrame(Buffer.from(capture['g-next-bad'].samples[1].raw, 'hex'));
  assert.equal(bad.quality, 'invalid');
  const unknown = decodeFrame(Buffer.from(capture['g-next-unknown'].samples[1].raw, 'hex'));
  assert.equal(unknown.quality, 'unknown');
  const basis = decodeFrame(Buffer.from(capture['g-next-basis'].samples[1].raw, 'hex'));
  assert.equal(basis.basis, 'unrecognized:0x007f');

  const bogusQuality = Buffer.alloc(40);
  bogusQuality.writeUInt32LE(0x544e4556, 0);
  bogusQuality.writeUInt16LE(2, 4);
  bogusQuality.writeUInt16LE(40, 6);
  bogusQuality.writeUInt16LE(9, 28);
  bogusQuality.writeBigUInt64LE(0x1000n, 32);
  assert.throws(() => decodeFrame(bogusQuality), { code: 'FRAME' });

  const bogusAbi = Buffer.alloc(40);
  bogusAbi.writeUInt32LE(0x544e4556, 0);
  bogusAbi.writeUInt16LE(9, 4);
  bogusAbi.writeUInt16LE(40, 6);
  bogusAbi.writeBigUInt64LE(0x1000n, 32);
  assert.throws(() => decodeFrame(bogusAbi), { code: 'FRAME' });
  assert.throws(() => readFrameAbi(Buffer.alloc(32)), { code: 'FRAME' });
});

test('legacy trials keep the originally published scope and exact conclusions', () => {
  assert.deepEqual(assess(capture['g-legacy-normal'], 'nursery', 'normal'), {
    policy: 'vent-commissioning/1', outcome: 'accepted', concerns: [],
  });
  assert.deepEqual(assess(capture['g-legacy-blocked'], 'nursery', 'blocked'), {
    policy: 'vent-commissioning/1', outcome: 'expected-reserve', concerns: [],
  });
  const residence = assess(capture['g-legacy-normal'], 'residence', 'normal');
  assert.equal(residence.outcome, 'review');
  assert.deepEqual(residence.concerns, [{
    code: 'SETTLED_DUTY', phase: 2, expected: [36, 52], observed: 35,
  }]);
  assert.deepEqual(Object.keys(cases['g-legacy-normal'].verdict).sort(), ['concerns', 'outcome', 'policy']);
  assert.equal(cases['g-legacy-normal'].schema, 'vent-trace/case-1');
  assert.equal(cases['g-legacy-blocked'].verdict.diagnostic, undefined);
});

test('next-generation records distinguish confirmed blockage, unreliable quality, missing quality and unknown basis', () => {
  assert.equal(cases['g-next-normal'].schema, 'vent-trace/case-2');
  assert.equal(cases['g-next-normal'].verdict.policy, 'vent-commissioning/2');
  assert.equal(cases['g-next-normal'].verdict.outcome, 'accepted');
  assert.deepEqual(cases['g-next-normal'].verdict.diagnostic, {
    basis: 'vent-diagnosis/blockage-2',
    basisRecognized: true,
    quality: 'valid',
    qualityReported: true,
    blockageObserved: false,
    reserveUsed: false,
    missingEvidence: [],
  });

  const blocked = cases['g-next-blocked'].verdict;
  assert.equal(blocked.outcome, 'expected-reserve');
  assert.deepEqual(blocked.concerns, []);
  assert.equal(blocked.diagnostic.blockageObserved, true);
  assert.equal(blocked.diagnostic.reserveUsed, true);
  assert.deepEqual(blocked.diagnostic.missingEvidence, []);

  const bad = cases['g-next-bad'].verdict;
  assert.equal(bad.outcome, 'review');
  assert.deepEqual(bad.concerns, [{
    code: 'SETTLED_QUALITY', phase: 2, expected: 'valid', observed: 'invalid',
  }]);
  assert.equal(bad.diagnostic.quality, 'invalid');
  assert.equal(bad.diagnostic.reserveUsed, true);
  assert.deepEqual(bad.diagnostic.missingEvidence, ['observation-quality']);

  const unknown = cases['g-next-unknown'].verdict;
  assert.equal(unknown.outcome, 'review');
  assert.deepEqual(unknown.concerns, [{
    code: 'SETTLED_QUALITY', phase: 2, expected: 'valid', observed: 'unknown',
  }]);
  assert.equal(unknown.diagnostic.qualityReported, false);
  assert.deepEqual(unknown.diagnostic.missingEvidence, ['observation-quality']);

  const basis = cases['g-next-basis'].verdict;
  assert.equal(basis.outcome, 'review');
  assert.deepEqual(basis.concerns, [{
    code: 'SETTLED_DIAGNOSTIC_BASIS', phase: 2,
    expected: 'vent-diagnosis/blockage-2', observed: 'unrecognized:0x007f',
  }]);
  assert.equal(basis.diagnostic.basisRecognized, false);
  assert.deepEqual(basis.diagnostic.missingEvidence, ['recognized-diagnostic-basis']);

  // The actual reserve strategy is always recorded even when the new quality
  // acceptance item cannot be credited.
  for (const id of ['g-next-bad', 'g-next-unknown', 'g-next-basis']) {
    const settled = cases[id].capture.samples[1];
    assert.equal(settled.provider.role, 'controller');
    assert.equal(settled.provider.symbol, 'local_reserve');
    assert.equal(settled.readings.obstructed, true);
  }
});

test('mixed-generation archive keeps each scope separate in coverage and roster', async () => {
  await withVault(async (vault) => {
    for (const body of Object.values(cases)) await vault.insert(body);
    assert.deepEqual(await vault.get('g-next-bad'), cases['g-next-bad']);

    const legacyReport = await coverage(vault, { anchor: 'g-legacy-normal' });
    assert.deepEqual(legacyReport.scope, {
      generation: 'legacy', policy: 'vent-commissioning/1', schema: 'vent-trace/case-1',
    });
    assert.equal(legacyReport.scanned, 7);
    assert.equal(legacyReport.completeScan, true);
    assert.equal(legacyReport.disposition, 'incomplete');
    assert.deepEqual(legacyReport.unreadable, []);
    assert.deepEqual(legacyReport.unrecognized, []);
    assert.equal(legacyReport.excluded.length, 5);
    assert.ok(legacyReport.excluded.every((entry) => entry.reason === 'different-image-set'));
    const legacyNormal = legacyReport.obligations
      .find((o) => o.site === 'nursery' && o.condition === 'normal');
    assert.deepEqual(legacyNormal.completed, ['g-legacy-normal']);
    assert.equal(legacyNormal.disposition, 'covered');
    const legacyBlocked = legacyReport.obligations
      .find((o) => o.site === 'nursery' && o.condition === 'blocked');
    assert.deepEqual(legacyBlocked.completed, ['g-legacy-blocked']);
    assert.equal(legacyBlocked.disposition, 'covered');
    assert.equal(legacyReport.obligations.filter((o) => o.disposition === 'covered').length, 2);

    const nextReport = await coverage(vault, { anchor: 'g-next-normal' });
    assert.deepEqual(nextReport.scope, {
      generation: 'next', policy: 'vent-commissioning/2', schema: 'vent-trace/case-2',
    });
    assert.equal(nextReport.disposition, 'incomplete');
    assert.equal(nextReport.excluded.length, 2);
    assert.ok(nextReport.excluded.every((entry) => entry.reason === 'different-image-set'));
    const nextNormal = nextReport.obligations
      .find((o) => o.site === 'nursery' && o.condition === 'normal');
    assert.deepEqual(nextNormal.completed, ['g-next-normal']);
    const nextBlocked = nextReport.obligations
      .find((o) => o.site === 'nursery' && o.condition === 'blocked');
    assert.deepEqual(nextBlocked.completed, ['g-next-blocked']);
    assert.deepEqual(nextBlocked.underReview.sort(),
      ['g-next-bad', 'g-next-basis', 'g-next-unknown']);
    assert.equal(nextBlocked.disposition, 'review');

    const duty = await roster(vault);
    assert.equal(duty.summary.needsReverification, 3);
    const queue = duty.items.filter((item) => item.needsReverification)
      .map((item) => [item.id, item.class]);
    assert.deepEqual(queue.sort(), [
      ['g-next-bad', 'observation-unreliable'],
      ['g-next-basis', 'unrecognized-basis'],
      ['g-next-unknown', 'quality-unavailable'],
    ].sort());
    const nextOnly = await roster(vault, { generation: 'next' });
    assert.equal(nextOnly.items.length, 5);
  });
});

test('sealed reports with an unrecognized diagnostic basis show the missing evidence; tampering stays fatal', async () => {
  await withVault(async (vault) => {
    await mkdir(vault.root, { recursive: true, mode: 0o700 });
    const foreign = {
      schema: 'vent-trace/case-9',
      id: 'foreign-basis',
      site: 'nursery',
      condition: 'blocked',
      recordedAt: day,
      capture: { termination: { code: 0, signal: null }, elapsedMs: 1, samples: [] },
      verdict: { policy: 'vent-diagnosis/blockage-9', outcome: 'review', concerns: [] },
    };
    await writeFile(vault.path('foreign-basis'), sealBody(foreign));

    await assert.rejects(vault.get('foreign-basis'), { code: 'EVIDENCE' });
    const inspection = await vault.inspect('foreign-basis');
    assert.equal(inspection.kind, 'unrecognized-basis');
    assert.equal(inspection.report.status, 'unrecognized-diagnostic-basis');
    assert.equal(inspection.report.recognized, false);
    assert.equal(inspection.report.diagnosticBasis, 'vent-diagnosis/blockage-9');
    assert.ok(inspection.report.missingEvidence.includes('recognized-diagnostic-basis'));
    assert.ok(inspection.report.missingEvidence.includes('frame-evidence'));
    const listing = await vault.list({ limit: 100 });
    assert.deepEqual(listing.items.find((item) => item.id === 'foreign-basis').unrecognized, {
      status: 'unrecognized-diagnostic-basis',
      diagnosticBasis: 'vent-diagnosis/blockage-9',
      missingEvidence: ['recognized-diagnostic-basis', 'blockage-attribution', 'frame-evidence'],
    });

    await vault.insert(cases['g-next-blocked']);
    await vault.insert(cases['g-next-normal']);
    const target = vault.path('g-next-normal');
    const tampered = JSON.parse(await readFile(target, 'utf8'));
    tampered.body.recordedAt = '2026-12-09T00:00:01.000Z';
    await writeFile(target, JSON.stringify(tampered));
    await assert.rejects(vault.inspect('g-next-normal'), { code: 'EVIDENCE', message: /seal/ });
    const afterTamper = await vault.list({ limit: 100 });
    assert.deepEqual(afterTamper.items.find((item) => item.id === 'g-next-normal'),
      { id: 'g-next-normal', unreadable: 'EVIDENCE' });
    const report = await coverage(vault, { anchor: 'g-next-blocked' });
    assert.deepEqual(report.unreadable, [{ id: 'g-next-normal', error: 'EVIDENCE' }]);
    assert.equal(report.disposition, 'undetermined');
  });
});

test('CLI runs the selected generation and exposes the gap queue through commands', async () => {
  const root = await mkdtemp(join(tmpdir(), 'vent-generation-cli-'));
  try {
    const store = join(root, 'archive');
    const flagged = await execute(['run', '--store', store, '--id', 'cli-unknown',
      '--site', 'nursery', '--condition', 'blocked', '--generation', 'next', '--quality', 'unknown']);
    assert.equal(flagged.verdict.outcome, 'review');
    assert.equal(flagged.verdict.diagnostic.quality, 'unknown');
    const shown = await execute(['show', '--store', store, '--id', 'cli-unknown']);
    assert.deepEqual(shown, flagged);

    const aliasRun = await execute(['run', '--store', store, '--id', 'cli-alias',
      '--site', 'nursery', '--condition', 'normal', '--generation', 'new']);
    assert.equal(aliasRun.verdict.policy, 'vent-commissioning/2');
    assert.equal(aliasRun.verdict.outcome, 'accepted');

    const rosterReport = await execute(['roster', '--store', store]);
    assert.ok(rosterReport.items.some((item) => item.id === 'cli-unknown' &&
      item.class === 'quality-unavailable' && item.needsReverification));
    const dutyReport = await execute(['duty', '--store', store, '--generation', 'next']);
    assert.ok(dutyReport.items.some((item) => item.id === 'cli-unknown'));

    const inventory = await execute(['inventory', '--generation', 'next']);
    assert.equal(inventory.generation, 'next');
    assert.equal(inventory.images.length, 3);

    await assert.rejects(execute(['run', '--store', store, '--id', 'cli-bad-gen',
      '--site', 'nursery', '--condition', 'normal', '--generation', 'bogus']), { code: 'INPUT' });
    await assert.rejects(execute(['show', '--store', store, '--id', 'missing-cli']), { code: 'NOT_FOUND' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
