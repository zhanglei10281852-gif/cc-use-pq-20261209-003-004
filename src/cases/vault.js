import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { contextualError, exactKeys, identifier, need, TraceError, whole } from '../error.js';
import { assess, POLICY_LEGACY, POLICY_NEXT } from '../evidence/verdict.js';
import { decodeFrame, readFrameAbi } from '../evidence/frame.js';

const SCHEMA_V1 = 'vent-trace/case-1';
const SCHEMA_V2 = 'vent-trace/case-2';
const KNOWN_POLICIES = new Set([POLICY_LEGACY, POLICY_NEXT]);
const MAX_BYTES = 131_072;
const CASE_SUFFIX = '.json';

function ordered(value) {
  if (Array.isArray(value)) return value.map(ordered);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered(value[key])]));
  }
  return value;
}

function canonical(value) {
  return JSON.stringify(ordered(value));
}

function checksum(body) {
  return createHash('sha256').update(canonical(body)).digest('hex');
}

function validateTime(time) {
  need(typeof time === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(time),
    'EVIDENCE', 'Invalid archive timestamp');
  const parsed = new Date(time);
  need(Number.isFinite(parsed.getTime()) && parsed.toISOString() === time, 'EVIDENCE', 'Invalid archive timestamp');
}

function validateBody(body, expectedId) {
  exactKeys(body, ['schema', 'id', 'site', 'condition', 'recordedAt', 'capture', 'verdict'], 'case', 'EVIDENCE');
  need(body.schema === SCHEMA_V1 || body.schema === SCHEMA_V2, 'EVIDENCE', 'Archive schema or identity mismatch');
  need(body.id === expectedId, 'EVIDENCE', 'Archive schema or identity mismatch');
  identifier(body.id, 'trial identifier', 'EVIDENCE');
  validateTime(body.recordedAt);
  const observedVerdict = assess(body.capture, body.site, body.condition);
  need(canonical(observedVerdict) === canonical(body.verdict), 'EVIDENCE', 'Stored verdict disagrees with observations');
  const expectedSchema = observedVerdict.policy === POLICY_NEXT ? SCHEMA_V2 : SCHEMA_V1;
  need(body.schema === expectedSchema, 'EVIDENCE', 'Archive schema disagrees with the recorded diagnostic scope');
  return body;
}

export function makeCase({ id, site, condition, capture, recordedAt = new Date().toISOString() }) {
  identifier(id, 'trial identifier');
  const verdict = assess(capture, site, condition);
  const body = {
    schema: verdict.policy === POLICY_NEXT ? SCHEMA_V2 : SCHEMA_V1,
    id, site, condition, recordedAt, capture, verdict,
  };
  validateTime(recordedAt);
  return body;
}

export function encodeCase(body) {
  validateBody(body, body.id);
  const text = JSON.stringify({ body, sha256: checksum(body) }, null, 2) + '\n';
  need(Buffer.byteLength(text) <= MAX_BYTES, 'EVIDENCE', 'Trial exceeds archive size budget');
  return text;
}

// Verify the envelope seal without re-interpreting the verdict. This lets the
// reader distinguish a tampered archive from a sealed report whose diagnostic
// basis the current project cannot confirm.
export function parseSealedEnvelope(text) {
  need(Buffer.byteLength(text) <= MAX_BYTES, 'EVIDENCE', 'Stored trial exceeds archive size budget');
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch (error) {
    throw new TraceError('EVIDENCE', 'Stored trial is not valid JSON', { cause: error });
  }
  exactKeys(envelope, ['body', 'sha256'], 'archive envelope', 'EVIDENCE');
  need(typeof envelope.sha256 === 'string' && /^[a-f0-9]{64}$/.test(envelope.sha256),
    'EVIDENCE', 'Invalid archive seal');
  const body = envelope.body;
  need(body !== null && typeof body === 'object', 'EVIDENCE', 'Archive envelope has no trial body');
  const seal = checksum(body);
  need(timingSafeEqual(Buffer.from(envelope.sha256, 'hex'), Buffer.from(seal, 'hex')),
    'EVIDENCE', 'Archive seal did not match trial contents');
  return body;
}

export function decodeCase(text, expectedId) {
  const body = parseSealedEnvelope(text);
  return validateBody(body, expectedId);
}

// Encode a body with a valid seal without verdict validation. Used by tests
// and by operational tooling that ingests reports from other calibers.
export function sealBody(body) {
  return JSON.stringify({ body, sha256: checksum(body) }, null, 2) + '\n';
}

function evidenceCodeList(body) {
  const codes = [];
  const push = (code) => { if (!codes.includes(code)) codes.push(code); };
  const policy = body?.verdict?.policy;
  const verdictBasis = body?.verdict?.diagnostic?.basis;
  const rawSamples = body?.capture?.samples;
  let decodedSettled = null;
  let frameAbi = null;
  try {
    const raw = rawSamples?.[1]?.raw ?? rawSamples?.[0]?.raw;
    if (typeof raw === 'string' && /^[a-f0-9]{80}$/.test(raw)) {
      const bytes = Buffer.from(raw, 'hex');
      frameAbi = readFrameAbi(bytes);
      decodedSettled = decodeFrame(bytes);
    }
  } catch {
    decodedSettled = null;
    frameAbi = null;
  }
  const basis = verdictBasis ??
    (typeof policy === 'string' && !KNOWN_POLICIES.has(policy) ? policy : decodedSettled?.basis) ??
    body?.schema ?? 'unknown';
  const basisKnown = (typeof policy === 'string' && KNOWN_POLICIES.has(policy)) ||
    (frameAbi === 2 &&
      typeof decodedSettled?.basis === 'string' && !decodedSettled.basis.startsWith('unrecognized:'));
  if (!basisKnown) push('recognized-diagnostic-basis');
  if (frameAbi === 2 &&
      (decodedSettled?.quality === 'invalid' || decodedSettled?.quality === 'unknown')) {
    push('observation-quality');
  }
  if (body?.condition === 'blocked') {
    const provider = rawSamples?.[1]?.provider;
    if (!provider || provider.role !== 'controller' || provider.symbol !== 'local_reserve') {
      push('blockage-attribution');
    }
  }
  if (!Array.isArray(rawSamples) || rawSamples.length !== 2) push('frame-evidence');
  return { basis: String(basis), frameAbi, missingEvidence: codes };
}

