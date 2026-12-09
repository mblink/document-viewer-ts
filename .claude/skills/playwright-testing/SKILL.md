---
name: playwright-testing
description: Playwright testing patterns for the viewer — negative controls for race regressions, collecting async errors, the no-mocking stance, and the DOM contract the specs assert on. Use when writing, changing, or reviewing anything under tests/.
---

# Playwright Testing

`tests/pdfViewer.spec.ts` and `tests/layoutModel.spec.ts` make up the suite. They drive the **built example** in Chromium, Firefox and WebKit against a real PDF — there are no unit tests, no jsdom, and no mocks.

## Why there are no unit tests

Everything worth testing here is browser behavior: canvas rendering, layout-dependent text positioning, event timing, worker loading. A unit test with a faked pdf.js would assert that the fake behaves like the fake. **Do not add one to avoid the cost of a browser test** — if a behavior cannot be observed in a browser, question whether it is a behavior.

The corollary: the tests are slower and more valuable than unit tests. Treat a flaky one as a real signal, not a nuisance to retry away.

## Wait on events, never on time

**A test never depends on a timeout or on polling when it could await an event hook or callback instead.** `waitForTimeout`, `window.wait`, `settle` and `expect.poll` race the thing they wait for: they pass when the machine is fast and flake when it is not, and a pass says nothing about why it happened. The viewer and the harness expose signals for everything a test needs to know:

- **`onPageChange`** fires only after a page is displayed with its text layer in the DOM. Resolve a promise from it in the page and await that, then read the text layer directly. The report is the synchronization, so the text layer needs no poll.
- **The harness hooks** (`hold`, `pdfEvents`, `afterRenderSettles`; see below) pin and observe pdf.js steps.
- **A `MutationObserver` or `ResizeObserver`** set up in the page, resolving a promise, waits on DOM and layout changes.
- **A locator assertion** (`toBeAttached`, `toHaveCount`, `toHaveText`) is fine for a DOM state. Playwright waits on it, and it is the public contract anyway.

Timeouts bound an awaited event and report the state observed at the deadline. For an absence assertion, wait for the operation that would have produced the unwanted effect. For hidden-viewer tests, change the outer viewer's width while its page box remains hidden. Await `afterViewerResize(viewer, resize)`, which resolves after the viewer's own observer processes the outer size change, then inspect the PDF event log. Await a replacement paint or teardown before checking for an asynchronous error. The layout model's elapsed waits are scenario inputs that exercise persistent hiding and varied action timing.

**Isolate what a test clicks from layout it does not own.** `viewer.html` also hosts `doc-1` and the Office iframe, and either can still be laying out when a test starts. A probe appended below them can move between Playwright's actionability check and the click. That has sent a `next-button` click into the cross-origin Office iframe, and the viewer never saw it. Vanilla, React, and mapped probes share one host prepended to `<body>`. New probes append inside that host, below the probes that are already there.

## The negative control — non-negotiable for race and leak tests

**A regression test for a race is worthless until you have watched it fail.** These tests can pass for reasons unrelated to the fix, and a green suite then certifies nothing.

The procedure, every time you add or modify one:

1. Write the test. Confirm it passes with the fix in place.
2. **Revert the fix** (comment out the `canvasFree` wait, the `isCurrent` check, the teardown — whatever the test guards).
3. Re-run. **It must fail**, and fail for the reason you expect.
4. Restore the fix. Re-run. It must pass.
5. Only now is the test evidence.

This is not hypothetical. A held-key test in this suite originally passed *without* the fix, because `page.keyboard.press` awaits a round-trip per press and so never produced the overlap it claimed to test. It only became a real test once the presses were dispatched in one synchronous burst.

## Reproducing races deterministically

Awaiting each interaction serializes it and hides the very overlap you are testing. To produce genuine concurrency:

```ts
// Auto-repeat while a key is held: one synchronous burst, no round-trips.
await doc1.evaluate((el, n) => {
  for (let i = 0; i < n; i++) {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  }
}, 8);
```

