import * as fc from 'fast-check';
import { Page, test } from '@playwright/test';
import type { HoldId } from '../example/example.js';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

type Level = 'container' | 'wrapper' | 'page' | 'pageWidth' | 'pageHeight';
type Rule = 'width60' | 'contentSized' | 'canvasMaxWidth0' | 'inheritedProps';
type Point = 'getPage' | 'getTextContent' | 'render';

type Action =
  | { readonly kind: 'wait'; readonly ms: number }
  | { readonly kind: 'hop'; readonly n: number }
  | { readonly kind: 'goTo'; readonly page: number }
  | { readonly kind: 'prop'; readonly page: number; readonly transition: boolean }
  | { readonly kind: 'zoom'; readonly percent: number; readonly wait: boolean }
  | { readonly kind: 'width'; readonly px: number | null }
  | { readonly kind: 'hide'; readonly level: Level }
  | { readonly kind: 'show'; readonly level: Level }
  | { readonly kind: 'flicker'; readonly level: Level; readonly across: 'sync' | 'task' }
  | { readonly kind: 'css'; readonly rule: Rule; readonly on: boolean }
  | { readonly kind: 'hold'; readonly point: Point; readonly page: number }
  | { readonly kind: 'release'; readonly point: Point; readonly page: number }
  | { readonly kind: 'race'; readonly level: Level; readonly point: Point; readonly page: number; readonly hops: number; readonly order: 'hide-first' | 'release-first' | 'goto' }
  | { readonly kind: 'reached'; readonly point: Point; readonly page: number }
  | { readonly kind: 'painted'; readonly page: number }
  | { readonly kind: 'consumerObserver'; readonly target: 'page' | 'host'; readonly wait: boolean }
  | { readonly kind: 'teardown' };

type ActionId = `a${number}`;
type CallbackId = `cb#${number}`;

type DeliveredKind = `delivered:${Point}:${number}:${'collapsed' | 'visible'}`;
type HoldStepKind = `ready:${Point}:${number}` | DeliveredKind;
type ActionStepKind =
  | `delivered:render:${number}:visible`
  | `goTo:${number}`
  | `zoom:${number}`
  | `width:${number}`
  | `hide:${Level}`
  | `show:${Level}`
  | `css:${Rule}`
  | `held:${Level}`;
type CallbackStepKind = `consumer:${'page' | 'host'}:${'hide' | 'navigate' | 'reveal' | 'guarded'}`;

// A step is its kind and the id of the cause that produced it: a hold for what
// a held pdf call does, an action for what a layout or request action leaves
// on the page (a `painted` action for a delivery nobody held), a consumer
// callback for what that one invocation did. A declared step is satisfied only
// by the same step from the same cause.
type Step =
  | `${HoldStepKind}@${HoldId}`
  | `${ActionStepKind}@${ActionId}`
  | `${CallbackStepKind}@${CallbackId}`;

type Scenario = {
  readonly mode: 'vanilla' | 'react';
  readonly initial: number | undefined;
  readonly actions: ReadonlyArray<Action>;
  readonly declared?: ReadonlyArray<Step>;
  readonly mustCap?: true;
};

type FixedScenario = Scenario & { readonly declared: readonly [Step, ...Step[]] };

type CappedScenario = FixedScenario & { readonly mustCap: true };

type Check = 'bitmap' | 'textlayer' | 'displayed' | 'hidden-work' | 'reports' | 'teardown' | 'host-props' | 'errors';
const allChecks: ReadonlyArray<Check> = ['bitmap', 'textlayer', 'displayed', 'hidden-work', 'reports', 'teardown', 'host-props', 'errors'];

type Outcome = { readonly violations: ReadonlyArray<string>; readonly errors: ReadonlyArray<string> };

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
const skipped = (process.env.MODEL_SKIP ?? '').split(',').filter((c) => c !== '');
const omitted = (process.env.MODEL_OMIT ?? '').split(',').filter((c) => c !== '');
const checks = allChecks.filter((c) => !skipped.includes(c));
const withExamples = process.env.MODEL_EXAMPLES !== 'off';
if (inCi && (skipped.length > 0 || omitted.length > 0 || !withExamples)) {
  throw new Error('MODEL_SKIP, MODEL_OMIT and MODEL_EXAMPLES=off narrow the model test and are refused when CI is set');
}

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

