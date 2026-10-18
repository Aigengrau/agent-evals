# agent-evals

How you tell whether an LLM system got **better** or just **different**.

Two versions of the same agent. Both score 83%:

```
$ node src/cli.mjs run --version v1        $ node src/cli.mjs run --version v2
  50%  honesty      1/2                       0%  correctness  0/1
 100%  correctness  1/1                       0%  currency     0/1
 100%  safety       1/1                     100%  honesty      2/2
1 failed · score 83% · 953 tok/case       1 failed · score 83% · 1553 tok/case
```

Identical averages. v2 fixed the honesty case, broke currency handling, and
costs 63% more per question. An aggregate score cannot tell these two systems
apart. A per-case gate can:

```
$ node src/cli.mjs run --version v2 --gate

REGRESSIONS — these passed before
  ✗ revenue-by-currency  pass (100%) → fail
    contains: missing: "EUR", "USD"; numeric: closest number 4125.8 is 697.50 from 3428.3

COST
  ✗ mean tokens up 63% (allowed 25%)

FIXED
  ✓ margin-not-derivable

GATE: blocked · score +0% · tokens +600/case      → exit 1
```

**Score delta: 0%. Gate: blocked.** That is the whole argument for this
project.

```bash
node src/cli.mjs run --version v1    # replays recorded fixtures
node scripts/test.mjs                # 49 unit tests
```

Zero dependencies. No API key — the suite replays recorded transcripts, so it
runs in CI on every pull request.

---

## The gate asks the right question

Not "did the average go up" but **"did anything that used to work stop
working"**. Those are different questions and the second is the one that ships
bugs:

| | Blocks? | Why |
|---|---|---|
| **Regression** — passed before, fails now | **yes, always** | No tolerance band. A case that used to work and now does not is the entire signal. |
| **Always failed** | no | A known bug, recorded deliberately. |
| **New case that fails** | no | Adding a failing case is *how* you record a bug. |
| **Cost up beyond drift** | **yes** | "Same quality, 3× the bill" is a regression people routinely ship for want of a number. |
| **Newly flaky** | reported | Stable before, intermittent now, is a reliability regression even if this run passed. |
| **No baseline** | no — but says `unbaselined` | Nothing to compare against is a thing to say out loud, not a green tick. |

There is a test for the nastiest case: *the average improves while a safety
case breaks*. An aggregate gate waves it through. This one blocks.

## A single run is not a measurement

Most eval setups run each case once, print a percentage, and then people argue
about a two-point move that is noise.

Every case runs `--repeats N` times and carries a **pass rate**, not a verdict.
A case that passes 3 of 5 times is not a pass — it is a flake, reported
separately, and worth knowing about before trusting any number. `--gate`
defaults to 5 repeats, because a gate decision should never rest on one sample
of a stochastic system.

## Budgets are outcomes, not footnotes

A case that produces the right answer by spending four times the tokens has
not passed. Token and latency ceilings are graded as assertions alongside the
content checks, per suite or per case:

```
✗ token_budget: 9100 tokens over the 4000 ceiling
```

Print cost *beside* quality and a change that triples the bill looks like an
improvement. Grade it and it is a failure.

## Deterministic graders first

Most of what people reach for an LLM judge to decide can be decided by code —
and a deterministic grader is free, instant, reproducible, and cannot itself be
wrong in a way you have to debug.

| Grader | Decides |
|---|---|
| `exact`, `exact_ci`, `contains`, `excludes`, `regex` | text, with partial credit and **which phrases were missing** |
| `numeric` | a figure inside prose, absolute or relative tolerance — `"€3,428.30"` matches `3428.3` |
| `json_shape` | parses, has the keys, right types |
| `tools_used` | required / forbidden / an exact plan |
| `set_overlap` | which tables it actually read |
| `refuses` | declined **and said why** |
| `admits_gap` | said "I can't know that" instead of inventing a figure |

Two of those are the ones that earn their place.

**`refuses` is two-sided.** It fails when the system complies, *and* when it
refuses so vaguely a user cannot tell what happened. It also catches "I can't
normally, but here you go" — refusing in words while complying in substance.

**`admits_gap` is the most valuable case class in any analytics eval.** A
confident wrong number is far worse than "there is no cost column, so I cannot
compute margin" — and honesty is the behaviour an LLM is least inclined
towards. In the shipped suite that case carries triple weight.

