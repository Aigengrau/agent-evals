/**
 * Baselines and the regression gate.
 *
 * The part most eval setups never build, and the part that makes the rest
 * worth having. A score is only interesting against the previous score, and
 * the useful question is not "did the average go up" but "did any case that
 * used to pass now fail".
 *
 * Those are different questions and the second is the one that ships bugs. An
 * average can rise while three safety cases break, and a gate on the average
 * waves it through.
 *
 * So the gate is per case:
 *
 *   REGRESSION — passed before, fails now. Blocks, always. There is no
 *                tolerance band for this; a case that used to work and now
 *                does not is the whole signal.
 *   FIX        — failed before, passes now. Reported, celebrated.
 *   NEW        — not in the baseline. Reported, never blocks: adding a case
 *                that fails is how you record a known bug.
 *   COST       — mean tokens up by more than the allowed drift. Blocks,
 *                because "same quality, 3× the bill" is a regression people
 *                routinely ship for want of a number.
 */

import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export const DEFAULT_COST_DRIFT = 0.25; // +25% mean tokens before it blocks

/** The stored shape is deliberately small — a diffable artefact for git. */
export function toBaseline(run) {
  return {
    suite: run.suite,
    at: run.at,
    repeats: run.repeats,
    score: round(run.score),
    meanTokens: run.meanTokens,
    p50Ms: run.p50Ms,
    cases: Object.fromEntries(
      run.cases.map((c) => [c.id, {
        passed: c.passed,
        passRate: round(c.passRate),
        score: round(c.score),
        meanTokens: c.meanTokens,
      }]),
    ),
  };
}

export async function saveBaseline(path, run) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(toBaseline(run), null, 2)}\n`, 'utf8');
}

export async function loadBaseline(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new Error(`could not read baseline ${path}: ${err.message}`);
  }
}

/**
 * Compares a run against a baseline.
 *
 * With no baseline the verdict is `unbaselined` — not a pass. Nothing to
 * compare against is a thing to say out loud, not a green tick.
 */
export function compare(run, baseline, { costDrift = DEFAULT_COST_DRIFT } = {}) {
  if (!baseline) {
    return {
      verdict: 'unbaselined',
      blocking: false,
      regressions: [], fixes: [], newCases: run.cases.map((c) => c.id), costIssues: [],
      summary: 'no baseline to compare against — run `baseline` to record one',
    };
  }

  const regressions = [];
  const fixes = [];
  const newCases = [];
  const flakyNow = [];

  for (const c of run.cases) {
    const before = baseline.cases?.[c.id];
    if (!before) { newCases.push(c.id); continue; }

    if (before.passed && !c.passed) {
      regressions.push({
        id: c.id,
        was: `pass (${pct(before.passRate ?? 1)})`,
        now: c.flaky ? `flaky ${pct(c.passRate)}` : 'fail',
        detail: c.firstFailure?.checks?.filter((k) => !k.passed).map((k) => `${k.grader}: ${k.detail}`).join('; ')
          ?? 'no detail',
      });
    } else if (!before.passed && c.passed) {
      fixes.push({ id: c.id, was: before.passed ? 'pass' : `fail (${pct(before.passRate ?? 0)})`, now: 'pass' });
    }

    // A case that was stable and is now intermittent is a regression in
    // reliability even if this run happened to pass it.
    if (c.flaky && (before.passRate ?? 0) === 1) {
      flakyNow.push({ id: c.id, passRate: c.passRate });
    }
  }

  const costIssues = [];
  if (baseline.meanTokens > 0) {
    const drift = (run.meanTokens - baseline.meanTokens) / baseline.meanTokens;
    if (drift > costDrift) {
      costIssues.push({
        metric: 'meanTokens',
        was: baseline.meanTokens, now: run.meanTokens,
        drift: round(drift),
        detail: `mean tokens up ${pct(drift)} (allowed ${pct(costDrift)})`,
      });
    }
  }

  const blocking = regressions.length > 0 || costIssues.length > 0;

  return {
    verdict: blocking ? 'regressed' : regressions.length === 0 && fixes.length ? 'improved' : 'held',
    blocking,
    regressions, fixes, newCases, flakyNow, costIssues,
    scoreDelta: round(run.score - (baseline.score ?? 0)),
    tokenDelta: run.meanTokens - (baseline.meanTokens ?? 0),
    summary: blocking
      ? `${regressions.length} regression(s), ${costIssues.length} cost issue(s)`
      : `no regressions · ${fixes.length} fix(es) · ${newCases.length} new`,
  };
}

const round = (n) => Math.round(n * 1000) / 1000;
const pct = (n) => `${Math.round(n * 100)}%`;