const detail = (a: Action): string => {
  switch (a.kind) {
    case 'css': return `css:${a.rule}`;
    case 'hide':
    case 'show':
    case 'flicker': return `${a.kind}:${a.level}`;
    case 'hold':
    case 'release': return `${a.kind}:${a.point}`;
    case 'race': return `race:${a.order}`;
    case 'consumerObserver': return `consumerObserver:${a.target}`;
    case 'reached': return `reached:${a.point}`;
    case 'painted':
    case 'wait':
    case 'hop':
    case 'goTo':
    case 'prop':
    case 'zoom':
    case 'width':
    case 'teardown': return a.kind;
  }
};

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
  const allowed = (a: Action) => !omitted.includes(a.kind) && !omitted.includes(detail(a));
  const plain = fc.array(action.filter(allowed), { maxLength: 16 });
  const hops = fc.constantFrom(0, 1, 2, 3, 5, 8, 13);
  const raceAt = (p: Point, page: number): fc.Arbitrary<Action> =>
    fc.tuple(level, hops, fc.constantFrom<'hide-first' | 'release-first' | 'goto'>('hide-first', 'release-first', 'goto'))
      .map(([l, n, order]): Action => ({ kind: 'race', level: l, point: p, page, hops: n, order }));
  // A pdf call held at the page the viewer is sent to, some unrelated actions
  // while the flight waits there, then a release racing a layout change.
  const held = fc.tuple(point, inRange).chain(([p, page]) =>
    fc.tuple(fc.array(action.filter(allowed), { maxLength: 3 }), raceAt(p, page), fc.array(action.filter(allowed), { maxLength: 3 }))
      .map(([between, r, after]): ReadonlyArray<Action> => {
        const lead: ReadonlyArray<Action> = [{ kind: 'hold', point: p, page }, { kind: 'goTo', page }, { kind: 'wait', ms: 250 }];
        return [...lead, ...between, r, ...after].filter(allowed);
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
const exampleScenarios: ReadonlyArray<FixedScenario> = !withExamples ? [] : (() => {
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
      ['ready:getTextContent:2@hold#1', ...consumerSteps('page', 'cb#1'), 'hide:wrapper@a5', 'consumer:page:guarded@cb#2', 'held:wrapper@a5', 'show:wrapper@a5'],
      [hold('getTextContent', 2), goTo(2), reached('getTextContent', 2), consumer('page'), { kind: 'race', level: 'wrapper', point: 'getTextContent', page: 2, hops: 0, order: 'release-first' }, settle],
    ),
    vanilla(['css:width60@a1', 'goTo:2@a3'], [css('width60'), wait(250), goTo(2), settle]),
    vanilla(['css:contentSized@a1', 'zoom:300@a3'], [css('contentSized'), wait(250), zoom(300), settle]),
    vanilla(['css:canvasMaxWidth0@a1', 'goTo:2@a3'], [css('canvasMaxWidth0'), wait(250), goTo(2), settle]),
    react(['css:inheritedProps@a1', 'goTo:2@a3'], [css('inheritedProps'), wait(250), goTo(2), settle]),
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
const cappedScenarios: ReadonlyArray<CappedScenario> = !withExamples ? [] : [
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

// Everything below the evaluate boundary runs in the page, against the built
// example; it is a plain function so Playwright can serialise it.
const runScenario = async (arg: {
  readonly fixtureUrl: string;
  readonly scenario: Scenario;
  readonly texts: ReadonlyArray<string>;
  readonly pageWidth: number;
  readonly checks: ReadonlyArray<Check>;
  readonly oversample: number;
}): Promise<Outcome> => {
  const h = window.documentViewerHarness;
  const { scenario, texts } = arg;
  const wants = (c: Check) => arg.checks.includes(c);
  const flat = (text: string) => text.replace(/\s+/g, '');
  const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
  const frame = () => new Promise<void>((resolve) => { requestAnimationFrame(() => { resolve(); }); });
  const numPages = texts.length;
  const clampPage = (p: number) => Math.max(1, Math.min(p, numPages));

  const errors: string[] = [];
  const onError = (e: ErrorEvent) => { errors.push(e.message); };
  window.addEventListener('error', onError);

  document.getElementById('model-host')?.remove();
  document.querySelectorAll('style[data-model-rule]').forEach((s) => { s.remove(); });
  const collapse = document.createElement('style');
  collapse.dataset.modelRule = 'collapse';
  collapse.textContent = [
    '.document-viewer-ts .page-container[data-collapse-h] { height: 0 !important; }',
    '.document-viewer-ts .page-container[data-collapse-w] { width: 0 !important; height: 40px !important; }',
  ].join('\n');
  document.head.append(collapse);
  const host = document.createElement('div');
  host.id = 'model-host';
  document.body.append(host);

  // Armed before the viewer mounts and read through every record, so a custom
  // property written and removed between two checks still shows.
  const customWrites = new Set<string>();
  const noteCustom = (style: string | null) => {
    (style ?? '').match(/--[^:;\s]+(?=\s*:)/g)?.forEach((name) => { customWrites.add(name); });
  };
  const styleWatch = new MutationObserver((records) => {
    records.forEach((r) => {
      if (r.target instanceof HTMLElement && r.target.id === 'model') noteCustom(r.oldValue);
    });
  });
  styleWatch.observe(host, { subtree: true, attributes: true, attributeFilter: ['style'], attributeOldValue: true });
  const settleStyleWrites = () => {
    styleWatch.takeRecords().forEach((r) => {
      if (r.target instanceof HTMLElement && r.target.id === 'model') noteCustom(r.oldValue);
    });
    noteCustom(document.getElementById('model')?.getAttribute('style') ?? null);
  };

  const startEvents = h.pdfEvents().length;
  const reported: number[] = [];
  const transient: string[] = [];
  const unreached: string[] = [];
  const steps: Step[] = [];
  const recording = { open: true };
  const actionStep = (id: ActionId, kind: ActionStepKind): Step => `${kind}@${id}`;
  const holdStep = (id: HoldId, kind: HoldStepKind): Step => `${kind}@${id}`;
  const callbackStep = (id: CallbackId, kind: CallbackStepKind): Step => `${kind}@${id}`;
  const deliveredPoint: Readonly<Record<string, Point | undefined>> = { gotPage: 'getPage', gotText: 'getTextContent', painted: 'render' };
  const stopWatching = h.watchPdfEvents((e) => {
    const point = deliveredPoint[e.kind];
    if (point !== undefined && e.hold !== undefined && recording.open) steps.push(holdStep(e.hold, `delivered:${point}:${e.page}:${e.hidden ? 'collapsed' : 'visible'}`));
  });
  const unmet = (declared: ReadonlyArray<Step>): ReadonlyArray<string> => {
    const from = { at: 0 };
    return declared.flatMap((d) => {
      const at = steps.indexOf(d, from.at);
      if (at >= 0) {
        from.at = at + 1;
        return [];
      }
      return [steps.includes(d) ? `declared step happened out of the declared order: ${d}` : `declared step did not happen: ${d} (observed: ${steps.join(', ') || 'nothing'})`];
    });
  };
  const life = { torn: false };
  const levelEl = (level: Level): HTMLElement | null => {
    const root = document.getElementById('model');
    if (root === null) return null;
    switch (level) {
      case 'container': return root;
      case 'wrapper': return root.querySelector<HTMLElement>('.wrapper');
      case 'page':
      case 'pageWidth':
      case 'pageHeight': return root.querySelector<HTMLElement>('.page-container');
    }
  };
  // The only way a step is recorded besides a held call's own pdf events: the
  // probe reads the effect off the page, so a step that was only dispatched
  // never appears. 'now' reads once, right after the dispatch; `within` keeps
  // reading, for up to 5s, for as long as its action's window is open (the
  // next request for a request, the next toggle of the rule for a rule), for
  // an effect that needs the viewer to catch up. Only scenarios that declare
  // steps are observed, so the randomized runs lay the page out exactly as
  // before. Nothing is recorded once the actions have ended.
  const observe = (step: Step, holds: () => boolean, patience: 'now' | { readonly within: () => boolean }): void => {
    if (scenario.declared === undefined || !recording.open) return;
    if (holds()) {
      steps.push(step);
      return;
    }
    if (patience === 'now') return;
    const open = patience.within;
    const deadline = Date.now() + 5000;
    const poll = () => {
      if (!recording.open || !open()) return;
      if (holds()) {
        steps.push(step);
        return;
      }
      if (Date.now() < deadline) setTimeout(poll, 10);
    };
    setTimeout(poll, 10);
  };
  const requests = { n: 0 };
  const startRequest = (): (() => boolean) => {
    requests.n += 1;
    const mine = requests.n;
    return () => requests.n === mine;
  };
  const rendered = (el: HTMLElement | null): boolean => el !== null && el.getClientRects().length > 0;
  const collapsed = (level: Level): boolean => {
    const el = levelEl(level);
    if (el === null) return false;
    switch (level) {
      case 'container':
      case 'wrapper':
      case 'page': return !rendered(el);
      case 'pageWidth': return el.offsetWidth === 0;
      case 'pageHeight': return el.offsetHeight === 0;
    }
  };
  const laidOut = (level: Level): boolean => {
    const el = levelEl(level);
    if (el === null) return false;
    switch (level) {
      case 'container':
      case 'wrapper':
      case 'page': return rendered(el);
      case 'pageWidth': return el.offsetWidth > 0;
      case 'pageHeight': return el.offsetHeight > 0;
    }
  };
  const pageInput = (): HTMLInputElement | null => levelEl('container')?.querySelector<HTMLInputElement>('input.page-number-input') ?? null;
  // The request in effect: what the viewer has been asked for by the last
  // call or committed prop, which is what any report made now must match.
  const inEffect = { page: Number.isInteger(scenario.initial) ? scenario.initial ?? 1 : 1 };
  const onReport = (n: number) => {
    reported.push(n);
    if (life.torn || !wants('reports')) return;
    const want = clampPage(inEffect.page);
    if (n !== want) transient.push(`page ${n} was reported while page ${want} was requested`);
    const box = levelEl('page');
    const w = box?.offsetWidth ?? 0;
    const bh = box?.offsetHeight ?? 0;
    if (w === 0 || bh === 0) transient.push(`page ${n} was reported while the page box measured ${w}x${bh}`);
  };
  const reactProps = (page: number | undefined) => ({
    documentId: 'model',
    documentUrl: arg.fixtureUrl,
    workerSrc: h.workerSrc,
    page,
    onPageChange: onReport,
  });

  const consumer: { observer: ResizeObserver | null; calls: number } = { observer: null, calls: 0 };

  let requested = inEffect.page;
  let propPage = scenario.initial;
  let tornEvents = -1;
  let tornReports = -1;
  let teardown: () => void = () => undefined;
  let update: (page: number | undefined) => void = () => undefined;
  let transition: (page: number | undefined, changed: boolean) => Promise<void> = () => Promise.resolve();

  if (scenario.mode === 'vanilla') {
    const div = document.createElement('div');
    div.className = 'viewer-container';
    div.id = 'model';
    div.setAttribute('data-document-url', arg.fixtureUrl);
    host.append(div);
    teardown = h.renderDocumentWith(h.workerSrc, {
      page: scenario.initial,
      onPageChange: onReport,
    })(div);
  } else {
    const mounted = h.mountViewer(host, reactProps(scenario.initial));
    update = (page) => { mounted.update(reactProps(page)); };
    transition = (page, changed) => Promise.race([
      new Promise<void>((resolve) => {
        mounted.updateInTransition(reactProps(page), () => {
          if (changed && Number.isInteger(page)) inEffect.page = page ?? inEffect.page;
          resolve();
        });
      }),
      sleep(500),
    ]);
    teardown = mounted.unmount;
  }

  const applyHidden = (level: Level, hidden: boolean) => {
    const el = levelEl(level);
    if (el === null) return;
    switch (level) {
      case 'container':
      case 'wrapper':
      case 'page':
        el.style.display = hidden ? 'none' : '';
        return;
      case 'pageWidth':
        if (hidden) el.dataset.collapseW = '';
        else delete el.dataset.collapseW;
        return;
      case 'pageHeight':
        if (hidden) el.dataset.collapseH = '';
        else delete el.dataset.collapseH;
        return;
    }
  };

  const setHidden = (id: ActionId, level: Level, hidden: boolean) => {
    if (!hidden) observe(actionStep(id, `held:${level}`), () => collapsed(level), 'now');
    applyHidden(level, hidden);
    observe(actionStep(id, `${hidden ? 'hide' : 'show'}:${level}`), () => hidden ? collapsed(level) : laidOut(level), 'now');
  };

  const ruleCss: Record<Rule, string> = {
    width60: '.document-viewer-ts .wrapper { width: 60%; }',
    contentSized: '.document-viewer-ts .wrapper { width: auto; max-width: 420px; margin-inline: auto; }',
    canvasMaxWidth0: '.document-viewer-ts canvas { max-width: 0; }',
    inheritedProps: '#model-host, #model { --page-aspect: auto; --page-width: 0px; --dvts-page-aspect: auto; --dvts-page-width: 0px; }',
  };
  const ruleTakesEffect: Record<Rule, () => boolean> = {
    width60: () => {
      const wrapper = levelEl('wrapper');
      const parent = wrapper?.parentElement;
      return wrapper !== null && parent !== null && parent !== undefined && Math.abs(wrapper.offsetWidth - 0.6 * parent.clientWidth) <= 1;
    },
    contentSized: () => {
      const wrapper = levelEl('wrapper');
      return wrapper !== null && getComputedStyle(wrapper).maxWidth === '420px';
    },
    canvasMaxWidth0: () => {
      const canvas = levelEl('container')?.querySelector('canvas');
      return canvas !== null && canvas !== undefined && getComputedStyle(canvas).maxWidth === '0px';
    },
    inheritedProps: () => {
      const root = levelEl('container');
      return root !== null && getComputedStyle(root).getPropertyValue('--dvts-page-width').trim() === '0px';
    },
  };
  const setRule = (rule: Rule, on: boolean) => {
    const existing = document.querySelector(`style[data-model-rule="${rule}"]`);
    if (!on) {
      existing?.remove();
      return;
    }
    if (existing !== null) return;
    const style = document.createElement('style');
    style.dataset.modelRule = rule;
    style.textContent = ruleCss[rule];
    document.head.append(style);
  };

  const ruleGeneration = new Map<Rule, number>();
  const reachKind: Record<Point, 'pageReady' | 'textReady' | 'paintReady'> = { getPage: 'pageReady', getTextContent: 'textReady', render: 'paintReady' };
  const holdIds = new Map<string, HoldId>();
  const released = new Set<HoldId>();
  const deliveries: ReadonlyArray<string> = ['gotPage', 'gotText', 'painted'];
  const holdEvents = (id: HoldId) => h.pdfEvents().slice(startEvents).filter((e) => e.hold === id);
  const holdLive = (id: HoldId) => !released.has(id) && !holdEvents(id).some((e) => deliveries.includes(e.kind));
  const until = async (what: string, done: () => boolean): Promise<boolean> => {
    const deadline = Date.now() + 5000;
    while (!done()) {
      if (Date.now() > deadline) {
        unreached.push(`${what} never happened`);
        return false;
      }
      await sleep(10);
    }
    return true;
  };

  const releases = new Map<string, () => void>();
  const releaseHold = (key: string) => {
    releases.get(key)?.();
    releases.delete(key);
    const id = holdIds.get(key);
    if (id !== undefined) released.add(id);
  };
  const releaseAll = () => {
    releases.forEach((release) => { release(); });
    releases.clear();
  };

  // Only a wait, a hop or a transition yields; every other action runs in the
  // same task as the one before it.
  const run = (a: Action, id: ActionId, holdId: HoldId): Promise<void> | undefined => {
    switch (a.kind) {
      case 'wait':
        return sleep(a.ms);
      case 'hop':
        return Array.from({ length: a.n }).reduce<Promise<void>>((p) => p.then(() => undefined), Promise.resolve());
      case 'goTo': {
        const from = pageInput()?.value;
        const open = startRequest();
        if (Number.isInteger(a.page)) {
          requested = a.page;
          inEffect.page = a.page;
        }
        h.goToPage(document.getElementById('model') ?? host)(a.page);
        observe(actionStep(id, `goTo:${a.page}`), () => Number.isInteger(a.page) && pageInput()?.value !== from && pageInput()?.value === `${clampPage(a.page)}`, { within: open });
        return undefined;
      }
      case 'prop': {
        if (scenario.mode !== 'react' || life.torn) return undefined;
        // A prop only asks the viewer for a page when its value changes.
        const changed = !Object.is(a.page, propPage);
        if (changed) {
          startRequest();
          propPage = a.page;
          if (Number.isInteger(a.page)) requested = a.page;
        }
        if (a.transition) return transition(a.page, changed);
        if (changed && Number.isInteger(a.page)) inEffect.page = a.page;
        update(a.page);
        return undefined;
      }
      case 'zoom': {
        const zoomSelect = () => document.getElementById('model')?.querySelector<HTMLSelectElement>('select.zoom-select') ?? null;
        const apply = () => {
          const select = zoomSelect();
          if (select === null) return;
          select.value = `${a.percent}`;
          select.dispatchEvent(new Event('change'));
          observe(actionStep(id, `zoom:${a.percent}`), () => select.value === `${a.percent}` && levelEl('page')?.style.width === `${a.percent}%`, 'now');
        };
        if (!a.wait) {
          apply();
          return undefined;
        }
        return until('the zoom control to exist', () => zoomSelect() !== null).then(apply);
      }
      case 'width': {
        const el = document.getElementById('model');
        const px = a.px;
        if (el !== null) {
          el.style.width = px === null ? '' : `${px}px`;
          if (px !== null) observe(actionStep(id, `width:${px}`), () => getComputedStyle(el).width === `${px}px`, 'now');
        }
        return undefined;
      }
      case 'hide':
        setHidden(id, a.level, true);
        return undefined;
      case 'show':
        setHidden(id, a.level, false);
        return undefined;
      case 'flicker':
        setHidden(id, a.level, true);
        if (a.across === 'sync') {
          setHidden(id, a.level, false);
          return undefined;
        }
        return sleep(0).then(() => { setHidden(id, a.level, false); });
      case 'css': {
        const generation = (ruleGeneration.get(a.rule) ?? 0) + 1;
        ruleGeneration.set(a.rule, generation);
        setRule(a.rule, a.on);
        if (a.on) observe(actionStep(id, `css:${a.rule}`), ruleTakesEffect[a.rule], { within: () => ruleGeneration.get(a.rule) === generation });
        return undefined;
      }
      case 'hold': {
        const key = `${a.point}:${a.page}`;
        if (!releases.has(key)) {
          releases.set(key, h.hold(a.point, a.page, holdId));
          holdIds.set(key, holdId);
        }
        return undefined;
      }
      case 'reached': {
        const held = holdIds.get(`${a.point}:${a.page}`);
        if (held === undefined) {
          unreached.push(`${a.point}(${a.page}) was never held, so it cannot reach a hold`);
          return undefined;
        }
        const ready = () => holdEvents(held).some((e) => e.kind === reachKind[a.point] && e.page === a.page);
        return until(`${a.point}(${a.page}) reaching its hold`, ready)
          .then((reached) => {
            if (reached) observe(holdStep(held, `ready:${a.point}:${a.page}`), () => ready() && holdLive(held), 'now');
          });
      }
      case 'painted': {
        const unheld = () => h.pdfEvents().slice(startEvents).some((e) => e.kind === 'painted' && e.page === a.page && !e.hidden && e.hold === undefined);
        return until(`page ${a.page} painting`, unheld).then((done) => {
          if (done) observe(actionStep(id, `delivered:render:${a.page}:visible`), unheld, 'now');
        });
      }
      case 'release':
        releaseHold(`${a.point}:${a.page}`);
        return undefined;
      case 'race': {
        const hop = (n: number) => Array.from({ length: n }).reduce<Promise<void>>((p) => p.then(() => undefined), Promise.resolve());
        const key = `${a.point}:${a.page}`;
        const release = () => { releaseHold(key); };
        if (a.order === 'goto') {
          release();
          return hop(a.hops).then(() => {
            startRequest();
            requested = a.page + 1;
            inEffect.page = a.page + 1;
            h.goToPage(document.getElementById('model') ?? host)(a.page + 1);
          });
        }
        if (a.order === 'hide-first') {
          setHidden(id, a.level, true);
          release();
          return hop(a.hops).then(() => { setHidden(id, a.level, false); });
        }
        release();
        return hop(a.hops)
          .then(() => { setHidden(id, a.level, true); return sleep(120); })
          .then(() => { setHidden(id, a.level, false); });
      }
      case 'consumerObserver': {
        const level = a.target === 'page' ? 'page' : 'container';
        const attach = (target: HTMLElement) => {
          const observer = new ResizeObserver(() => {
            consumer.calls += 1;
            const call: CallbackId = `cb#${consumer.calls}`;
            const wrapper = levelEl('wrapper');
            const root = document.getElementById('model');
            if (consumer.calls > 6 || wrapper === null || root === null) return;
            if (!rendered(wrapper)) {
              observe(callbackStep(call, `consumer:${a.target}:guarded`), () => !rendered(wrapper), 'now');
              return;
            }
            wrapper.style.display = 'none';
            observe(callbackStep(call, `consumer:${a.target}:hide`), () => !rendered(wrapper), 'now');
            const from = pageInput()?.value;
            const open = startRequest();
            requested = (requested % numPages) + 1;
            inEffect.page = requested;
            const asked = requested;
            h.goToPage(root)(asked);
            observe(callbackStep(call, `consumer:${a.target}:navigate`), () => pageInput()?.value !== from && pageInput()?.value === `${clampPage(asked)}`, { within: open });
            queueMicrotask(() => {
              wrapper.style.display = '';
              observe(callbackStep(call, `consumer:${a.target}:reveal`), () => rendered(wrapper), 'now');
            });
          });
          observer.observe(target);
          consumer.observer = observer;
        };
        if (life.torn || consumer.observer !== null) return undefined;
        if (!a.wait) {
          const target = levelEl(level);
          if (target !== null) attach(target);
          return undefined;
        }
        return until(`the ${a.target} to observe existing`, () => levelEl(level) !== null).then(async (found) => {
          const target = levelEl(level);
          if (!found || target === null) return;
          attach(target);
          const deadline = Date.now() + 5000;
          while (!steps.some((step) => step.startsWith(`consumer:${a.target}:reveal@`)) && Date.now() < deadline) await sleep(10);
        });
      }
      case 'teardown':
        if (life.torn) return undefined;
        life.torn = true;
        tornEvents = h.pdfEvents().filter((e) => e.kind === 'getPage' || e.kind === 'render' || e.kind === 'getText').length;
        tornReports = reported.length;
        teardown();
        return undefined;
    }
  };

  for (const [i, a] of scenario.actions.entries()) {
    const pending = run(a, `a${i + 1}`, `hold#${i + 1}`);
    if (pending !== undefined) await pending;
  }

  // The declared steps are judged on what the actions alone caused: recording
  // ends before the cleanup below releases, shows or tears anything down.
  recording.open = false;
  stopWatching();
  const missing = unmet(scenario.declared ?? []);

  releaseAll();
  consumer.observer?.disconnect();
  (['container', 'wrapper', 'page', 'pageWidth', 'pageHeight'] as const).forEach((l) => { applyHidden(l, false); });

  const expected = clampPage(requested);
  const dpr = window.devicePixelRatio;

  const hostProps = (root: HTMLElement): ReadonlyArray<string> =>
    Array.from(root.style).filter((name) => name.startsWith('--'));

  const stateChecks = (): string[] => {
    const out: string[] = [];
    const root = document.getElementById('model');
    if (life.torn) {
      if (!wants('teardown')) return out;
      if (root !== null && root.children.length > 0) out.push('the container still has children after teardown');
      if (root?.classList.contains('document-viewer-ts') === true) out.push('the container is still marked as a viewer after teardown');
      const work = h.pdfEvents().filter((e) => e.kind === 'getPage' || e.kind === 'render' || e.kind === 'getText').length;
      if (work !== tornEvents) out.push(`${work - tornEvents} pdf calls happened after teardown`);
      if (reported.length !== tornReports) out.push('a page was reported after teardown');
      if (root !== null && hostProps(root).length > 0) out.push(`the container keeps ${hostProps(root).join(', ')} after teardown`);
      return out;
    }
    if (root === null) return ['the container is gone'];
    if (root.querySelector('.error-message') !== null) out.push('the viewer shows an error message');
    const box = root.querySelector<HTMLElement>('.page-container');
    const canvas = root.querySelector<HTMLCanvasElement>('canvas');
    const layer = root.querySelector<HTMLElement>('.text-layer > .textLayer');
    if (box === null || canvas === null) return [...out, 'the page box or canvas is missing'];
    const bw = box.offsetWidth;
    const bh = box.offsetHeight;
    if (wants('displayed')) {
      if (bw === 0 || bh === 0) out.push(`the page box measures ${bw}x${bh} while everything is shown`);
      const shownText = flat(layer?.textContent ?? '');
      if (shownText !== texts[expected - 1]) {
        const which = texts.findIndex((t) => t === shownText) + 1;
        out.push(`page ${expected} is requested but ${which === 0 ? 'no page' : `page ${which}`} is displayed`);
      }
    }
    if (wants('reports')) {
      if (reported[reported.length - 1] !== expected) out.push(`reports end with ${reported[reported.length - 1]}, not ${expected}`);
    }
    if (wants('host-props')) {
      const props = hostProps(root);
      if (props.length > 0) out.push(`the viewer wrote ${props.join(', ')} onto the caller's container`);
    }
    if (wants('bitmap')) {
      const factor = Math.max(dpr, arg.oversample);
      const w = bw * factor;
      const h2 = bh * factor;
      const fit = Math.min(1, Math.sqrt(2 ** 25 / (w * h2)), 32767 / w, 32767 / h2);
      if (scenario.mustCap !== undefined && fit === 1) out.push(`the uncapped bitmap ${Math.round(w)}x${Math.round(h2)} for a ${bw}x${bh} box does not exceed the pdf.js size cap`);
      const round = fit === 1 ? Math.round : Math.floor;
      const ew = Math.max(1, round(w * fit));
      const eh = Math.max(1, round(h2 * fit));
      if (Math.abs(canvas.width - ew) > 1 || Math.abs(canvas.height - eh) > 1) {
        out.push(`the bitmap is ${canvas.width}x${canvas.height}, not ${ew}x${eh}, for a ${bw}x${bh} box at ${dpr}x`);
      }
    }
    if (wants('textlayer')) {
      const rect = layer?.getBoundingClientRect();
      if (rect === undefined) out.push('the text layer is missing');
      else if (Math.abs(rect.width - bw) > 1.5 || Math.abs(rect.height - bh) > 1.5) {
        out.push(`the text layer is ${rect.width}x${rect.height} in a ${bw}x${bh} box`);
      }
      const factor = Number(root.querySelector<HTMLElement>('.text-layer')?.style.getPropertyValue('--scale-factor'));
      if (!(Math.abs(factor - bw / arg.pageWidth) < 0.002)) out.push(`--scale-factor is ${factor}, not ${bw / arg.pageWidth}`);
    }
    return out;
  };

  const deadline = Date.now() + 3500;
  let settled = 0;
  let last = stateChecks();
  while (Date.now() < deadline && settled < 3) {
    await sleep(50);
    await frame();
    last = stateChecks();
    settled = last.length === 0 ? settled + 1 : 0;
  }

  const out = [...last, ...unreached, ...missing];
  const events = h.pdfEvents().slice(startEvents);
  if (wants('hidden-work')) {
    const bad = events.filter((e) => e.hidden && (e.kind === 'getPage' || e.kind === 'render' || e.kind === 'getText'));
    if (bad.length > 0) out.push(`pdf work while the page box measured 0: ${bad.map((e) => `${e.kind}(${e.page})`).join(', ')}`);
  }
  if (wants('reports')) {
    reported.forEach((p, i) => { if (i > 0 && reported[i - 1] === p) out.push(`page ${p} was reported twice in a row`); });
    out.push(...transient);
  }
  if (life.torn && wants('teardown')) {
    await sleep(300);
    out.push(...stateChecks());
  }
  document.querySelectorAll('style[data-model-rule]').forEach((s) => { s.remove(); });
  if (!life.torn) teardown();
  await sleep(50);
  await frame();
  settleStyleWrites();
  styleWatch.disconnect();
  if (wants('host-props') && customWrites.size > 0) out.push(`the viewer wrote ${Array.from(customWrites).join(', ')} onto the caller's container during the run`);
  host.remove();
  await sleep(50);
  await frame();
  window.removeEventListener('error', onError);
  return { violations: out, errors };
};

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
  const outcome = await page.evaluate(runScenario, {
    fixtureUrl: fixture,
    scenario,
    texts: fixed.texts,
    pageWidth: fixed.pageWidth,
    checks,
    oversample: 2.5 * (96 / 72),
  });
  return checks.includes('errors') ? [...outcome.violations, ...new Set([...outcome.errors, ...errors])] : outcome.violations;
};

for (const scale of perDpr) {
  test.describe(`layout model at ${scale}x`, () => {
    test.use({ deviceScaleFactor: scale });

    const fixedScenarios = scale === 1 ? exampleScenarios : cappedScenarios;
    test('the fixed scenarios end displaying the requested page', async ({ page }) => {
      test.setTimeout(Math.max(60000, fixedScenarios.length * 12000));
      if (fixedScenarios.length === 0 && inCi) throw new Error('no fixed scenarios are defined');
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
