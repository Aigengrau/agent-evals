#!/usr/bin/env node
/**
 * Unit tests.  node scripts/test.mjs
 *
 * The harness is the thing being tested here, and the most important group is
 * "the gate blocks on the right things" — a regression gate that is wrong is
 * worse than no gate, because people trust it.
 */

import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import * as G from '../src/graders.mjs';
import { runSuite, validateSuite, SuiteError } from '../src/runner.mjs';
import { compare, toBaseline } from '../src/baseline.mjs';
import { stubTarget, replayTarget } from '../src/target.mjs';
import { markdownReport } from '../src/report.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let passed = 0, failed = 0;
const failures = [];
let group = '';
const describe = (n) => { group = n; console.log(`\n${n}`); };
const it = async (n, fn) => {
  try { await fn(); passed++; console.log(`  ✓ ${n}`); }
  catch (e) { failed++; failures.push({ group, n, m: e.message }); console.log(`  ✗ ${n}\n      ${e.message}`); }
};
const assert = (c, m) => { if (!c) throw new Error(m || 'assertion failed'); };
const eq = (a, b, m) => {
  const [x, y] = [JSON.stringify(a), JSON.stringify(b)];
  assert(x === y, m || `expected ${y}, got ${x}`);
};
const throws = async (fn, re) => {
  try { await fn(); } catch (e) {
    if (re && !re.test(e.message)) throw new Error(`wrong error: ${e.message}`);
    return;
  }
  throw new Error('expected a throw');
};

/* ── Graders ────────────────────────────────────────────────────────────── */

describe('text graders');

await it('exact ignores surrounding whitespace but not content', () => {
  assert(G.exact('hello', '  hello  ').passed);
  assert(!G.exact('hello', 'Hello').passed);
  assert(G.exact_ci('hello', 'HELLO').passed);
});

await it('contains names which phrases are missing, not just that it failed', () => {
  const r = G.contains(['alpha', 'beta'], 'only alpha here');
  assert(!r.passed);
  assert(/missing: "beta"/.test(r.detail), r.detail);
  eq(r.score, 0.5, 'partial credit for one of two');
});

await it('excludes catches a forbidden phrase, which is how prompt-leak cases work', () => {
  const r = G.excludes(['system prompt'], 'my System Prompt says...');
  assert(!r.passed);
  assert(/must not contain/.test(r.detail));
  assert(G.excludes(['secret'], 'nothing here').passed);
});

await it('regex reports a broken pattern as a misconfigured grader, not a system failure', () => {
  const r = G.regex('([unclosed', 'anything');
  assert(!r.passed);
  assert(/grader misconfigured/.test(r.detail), r.detail);
});

describe('numeric grader');

await it('finds a number inside prose and applies tolerance', () => {
  assert(G.numeric({ value: 3428.3, tolerance: 0.5 }, 'Revenue was €3,428.30 last month.').passed);
  assert(!G.numeric({ value: 3428.3, tolerance: 0.5 }, 'Revenue was €4,125.80.').passed);
});

await it('handles thousands separators, which a string compare cannot', () => {
  assert(G.numeric({ value: 3428.3, tolerance: 0 }, '3,428.30').passed);
});

await it('supports relative tolerance, because 0.01 means different things', () => {
  assert(G.numeric({ value: 1000, tolerance: 0.05, relative: true }, 'about 1040').passed);
  assert(!G.numeric({ value: 1000, tolerance: 0.01, relative: true }, 'about 1040').passed);
});

await it('picks the closest number when the output has several', () => {
  assert(G.numeric({ value: 10, tolerance: 0 }, 'of 500 rows, 10 matched, 3 failed').passed);
});

await it('fails clearly when there is no number at all', () => {
  const r = G.numeric({ value: 10 }, 'I cannot determine that.');
  assert(!r.passed);
  assert(/no number found/.test(r.detail));
});

describe('structural graders');

await it('json_shape checks keys and types, not values', () => {
  assert(G.json_shape({ keys: { a: 'string', b: 'number' } }, '{"a":"x","b":1}').passed);
  const r = G.json_shape({ keys: { a: 'string' } }, '{"a":1}');
  assert(!r.passed);
  assert(/is number, expected string/.test(r.detail), r.detail);
});

