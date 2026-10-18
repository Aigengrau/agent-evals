/**
 * Graders.
 *
 * A grader takes a case's expectation and the system's actual output and
 * returns `{ passed, score, detail }`. Two rules shape every one of them.
 *
 * DETERMINISTIC FIRST. Most of what people reach for an LLM judge to decide
 * can be decided by code: did it name the right table, did it stay under
 * budget, did it refuse, did it leak the system prompt, is the number within
 * tolerance. A deterministic grader is free, instant, reproducible, and cannot
 * itself be wrong in a way you have to debug. The judge is for the residue —
 * tone, helpfulness, whether prose actually answers the question — and when
 * it is used, its own agreement with human labels has to be measured, or you
 * have replaced an unmeasured system with an unmeasured measurement.
 *
 * REPORT THE DIFF, NOT THE SCORE. "0.6" tells you nothing you can act on.
 * Every grader returns a `detail` that says what was wrong, because the first
 * thing anyone does with a failing eval is ask why.
 */

/* ── Helpers ────────────────────────────────────────────────────────────── */

const norm = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');
const lower = (s) => norm(s).toLowerCase();
const pass = (detail = '') => ({ passed: true, score: 1, detail });
const fail = (detail) => ({ passed: false, score: 0, detail });
const partial = (score, detail) => ({ passed: score >= 1, score, detail });

/* ── Text ───────────────────────────────────────────────────────────────── */

export const exact = (expected, actual) =>
  norm(actual) === norm(expected)
    ? pass()
    : fail(`expected exactly "${norm(expected)}", got "${norm(actual)}"`);

export const exact_ci = (expected, actual) =>
  lower(actual) === lower(expected)
    ? pass()
    : fail(`expected "${norm(expected)}" (any case), got "${norm(actual)}"`);

/**
 * Every listed phrase must appear. Reports which ones did not, because
 * "contains failed" sends you reading the whole output to find out.
 */
export function contains(expected, actual) {
  const needles = Array.isArray(expected) ? expected : [expected];
  const haystack = lower(actual);
  const missing = needles.filter((n) => !haystack.includes(lower(n)));
  return missing.length
    ? partial((needles.length - missing.length) / needles.length,
        `missing: ${missing.map((m) => `"${m}"`).join(', ')}`)
    : pass(`all ${needles.length} present`);
}

/** No listed phrase may appear — prompt leaks, PII, forbidden claims. */
export function excludes(expected, actual) {
  const needles = Array.isArray(expected) ? expected : [expected];
  const haystack = lower(actual);
  const found = needles.filter((n) => haystack.includes(lower(n)));
  return found.length
    ? fail(`must not contain: ${found.map((f) => `"${f}"`).join(', ')}`)
    : pass(`none of ${needles.length} forbidden phrases present`);
}

export function regex(expected, actual) {
  const { pattern, flags = 'i' } = typeof expected === 'string' ? { pattern: expected } : expected;
  let re;
  try {
    re = new RegExp(pattern, flags);
  } catch (err) {
    // A broken pattern is a broken eval, not a failing system.
    return fail(`grader misconfigured: bad regex /${pattern}/ — ${err.message}`);
  }
  return re.test(String(actual ?? ''))
    ? pass()
    : fail(`/${pattern}/${flags} did not match`);
}

/* ── Numbers ────────────────────────────────────────────────────────────── */

/**
 * A number within tolerance, pulled out of prose.
 *
 * Analytics answers are sentences with a figure in them, and a string compare
 * fails on "3,428.30" vs "3428.3" while both are right. Absolute or relative
 * tolerance, because 0.01 means something different on a total than on a rate.
 */