// Readable description of a sealed report that the current code cannot put
// inside a known qualification scope. The operator sees exactly which
// evidence item is missing instead of the gap being silently treated as normal.
export function inspectUnknownBasis(body) {
  const { basis, frameAbi, missingEvidence } = evidenceCodeList(body);
  return {
    id: body?.id ?? null,
    status: 'unrecognized-diagnostic-basis',
    recognized: false,
    schema: typeof body?.schema === 'string' ? body.schema : null,
    diagnosticBasis: basis,
    frameAbi,
    missingEvidence,
    recordedAt: typeof body?.recordedAt === 'string' ? body.recordedAt : null,
    seal: 'valid',
  };
}

export class Vault {
  constructor(root) {
    need(typeof root === 'string' && root.trim().length > 0, 'INPUT', 'Case directory is required');
    this.root = resolve(root);
  }

  path(id) {
    return join(this.root, identifier(id, 'trial identifier') + CASE_SUFFIX);
  }

  async checkRoot(create = false) {
    if (create) await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root);
    need(info.isDirectory() && !info.isSymbolicLink(), 'STORAGE', 'Case path must be a directory');
  }

  async insert(body) {
    const destination = this.path(body.id);
    const text = encodeCase(body);
    const temp = join(this.root, '.pending-' + randomUUID());
    let handle;
    let created = false;
    try {
      await this.checkRoot(true);
      handle = await open(temp, 'wx', 0o600);
      created = true;
      await handle.writeFile(text, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      try {
        await link(temp, destination);
      } catch (error) {
        if (error.code === 'EEXIST') throw new TraceError('CONFLICT', 'Trial already archived: ' + body.id);
        throw error;
      }
      const directory = await open(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
      return body;
    } catch (error) {
      throw contextualError('STORAGE', 'Could not archive ' + body.id, error);
    } finally {
      try {
        if (handle) await handle.close();
      } finally {
        if (created) await unlink(temp);
      }
    }
  }

  async readArchiveText(id) {
    const path = this.path(id);
    try {
      await this.checkRoot();
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        need(info.isFile() && info.size <= MAX_BYTES, 'EVIDENCE', 'Trial is not a bounded regular file');
        const data = Buffer.alloc(info.size + 1);
        let offset = 0;
        while (offset < data.length) {
          const { bytesRead } = await file.read(data, offset, data.length - offset);
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        need(offset === info.size, 'EVIDENCE', 'Trial length changed during read');
        return new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, offset));
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error.code === 'ENOENT') throw new TraceError('NOT_FOUND', 'Trial not found: ' + id);
      throw contextualError('STORAGE', 'Could not read ' + id, error);
    }
  }

  async get(id) {
    return decodeCase(await this.readArchiveText(id), id);
  }

  // Recognized archives return the fully validated body (so `show` output is
  // identical to the archived record). A sealed report with an unknown
  // diagnostic basis returns a structured gap report instead of a cryptic
  // failure; tampered or malformed archives still reject.
  async inspect(id) {
    const text = await this.readArchiveText(id);
    try {
      return { kind: 'case', body: decodeCase(text, id) };
    } catch (error) {
      if (!(error instanceof TraceError) || error.code !== 'EVIDENCE') throw error;
      let body;
      try {
        body = parseSealedEnvelope(text);
      } catch {
        throw error;
      }
      if (body && body.id === id) {
        return { kind: 'unrecognized-basis', report: inspectUnknownBasis(body) };
      }
      throw error;
    }
  }

  async list({ after = '', limit = 100 } = {}) {
    if (after) identifier(after, 'cursor');
    whole(limit, 1, 100, 'list limit');
    let entries;
    try {
      await this.checkRoot();
      entries = await readdir(this.root, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return { items: [], next: null };
      throw contextualError('STORAGE', 'Could not list cases', error);
    }
    const visible = entries
      .filter(({ name }) => /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.json$/.test(name))
      .map(({ name }) => name.slice(0, -CASE_SUFFIX.length))
      .filter((id) => id > after)
      .sort();
    const ids = visible.slice(0, limit);
    const items = [];
    for (const id of ids) {
      try {
        const inspected = await this.inspect(id);
        if (inspected.kind === 'case') {
          const { site, condition, recordedAt, verdict } = inspected.body;
          items.push({
            id, site, condition, recordedAt, outcome: verdict.outcome,
            generation: verdict.generation ?? 'legacy',
          });
        } else {
          items.push({
            id,
            unrecognized: {
              status: inspected.report.status,
              diagnosticBasis: inspected.report.diagnosticBasis,
              missingEvidence: inspected.report.missingEvidence,
            },
          });
        }
      } catch (error) {
        items.push({ id, unreadable: error.code ?? 'STORAGE' });
      }
    }
    return { items, next: visible.length > limit ? ids.at(-1) : null };
  }
}
