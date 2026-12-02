import * as fc from 'fast-check';
import type { Action, CallbackId, CappedScenario, FixedScenario, Level, Point, Rule, Scenario, Step } from '../example/model.js';
import { Page, test } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const fixture = 'https://raw.githubusercontent.com/mozilla/pdf.js/ba2edeae/web/compressed.tracemonkey-pldi-09.pdf';

const inCi = process.env.CI !== undefined && process.env.CI !== '';
const sized = (name: string, pinned: number): number => {
  const raw = process.env[name];
  if (raw === undefined) return pinned;
  if (inCi) throw new Error(`${name} resizes the model test and is refused when CI is set`);
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer, got "${raw}"`);
  return n;
};
const seed = sized('MODEL_SEED', 20260601);
const seeds = sized('MODEL_SEEDS', 1);
const runs = sized('MODEL_RUNS', 40);

const squash = (text: string) => text.replace(/\s+/g, '');

type Fixture = { readonly data: Buffer; readonly texts: ReadonlyArray<string>; readonly pageWidth: number };

const loadFixture = async (): Promise<Fixture> => {
  const data = Buffer.from(await (await fetch(fixture)).arrayBuffer());
  const doc = await getDocument({ data: new Uint8Array(data) }).promise;
  const pages = await Promise.all(Array.from({ length: doc.numPages }, async (_, i) => await doc.getPage(i + 1)));
  const texts = await Promise.all(pages.map(async (p) => {
    const content = await p.getTextContent();
    return squash(content.items.map((item) => ('str' in item ? item.str : '')).join(''));
  }));
  return { data, texts, pageWidth: pages[0]?.getViewport({ scale: 1 }).width ?? 0 };
};

const levels: ReadonlyArray<Level> = ['container', 'wrapper', 'page', 'pageWidth', 'pageHeight'];
const points: ReadonlyArray<Point> = ['getPage', 'getTextContent', 'render'];

const scenarioArb = (numPages: number): fc.Arbitrary<Scenario> => {
  const inRange = fc.integer({ min: 1, max: numPages });
  const pageArb = fc.oneof(
    { weight: 8, arbitrary: inRange },
    { weight: 2, arbitrary: fc.constantFrom(0, -3, numPages + 1, 99) },
    { weight: 1, arbitrary: fc.constantFrom(2.5, Number.NaN) },
  );
  const level = fc.constantFrom<Level>(...levels);
  const point = fc.constantFrom<Point>(...points);
  const across = fc.constantFrom<'sync' | 'task'>('sync', 'task');
  const rule = fc.constantFrom<Rule>('width60', 'contentSized', 'canvasMaxWidth0', 'inheritedProps');
  const action: fc.Arbitrary<Action> = fc.oneof(
    { weight: 5, arbitrary: fc.constantFrom(0, 20, 120, 400).map((ms): Action => ({ kind: 'wait', ms })) },
    { weight: 4, arbitrary: fc.constantFrom(1, 2, 3, 5, 8, 13, 21).map((n): Action => ({ kind: 'hop', n })) },
    { weight: 5, arbitrary: pageArb.map((page): Action => ({ kind: 'goTo', page })) },
    { weight: 3, arbitrary: fc.tuple(pageArb, fc.boolean()).map(([page, transition]): Action => ({ kind: 'prop', page, transition })) },
    { weight: 3, arbitrary: fc.constantFrom(50, 80, 100, 125, 300, 400).map((percent): Action => ({ kind: 'zoom', percent, wait: false })) },
    { weight: 2, arbitrary: fc.constantFrom<number | null>(null, 500, 900).map((px): Action => ({ kind: 'width', px })) },
    { weight: 4, arbitrary: level.map((l): Action => ({ kind: 'hide', level: l })) },
    { weight: 4, arbitrary: level.map((l): Action => ({ kind: 'show', level: l })) },
    { weight: 5, arbitrary: fc.tuple(level, across).map(([l, a]): Action => ({ kind: 'flicker', level: l, across: a })) },
    { weight: 5, arbitrary: fc.tuple(rule, fc.boolean()).map(([r, on]): Action => ({ kind: 'css', rule: r, on })) },
    { weight: 7, arbitrary: fc.tuple(point, inRange).map(([p, page]): Action => ({ kind: 'hold', point: p, page })) },
    { weight: 8, arbitrary: fc.tuple(point, inRange).map(([p, page]): Action => ({ kind: 'release', point: p, page })) },
    { weight: 3, arbitrary: fc.constantFrom<'page' | 'host'>('page', 'host').map((target): Action => ({ kind: 'consumerObserver', target, wait: false })) },
    { weight: 1, arbitrary: fc.constant<Action>({ kind: 'teardown' }) },
  );
  const plain = fc.array(action, { maxLength: 16 });
  const hops = fc.constantFrom(0, 1, 2, 3, 5, 8, 13);
  const raceAt = (p: Point, page: number): fc.Arbitrary<Action> =>
    fc.tuple(level, hops, fc.constantFrom<'hide-first' | 'release-first' | 'goto'>('hide-first', 'release-first', 'goto'))
      .map(([l, n, order]): Action => ({ kind: 'race', level: l, point: p, page, hops: n, order }));
  // A pdf call held at the page the viewer is sent to, some unrelated actions
  // while the flight waits there, then a release racing a layout change.
  const held = fc.tuple(point, inRange).chain(([p, page]) =>
    fc.tuple(fc.array(action, { maxLength: 3 }), raceAt(p, page), fc.array(action, { maxLength: 3 }))
      .map(([between, r, after]): ReadonlyArray<Action> => {
        const lead: ReadonlyArray<Action> = [{ kind: 'hold', point: p, page }, { kind: 'goTo', page }, { kind: 'wait', ms: 250 }];
        return [...lead, ...between, r, ...after];
      }));
  return fc.record({
    mode: fc.constantFrom<'vanilla' | 'react'>('vanilla', 'react'),
    initial: fc.option(pageArb, { nil: undefined, freq: 3 }),
    actions: fc.oneof({ weight: 1, arbitrary: plain }, { weight: 1, arbitrary: held }),
  });
};

// Run first on every execution, so every CI run covers held pdf calls
// released at varied points, one-axis collapses restored within a frame,
// persistent hiding and each consumer rule, whatever the generator draws.
// Each declares the steps it claims to exercise, in order, each against the
// cause that must produce it: `aN` is the Nth action of the scenario,
// `hold#N` the hold that action N places, `cb#N` the Nth invocation of the
// consumer's observer. It fails when the run did not observe them.
const exampleScenarios: ReadonlyArray<FixedScenario> = (() => {
  const vanilla = (declared: FixedScenario['declared'], actions: ReadonlyArray<Action>): FixedScenario =>
    ({ mode: 'vanilla', initial: undefined, actions, declared });
  const react = (declared: FixedScenario['declared'], actions: ReadonlyArray<Action>): FixedScenario =>
    ({ mode: 'react', initial: 1, actions, declared });
  const consumer = (target: 'page' | 'host'): Action => ({ kind: 'consumerObserver', target, wait: true });
  const consumerSteps = (target: 'page' | 'host', on: CallbackId): readonly [Step, Step, Step] =>
    [`consumer:${target}:hide@${on}`, `consumer:${target}:navigate@${on}`, `consumer:${target}:reveal@${on}`];
  const wait = (ms: number): Action => ({ kind: 'wait', ms });
  const hop = (n: number): Action => ({ kind: 'hop', n });
  const hold = (point: Point, page: number): Action => ({ kind: 'hold', point, page });
  const release = (point: Point, page: number): Action => ({ kind: 'release', point, page });
  const hide = (level: Level): Action => ({ kind: 'hide', level });
  const show = (level: Level): Action => ({ kind: 'show', level });
  const css = (rule: Rule, on = true): Action => ({ kind: 'css', rule, on });
  const goTo = (page: number): Action => ({ kind: 'goTo', page });
  const zoom = (percent: number): Action => ({ kind: 'zoom', percent, wait: true });
  const reached = (point: Point, page: number): Action => ({ kind: 'reached', point, page });
  const painted = (page: number): Action => ({ kind: 'painted', page });
  const pageInput: Action = { kind: 'pageInput' };
  const settle = wait(250);
  return [
    vanilla(['delivered:render:1:visible@a1', 'hide:container@a2', 'show:container@a4'], [painted(1), hide('container'), wait(200), show('container'), settle]),
    vanilla(['delivered:render:1:visible@a1', 'hide:page@a2', 'show:page@a4'], [painted(1), hide('page'), wait(200), show('page'), settle]),
    react(['hide:wrapper@a1', 'show:wrapper@a3'], [hide('wrapper'), wait(200), show('wrapper'), settle]),
    ...points.map((point) => vanilla(
      [`ready:${point}:2@hold#1`, 'goTo:3@a4'],
      [hold(point, 2), goTo(2), reached(point, 2), goTo(3), release(point, 3), release(point, 2), settle],
    )),
    react(
      ['ready:getTextContent:3@hold#1', 'hide:page@a4', 'show:page@a6'],
      [hold('getTextContent', 3), goTo(3), reached('getTextContent', 3), hide('page'), wait(120), show('page'), release('getTextContent', 3), settle],
    ),
    ...(['pageHeight', 'pageWidth'] as const).flatMap((axis) =>
      points.map((point) =>
        vanilla(
          [`ready:${point}:2@hold#1`, `hide:${axis}@a4`, `delivered:${point}:2:collapsed@hold#1`, `show:${axis}@a7`],
          [hold(point, 2), goTo(2), reached(point, 2), hide(axis), release(point, 2), hop(21), show(axis), settle],
        ))),
    ...[1, 3, 8].map((n) =>
      vanilla(
        ['ready:getTextContent:1@hold#1', 'delivered:getTextContent:1:visible@hold#1', 'hide:page@a5', 'show:page@a7'],
        [hold('getTextContent', 1), reached('getTextContent', 1), release('getTextContent', 1), hop(n), hide('page'), wait(120), show('page'), settle],
      )),
    ...[1, 3].map((n) =>
      react(
        ['ready:getTextContent:1@hold#1', 'delivered:getTextContent:1:visible@hold#1', 'hide:pageHeight@a5', 'show:pageHeight@a7'],
        [hold('getTextContent', 1), reached('getTextContent', 1), release('getTextContent', 1), hop(n), hide('pageHeight'), wait(120), show('pageHeight'), settle],
      )),
    vanilla(['delivered:render:1:visible@a1', ...consumerSteps('page', 'cb#1')], [painted(1), consumer('page'), settle]),
    vanilla(['delivered:render:1:visible@a1', ...consumerSteps('host', 'cb#1')], [painted(1), consumer('host'), settle]),
    react([...consumerSteps('page', 'cb#1'), 'hide:wrapper@a2', 'show:wrapper@a4'], [consumer('page'), hide('wrapper'), wait(120), show('wrapper'), settle]),
    vanilla(
      ['ready:getTextContent:2@hold#1', ...consumerSteps('page', 'cb#1'), 'hide:wrapper@a5', 'consumer:page:guarded@a5', 'held:wrapper@a5', 'show:wrapper@a5'],
      [hold('getTextContent', 2), goTo(2), reached('getTextContent', 2), consumer('page'), { kind: 'race', level: 'wrapper', point: 'getTextContent', page: 2, hops: 0, order: 'release-first' }, settle],
    ),
    vanilla(['css:width60@a1', 'goTo:2@a3'], [css('width60'), pageInput, goTo(2), settle]),
    vanilla(['css:contentSized@a1', 'zoom:300@a3'], [css('contentSized'), wait(250), zoom(300), settle]),
    vanilla(['css:canvasMaxWidth0@a1', 'goTo:2@a3'], [css('canvasMaxWidth0'), pageInput, goTo(2), settle]),
    react(['css:inheritedProps@a1', 'goTo:2@a3'], [css('inheritedProps'), pageInput, goTo(2), settle]),
    vanilla(
      ['css:inheritedProps@a1', 'css:contentSized@a2', 'css:canvasMaxWidth0@a3', 'zoom:50@a5'],
      [css('inheritedProps'), css('contentSized'), css('canvasMaxWidth0'), wait(250), zoom(50), settle],
    ),
    react(
      ['css:width60@a2', 'ready:render:2@hold#1', 'hide:container@a5', 'show:container@a7', 'delivered:render:2:visible@hold#1'],
      [hold('render', 2), css('width60'), goTo(2), reached('render', 2), hide('container'), release('render', 2), show('container'), settle],
    ),
  ];
})();

// Boxes whose bitmap passes pdf.js's size cap at 2x, so the clamp itself is
// checked on every run.
const cappedScenarios: ReadonlyArray<CappedScenario> = [
  { mode: 'vanilla', initial: undefined, mustCap: true, declared: ['zoom:400@a2'], actions: [{ kind: 'wait', ms: 250 }, { kind: 'zoom', percent: 400, wait: true }, { kind: 'wait', ms: 250 }] },
  { mode: 'react', initial: 2, mustCap: true, declared: ['css:contentSized@a1', 'zoom:400@a2', 'goTo:3@a4'], actions: [{ kind: 'css', rule: 'contentSized', on: true }, { kind: 'zoom', percent: 400, wait: true }, { kind: 'wait', ms: 250 }, { kind: 'goTo', page: 3 }, { kind: 'wait', ms: 250 }] },
  { mode: 'vanilla', initial: undefined, mustCap: true, declared: ['width:900@a1', 'zoom:200@a2'], actions: [{ kind: 'width', px: 900 }, { kind: 'zoom', percent: 200, wait: true }, { kind: 'wait', ms: 250 }] },
];

const describeAction = (a: Action): string => {
  switch (a.kind) {
    case 'wait': return `wait ${a.ms}ms`;
    case 'hop': return `let ${a.n} microtask ticks pass`;
    case 'goTo': return `goToPage(${a.page})`;
    case 'prop': return `page prop = ${a.page}${a.transition ? ' (in a transition)' : ''}`;
    case 'zoom': return `zoom ${a.percent}%${a.wait ? ' once the viewer has its zoom control' : ''}`;
    case 'width': return `container width ${a.px === null ? 'default' : `${a.px}px`}`;
    case 'hide': return `hide ${a.level} (${hideHow[a.level]})`;
    case 'show': return `show ${a.level}`;
    case 'flicker': return `hide and show ${a.level}, ${a.across === 'sync' ? 'in one task' : 'across tasks'}`;
    case 'css': return `${a.on ? 'add' : 'remove'} consumer rule ${a.rule}`;
    case 'hold': return `hold ${a.point}(${a.page})`;
    case 'release': return `release ${a.point}(${a.page})`;
    case 'reached': return `wait until ${a.point}(${a.page}) is held by the viewer`;
    case 'painted': return `wait until page ${a.page} is painted`;
    case 'pageInput': return 'wait until the viewer has its page input';
    case 'race':
      if (a.order === 'goto') return `release ${a.point}(${a.page}), let ${a.hops} microtask ticks pass, goToPage(${a.page + 1})`;
      return a.order === 'hide-first'
        ? `hide ${a.level} (${hideHow[a.level]}), release ${a.point}(${a.page}), let ${a.hops} microtask ticks pass, show ${a.level}, all within one frame`
        : `release ${a.point}(${a.page}), let ${a.hops} microtask ticks pass, hide ${a.level} (${hideHow[a.level]}), wait 120ms, show ${a.level}`;
    case 'consumerObserver': return `${a.wait ? 'once it exists, ' : ''}a consumer ResizeObserver on the ${a.target === 'page' ? 'page box' : 'host'} hides the wrapper, calls goToPage and reveals it in a microtask, inside its callback${a.wait ? '; wait for that to run' : ''}`;
    case 'teardown': return 'teardown';
  }
};

const hideHow: Record<Level, string> = {
  container: 'display:none',
  wrapper: 'display:none',
  page: 'display:none',
  pageWidth: 'width 0, height kept',
  pageHeight: 'height 0, width kept',
};

const describeScenario = (s: Scenario): string =>
  [
    `${s.mode} viewer, initial page ${s.initial}`,
    ...s.actions.map((a, i) => `  a${i + 1}. ${describeAction(a)}`),
    ...(s.declared === undefined ? [] : [`  declared steps: ${s.declared.join(', ')}`]),
    ...(s.mustCap === undefined ? [] : ['  the uncapped bitmap must exceed the pixel cap']),
  ].join('\n');

const perDpr = [1, 2] as const;

const collectErrors = (page: Page): string[] => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  return errors;
};

