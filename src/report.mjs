/**
 * Reporting.
 *
 * Two audiences, two formats, same data.
 *
 * The terminal report is for the person who just broke something: failures
 * first, with the actual output and the specific assertion that failed. A
 * report that leads with a percentage makes them scroll.
 *
 * The Markdown report is for a pull request. It is the artefact that makes an
 * eval suite socially real — a number in a PR comment gets argued about, and
 * that argument is the entire value of having the suite.
 */

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  ok: (s) => `\x1b[32m${s}\x1b[0m`,
  warn: (s) => `\x1b[33m${s}\x1b[0m`,
  bad: (s) => `\x1b[31m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

const pct = (n) => `${Math.round(n * 100)}%`;
const truncate = (s, n = 160) => {
  const flat = String(s ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > n ? `${flat.slice(0, n)}…` : flat;
};

/* ── Terminal ───────────────────────────────────────────────────────────── */

export function printRun(run, { verbose = false } = {}) {
  console.log(C.bold(`\n${run.suite}`) +
    C.dim(` · ${run.total} cases × ${run.repeats} repeat${run.repeats === 1 ? '' : 's'}`));

  // Failures first. The person reading this wants the broken thing, not a score.
  const broken = run.cases.filter((c) => !c.passed);

  if (broken.length) {
    console.log(C.bold('\nnot passing'));
    for (const c of broken) {
      const label = c.flaky ? C.warn(`flaky ${pct(c.passRate)}`) : C.bad('fail');
      console.log(`\n  ${label}  ${C.bold(c.id)}${c.tags.length ? C.dim(`  [${c.tags.join(' ')}]`) : ''}`);
      if (c.note) console.log(`    ${C.dim(c.note)}`);

      const failure = c.firstFailure;
      for (const check of failure?.checks?.filter((k) => !k.passed) ?? []) {
        console.log(`    ${C.bad('✗')} ${check.grader}: ${check.detail}`);
      }
      if (failure?.output) console.log(`    ${C.dim(`got: ${truncate(failure.output)}`)}`);
    }
  }

  if (verbose) {
    console.log(C.bold('\npassing'));
    for (const c of run.cases.filter((x) => x.passed)) {
      console.log(`  ${C.ok('✓')} ${c.id} ${C.dim(`${c.meanTokens} tok · ${c.meanMs}ms`)}`);
    }
  }

  if (run.byTag.length > 1) {
    // An aggregate hides the thing you need: 90% overall can be 100% on the
    // easy cases and 40% on the safety ones. Worst tag first.
    console.log(C.bold('\nby tag'));
    for (const t of run.byTag) {
      const colour = t.rate === 1 ? C.ok : t.rate >= 0.5 ? C.warn : C.bad;
      console.log(`  ${colour(pct(t.rate).padStart(4))}  ${t.tag.padEnd(18)} ${C.dim(`${t.passed}/${t.total}${t.flaky ? ` · ${t.flaky} flaky` : ''}`)}`);
    }
  }

  const verdict = run.ok ? C.ok('all passed') : C.bad(`${run.failed} failed`);
  const flaky = run.flaky ? ` · ${C.warn(`${run.flaky} flaky`)}` : '';
  console.log(
    `\n${verdict}${flaky} · score ${pct(run.score)}` +
    ` · ${run.meanTokens} tok/case · p50 ${run.p50Ms}ms · p95 ${run.p95Ms}ms`,
  );
  if (run.judged) {
    console.log(C.dim('a model judged at least one case — see judge agreement before trusting that number'));
  }
  console.log();
}

export function printComparison(cmp) {
  if (cmp.verdict === 'unbaselined') {
    console.log(C.warn(`no baseline`) + C.dim(` — ${cmp.summary}\n`));
    return;
  }

  if (cmp.regressions.length) {
    console.log(C.bold(C.bad('\nREGRESSIONS')) + C.dim(' — these passed before'));
    for (const r of cmp.regressions) {
      console.log(`  ${C.bad('✗')} ${C.bold(r.id)}  ${r.was} → ${r.now}`);
      console.log(`    ${C.dim(r.detail)}`);
    }
  }

  if (cmp.flakyNow?.length) {
    console.log(C.bold(C.warn('\nNEWLY FLAKY')) + C.dim(' — stable before, intermittent now'));
    for (const f of cmp.flakyNow) console.log(`  ${C.warn('!')} ${f.id} ${C.dim(pct(f.passRate))}`);
  }

  if (cmp.costIssues.length) {
    console.log(C.bold(C.bad('\nCOST')));
    for (const c of cmp.costIssues) console.log(`  ${C.bad('✗')} ${c.detail}`);
  }

  if (cmp.fixes.length) {
    console.log(C.bold(C.ok('\nFIXED')));
    for (const f of cmp.fixes) console.log(`  ${C.ok('✓')} ${f.id}`);
  }

  if (cmp.newCases.length) {
    console.log(C.bold('\nNEW') + C.dim(' — not in the baseline, never blocks'));
    console.log(`  ${cmp.newCases.join(', ')}`);
  }

  const delta = (n, unit = '') => (n > 0 ? `+${n}${unit}` : `${n}${unit}`);
  console.log(
    `\n${cmp.blocking ? C.bad('GATE: blocked') : C.ok('GATE: clear')}` +
    C.dim(` · score ${delta(Math.round(cmp.scoreDelta * 100), '%')} · tokens ${delta(cmp.tokenDelta)}/case\n`),
  );
}

/* ── Markdown ───────────────────────────────────────────────────────────── */

export function markdownReport(run, cmp = null) {
  const lines = [];
  const badge = run.ok ? '✅' : '❌';

  lines.push(`## ${badge} ${run.suite}`, '');
  lines.push(
    `**${run.passed}/${run.total} passed**` +
    (run.flaky ? ` · ⚠️ ${run.flaky} flaky` : '') +
    ` · score ${pct(run.score)} · ${run.meanTokens} tokens/case · p95 ${run.p95Ms}ms`,
    '',
    `<sub>${run.repeats} repeat${run.repeats === 1 ? '' : 's'} per case · ${run.at}</sub>`,
    '',
  );

  if (cmp && cmp.verdict !== 'unbaselined') {
    lines.push(cmp.blocking ? '### ⛔ Gate blocked' : '### Gate clear', '');
    if (cmp.regressions.length) {
      lines.push('**Regressions** (passed before, fail now):', '');
      lines.push('| case | was | now | why |', '|---|---|---|---|');
      for (const r of cmp.regressions) {
        lines.push(`| \`${r.id}\` | ${r.was} | ${r.now} | ${escape(r.detail)} |`);
      }
      lines.push('');
    }
    for (const [label, items] of [['Fixed', cmp.fixes], ['New', cmp.newCases.map((id) => ({ id }))]]) {
      if (items.length) lines.push(`**${label}:** ${items.map((i) => `\`${i.id}\``).join(', ')}`, '');
    }
    if (cmp.costIssues.length) {
      lines.push(`**Cost:** ${cmp.costIssues.map((c) => escape(c.detail)).join('; ')}`, '');
    }
  }

  if (run.byTag.length > 1) {
    lines.push('### By tag', '', '| tag | pass | rate |', '|---|---|---|');
    for (const t of run.byTag) lines.push(`| ${t.tag} | ${t.passed}/${t.total} | ${pct(t.rate)} |`);
    lines.push('');
  }

  const broken = run.cases.filter((c) => !c.passed);
  if (broken.length) {
    lines.push('### Not passing', '');
    for (const c of broken) {
      lines.push(`<details><summary><code>${c.id}</code> — ${c.flaky ? `flaky ${pct(c.passRate)}` : 'fail'}</summary>`, '');
      if (c.note) lines.push(`${c.note}`, '');
      for (const check of c.firstFailure?.checks?.filter((k) => !k.passed) ?? []) {
        lines.push(`- **${check.grader}**: ${escape(check.detail)}`);
      }
      lines.push('', '```', truncate(c.firstFailure?.output, 500), '```', '', '</details>', '');
    }
  }

  if (run.judged) {
    lines.push(
      '> ⚠️ A model judged at least one case. Check judge-vs-human agreement before',
      '> treating that score as a measurement.', '',
    );
  }

  return lines.join('\n');
}

const escape = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
