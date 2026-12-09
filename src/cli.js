import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withBench } from './bench/build.js';
import { checkBasisMode, checkQualityMode, resolveGeneration } from './bench/generations.js';
import { inspectInventory } from './binary/inventory.js';
import { compareCases } from './cases/compare.js';
import { coverage } from './cases/coverage.js';
import { roster } from './cases/roster.js';
import { makeCase, Vault } from './cases/vault.js';
import { captureRun, checkCondition } from './capture/session.js';
import { attestCase } from './evidence/attest.js';
import { checkSite } from './evidence/verdict.js';
import { identifier, need } from './error.js';

const optionsByCommand = {
  run: ['store', 'id', 'site', 'condition', 'generation', 'gen', 'bench', 'firmware', 'quality', 'basis'],
  show: ['store', 'id'],
  compare: ['store', 'baseline', 'candidate'],
  list: ['store', 'after', 'limit'],
  coverage: ['store', 'anchor', 'cap'],
  inventory: ['generation', 'gen', 'bench', 'firmware'],
  attest: ['store', 'id'],
  roster: ['store', 'generation', 'gen', 'bench'],
  duty: ['store', 'generation', 'gen', 'bench'],
  queue: ['store', 'generation', 'gen', 'bench'],
  reverify: ['store', 'generation', 'gen', 'bench'],
};

const help = [
  'Usage: node src/cli.js <command> [options]',
  '  run       --store DIR --id ID --site nursery|residence --condition normal|draft|blocked',
  '            [--generation legacy|next] [--quality valid|invalid|unknown] [--basis recognized|unknown]',
  '            (--gen/--bench/--firmware are accepted as aliases for --generation)',
  '  show      --store DIR --id ID',
  '  compare   --store DIR --baseline ID --candidate ID',
  '  list      --store DIR [--after ID] [--limit N]',
  '  coverage  --store DIR --anchor ID [--cap N]',
  '  inventory [--generation legacy|next]',
  '  attest    --store DIR --id ID',
  '  roster    --store DIR [--generation legacy|next]  (duty roster / re-verification queue)',
  '  duty|queue|reverify  aliases of roster',
].join('\n');

const optionalOptions = new Set(['after', 'limit', 'cap', 'generation', 'gen', 'bench', 'firmware', 'quality', 'basis']);

function generationFromValues(values) {
  return resolveGeneration(values.generation ?? values.gen ?? values.bench ?? values.firmware);
}

export function parseCommand(args) {
  const [name, ...argv] = args;
  need(Object.hasOwn(optionsByCommand, name), 'INPUT', 'Unknown or missing command');
  const definitions = Object.fromEntries(optionsByCommand[name].map((option) => [option, { type: 'string' }]));
  const { values, tokens } = parseArgs({ args: argv, strict: true, options: definitions, tokens: true });
  need(new Set(tokens.map(({ name }) => name)).size === tokens.length,
    'INPUT', 'Options must appear once at most');
  const always = optionsByCommand[name].filter((option) => !optionalOptions.has(option));
  for (const option of always) {
    need(typeof values[option] === 'string' && values[option].trim(), 'INPUT', 'Missing --' + option);
  }
  return { name, values };
}

export async function execute(args) {
  const { name, values } = parseCommand(args);
  if (name === 'inventory') {
    return withBench(inspectInventory, { generation: generationFromValues(values) });
  }
  const vault = new Vault(values.store);
  if (name === 'attest') {
    const body = await vault.get(values.id);
    const generation = body.schema === 'vent-trace/case-2' ||
      body.verdict?.policy === 'vent-commissioning/2' ? 'next' : 'legacy';
    return withBench((bench) => attestCase(body, bench), { generation });
  }
  if (name === 'coverage') {
    need(values.cap === undefined || /^\d{1,3}$/.test(values.cap), 'INPUT', 'Invalid coverage scan limit');
    return coverage(vault, { anchor: values.anchor, maxTrials: values.cap === undefined ? undefined : Number(values.cap) });
  }
  if (name === 'roster' || name === 'duty' || name === 'queue' || name === 'reverify') {
    return roster(vault, { generation: values.generation ?? values.gen ?? values.bench });
  }
  if (name === 'show') {
    const inspection = await vault.inspect(values.id);
    return inspection.kind === 'case' ? inspection.body : inspection.report;
  }
  if (name === 'compare') {
    const [baseline, candidate] = await Promise.all([vault.get(values.baseline), vault.get(values.candidate)]);
    return compareCases(baseline, candidate);
  }
  if (name === 'list') {
    need(values.limit === undefined || /^\d{1,3}$/.test(values.limit), 'INPUT', 'Invalid list limit');
    return vault.list({ after: values.after, limit: values.limit === undefined ? undefined : Number(values.limit) });
  }
  const id = identifier(values.id, 'trial identifier');
  const site = checkSite(values.site);
  const condition = checkCondition(values.condition);
  const generation = generationFromValues(values);
  const injections = {};
  if (values.quality !== undefined) injections.quality = checkQualityMode(values.quality);
  if (values.basis !== undefined) injections.basis = checkBasisMode(values.basis);
  try {
    await vault.get(id);
    need(false, 'CONFLICT', 'Trial already archived: ' + id);
  } catch (error) {
    if (error.code !== 'NOT_FOUND') throw error;
  }
  const capture = await withBench((bench) => captureRun(bench, condition, { injections }), { generation });
  return vault.insert(makeCase({ id, site, condition, capture }));
}

function status(code) {
  if (code === 'INPUT' || code?.startsWith('ERR_PARSE_ARGS')) return 64;
  if (code === 'NOT_FOUND') return 66;
  if (code === 'CONFLICT') return 73;
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    process.stdout.write(help + '\n');
  } else {
    try {
      process.stdout.write(JSON.stringify(await execute(args)) + '\n');
    } catch (error) {
      process.stderr.write(JSON.stringify({ error: error.code ?? 'ERROR', message: error.message }) + '\n');
      process.exitCode = status(error.code);
    }
  }
}