const memo: { current: Promise<Fixture> | null } = { current: null };
const fixtureOnce = (): Promise<Fixture> => (memo.current ??= loadFixture());

const openHarness = async (page: Page, fixed: Fixture): Promise<void> => {
  await page.route(fixture, (route) => route.fulfill({ body: fixed.data, contentType: 'application/pdf' }));
  await page.goto('./harness.html');
  await page.evaluate(() => window.documentViewerHarness.hooksReady);
};

const faultsOf = async (page: Page, fixed: Fixture, errors: string[], scenario: Scenario): Promise<ReadonlyArray<string>> => {
  errors.length = 0;
  const outcome = await page.evaluate((arg) => window.documentViewerHarness.runScenario(arg), {
    fixtureUrl: fixture,
    scenario,
    texts: fixed.texts,
    pageWidth: fixed.pageWidth,
  });
  return [...outcome.violations, ...new Set([...outcome.errors, ...errors])];
};

for (const scale of perDpr) {
  test.describe(`layout model at ${scale}x`, () => {
    test.use({ deviceScaleFactor: scale });

    const fixedScenarios = scale === 1 ? exampleScenarios : cappedScenarios;
    test('the fixed scenarios end displaying the requested page', async ({ page }) => {
      test.setTimeout(Math.max(60000, fixedScenarios.length * 12000));
            const fixed = await fixtureOnce();
      await openHarness(page, fixed);
      const errors = collectErrors(page);
      const failures: string[] = [];
      for (const scenario of fixedScenarios) {
        const faults = await faultsOf(page, fixed, errors, scenario);
        if (faults.length > 0) failures.push(`${describeScenario(scenario)}\n${faults.join('\n')}`);
      }
      if (failures.length > 0) throw new Error(`${failures.length} of ${fixedScenarios.length} fixed scenarios failed\n\n${failures.join('\n\n')}`);
    });

    for (let i = 0; i < (scale === 1 ? seeds : 1); i++) {
      const caseSeed = scale === 1 ? seed + i : seed + 7919;
      test(`any action sequence ends displaying the requested page (seed ${caseSeed})`, async ({ page }) => {
        const count = scale === 1 ? runs : Math.max(5, Math.ceil(runs / 4));
        test.setTimeout(Math.max(120000, count * 12000));
        const fixed = await fixtureOnce();
        await openHarness(page, fixed);
        const errors = collectErrors(page);
        const ran = { count: 0 };

        const property = fc.asyncProperty(scenarioArb(fixed.texts.length), async (scenario) => {
          ran.count += 1;
          const faults = await faultsOf(page, fixed, errors, scenario);
          if (faults.length > 0) throw new Error(`${describeScenario(scenario)}\n${faults.join('\n')}`);
        });
        await fc.assert(property, {
          seed: caseSeed,
          numRuns: count,
          endOnFailure: false,
          interruptAfterTimeLimit: 100000,
          markInterruptAsFailure: true,
        });
        if (ran.count < Math.max(1, count)) throw new Error(`only ${ran.count} of ${count} sequences ran`);
      });
    }
  });
}