`click({ noWaitAfter: true })` in a tight loop serves the same purpose for buttons. The rule: **if the harness waits for stability between actions, you are testing the serial path.**

## Asserting the absence of an error

pdf.js reports these faults as **async rejections**, which arrive *after* the assertion you were about to make. Reading the error array too early gives you an empty array and a false pass. So:

- Attach listeners **before** the action (`collectErrors` subscribes to `pageerror` and `console` errors).
- **Await the operation that could surface the error.** For example, wait for the superseded paint to settle and for the replacement layer to attach, or await teardown and the interrupted load.
- Filter for the specific fault (`sameCanvasError`) rather than asserting no errors at all; unrelated console noise should not fail the suite, and a broad assertion invites someone to weaken it later.

## Assert the invariant, not the incident

Prefer assertions that stay true for the right reason:

```ts
await expect(doc1.locator('.text-layer > .textLayer')).toHaveCount(1);  // exactly one — a leak shows up as N
await expect(pageNumber).toHaveValue('9');                              // intent won over completion order
```

`toHaveCount(1)` catches both duplication and disappearance. `toBeAttached()` alone would pass with five stacked layers — which was the bug.

## Assertions that cannot fail

Every one of these was written here, passed, and proved worthless under a negative control. Check a new assertion against this list before trusting it.

| Assertion | Why it can't fail |
| --- | --- |
| `expect(layers).toHaveCount(1)` | `scaleTextLayer` ends in `replaceChildren`, so the count is exactly 1 by construction — no matter what the `isCurrent` guard does. |
| Counting opaque pixels to prove the canvas painted | pdf.js creates its context with `alpha: false` **and** fills the whole canvas white before executing a single operator, so alpha is always 255 and a blank page scores the same as a rendered one. Sample a region known to contain glyphs and count non-white pixels. |
| Counting container children to detect a leaked listener | The leaked handler writes to *detached* nodes — the input, the canvas, the text layer are all off the DOM — so nothing is ever appended back and the count stays 0 either way. |
| Asserting no errors at all on the example page | It embeds a live Microsoft Office viewer for its `.doc`, which throws CSP violations, font failures and XML parse errors of its own. Filter for the specific fault. |

The shared root cause: **the assertion measures something the code guarantees for an unrelated reason.** Ask what single line you would delete to make it fail — if you can't name one, it isn't a control.

Not every guard can be covered. A superseded text-layer run landing last under pdf.js 6 has no failing control on geometry: the layer is sized by CSS, so identical geometry results. Content can differ, which is why page-API tests compare text. Say so rather than writing an assertion that merely passes.

The pdf.js hooks in `example/example.ts` (`hold`, `pdfEvents`, `beginRun`, `afterRenderSettles`, served by `example/harness.html`) are how a test pins a render at a known step — `getPage`, `getTextContent` or `render` — and observes `render`, `cancel`, `painted`, `gotText` and `cleanup` calls without sleeping. A held `getPage` or `getTextContent` runs at once and holds only its result (recorded as `pageReady` / `textReady`, then `gotPage` / `gotText` on release), so release resumes the viewer within microtasks. A held `render` records `paintReady` when the real paint has finished. A held `render` settles only on release and records a `cancel` that arrives meanwhile. `afterRenderSettles(page, fn)` runs `fn` one microtask after the viewer's own reaction to that render settling, which is how a test lands a navigation between two microtasks of the viewer. Use `untilPdfEvent(predicate, description, occurrence?)` to await a recorded PDF event. It checks the existing log and subscribes via `watchPdfEvents` if the event has yet to arrive. Match the run and hold IDs when a page hosts multiple model scenarios. The description identifies the expected event in the 20-second failure message. The optional occurrence distinguishes repeated calls in the same test. When an assertion needs the continuations of a released call to finish, await its delivery and then `nextTask()` to cross the microtask checkpoint. The harness uses `MessageChannel` so the same hook can resume a model action after an observer delivery.

Use `afterPdfTeardown(action)` around the synchronous action that starts teardown. It awaits the PDF loading task's worker destruction and the load promise's settlement, including an interrupted load. A call that initiates no PDF teardown fails immediately.

