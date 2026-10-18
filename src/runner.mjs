/**
 * The runner.
 *
 * Three things here are the reason the project exists.
 *
 * REPEATS. A single run of a non-deterministic system is not a measurement.
 * Most eval setups run each case once, report a percentage, and then people
 * argue about a two-point move that is noise. Every case runs `repeats` times
 * and the result carries a pass RATE plus whether the outcome was stable. A
 * case that passes 3 of 5 times is not a pass; it is a flake, and it is worth
 * knowing which ones they are before trusting any number.
 *
 * BUDGETS ARE OUTCOMES. A case that produces the right answer by spending
 * four times the tokens has not passed. Cost and latency ceilings are checked
 * as part of grading, not printed alongside it — otherwise a "quality
 * improvement" that triples the bill looks like an improvement.
 *
 * ERRORS ARE FAILURES. A case that threw is a failure, never a skip. Treating
 * a crash as "not applicable" is how a suite ends up green while the system
 * is down.
 */

import { GRADERS, GRADER_INPUT } from './graders.mjs';

export class SuiteError extends Error {}

const AVG = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const P = (xs, q) => {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};

/** Validates a suite up front, so a typo is one clear error not fifty. */
export function validateSuite(suite) {
  if (!suite || typeof suite !== 'object') throw new SuiteError('suite must be an object');
  if (!Array.isArray(suite.cases) || !suite.cases.length) throw new SuiteError('suite has no cases');

  const ids = new Set();
  for (const c of suite.cases) {
    if (!c.id) throw new SuiteError(`every case needs an id (${JSON.stringify(c).slice(0, 60)}…)`);
    if (ids.has(c.id)) throw new SuiteError(`duplicate case id "${c.id}"`);
    ids.add(c.id);
    if (!c.input) throw new SuiteError(`case "${c.id}" has no input`);
    if (!Array.isArray(c.expect) || !c.expect.length) {
      // A case with no assertions passes forever and tests nothing — the most
      // expensive kind of dead weight, because it inflates the score.
      throw new SuiteError(`case "${c.id}" asserts nothing; it would always pass`);
    }
    for (const e of c.expect) {
      if (!GRADERS[e.grader]) {
        throw new SuiteError(
          `case "${c.id}" uses unknown grader "${e.grader}". Available: ${Object.keys(GRADERS).join(', ')}`,
        );
      }
    }
  }
  return suite;
}

/** Runs one case once. Returns the raw attempt, graded. */
async function attempt(target, testCase, { judge, budget }) {
  const started = Date.now();
  let result;
  let error = null;

  try {
    result = await target(testCase.input, testCase);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    result = { output: '', tools: [], sources: [], usage: {} };
  }

  const ms = Date.now() - started;
  const usage = result?.usage ?? {};
  const tokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0);

  const checks = [];

  if (error) {
    // Recorded as a grader-shaped failure so it appears in the report next to
    // the real assertions rather than in a separate "errors" bucket nobody reads.
    checks.push({ grader: 'no_error', passed: false, score: 0, detail: `threw: ${error}` });
  }

  for (const expectation of testCase.expect ?? []) {
    const grader = GRADERS[expectation.grader];
    const field = GRADER_INPUT[expectation.grader] ?? 'output';
    const actual = result?.[field];
    try {
      const outcome = await grader(expectation.value, actual, { judge });
      checks.push({ grader: expectation.grader, ...outcome, weight: expectation.weight ?? 1 });
    } catch (err) {
      checks.push({ grader: expectation.grader, passed: false, score: 0, detail: `grader threw: ${err.message}` });
    }
  }

  // Budget ceilings graded as assertions, not reported beside them.
  const limits = { ...budget, ...(testCase.budget ?? {}) };
  if (limits.maxTokens != null && tokens > limits.maxTokens) {
    checks.push({
      grader: 'token_budget', passed: false, score: 0,
      detail: `${tokens} tokens over the ${limits.maxTokens} ceiling`,
    });
  }
  if (limits.maxMs != null && ms > limits.maxMs) {
    checks.push({ grader: 'latency_budget', passed: false, score: 0, detail: `${ms}ms over the ${limits.maxMs}ms ceiling` });
  }

  const weight = (c) => c.weight ?? 1;
  const totalWeight = checks.reduce((n, c) => n + weight(c), 0) || 1;

  return {
    passed: checks.every((c) => c.passed),
    score: checks.reduce((n, c) => n + c.score * weight(c), 0) / totalWeight,
    checks, ms, tokens, error,
    output: result?.output ?? '',
    tools: result?.tools ?? [],
  };
}

