import { need } from '../error.js';

// Two self-built diagnostic benches coexist during the phased upgrade.
// `legacy` is the originally published controller plus the two profile
// libraries, interpreted under the original acceptance scope. `next` is the
// supplier-delivered firmware generation whose frame additionally reports
// whether the observations behind the blockage judgement are valid and which
// diagnostic basis (诊断口径) produced the report.

export const LEGACY = 'legacy';
export const NEXT = 'next';

const legacyArtifacts = Object.freeze([
  { name: 'quiet.so', source: 'quiet.c', flags: ['-shared', '-fPIC'], role: 'quiet' },
  { name: 'fresh.so', source: 'fresh.c', flags: ['-shared', '-fPIC'], role: 'fresh' },
  { name: 'controller', source: 'controller.c', flags: ['-fPIE', '-pie'], role: 'controller', linkDl: true },
]);

const nextArtifacts = Object.freeze([
  { name: 'quiet.so', source: 'quiet.c', flags: ['-shared', '-fPIC'], role: 'quiet' },
  { name: 'fresh.so', source: 'fresh.c', flags: ['-shared', '-fPIC'], role: 'fresh' },
  { name: 'controller-next', source: 'controller_next.c', flags: ['-fPIE', '-pie'], role: 'controller', linkDl: true },
]);

const legacySymbols = Object.freeze({
  controller: Object.freeze([
    { name: 'live_state', type: 'object' },
    { name: 'local_reserve', type: 'function' },
  ]),
  fresh: Object.freeze([{ name: 'fresh_profile', type: 'function' }]),
  quiet: Object.freeze([{ name: 'quiet_profile', type: 'function' }]),
});

const nextSymbols = Object.freeze({
  controller: Object.freeze([
    { name: 'live_state', type: 'object' },
    { name: 'local_reserve', type: 'function' },
  ]),
  fresh: Object.freeze([{ name: 'fresh_profile', type: 'function' }]),
  quiet: Object.freeze([{ name: 'quiet_profile', type: 'function' }]),
});

export const GENERATIONS = Object.freeze({
  [LEGACY]: Object.freeze({
    id: LEGACY,
    title: 'First-generation VentTrace commissioning bench',
    policy: 'vent-commissioning/1',
    schema: 'vent-trace/case-1',
    frameAbi: 1,
    frameWidth: 40,
    qualityReporting: false,
    diagnosticBasis: 'vent-diagnosis/blockage-1',
    artifacts: legacyArtifacts,
    symbols: legacySymbols,
  }),
  [NEXT]: Object.freeze({
    id: NEXT,
    title: 'Second-generation supplier firmware bench with observation quality',
    policy: 'vent-commissioning/2',
    schema: 'vent-trace/case-2',
    frameAbi: 2,
    frameWidth: 40,
    qualityReporting: true,
    diagnosticBasis: 'vent-diagnosis/blockage-2',
    artifacts: nextArtifacts,
    symbols: nextSymbols,
  }),
});

const GENERATION_ALIASES = Object.freeze({
  legacy: LEGACY,
  old: LEGACY,
  first: LEGACY,
  gen1: LEGACY,
  g1: LEGACY,
  v1: LEGACY,
  'generation-1': LEGACY,
  'generation1': LEGACY,
  one: LEGACY,
  next: NEXT,
  new: NEXT,
  second: NEXT,
  gen2: NEXT,
  g2: NEXT,
  v2: NEXT,
  'generation-2': NEXT,
  'generation2': NEXT,
  supplier: NEXT,
  firmware: NEXT,
  two: NEXT,
});

export function resolveGeneration(value) {
  if (value === undefined || value === null || value === '') return LEGACY;
  if (typeof value !== 'string') {
    throw new Error('Invalid diagnostic bench generation');
  }
  const key = value.trim().toLowerCase();
  const id = GENERATION_ALIASES[key] ?? (Object.hasOwn(GENERATIONS, key) ? key : undefined);
  need(id, 'INPUT', 'Unknown diagnostic bench generation: ' + value +
    ' (expected legacy/old/v1 or next/new/v2)');
  return id;
}

export function generationProfile(value) {
  return GENERATIONS[resolveGeneration(value)];
}

export function generationForPolicy(policy) {
  for (const profile of Object.values(GENERATIONS)) {
    if (profile.policy === policy) return profile.id;
  }
  return null;
}

export function checkQualityMode(value) {
  need(['valid', 'invalid', 'unknown'].includes(value), 'INPUT',
    'Observation quality mode must be valid, invalid or unknown');
  return value;
}

export function checkBasisMode(value) {
  need(['recognized', 'unknown'].includes(value), 'INPUT',
    'Diagnostic basis mode must be recognized or unknown');
  return value;
}
