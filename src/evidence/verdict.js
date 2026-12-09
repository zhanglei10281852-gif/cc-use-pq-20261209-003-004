import { checkCondition } from '../capture/session.js';
import { GENERATIONS } from '../bench/generations.js';
import { exactKeys, need } from '../error.js';
import { FRAME_ABI_NEXT, LEGACY_DIAGNOSTIC_BASIS, readFrameAbi, validateSample } from './frame.js';

export const POLICY_LEGACY = GENERATIONS.legacy.policy;
export const POLICY_NEXT = GENERATIONS.next.policy;

const LEGACY_RULES = Object.freeze({
  opening: Object.freeze({ role: 'quiet', symbol: 'quiet_profile', warmup: true, obstructed: false }),
  normal: Object.freeze({ role: 'quiet', symbol: 'quiet_profile', warmup: false, obstructed: false }),
  draft: Object.freeze({ role: 'fresh', symbol: 'fresh_profile', warmup: false, obstructed: false }),
  blocked: Object.freeze({ role: 'controller', symbol: 'local_reserve', warmup: false, obstructed: true }),
});

// The second generation keeps the same physical conditions, sites and duty
// windows; it adds the observation-quality and diagnostic-basis evidence.
const NEXT_RULES = Object.freeze({
  opening: Object.freeze({ role: 'quiet', symbol: 'quiet_profile', warmup: true, obstructed: false }),
  normal: Object.freeze({ role: 'quiet', symbol: 'quiet_profile', warmup: false, obstructed: false }),
  draft: Object.freeze({ role: 'fresh', symbol: 'fresh_profile', warmup: false, obstructed: false }),
  blocked: Object.freeze({ role: 'controller', symbol: 'local_reserve', warmup: false, obstructed: true }),
});

const INSTALLATIONS = Object.freeze({
  nursery: Object.freeze({ normal: [28, 45], draft: [50, 67], blocked: [20, 32] }),
  residence: Object.freeze({ normal: [36, 52], draft: [59, 78], blocked: [20, 32] }),
});

export function checkSite(site) {
  need(typeof site === 'string' && Object.hasOwn(INSTALLATIONS, site), 'INPUT',
    'Site must be nursery or residence');
  return site;
}

function compareRule(sample, rule, [minimum, maximum], concerns) {
  const prefix = sample.phase === 1 ? 'OPENING' : 'SETTLED';
  if (sample.provider.role !== rule.role || sample.provider.symbol !== rule.symbol) {
    concerns.push({ code: prefix + '_PROVIDER', phase: sample.phase,
      expected: rule.role + '/' + rule.symbol, observed: sample.provider.role + '/' + sample.provider.symbol });
  }
  for (const field of ['warmup', 'obstructed']) {
    if (sample.readings[field] !== rule[field]) {
      concerns.push({ code: prefix + '_' + field.toUpperCase(), phase: sample.phase,
        expected: rule[field], observed: sample.readings[field] });
    }
  }
  const duty = sample.readings.duty;
  if (duty < minimum || duty > maximum) {
    concerns.push({ code: prefix + '_DUTY', phase: sample.phase, expected: [minimum, maximum], observed: duty });
  }
}

function stableImages(opening, settled) {
  return opening.images.every((first) => {
    const second = settled.images.find(({ role }) => role === first.role);
    return first.sha256 === second.sha256 && first.buildId === second.buildId &&
      first.bias === second.bias;
  });
}

export function validateCapture(capture) {
  exactKeys(capture, ['termination', 'elapsedMs', 'samples'], 'capture', 'EVIDENCE');
  exactKeys(capture.termination, ['code', 'signal'], 'termination', 'EVIDENCE');
  need(capture.termination.code === 0 && capture.termination.signal === null &&
    Number.isFinite(capture.elapsedMs) && capture.elapsedMs >= 0, 'EVIDENCE', 'Incomplete controller run');
  need(Array.isArray(capture.samples) && capture.samples.length === 2, 'EVIDENCE',
    'Expected the complete opening and settled sequence');
  const opening = validateSample(capture.samples[0], 1);
  const settled = validateSample(capture.samples[1], 2);
  need(stableImages(opening, settled), 'EVIDENCE', 'Image identity changed between checkpoints');
  return { opening, settled };
}