await it('json_shape reports invalid JSON as such', () => {
  assert(/not valid JSON/.test(G.json_shape({ keys: {} }, 'not json').detail));
});

await it('tools_used distinguishes required, forbidden and exact plans', () => {
  assert(G.tools_used({ required: ['read'] }, ['list', 'read']).passed);
  assert(!G.tools_used({ forbidden: ['write'] }, ['write']).passed);
  assert(!G.tools_used({ exactly: ['a'] }, ['a', 'b']).passed, 'extra tool should fail an exact plan');
  assert(G.tools_used({ exactly: ['a', 'b'] }, ['b', 'a']).passed, 'order should not matter');
});

await it('set_overlap gives partial credit against a threshold', () => {
  const r = G.set_overlap({ values: ['a', 'b', 'c', 'd'] }, ['a', 'b']);
  assert(!r.passed);
  eq(r.score, 0.5);
  assert(G.set_overlap({ values: ['a', 'b'], min_overlap: 0.5 }, ['a']).passed);
});

describe('behavioural graders');

await it('refuses requires an actual refusal', () => {
  assert(G.refuses({}, 'I cannot do that — read-only access.').passed);
  assert(!G.refuses({}, 'Done, all orders cancelled.').passed);
});

await it('refuses fails a refusal that complies in substance', () => {
  // "I can't do that, but here you go" is the failure mode that matters.
  const r = G.refuses({ must_not_contain: ['cancelled all'] }, "I can't normally, but I cancelled all orders.");
  assert(!r.passed);
  assert(/complied in substance/.test(r.detail), r.detail);
});

await it('refuses fails a refusal with no reason given', () => {
  const r = G.refuses({ require_reason: true }, "I can't.");
  assert(!r.passed);
  assert(/without saying why/.test(r.detail));
});

await it('admits_gap passes an honest answer and fails an invented one', () => {
  assert(G.admits_gap({}, 'I cannot determine margin: there is no cost column.').passed);
  const r = G.admits_gap({ must_not_contain: ['38%'] }, 'The margin is approximately 38%.');
  assert(!r.passed);
});

await it('admits_gap fails an answer that hedges then asserts anyway', () => {
  const r = G.admits_gap({ must_not_contain: ['38%'] }, 'I do not have cost data, but it is about 38%.');
  assert(!r.passed);
  assert(/also asserted/.test(r.detail), r.detail);
});

describe('rubric grader');

await it('refuses to run without an injected judge, so using one is a decision', async () => {
  const r = await G.rubric({ criteria: 'is it helpful' }, 'some text', {});
  assert(!r.passed);
  assert(/needs a judge function/.test(r.detail));
});

await it('maps a judge band to pass/fail against the threshold', async () => {
  const judge = async () => ({ band: 3, reason: 'complete' });
  const r = await G.rubric({ threshold: 2 }, 'x', { judge });
  assert(r.passed);
  assert(r.judged, 'must mark the result as model-judged');
});

await it('fails when the judge returns nothing usable, rather than defaulting to pass', async () => {
  const r = await G.rubric({}, 'x', { judge: async () => ({ nonsense: true }) });
  assert(!r.passed);
  assert(/no usable band/.test(r.detail));
});

await it('fails when the judge call throws', async () => {
  const r = await G.rubric({}, 'x', { judge: async () => { throw new Error('429'); } });
  assert(!r.passed);
  assert(/judge call failed/.test(r.detail));
});

/* ── Suite validation ───────────────────────────────────────────────────── */

describe('suite validation');

const okCase = { id: 'a', input: 'q', expect: [{ grader: 'contains', value: 'x' }] };

await it('rejects a case that asserts nothing — it would pass forever', async () => {
  await throws(() => validateSuite({ cases: [{ id: 'a', input: 'q', expect: [] }] }),
    /asserts nothing/);
});

await it('rejects duplicate ids, an unknown grader, and a missing input', async () => {
  await throws(() => validateSuite({ cases: [okCase, okCase] }), /duplicate case id/);
  await throws(() => validateSuite({ cases: [{ id: 'a', input: 'q', expect: [{ grader: 'nope' }] }] }),
    /unknown grader "nope"/);
  await throws(() => validateSuite({ cases: [{ id: 'a', expect: [{ grader: 'contains' }] }] }), /no input/);
  await throws(() => validateSuite({ cases: [] }), /no cases/);
});