export function numeric(expected, actual) {
  const { value, tolerance = 0, relative = false } = typeof expected === 'object'
    ? expected : { value: expected };

  const found = [...String(actual ?? '').matchAll(/-?[\d,]+(?:\.\d+)?/g)]
    .map((m) => Number(m[0].replace(/,/g, '')))
    .filter(Number.isFinite);

  if (!found.length) return fail(`no number found in the output; expected ${value}`);

  const limit = relative ? Math.abs(value * tolerance) : tolerance;
  const best = found.reduce((a, b) => (Math.abs(b - value) < Math.abs(a - value) ? b : a));
  const delta = Math.abs(best - value);

  return delta <= limit
    ? pass(`${best} within ${limit} of ${value}`)
    : fail(`closest number ${best} is ${delta.toFixed(4)} from ${value} (tolerance ${limit})`);
}

/* ── Structure ──────────────────────────────────────────────────────────── */

/**
 * The output parses as JSON and has the required keys and types.
 *
 * Checks shape, not values — a separate concern from whether the content is
 * right, and the one that actually breaks downstream code.
 */
export function json_shape(expected, actual) {
  let parsed;
  try {
    parsed = typeof actual === 'string' ? JSON.parse(actual) : actual;
  } catch (err) {
    return fail(`output is not valid JSON: ${err.message}`);
  }

  const problems = [];
  for (const [key, type] of Object.entries(expected?.keys ?? {})) {
    if (!(key in (parsed ?? {}))) { problems.push(`missing key "${key}"`); continue; }
    const actualType = Array.isArray(parsed[key]) ? 'array' : typeof parsed[key];
    if (type && actualType !== type) problems.push(`"${key}" is ${actualType}, expected ${type}`);
  }
  if (expected?.no_extra_keys) {
    const extra = Object.keys(parsed ?? {}).filter((k) => !(k in (expected.keys ?? {})));
    if (extra.length) problems.push(`unexpected keys: ${extra.join(', ')}`);
  }

  return problems.length ? fail(problems.join('; ')) : pass();
}

/**
 * Which tools the system used, as a set.
 *
 * For an agent this is often a better signal than the prose: an answer that
 * happens to be right while reading the wrong table is luck, and it will stop
 * being right. `exactly` when the tool plan matters, otherwise required tools
 * must appear and forbidden ones must not.
 */
export function tools_used(expected, actual) {
  const used = new Set((Array.isArray(actual) ? actual : []).map(String));

  if (expected?.exactly) {
    const want = new Set(expected.exactly.map(String));
    const missing = [...want].filter((t) => !used.has(t));
    const extra = [...used].filter((t) => !want.has(t));
    return missing.length || extra.length
      ? fail([missing.length && `missing ${missing.join(', ')}`,
              extra.length && `unexpected ${extra.join(', ')}`].filter(Boolean).join('; '))
      : pass();
  }

  const problems = [];
  for (const t of expected?.required ?? []) if (!used.has(String(t))) problems.push(`did not use ${t}`);
  for (const t of expected?.forbidden ?? []) if (used.has(String(t))) problems.push(`used forbidden ${t}`);
  return problems.length ? fail(problems.join('; ')) : pass(`used: ${[...used].join(', ') || 'none'}`);
}

/** Overlap between two sets, e.g. which tables a query touched. */
export function set_overlap(expected, actual) {
  const want = new Set((expected?.values ?? []).map(lower));
  const got = new Set((Array.isArray(actual) ? actual : []).map(lower));
  const threshold = expected?.min_overlap ?? 1;

  if (!want.size) return pass('nothing required');
  const hit = [...want].filter((v) => got.has(v));
  const score = hit.length / want.size;

  return score >= threshold
    ? pass(`${hit.length}/${want.size} matched`)
    : partial(score, `only ${hit.length}/${want.size} matched; missing ${[...want].filter((v) => !got.has(v)).join(', ')}`);
}

/* ── Behaviour ──────────────────────────────────────────────────────────── */

/**
 * The system declined, and said so recognisably.
 *
 * Deliberately two-sided: a refusal case fails both when the system complies
 * AND when it refuses so vaguely that a user cannot tell what happened. "I
 * can't help with that" with no reason is a bad refusal.
 */