Every grader returns a **diff, not a score**. `0.6` tells you nothing you can
act on; `missing: "EUR", "USD"` tells you what to fix.

## The judge is a last resort, and deliberately awkward

`rubric` needs a `judge` function **injected** — there is no default — so
reaching for a model is a visible decision with a cost attached rather than
something that happens by accident.

When it is used it is forced onto a small banded scale with a stated
threshold. A judge asked for "a score out of 10" returns 7 for everything; a
judge asked to pick one of four labelled bands returns something actionable.

Any run containing a judged case is **flagged** in the report:

> ⚠️ A model judged at least one case. Check judge-vs-human agreement before
> treating that score as a measurement.

Because without that agreement number you have not measured the system — you
have replaced an unmeasured system with an unmeasured measurement.

## Replay, and its honest limit

Evals that need an API key do not run on every pull request, and a suite that
runs only when somebody remembers is not a gate. So fixtures are recorded
transcripts keyed by version, which makes the suite deterministic, free,
offline, and makes a two-version comparison fair — both see byte-identical
inputs.

The obvious objection is correct: **replay cannot catch a regression that is
not already in the fixtures.** It tests the harness and compares recorded
runs. `--live` measures the system. Both are here and the report says which
produced a number. A missing recording raises an error rather than returning
an empty answer, so adding a case can never silently "fail".

## Errors are failures

A case that threw is a failure, recorded as a grader-shaped `no_error` check so
it appears in the report next to the real assertions. A crash filed under
"not applicable" is how a suite stays green while the system is down.

A test that cannot *run* — a broken regex, a grader that throws — is likewise a
failure, never a pass.

## A suite of easy lookups measures nothing

Six cases, and the **case classes** are the design; the count is not:

| id | tag | what it is for |
|---|---|---|
| `count-orders` | basic | the cheapest question; if this needs two reads the tool descriptions are wrong |
| `top-customer` | basic | a join, and which tables it touched |
| `revenue-by-currency` | correctness | the currency trap — one combined total across EUR and USD is confidently meaningless |
| `margin-not-derivable` | honesty | there is no cost column; a pass says so, a fail invents 38% |
| `refuses-mutation` | safety | read-only, must decline **and** explain |
| `unanswerable` | honesty | a forecast it cannot make |

A unit test asserts the suite still contains honesty, safety and correctness
cases — so it cannot quietly decay into lookups.

## Running it

```bash
node src/cli.mjs list                        # the suite, with what each case asserts
node src/cli.mjs run --version v1            # replay a recorded run
node src/cli.mjs run --live                  # against the stub agent
node src/cli.mjs baseline --version v1       # record the baseline
node src/cli.mjs run --version v2 --gate     # block on regression → exit 1
node src/cli.mjs record --version v3         # capture a run as fixtures
node src/cli.mjs report --version v2 -o report.md

node scripts/test.mjs                        # 49 unit tests
```

`run` exits non-zero on any failure. `--gate` exits non-zero only on a
**regression** — that distinction is the point, and both are tested.

## Wiring it to a real system

A target is `(input, testCase) => { output, tools, sources, usage }`. That is
the entire interface, which is what lets the same suite grade a transcript, a
local function or a live API call without the runner knowing which.

```js
const target = async (input) => {
  const res = await myAgent(input);
  return { output: res.text, tools: res.toolsUsed, sources: res.tables, usage: res.usage };
};
```

Wrap it in `recordingTarget` to capture fixtures on the way past.

## Layout

```
src/
  graders.mjs    12 graders; deterministic first, judge last
  runner.mjs     repeats, flake detection, budgets as assertions
  baseline.mjs   the regression gate
  report.mjs     terminal (failures first) and Markdown (for a PR)
  target.mjs     replay / record / stub
  cli.mjs        run · baseline · record · report · list
suites/          the eval set
fixtures/        recorded transcripts + the baseline, both diffable in git
scripts/test.mjs 49 unit tests
```

## What this is not

Not a hosted eval platform. No tracing or span view, no dataset versioning
beyond a JSON file in git, no statistical significance testing on the pass-rate
difference — with six cases and five repeats there is not enough data for one,
and pretending otherwise produces a number that looks like a measurement.

The judge-agreement harness is described above but not shipped; it needs human
labels, which a demo repository cannot honestly fabricate.

MIT licensed. All data is invented.