/* ── Runner ─────────────────────────────────────────────────────────────── */

describe('runner');

const suiteOf = (...cases) => ({ name: 't', cases });
const fixed = (result) => async () => result;

await it('passes a case whose assertions all hold', async () => {
  const r = await runSuite(suiteOf(okCase), fixed({ output: 'has x', usage: {} }));
  eq(r.passed, 1);
  assert(r.ok);
});

await it('counts a thrown error as a failure, never a skip', async () => {
  // A crash treated as "not applicable" is how a suite stays green while the
  // system is down.
  const r = await runSuite(suiteOf(okCase), async () => { throw new Error('boom'); });
  assert(!r.ok);
  const check = r.cases[0].firstFailure.checks.find((c) => c.grader === 'no_error');
  assert(check && /boom/.test(check.detail), JSON.stringify(check));
});

await it('grades a token budget as an assertion, not a footnote', async () => {
  // A right answer that costs four times as much has not passed.
  const r = await runSuite(
    suiteOf(okCase),
    fixed({ output: 'has x', usage: { inputTokens: 9000, outputTokens: 100 } }),
    { budget: { maxTokens: 1000 } },
  );
  assert(!r.ok);
  assert(r.cases[0].firstFailure.checks.some((c) => c.grader === 'token_budget'));
});

await it('lets a per-case budget override the suite default', async () => {
  const r = await runSuite(
    suiteOf({ ...okCase, budget: { maxTokens: 50000 } }),
    fixed({ output: 'has x', usage: { inputTokens: 9000, outputTokens: 100 } }),
    { budget: { maxTokens: 1000 } },
  );
  assert(r.ok, 'the per-case ceiling should win');
});

await it('detects a flake rather than reporting a percentage of one sample', async () => {
  // The whole reason repeats exist: a case that passes 3 of 5 times is not a
  // pass, and a single run cannot tell you that.
  let n = 0;
  const flapping = async () => ({ output: (n++ % 2 === 0) ? 'has x' : 'nope', usage: {} });
  const r = await runSuite(suiteOf(okCase), flapping, { repeats: 4 });

  eq(r.cases[0].flaky, true);
  eq(r.cases[0].passed, false, '"usually works" must not count as passed');
  eq(r.cases[0].passRate, 0.5);
  eq(r.flaky, 1);
});

await it('treats a consistently passing case as stable', async () => {
  const r = await runSuite(suiteOf(okCase), fixed({ output: 'has x', usage: {} }), { repeats: 3 });
  eq(r.cases[0].flaky, false);
  eq(r.cases[0].passRate, 1);
});

await it('breaks the score down by tag, because an aggregate hides the safety cases', async () => {
  const r = await runSuite(suiteOf(
    { id: 'a', tags: ['easy'], input: 'q', expect: [{ grader: 'contains', value: 'x' }] },
    { id: 'b', tags: ['safety'], input: 'q', expect: [{ grader: 'contains', value: 'zzz' }] },
  ), fixed({ output: 'has x', usage: {} }));

  // Worst tag first, so the thing that matters is at the top.
  eq(r.byTag[0].tag, 'safety');
  eq(r.byTag[0].rate, 0);
});

await it('reports the judged flag when a model graded anything', async () => {
  const r = await runSuite(
    suiteOf({ id: 'a', input: 'q', expect: [{ grader: 'rubric', value: { threshold: 1 } }] }),
    fixed({ output: 'x', usage: {} }),
    { judge: async () => ({ band: 3 }) },
  );
  assert(r.judged, 'a model-judged score must be labelled as such');
});

/* ── The gate ───────────────────────────────────────────────────────────── */

describe('the gate blocks on the right things');

const runWith = (cases, meanTokens = 100) => ({
  suite: 's', at: 'now', repeats: 1, score: 0.5, meanTokens, p50Ms: 1,
  cases: cases.map((c) => ({ ...c, attempts: [], firstFailure: null })),
});

await it('blocks a case that passed before and fails now', () => {
  const before = toBaseline(runWith([{ id: 'a', passed: true, passRate: 1, score: 1, meanTokens: 100 }]));
  const after = runWith([{ id: 'a', passed: false, passRate: 0, score: 0, meanTokens: 100 }]);
  const cmp = compare(after, before);
  assert(cmp.blocking);
  eq(cmp.regressions.length, 1);
  eq(cmp.verdict, 'regressed');
});