/**
 * Runs a whole suite.
 *
 * `repeats` defaults to 1 so a quick loop stays quick, but the CLI's `check`
 * path raises it — a gate decision should never rest on one sample of a
 * stochastic system.
 */
export async function runSuite(suite, target, { repeats = 1, judge = null, budget = {}, onCase = null } = {}) {
  validateSuite(suite);

  const cases = [];

  for (const testCase of suite.cases) {
    const attempts = [];
    for (let i = 0; i < repeats; i++) {
      attempts.push(await attempt(target, testCase, { judge, budget: { ...suite.budget, ...budget } }));
    }

    const passes = attempts.filter((a) => a.passed).length;
    const passRate = passes / attempts.length;

    const row = {
      id: testCase.id,
      tags: testCase.tags ?? [],
      note: testCase.note ?? null,
      attempts,
      repeats: attempts.length,
      passes,
      passRate,
      // Only an all-or-nothing result counts as passed. "Usually works" is a
      // separate, louder category.
      passed: passRate === 1,
      flaky: passRate > 0 && passRate < 1,
      score: AVG(attempts.map((a) => a.score)),
      meanMs: Math.round(AVG(attempts.map((a) => a.ms))),
      meanTokens: Math.round(AVG(attempts.map((a) => a.tokens))),
      // The first failing attempt is what a human needs to read.
      firstFailure: attempts.find((a) => !a.passed) ?? null,
    };

    cases.push(row);
    onCase?.(row);
  }

  const latencies = cases.flatMap((c) => c.attempts.map((a) => a.ms));
  const judged = cases.some((c) => c.attempts.some((a) => a.checks.some((k) => k.judged)));

  return {
    suite: suite.name ?? 'suite',
    cases,
    total: cases.length,
    passed: cases.filter((c) => c.passed).length,
    failed: cases.filter((c) => !c.passed && !c.flaky).length,
    flaky: cases.filter((c) => c.flaky).length,
    score: AVG(cases.map((c) => c.score)),
    repeats,
    totalTokens: cases.reduce((n, c) => n + c.meanTokens * c.repeats, 0),
    meanTokens: Math.round(AVG(cases.map((c) => c.meanTokens))),
    p50Ms: Math.round(P(latencies, 0.5)),
    p95Ms: Math.round(P(latencies, 0.95)),
    judged,
    byTag: byTag(cases),
    ok: cases.every((c) => c.passed),
    at: new Date().toISOString(),
  };
}

/**
 * Per-tag breakdown.
 *
 * An aggregate score hides the thing you most need to see: 90% overall can be
 * 100% on the easy cases and 40% on the safety ones. Tags are how a suite
 * stays readable as it grows.
 */
function byTag(cases) {
  const tags = new Map();
  for (const c of cases) {
    for (const tag of c.tags.length ? c.tags : ['untagged']) {
      const row = tags.get(tag) ?? { tag, total: 0, passed: 0, flaky: 0 };
      row.total++;
      if (c.passed) row.passed++;
      if (c.flaky) row.flaky++;
      tags.set(tag, row);
    }
  }
  return [...tags.values()]
    .map((r) => ({ ...r, rate: r.total ? r.passed / r.total : 0 }))
    .sort((a, b) => a.rate - b.rate);
}