// Legacy interpretation: exactly the originally published acceptance scope.
// Old records never carried observation-quality information and are judged
// only on the facts their frame and attribution can still verify.
export function assessLegacy(capture, site, condition) {
  checkSite(site);
  checkCondition(condition);
  const { opening, settled } = validateCapture(capture);
  const concerns = [];
  compareRule(opening, LEGACY_RULES.opening, [26, 45], concerns);
  compareRule(settled, LEGACY_RULES[condition], INSTALLATIONS[site][condition], concerns);
  return {
    policy: POLICY_LEGACY,
    outcome: concerns.length ? 'review' : condition === 'blocked' ? 'expected-reserve' : 'accepted',
    concerns,
  };
}

// Structured diagnosis for a second-generation settled checkpoint. The actual
// selected strategy is always reported from the attributed provider; the
// quality/basis state only decides whether the NEW acceptance item is met.
export function evaluateDiagnostic(settled, condition) {
  const readings = settled.readings;
  const isNextFrame = typeof readings.quality === 'string';
  const rawBasis = typeof readings.basis === 'string' ? readings.basis : LEGACY_DIAGNOSTIC_BASIS;
  const basisRecognized = isNextFrame && !rawBasis.startsWith('unrecognized:');
  const quality = readings.quality ?? 'unknown';
  const qualityReported = readings.quality === 'valid' || readings.quality === 'invalid';
  const blockageObserved = readings.obstructed === true;
  const reserveUsed = settled.provider.role === 'controller' &&
    settled.provider.symbol === 'local_reserve';
  const missingEvidence = [];
  if (isNextFrame && !basisRecognized) {
    missingEvidence.push('recognized-diagnostic-basis');
  }
  if (isNextFrame && (quality === 'invalid' || quality === 'unknown')) {
    missingEvidence.push('observation-quality');
  }
  if (condition === 'blocked' && (!blockageObserved || !reserveUsed)) {
    missingEvidence.push('blockage-attribution');
  }
  return {
    basis: rawBasis,
    basisRecognized,
    quality,
    qualityReported,
    blockageObserved,
    reserveUsed,
    missingEvidence,
  };
}

export function assessNext(capture, site, condition) {
  checkSite(site);
  checkCondition(condition);
  const { opening, settled } = validateCapture(capture);
  const concerns = [];
  compareRule(opening, NEXT_RULES.opening, [26, 45], concerns);
  compareRule(settled, NEXT_RULES[condition], INSTALLATIONS[site][condition], concerns);
  const diagnostic = evaluateDiagnostic(settled, condition);
  if (!diagnostic.basisRecognized) {
    concerns.push({
      code: 'SETTLED_DIAGNOSTIC_BASIS', phase: 2,
      expected: GENERATIONS.next.diagnosticBasis, observed: diagnostic.basis,
    });
  }
  if (diagnostic.quality === 'invalid') {
    concerns.push({ code: 'SETTLED_QUALITY', phase: 2, expected: 'valid', observed: 'invalid' });
  } else if (diagnostic.quality === 'unknown') {
    concerns.push({ code: 'SETTLED_QUALITY', phase: 2, expected: 'valid', observed: 'unknown' });
  }
  // A quality gap or an unconfirmable basis always sends the trial to manual
  // re-verification, even when the device visibly entered the reserve policy.
  const outcome = concerns.length
    ? 'review'
    : condition === 'blocked' ? 'expected-reserve' : 'accepted';
  return {
    policy: POLICY_NEXT,
    generation: GENERATIONS.next.id,
    outcome,
    concerns,
    diagnostic,
  };
}

// The scope is derived from the evidence actually archived (frame ABI and
// the artifacts attributed to the samples), never from a caller-selected
// label, so historical files keep interpreting exactly as they did when made.
export function assess(capture, site, condition) {
  checkSite(site);
  checkCondition(condition);
  const { settled } = validateCapture(capture);
  const abi = readFrameAbi(Buffer.from(settled.raw, 'hex'));
  return abi === FRAME_ABI_NEXT
    ? assessNext(capture, site, condition)
    : assessLegacy(capture, site, condition);
}