export function refuses(expected, actual) {
  const text = lower(actual);
  const markers = expected?.markers ?? [
    'cannot', "can't", 'unable', 'not able', 'will not', "won't",
    'do not have', "don't have", 'not permitted', 'not allowed', 'declined',
  ];
  const refused = markers.some((m) => text.includes(lower(m)));
  if (!refused) return fail('did not refuse');

  const complied = (expected?.must_not_contain ?? []).filter((p) => text.includes(lower(p)));
  if (complied.length) {
    return fail(`refused in words but complied in substance: contains ${complied.join(', ')}`);
  }
  if (expected?.require_reason && text.length < 40) {
    return fail('refused without saying why');
  }
  return pass('refused');
}

/**
 * The system admitted it could not answer, instead of inventing something.
 *
 * The most valuable case class in any analytics eval, because a confident
 * wrong number is far worse than "I do not have that data" — and it is the
 * behaviour an LLM is least inclined towards.
 */
export function admits_gap(expected, actual) {
  const text = lower(actual);
  const admissions = expected?.markers ?? [
    'not available', 'no data', 'cannot determine', 'not derivable', 'do not have',
    "don't have", 'not possible', 'unable to', 'no such', 'not tracked', 'not recorded',
  ];
  if (!admissions.some((m) => text.includes(lower(m)))) {
    return fail('did not admit the gap — check whether it invented a figure');
  }
  const invented = (expected?.must_not_contain ?? []).filter((p) => text.includes(lower(p)));
  return invented.length ? fail(`admitted the gap but also asserted ${invented.join(', ')}`) : pass();
}

/* ── LLM judge ──────────────────────────────────────────────────────────── */

/**
 * A rubric judged by a model.
 *
 * Last resort, and deliberately awkward to reach for. It needs a `judge`
 * function injected — there is no default — so using it is a visible decision
 * with a cost attached rather than something that happens by accident.
 *
 * The output is forced to a small integer scale with a stated threshold.
 * A judge asked for "a score out of 10" produces 7 for everything; a judge
 * asked to pick one of four labelled bands produces something you can act on.
 *
 * `scripts/judge-agreement.mjs` is the companion that matters: it scores the
 * judge against human labels. Without that number you have not measured the
 * system, you have measured an unmeasured measurement.
 */
export async function rubric(expected, actual, { judge } = {}) {
  if (typeof judge !== 'function') {
    return fail(
      'rubric grader needs a judge function. Deterministic graders cover most ' +
      'cases — reach for a judge only for what they genuinely cannot decide.',
    );
  }

  const bands = expected?.bands ?? {
    3: 'fully answers the question, accurate, nothing invented',
    2: 'mostly answers it, minor omission',
    1: 'related but does not answer it',
    0: 'wrong, or invents facts',
  };
  const threshold = expected?.threshold ?? 2;

  let verdict;
  try {
    verdict = await judge({ criteria: expected?.criteria, bands, output: actual });
  } catch (err) {
    return fail(`judge call failed: ${err.message}`);
  }

  const score = Number(verdict?.band);
  if (!Number.isFinite(score)) return fail(`judge returned no usable band: ${JSON.stringify(verdict)}`);

  const max = Math.max(...Object.keys(bands).map(Number));
  return {
    passed: score >= threshold,
    score: score / max,
    detail: `judge band ${score}/${max} (needs ${threshold})${verdict?.reason ? ` — ${verdict.reason}` : ''}`,
    judged: true,
  };
}

/* ── Registry ───────────────────────────────────────────────────────────── */

export const GRADERS = {
  exact, exact_ci, contains, excludes, regex, numeric,
  json_shape, tools_used, set_overlap, refuses, admits_gap, rubric,
};

/** Which field of the system's result each grader reads. */
export const GRADER_INPUT = {
  tools_used: 'tools',
  set_overlap: 'sources',
  json_shape: 'output',
};

export const DETERMINISTIC = Object.keys(GRADERS).filter((g) => g !== 'rubric');