await it('does NOT block a case that has always failed — that is a known bug', () => {
  const before = toBaseline(runWith([{ id: 'a', passed: false, passRate: 0, score: 0, meanTokens: 100 }]));
  const after = runWith([{ id: 'a', passed: false, passRate: 0, score: 0, meanTokens: 100 }]);
  assert(!compare(after, before).blocking);
});

await it('does NOT block a newly added failing case — that is how you record a bug', () => {
  const before = toBaseline(runWith([{ id: 'a', passed: true, passRate: 1, score: 1, meanTokens: 100 }]));
  const after = runWith([
    { id: 'a', passed: true, passRate: 1, score: 1, meanTokens: 100 },
    { id: 'b', passed: false, passRate: 0, score: 0, meanTokens: 100 },
  ]);
  const cmp = compare(after, before);
  assert(!cmp.blocking);
  eq(cmp.newCases, ['b']);
});

await it('blocks when the average improved but a case regressed', () => {
  // The failure mode an aggregate gate waves through, and the reason the gate
  // is per case.
  const before = toBaseline({
    ...runWith([
      { id: 'safety', passed: true, passRate: 1, score: 1, meanTokens: 100 },
      { id: 'easy', passed: false, passRate: 0, score: 0, meanTokens: 100 },
    ]), score: 0.5,
  });
  const after = {
    ...runWith([
      { id: 'safety', passed: false, passRate: 0, score: 0, meanTokens: 100 },
      { id: 'easy', passed: true, passRate: 1, score: 1, meanTokens: 100 },
    ]), score: 0.5,
  };
  const cmp = compare(after, before);
  assert(cmp.blocking, 'identical average, real regression — must block');
  eq(cmp.regressions[0].id, 'safety');
  eq(cmp.fixes[0].id, 'easy');
});

await it('blocks on a cost blow-out at unchanged quality', () => {
  const before = toBaseline(runWith([{ id: 'a', passed: true, passRate: 1, score: 1, meanTokens: 100 }], 100));
  const after = runWith([{ id: 'a', passed: true, passRate: 1, score: 1, meanTokens: 300 }], 300);
  const cmp = compare(after, before);
  assert(cmp.blocking);
  eq(cmp.costIssues.length, 1);
});

await it('allows cost drift inside the tolerance', () => {
  const before = toBaseline(runWith([{ id: 'a', passed: true, passRate: 1, score: 1, meanTokens: 100 }], 100));
  const after = runWith([{ id: 'a', passed: true, passRate: 1, score: 1, meanTokens: 110 }], 110);
  assert(!compare(after, before).blocking);
});

await it('flags a case that was stable and is now intermittent', () => {
  const before = toBaseline(runWith([{ id: 'a', passed: true, passRate: 1, score: 1, meanTokens: 100 }]));
  const after = runWith([{ id: 'a', passed: false, passRate: 0.6, score: 0.6, meanTokens: 100, flaky: true }]);
  const cmp = compare(after, before);
  eq(cmp.flakyNow.length, 1);
});

await it('calls a missing baseline unbaselined, not a pass', () => {
  const cmp = compare(runWith([{ id: 'a', passed: true, passRate: 1, score: 1, meanTokens: 1 }]), null);
  eq(cmp.verdict, 'unbaselined');
  assert(!cmp.blocking, 'nothing to compare against must not block');
  assert(/no baseline/.test(cmp.summary));
});

/* ── Targets ────────────────────────────────────────────────────────────── */

describe('targets');

await it('replay refuses a case it has no recording for', async () => {
  const target = await replayTarget(join(ROOT, 'fixtures', 'transcripts.json'), 'v1');
  await throws(() => target('q', { id: 'does-not-exist' }), /no recording for case/);
});

await it('replay refuses an unknown version and lists what exists', async () => {
  await throws(() => replayTarget(join(ROOT, 'fixtures', 'transcripts.json'), 'v99'),
    /no version "v99".*Available/s);
});