Use `untilQuiescent(run, viewer)` before asserting the final state when a stale completion could still land. It drains the run's page fetches, paint promises, text extraction and detached text-layer renders. It then checks that PDF and DOM activity stays unchanged across a later layout opportunity.

## The layout model test

`tests/layoutModel.spec.ts` is a randomized model test (fast-check inside Playwright). The spec holds the scenario definitions, the arbitraries and the pass/fail reporting; the in-page interpreter (`runScenario`) and the scenario types live in `example/model.ts` and are reached as `window.documentViewerHarness.runScenario`, so the spec is plain Node code and the page code is typed against the harness. It generates sequences of page requests (including out-of-range and non-integer), zoom and container width changes, hide and reveal at the container, `.wrapper`, `.page-container` and one axis of the page box (`pageWidth`: width 0, `pageHeight`: height 0), flickers within one task or across tasks, microtask `hop`s, consumer rules on the wrapper, canvas and host (`width60`, `contentSized`, `canvasMaxWidth0`, `inheritedProps`: `--page-aspect: auto` and `--page-width: 0px` on the host and container), holds and releases of the hooked `getPage` / `getTextContent` / `render`, React page props (also in a transition) and teardown. Actions that are not `wait`s, `hop`s or transitions run in one task. A `race` action releases a held call and changes the layout or the page a given number of microtask ticks later; one third of the sequences begin with a hold at the page the viewer is sent to so a `race` has something to land on. Each execution first runs a fixed scenario list (persistent hiding at each level, held calls released at varied points, one-axis collapses restored within a frame, each consumer rule, the 2x size cap), so coverage does not depend on what the seed draws. Then everything is released and shown and these must hold:

| Check | Invariant |
| --- | --- |
| `displayed` | the clamped last request is displayed (its text is in the text layer) and the box is not zero in either dimension |
| `bitmap` | the canvas bitmap is the largest one under pdf.js's area and side caps that fits box × `max(devicePixelRatio, 2.5 × 96/72)`, both dimensions within 1px |
| `textlayer` | the text layer matches the box size and `--scale-factor` is the box width over the page width |
| `hidden-work` | no `getPage`, `render` or `getTextContent` call was made while the box measured zero in either dimension (the harness stamps every event with `hidden`) |
| `reports` | each report, when it fires, equals the request in effect (committed props for a React transition) and the box is non-zero at that moment; no consecutive duplicates; the last report is the displayed page |
| `host-props` | the viewer wrote no custom property onto the caller's container, during the run or after teardown |
| `errors` | no console error, uncaught error or ResizeObserver loop error during the sequence |
| `teardown` | after teardown: no children, no viewer class, no pdf call, no report |

### Declared steps in fixed scenarios

A fixed scenario passes by ending on the right page, which it also does when the thing it names never happened: a hold released before the call returned, a consumer observer that never fired, an observer attached to a box that did not exist yet, a zoom whose handler did nothing. So every fixed scenario (`FixedScenario`, whose `declared` list is a required non-empty tuple) lists the steps it claims to exercise, in order. **Steps are observed outcomes, never dispatches**: the only producers are a held call's own pdf events and `observe(step, probe, patience)`, whose probe reads the effect off the page, so a step cannot be recorded for an action that merely ran.

**Every step carries the id of the cause that produced it** (`<step>@<id>`), and a declared step is satisfied only by the same step from the same cause. A step from another hold, another callback or another action never counts, which is what stops cleanup, a later action or a different delivery from satisfying a step by accident. The ids are assigned when the cause starts:

