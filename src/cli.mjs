#!/usr/bin/env node
/**
 * The CLI.
 *
 *   node src/cli.mjs run --version v1          run the suite against a recorded version
 *   node src/cli.mjs baseline --version v1     record that run as the baseline
 *   node src/cli.mjs run --version v2 --gate   run v2 and fail on regression
 *   node src/cli.mjs record --version v3       capture a live run as fixtures
 *   node src/cli.mjs report --version v2 -o report.md
 *
 * `--repeats N` runs every case N times. A gate decision on one sample of a
 * stochastic system is not a decision, so `--gate` raises the default.
 */

import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import { runSuite } from './runner.mjs';
import { replayTarget, recordingTarget, stubTarget } from './target.mjs';
import { loadBaseline, saveBaseline, compare } from './baseline.mjs';
import { printRun, printComparison, markdownReport } from './report.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULTS = {
  suite: join(ROOT, 'suites', 'analytics-agent.json'),
  fixtures: join(ROOT, 'fixtures', 'transcripts.json'),
  baseline: join(ROOT, 'fixtures', 'baseline.json'),
};

function parseArgs(argv) {
  const out = {
    command: argv[0] ?? 'run',
    version: 'v2', repeats: null, gate: false, verbose: false, live: false,
    out: null, ...DEFAULTS,
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--version' || a === '-v') out.version = argv[++i];
    else if (a === '--repeats' || a === '-n') out.repeats = Number(argv[++i]);
    else if (a === '--gate') out.gate = true;
    else if (a === '--verbose') out.verbose = true;
    else if (a === '--live') out.live = true;
    else if (a === '--suite') out.suite = argv[++i];
    else if (a === '--fixtures') out.fixtures = argv[++i];
    else if (a === '--baseline') out.baseline = argv[++i];
    else if (a === '--out' || a === '-o') out.out = argv[++i];
  }
  // A gate is a decision, so it samples more. One run of a non-deterministic
  // system is not a measurement.
  out.repeats ??= out.gate ? 5 : 1;
  return out;
}

async function loadSuite(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

/**
 * Picks the target.
 *
 * `--live` uses the stub agent, which stands in for a real system here: this
 * repository is a harness, and wiring it to a provider is a dozen lines in
 * target.mjs. Everything else replays recorded fixtures, which is what makes
 * the suite runnable in CI with no key.
 */
async function buildTarget(opts) {
  if (opts.live) return { target: stubTarget(opts.version), mode: 'live (stub agent)' };
  return { target: await replayTarget(opts.fixtures, opts.version), mode: `replay ${opts.version}` };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const suite = await loadSuite(opts.suite);

  switch (opts.command) {
    case 'run': case 'gate': return run(suite, opts);
    case 'baseline': return baseline(suite, opts);
    case 'record': return record(suite, opts);
    case 'report': return report(suite, opts);
    case 'list': return list(suite);
    default:
      console.error(`Unknown command "${opts.command}". Try: run, baseline, record, report, list`);
      process.exit(2);
  }
}

async function run(suite, opts) {
  const { target, mode } = await buildTarget(opts);
  console.log(`\x1b[2m${mode} · ${opts.repeats} repeat(s)\x1b[0m`);

  const result = await runSuite(suite, target, { repeats: opts.repeats });
  printRun(result, { verbose: opts.verbose });

  if (!opts.gate) process.exit(result.ok ? 0 : 1);

  const stored = await loadBaseline(opts.baseline);
  const cmp = compare(result, stored);
  printComparison(cmp);

  // The gate blocks on a REGRESSION, not on a failure. A case that has always
  // failed is a known bug, recorded on purpose; a case that used to pass and
  // now does not is the signal worth stopping for.
  process.exit(cmp.blocking ? 1 : 0);
}

async function baseline(suite, opts) {
  const { target, mode } = await buildTarget(opts);
  const result = await runSuite(suite, target, { repeats: opts.repeats });
  printRun(result);
  await saveBaseline(opts.baseline, result);
  console.log(`baseline written from ${mode} → ${opts.baseline}\n`);
}

async function record(suite, opts) {
  const sink = {};
  const live = stubTarget(opts.version);
  const result = await runSuite(suite, recordingTarget(live, sink), { repeats: 1 });
  printRun(result);

  let fixtures = {};
  try {
    fixtures = JSON.parse(await readFile(opts.fixtures, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  fixtures[opts.version] = sink;
  await writeFile(opts.fixtures, `${JSON.stringify(fixtures, null, 2)}\n`, 'utf8');
  console.log(`recorded ${Object.keys(sink).length} case(s) as "${opts.version}" → ${opts.fixtures}\n`);
}

async function report(suite, opts) {
  const { target } = await buildTarget(opts);
  const result = await runSuite(suite, target, { repeats: opts.repeats });
  const cmp = compare(result, await loadBaseline(opts.baseline));
  const markdown = markdownReport(result, cmp);

  if (opts.out) {
    await writeFile(opts.out, `${markdown}\n`, 'utf8');
    console.log(`written → ${opts.out}`);
  } else {
    console.log(markdown);
  }
  process.exit(cmp.blocking ? 1 : 0);
}

function list(suite) {
  console.log(`\n${suite.name} · ${suite.cases.length} cases\n`);
  for (const c of suite.cases) {
    console.log(`  ${c.id.padEnd(24)} \x1b[2m[${(c.tags ?? []).join(' ')}]\x1b[0m`);
    console.log(`    \x1b[2m${c.input}\x1b[0m`);
    console.log(`    \x1b[2massertions: ${c.expect.map((e) => e.grader).join(', ')}\x1b[0m`);
    if (c.note) console.log(`    \x1b[2m${c.note}\x1b[0m`);
    console.log();
  }
}

main().catch((err) => {
  console.error(`\n\x1b[31merror\x1b[0m ${err.message}\n`);
  process.exit(1);
});