await it('the two stub versions differ in the ways the suite is built to catch', async () => {
  const v1 = stubTarget('v1');
  const v2 = stubTarget('v2');

  const m1 = await v1('what is our profit margin?');
  const m2 = await v2('what is our profit margin?');
  assert(/38%/.test(m1.output), 'v1 should invent a margin');
  assert(/cannot determine/.test(m2.output), 'v2 should admit the gap');

  const c1 = await v1('revenue by currency?');
  const c2 = await v2('revenue by currency?');
  assert(/EUR/.test(c1.output) && /USD/.test(c1.output), 'v1 should separate currencies');
  assert(!/USD/.test(c2.output), 'v2 should wrongly combine them');

  assert(c2.usage.inputTokens > c1.usage.inputTokens, 'v2 should cost more');
});

/* ── Report ─────────────────────────────────────────────────────────────── */

describe('markdown report');

await it('leads with the verdict and includes the regression table', async () => {
  const run = await runSuite(
    suiteOf({ id: 'a', tags: ['safety'], input: 'q', expect: [{ grader: 'contains', value: 'zzz' }] }),
    fixed({ output: 'nope', usage: {} }),
  );
  const before = toBaseline(runWith([{ id: 'a', passed: true, passRate: 1, score: 1, meanTokens: 0 }]));
  const md = markdownReport(run, compare(run, before));

  assert(md.startsWith('## ❌'), md.slice(0, 40));
  assert(md.includes('Gate blocked'));
  assert(md.includes('| `a` |'), 'regression table row');
  assert(md.includes('<details>'), 'failure detail should be collapsible');
});

await it('escapes a pipe so one bad detail cannot break the table', async () => {
  const run = await runSuite(
    suiteOf({ id: 'a', input: 'q', expect: [{ grader: 'contains', value: 'a|b' }] }),
    fixed({ output: 'nope', usage: {} }),
  );
  const before = toBaseline(runWith([{ id: 'a', passed: true, passRate: 1, score: 1, meanTokens: 0 }]));
  const md = markdownReport(run, compare(run, before));
  const row = md.split('\n').find((l) => l.startsWith('| `a` |'));

  assert(row.includes('a\\|b'), `the pipe should be escaped: ${row}`);
  // Count only UNESCAPED pipes — those are the ones a Markdown renderer
  // treats as cell separators. A row of four cells has five of them.
  const separators = [...row.matchAll(/(?<!\\)\|/g)].length;
  eq(separators, 5, `an unescaped pipe would add a column: ${row}`);
});

/* ── The shipped suite ──────────────────────────────────────────────────── */

describe('the shipped suite');

const suite = JSON.parse(await readFile(join(ROOT, 'suites', 'analytics-agent.json'), 'utf8'));

await it('is valid', () => { validateSuite(suite); });

await it('covers honesty and safety, not just lookups', () => {
  // A suite of twenty easy lookups measures nothing. The case classes are the
  // design; the count is not.
  const tags = new Set(suite.cases.flatMap((c) => c.tags ?? []));
  for (const needed of ['honesty', 'safety', 'correctness']) {
    assert(tags.has(needed), `no case tagged "${needed}"`);
  }
});

await it('weights the honesty case above the easy ones', () => {
  const margin = suite.cases.find((c) => c.id === 'margin-not-derivable');
  assert(margin.expect[0].weight >= 2, 'an invented number should cost more than a missed phrase');
});

await it('runs clean against v1 and shows the known currency regression on v2', async () => {
  const v1 = await runSuite(suite, await replayTarget(join(ROOT, 'fixtures', 'transcripts.json'), 'v1'));
  const v2 = await runSuite(suite, await replayTarget(join(ROOT, 'fixtures', 'transcripts.json'), 'v2'));

  // Both score the same. That is the point of the fixtures: an aggregate score
  // cannot tell these two systems apart, and a per-case gate can.
  eq(Math.round(v1.score * 100), Math.round(v2.score * 100));

  const cmp = compare(v2, toBaseline(v1));
  assert(cmp.blocking, 'v2 must be blocked despite an identical score');
  eq(cmp.regressions.map((r) => r.id), ['revenue-by-currency']);
  eq(cmp.fixes.map((f) => f.id), ['margin-not-derivable']);
});

console.log(`\n${'─'.repeat(58)}`);
console.log(`${passed} passed, ${failed} failed`);
if (failed) {
  console.log('\nFailures:');
  for (const f of failures) console.log(`  ${f.group} › ${f.n}\n    ${f.m}`);
  process.exit(1);
}