| Id | Cause | Where it comes from |
| --- | --- | --- |
| `aN` | the Nth action of the scenario (`a1` is the first) | the action's position; every `hide`/`show`/`held`/`css`/`width`/`zoom`/`goTo` step, and the `delivered` step of a `painted` action, carries the id of the action that dispatched it (a `race` or `flicker` is one action) |
| `hold#N` | the hold placed by action N | the harness stamps every pdf event of a call with the hold that was in place when the call was made (`PdfEvent.hold`); every event, held or not, also carries the run in which the call was made (`PdfEvent.run`, from `beginRun()`). Every reader in the model (hold events, unheld paints, hidden work, teardown counts) reads only the events of its own run, so the same `hold#N` in another scenario of the same page session, or a paint that settles late from an earlier run, never counts |
| `cb#N` | the Nth invocation of the consumer's `ResizeObserver` callback | `hide`, `navigate` and `reveal` of one invocation share its id, so a reveal from another callback never completes a hide and navigate from this one |

`Step` is a union of template literal types, one per id kind, so a step kind cannot be stamped with the wrong kind of id, and the recorders (`actionStep`, `holdStep`, `callbackStep`) are the only code that builds one. Each kind, what records it, and what it does and does not verify:

| Step | Recorded when |
| --- | --- |
| `ready:<point>:<page>@hold#N` | a `reached` action finds the pdf event of hold N for that page (the call is at its hold) and hold N is still live: not released by the scenario and not yet delivered |
| `delivered:<point>:<page>:collapsed\|visible@hold#N` | the result of a call made under hold N reached the viewer, stamped with whether the box measured zero at that moment (a pdf event) |
| `delivered:render:<page>:visible@aN` | a `painted` action finds the page's unheld paint delivered while the box measured non-zero |
| `hide:<level>@aN` | the level's box measures zero right after action N (no client rects for `display:none`, width 0 or height 0 for a one-axis collapse) |
| `held:<level>@aN` | the level still measures collapsed immediately before action N's show |
| `show:<level>@aN` | the level's box measures non-zero right after action N |
| `css:<rule>@aN` | the rule's computed effect reads back while action N's window is open (wrapper width 60% of its parent, `max-width: 420px`, canvas `max-width: 0px`, `--dvts-page-width: 0px` on the container); the window ends when the rule is toggled again |
| `width:<px>@aN` | the container's computed width is that many px right after action N |
| `zoom:<n>@aN` | the zoom control reads `n` and the viewer has applied it to the page box (`width: n%`) right after action N |
| `goTo:<p>@aN` | the viewer's page input existed and read something else when action N started and reads `p` (clamped) while the window is open (an input that has not mounted yet at the start never satisfies it); the window ends at the next page request. This checks the input the viewer exposes, not that the page rendered |
| `consumer:<target>:hide@cb#N` / `reveal@cb#N` | the wrapper measures not rendered / rendered, read inside callback N or its microtask |
| `consumer:<target>:navigate@cb#N` | the page input existed and read something else when callback N started and reads the requested page (clamped) while the window is open; the window ends at the next page request |
| `consumer:<target>:guarded@aN` | a callback ran while the wrapper was not rendered and returned without acting, and action N is the one holding the wrapper (or the container) hidden; no callback ordinal is involved, so an extra observer delivery cannot shift it, and a guard that never ran leaves the step unrecorded |

A declared step missing from the run fails with `declared step did not happen: <step>`; one present only out of order fails with `declared step happened out of the declared order: <step>`. Recording closes when the last action has run and before the cleanup begins: the cleanup releases every hold and shows every level, and nothing it causes is recorded, so a scenario that needs a delivery must release the hold itself and wait for the delivery. Never add a step recorded where the action is dispatched, and never record from the cleanup (it uses `applyHidden`, which records nothing). A scenario meant to hit the bitmap cap sets `mustCap` and fails when its uncapped bitmap does not exceed the cap. Randomized scenarios declare no steps and install no step probes.

Use `delivered` to wait for a held result to reach the viewer before declared-step recording closes. The model observes asynchronous steps through PDF events, DOM mutations and callbacks. Generated waits and persistent hides deliberately vary action timing.

A scenario that dispatches a request waits for the page input with the `pageInput` action (an observed condition, never a sleep), because the `goTo` probe requires the input to exist when the action starts. When you add a fixed scenario, declare the steps its name depends on, not just the actions it runs, and wait for the thing to exist (`reached`, `painted`, `consumerObserver` with `wait`) instead of sleeping. Check the declaration with a mutation that skips the step (release after the restore, a callback that returns at once, a release left to the cleanup, a reveal from another callback, a goTo to the page the input already shows): the scenario must fail with the message above.

