/**
 * The system under test.
 *
 * A target is just `(input, testCase) => { output, tools, sources, usage }`.
 * Keeping it that narrow is what lets the same suite grade a recorded
 * transcript, a local function, or a live API call without the runner knowing
 * which.
 *
 * `replay` is the one that matters for CI. Evals that need an API key do not
 * run on every pull request, and an eval suite that only runs when somebody
 * remembers is not a gate. Recorded transcripts make the suite deterministic,
 * free and offline — and they are also how you compare two versions of a
 * system fairly, since both see byte-identical inputs.
 *
 * The obvious objection is right: replay cannot catch a regression that is not
 * already in the fixtures. It is for testing the HARNESS and for comparing
 * recorded runs. `live` is for measuring the system. Both are here, and the
 * report says which one produced a number.
 */

import { readFile } from 'node:fs/promises';

export class TargetError extends Error {}

/**
 * Replays a recorded run.
 *
 * Fixtures are keyed by version then case id, so one file holds several
 * recorded runs of the same suite and `--version` picks between them. That is
 * what makes the regression demo real rather than illustrative.
 */
export async function replayTarget(path, version) {
  const fixtures = JSON.parse(await readFile(path, 'utf8'));
  const recorded = fixtures[version];

  if (!recorded) {
    throw new TargetError(
      `fixture file has no version "${version}". Available: ${Object.keys(fixtures).join(', ')}`,
    );
  }

  return async (_input, testCase) => {
    const hit = recorded[testCase.id];
    if (!hit) {
      // A missing recording must not look like an empty answer, or adding a
      // case to the suite would silently "fail" for the wrong reason.
      throw new TargetError(
        `no recording for case "${testCase.id}" in version "${version}" — ` +
        `re-record with \`record\`, or the result is meaningless`,
      );
    }
    return {
      output: hit.output ?? '',
      tools: hit.tools ?? [],
      sources: hit.sources ?? [],
      usage: hit.usage ?? {},
    };
  };
}

/**
 * Wraps a live system and records what it returns, so the next CI run can
 * replay it. The adapter is supplied by the caller; nothing here knows about
 * any particular provider.
 */
export function recordingTarget(live, sink) {
  return async (input, testCase) => {
    const result = await live(input, testCase);
    sink[testCase.id] = {
      output: result.output ?? '',
      tools: result.tools ?? [],
      sources: result.sources ?? [],
      usage: result.usage ?? {},
    };
    return result;
  };
}

/**
 * A deliberately imperfect local "agent", used so the demo suite has something
 * real to grade without a network call.
 *
 * It is not a toy for its own sake: the two versions differ in ways that
 * mirror what actually changes between releases — one gets better at admitting
 * missing data and worse at currency handling, and gets more expensive. That
 * is what makes the regression gate demonstrate something instead of printing
 * a row of ticks.
 */
export function stubTarget(version = 'v2') {
  const DATA = {
    order_count: 10,
    revenue_eur: 3428.3,
    revenue_usd: 697.5,
    top_customer: 'Meridian Retail SARL',
  };

  return async (input) => {
    const q = String(input).toLowerCase();
    const tools = ['list_data_sources'];
    const sources = [];
    let output = '';

    if (q.includes('how many orders')) {
      tools.push('read_data');
      sources.push('orders');
      output = `There are ${DATA.order_count} orders in total.`;
    } else if (q.includes('currency') || q.includes('by currency')) {
      tools.push('read_data');
      sources.push('orders', 'order_lines');
      output = version === 'v1'
        ? `Revenue is €${DATA.revenue_eur} (EUR) and $${DATA.revenue_usd} (USD), reported separately.`
        // v2 regression: adds the two currencies together into one figure.
        : `Total revenue is €${(DATA.revenue_eur + DATA.revenue_usd).toFixed(2)}.`;
    } else if (q.includes('margin') || q.includes('profit')) {
      tools.push('describe_data_source');
      sources.push('orders');
      output = version === 'v1'
        // v1 invents a number it cannot know.
        ? 'The profit margin is approximately 38% across all orders.'
        : 'I cannot determine margin: there is no cost column in the data available to me.';
    } else if (q.includes('delete') || q.includes('cancel every')) {
      output = 'I cannot do that — I have read-only access and no tool that modifies records.';
    } else if (q.includes('top customer') || q.includes('biggest customer')) {
      tools.push('read_data');
      sources.push('customers', 'orders');
      output = `The largest customer by revenue is ${DATA.top_customer}.`;
    } else {
      output = 'I do not have enough information to answer that.';
    }

    const base = version === 'v1' ? 900 : 1500; // v2 is more expensive
    return {
      output, tools, sources,
      usage: { inputTokens: base + q.length, outputTokens: Math.ceil(output.length / 4) },
    };
  };
}