Running it:

```bash
CI=1 npx playwright test tests/layoutModel.spec.ts --project=chromium         # fixed scenarios, then 40 runs at 1x and 10 at 2x
MODEL_SEEDS=20 MODEL_RUNS=100 npx playwright test tests/layoutModel.spec.ts --project=chromium -g "1x.*seed"   # 2000 sequences
MODEL_SEED=123 MODEL_RUNS=100 npx playwright test tests/layoutModel.spec.ts -g "1x.*seed"                       # a different starting seed
```

`MODEL_SEED` is the first seed (default 20260601), `MODEL_SEEDS` how many consecutive seeds, `MODEL_RUNS` the sequences per seed. Each seed is its own test, named with the seed; the 2x test uses `MODEL_SEED + 7919`, so it is not a prefix of the 1x run. A test that runs fewer sequences than configured, or that fast-check interrupts on its time limit, fails. All checks and all fixed scenarios always run. The three variables are refused when `CI` is set, so CI is pinned to the defaults.

Reading a failure: fast-check shrinks to the smallest action list. The `[cause]` lists it, one action per line (`aN` is the action's id), then the violated invariants, for example:

```text
vanilla viewer, initial page undefined
  a1. hold getTextContent(2)
  a2. goToPage(2)
  a3. wait until getTextContent(2) is held by the viewer
  a4. hide pageWidth (width 0, height kept), release getTextContent(2), let 5 microtask ticks pass, show pageWidth, all within one frame
page 2 is requested but no page is displayed
```

Replay it by hand: actions in a row run in one task unless they are a `wait` or a `hop`. The counterexample line above the cause also prints the seed and `path`; passing `{ seed, path }` to `fc.assert` replays that exact case. A failing fixed scenario is listed as is, not shrunk, and every failing one is listed. Shrinking is cut off after 100s, so a very long failure may print a longer list than the minimum.

The negative control applies to the model too. Removing `rearm()` makes a hide, request, reveal sequence strand; dropping the `resume()` layout check makes `reports` fail with a release followed by a hide. When you fix a model failure, keep the fix only if removing it brings the same sequence back.

## The DOM contract

The specs assert on the same runtime-assigned class names that `styles/styles.css` is keyed to: `.textLayer` (pdf.js's own), `.text-layer`, `.page-container`, `.page-number-input`, `.prev-button`, `.next-button`, `.zoom-select`, and the `#doc-1` / `#doc-1-canvas` ids from the example. **Renaming any of them means updating `base.ts`, `styles.css`, and this spec together** — the compiler cannot see any of these edges.

## Naming

Name a test for the behavior it verifies, not the mechanism you hope it exercises. "serves the wasm decoders beside the worker" is honest about testing the server mount; "serves the wasm decoders rather than 404ing" would overclaim, since it does not exercise the URL derivation. An overclaiming name is worse than no test — it stops someone from writing the real one.

## Running

```bash
CI=1 npm test                                                  # all three engines
CI=1 npx playwright test --project=chromium                         # one engine
CI=1 npx playwright test --project=chromium -g "controls work"      # one test
CI=1 npx playwright test --headed / --debug                         # watch / step
npx playwright show-report                                     # traces (on-first-retry)
```

Install the browsers with `npx playwright install`. The PDF fixture needs network access. Use `CI=1` to fail if another server already owns port 8080. If the port is busy, wait and retry.

## Anti-patterns

- A race test added without running the negative control
- `waitForTimeout`, `window.wait` or `expect.poll` where an event hook or callback exists (see "Wait on events, never on time")
- Asserting `toBeAttached()` where the bug is duplication — use `toHaveCount`
- Awaiting each interaction in a test whose whole point is overlap
- Mocking pdf.js
- Testing only Chromium because it is fastest — engines differ in promise scheduling, which is exactly where these bugs live
- Weakening an assertion to make CI green
