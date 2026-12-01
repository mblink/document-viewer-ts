import type {} from '../example/example.js';
import * as fc from 'fast-check';
import { Page, test } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

type Level = 'container' | 'wrapper' | 'page';
type Rule = 'width60' | 'contentSized' | 'canvasMaxWidth0';
type Point = 'getPage' | 'getTextContent' | 'render';

type Action =
  | { readonly kind: 'wait'; readonly ms: number }
  | { readonly kind: 'goTo'; readonly page: number }
  | { readonly kind: 'prop'; readonly page: number; readonly transition: boolean }
  | { readonly kind: 'zoom'; readonly percent: number }
  | { readonly kind: 'width'; readonly px: number | null }
  | { readonly kind: 'hide'; readonly level: Level }
  | { readonly kind: 'show'; readonly level: Level }
  | { readonly kind: 'flicker'; readonly level: Level; readonly across: 'sync' | 'task' }
  | { readonly kind: 'css'; readonly rule: Rule; readonly on: boolean }
  | { readonly kind: 'hold'; readonly point: Point; readonly page: number }
  | { readonly kind: 'release'; readonly point: Point; readonly page: number }
  | { readonly kind: 'teardown' };

type Scenario = {
  readonly mode: 'vanilla' | 'react';
  readonly initial: number | undefined;
  readonly actions: ReadonlyArray<Action>;
};

type Check = 'bitmap' | 'textlayer' | 'displayed' | 'hidden-work' | 'reports' | 'teardown';
const allChecks: ReadonlyArray<Check> = ['bitmap', 'textlayer', 'displayed', 'hidden-work', 'reports', 'teardown'];

type Outcome = { readonly violations: ReadonlyArray<string> };

const fixture = 'https://raw.githubusercontent.com/mozilla/pdf.js/ba2edeae/web/compressed.tracemonkey-pldi-09.pdf';

const seed = Number(process.env.MODEL_SEED ?? 20260601);
const seeds = Number(process.env.MODEL_SEEDS ?? 1);
const runs = Number(process.env.MODEL_RUNS ?? 40);
const skipped = (process.env.MODEL_SKIP ?? '').split(',').filter((c) => c !== '');
const omitted = (process.env.MODEL_OMIT ?? '').split(',').filter((c) => c !== '');
const checks = allChecks.filter((c) => !skipped.includes(c));

const squash = (text: string) => text.replace(/\s+/g, '');

const loadFixture = async (): Promise<{ readonly data: Buffer; readonly texts: ReadonlyArray<string>; readonly pageWidth: number }> => {
  const data = Buffer.from(await (await fetch(fixture)).arrayBuffer());
  const doc = await getDocument({ data: new Uint8Array(data) }).promise;
  const pages = await Promise.all(Array.from({ length: doc.numPages }, async (_, i) => await doc.getPage(i + 1)));
  const texts = await Promise.all(pages.map(async (p) => {
    const content = await p.getTextContent();
    return squash(content.items.map((item) => ('str' in item ? item.str : '')).join(''));
  }));
  return { data, texts, pageWidth: pages[0]?.getViewport({ scale: 1 }).width ?? 0 };
};

const scenarioArb = (numPages: number): fc.Arbitrary<Scenario> => {
  const inRange = fc.integer({ min: 1, max: numPages });
  const pageArb = fc.oneof(
    { weight: 8, arbitrary: inRange },
    { weight: 2, arbitrary: fc.constantFrom(0, -3, numPages + 1, 99) },
    { weight: 1, arbitrary: fc.constantFrom(2.5, Number.NaN) },
  );
  const level = fc.constantFrom<Level>('container', 'wrapper', 'page');
  const point = fc.constantFrom<Point>('getPage', 'getTextContent', 'render');
  const action: fc.Arbitrary<Action> = fc.oneof(
    { weight: 6, arbitrary: fc.constantFrom(0, 20, 120, 400).map((ms): Action => ({ kind: 'wait', ms })) },
    { weight: 5, arbitrary: pageArb.map((page): Action => ({ kind: 'goTo', page })) },
    { weight: 3, arbitrary: fc.tuple(pageArb, fc.boolean()).map(([page, transition]): Action => ({ kind: 'prop', page, transition })) },
    { weight: 3, arbitrary: fc.constantFrom(50, 80, 100, 125, 300, 400).map((percent): Action => ({ kind: 'zoom', percent })) },
    { weight: 2, arbitrary: fc.constantFrom<number | null>(null, 500, 900).map((px): Action => ({ kind: 'width', px })) },
    { weight: 4, arbitrary: level.map((l): Action => ({ kind: 'hide', level: l })) },
    { weight: 4, arbitrary: level.map((l): Action => ({ kind: 'show', level: l })) },
    {
      weight: 4,
      arbitrary: fc.tuple(level, fc.constantFrom<'sync' | 'task'>('sync', 'task'))
        .map(([l, across]): Action => ({ kind: 'flicker', level: l, across })),
    },
    {
      weight: 3,
      arbitrary: fc.tuple(fc.constantFrom<Rule>('width60', 'contentSized', 'canvasMaxWidth0'), fc.boolean())
        .map(([rule, on]): Action => ({ kind: 'css', rule, on })),
    },
    { weight: 4, arbitrary: fc.tuple(point, inRange).map(([p, page]): Action => ({ kind: 'hold', point: p, page })) },
    { weight: 5, arbitrary: fc.tuple(point, inRange).map(([p, page]): Action => ({ kind: 'release', point: p, page })) },
    { weight: 1, arbitrary: fc.constant<Action>({ kind: 'teardown' }) },
  );
  return fc.record({
    mode: fc.constantFrom<'vanilla' | 'react'>('vanilla', 'react'),
    initial: fc.option(pageArb, { nil: undefined, freq: 3 }),
    actions: fc.array(
      action.filter((a) => !omitted.includes(a.kind) && !(a.kind === 'css' && omitted.includes(`css:${a.rule}`))),
      { maxLength: 14 },
    ),
  });
};

const describeAction = (a: Action): string => {
  switch (a.kind) {
    case 'wait': return `wait ${a.ms}ms`;
    case 'goTo': return `goToPage(${a.page})`;
    case 'prop': return `page prop = ${a.page}${a.transition ? ' (in a transition)' : ''}`;
    case 'zoom': return `zoom ${a.percent}%`;
    case 'width': return `container width ${a.px === null ? 'default' : `${a.px}px`}`;
    case 'hide': return `hide ${a.level} (display:none)`;
    case 'show': return `show ${a.level}`;
    case 'flicker': return `hide and show ${a.level}, ${a.across === 'sync' ? 'in one task' : 'across tasks'}`;
    case 'css': return `${a.on ? 'add' : 'remove'} consumer rule ${a.rule}`;
    case 'hold': return `hold ${a.point}(${a.page})`;
    case 'release': return `release ${a.point}(${a.page})`;
    case 'teardown': return 'teardown';
  }
};

const describeScenario = (s: Scenario): string =>
  [`${s.mode} viewer, initial page ${s.initial}`, ...s.actions.map((a, i) => `  ${i + 1}. ${describeAction(a)}`)].join('\n');

// Everything below the evaluate boundary runs in the page, against the built
// example; it is a plain function so Playwright can serialise it.
const runScenario = async (arg: {
  readonly fixtureUrl: string;
  readonly scenario: Scenario;
  readonly texts: ReadonlyArray<string>;
  readonly pageWidth: number;
  readonly checks: ReadonlyArray<Check>;
}): Promise<Outcome> => {
  const h = window.documentViewerHarness;
  const { scenario, texts } = arg;
  const wants = (c: Check) => arg.checks.includes(c);
  const squash = (text: string) => text.replace(/\s+/g, '');
  const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
  const frame = () => new Promise<void>((resolve) => { requestAnimationFrame(() => { resolve(); }); });

  document.getElementById('model-host')?.remove();
  document.querySelectorAll('style[data-model-rule]').forEach((s) => { s.remove(); });
  const host = document.createElement('div');
  host.id = 'model-host';
  document.body.append(host);

  const startEvents = h.pdfEvents().length;
  const reported: number[] = [];
  const reactProps = (page: number | undefined) => ({
    documentId: 'model',
    documentUrl: arg.fixtureUrl,
    workerSrc: h.workerSrc,
    page,
    onPageChange: (n: number) => { reported.push(n); },
  });

  let requested = Number.isInteger(scenario.initial) ? scenario.initial ?? 1 : 1;
  let propPage = scenario.initial;
  const life = { torn: false };
  let tornEvents = -1;
  let tornReports = -1;
  let teardown: () => void = () => undefined;
  let update: (page: number | undefined) => void = () => undefined;
  let transition: (page: number | undefined) => Promise<void> = () => Promise.resolve();

  if (scenario.mode === 'vanilla') {
    const div = document.createElement('div');
    div.className = 'viewer-container';
    div.id = 'model';
    div.setAttribute('data-document-url', arg.fixtureUrl);
    host.append(div);
    teardown = h.renderDocumentWith(h.workerSrc, {
      page: scenario.initial,
      onPageChange: (n) => { reported.push(n); },
    })(div);
  } else {
    const mounted = h.mountViewer(host, reactProps(scenario.initial));
    update = (page) => { mounted.update(reactProps(page)); };
    transition = (page) => Promise.race([
      new Promise<void>((resolve) => { mounted.updateInTransition(reactProps(page), resolve); }),
      sleep(500),
    ]);
    teardown = mounted.unmount;
  }

  const container = () => document.getElementById('model');
  const levelEl = (level: Level): HTMLElement | null => {
    const root = container();
    if (root === null) return null;
    switch (level) {
      case 'container': return root;
      case 'wrapper': return root.querySelector<HTMLElement>('.wrapper');
      case 'page': return root.querySelector<HTMLElement>('.page-container');
    }
  };
  const setHidden = (level: Level, hidden: boolean) => {
    const el = levelEl(level);
    if (el !== null) el.style.display = hidden ? 'none' : '';
  };

  const ruleCss: Record<Rule, string> = {
    width60: '.document-viewer-ts .wrapper { width: 60%; }',
    contentSized: '.document-viewer-ts .wrapper { width: auto; max-width: 420px; margin-inline: auto; }',
    canvasMaxWidth0: '.document-viewer-ts canvas { max-width: 0; }',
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

  const releases = new Map<string, () => void>();
  const releaseAll = () => {
    releases.forEach((release) => { release(); });
    releases.clear();
  };

  const run = async (a: Action): Promise<void> => {
    switch (a.kind) {
      case 'wait':
        await sleep(a.ms);
        return;
      case 'goTo':
        if (Number.isInteger(a.page)) requested = a.page;
        h.goToPage(container() ?? host)(a.page);
        return;
      case 'prop':
        if (scenario.mode !== 'react' || life.torn) return;
        if (!Object.is(a.page, propPage)) {
          propPage = a.page;
          if (Number.isInteger(a.page)) requested = a.page;
        }
        if (a.transition) await transition(a.page);
        else update(a.page);
        return;
      case 'zoom': {
        const select = container()?.querySelector<HTMLSelectElement>('select.zoom-select');
        if (select) {
          select.value = `${a.percent}`;
          select.dispatchEvent(new Event('change'));
        }
        return;
      }
      case 'width': {
        const el = container();
        if (el !== null) el.style.width = a.px === null ? '' : `${a.px}px`;
        return;
      }
      case 'hide':
        setHidden(a.level, true);
        return;
      case 'show':
        setHidden(a.level, false);
        return;
      case 'flicker':
        setHidden(a.level, true);
        if (a.across === 'task') await sleep(0);
        setHidden(a.level, false);
        return;
      case 'css':
        setRule(a.rule, a.on);
        return;
      case 'hold': {
        const key = `${a.point}:${a.page}`;
        if (!releases.has(key)) releases.set(key, h.hold(a.point, a.page));
        return;
      }
      case 'release': {
        const key = `${a.point}:${a.page}`;
        releases.get(key)?.();
        releases.delete(key);
        return;
      }
      case 'teardown':
        if (life.torn) return;
        life.torn = true;
        tornEvents = h.pdfEvents().filter((e) => e.kind === 'getPage' || e.kind === 'render' || e.kind === 'getText').length;
        tornReports = reported.length;
        teardown();
        return;
    }
  };

  for (const a of scenario.actions) await run(a);

  releaseAll();
  (['container', 'wrapper', 'page'] as const).forEach((l) => { setHidden(l, false); });

  const numPages = texts.length;
  const expected = Math.max(1, Math.min(requested, numPages));
  const dpr = window.devicePixelRatio;

  const stateChecks = (): string[] => {
    const out: string[] = [];
    const root = container();
    if (life.torn) {
      if (!wants('teardown')) return out;
      if (root !== null && root.children.length > 0) out.push('the container still has children after teardown');
      if (root?.classList.contains('document-viewer-ts') === true) out.push('the container is still marked as a viewer after teardown');
      const work = h.pdfEvents().filter((e) => e.kind === 'getPage' || e.kind === 'render' || e.kind === 'getText').length;
      if (work !== tornEvents) out.push(`${work - tornEvents} pdf calls happened after teardown`);
      if (reported.length !== tornReports) out.push('a page was reported after teardown');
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
      const shownText = squash(layer?.textContent ?? '');
      if (shownText !== texts[expected - 1]) {
        const which = texts.findIndex((t) => t === shownText) + 1;
        out.push(`page ${expected} is requested but ${which === 0 ? 'no page' : `page ${which}`} is displayed`);
      }
    }
    if (wants('reports')) {
      if (reported[reported.length - 1] !== expected) out.push(`reports end with ${reported[reported.length - 1]}, not ${expected}`);
    }
    if (wants('bitmap')) {
      const w = bw * dpr;
      const h2 = bh * dpr;
      const clamped = w * h2 > 2 ** 25;
      const close = Math.abs(canvas.width - w) <= 1 && Math.abs(canvas.height - h2) <= 1;
      const fits = canvas.width * canvas.height <= 2 ** 25 && Math.abs(canvas.width / canvas.height - w / h2) < 0.01;
      if (!(clamped ? fits : close)) out.push(`the bitmap is ${canvas.width}x${canvas.height} for a ${bw}x${bh} box at ${dpr}x`);
    }
    if (wants('textlayer')) {
      const rect = layer?.getBoundingClientRect();
      if (rect === undefined) out.push('the text layer is missing');
      else if (Math.abs(rect.width - bw) > 1.5 || Math.abs(rect.height - bh) > 1.5) {
        out.push(`the text layer is ${rect.width}x${rect.height} in a ${bw}x${bh} box`);
      }
      const factor = Number(root.style.getPropertyValue('--scale-factor'));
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

  const out = [...last];
  const events = h.pdfEvents().slice(startEvents);
  if (wants('hidden-work')) {
    const bad = events.filter((e) => e.hidden && (e.kind === 'getPage' || e.kind === 'render' || e.kind === 'getText'));
    if (bad.length > 0) out.push(`pdf work while the page box measured 0: ${bad.map((e) => `${e.kind}(${e.page})`).join(', ')}`);
  }
  if (wants('reports')) {
    reported.forEach((p, i) => { if (i > 0 && reported[i - 1] === p) out.push(`page ${p} was reported twice in a row`); });
  }
  if (life.torn && wants('teardown')) {
    await sleep(300);
    out.push(...stateChecks());
  }
  document.querySelectorAll('style[data-model-rule]').forEach((s) => { s.remove(); });
  if (!life.torn) teardown();
  host.remove();
  return { violations: out };
};

const perDpr = [1, 2] as const;

for (const scale of perDpr) {
  test.describe(`layout model at ${scale}x`, () => {
    test.use({ deviceScaleFactor: scale });

    for (let i = 0; i < (scale === 1 ? seeds : 1); i++) {
      test(`any action sequence ends displaying the requested page (seed ${seed + i})`, async ({ page }) => {
        const count = scale === 1 ? runs : Math.max(5, Math.ceil(runs / 4));
        test.setTimeout(Math.max(120000, count * 12000));
        const fixed = await loadFixture();
        await page.route(fixture, (route) => route.fulfill({ body: fixed.data, contentType: 'application/pdf' }));
        await page.goto('./harness.html');
        await page.evaluate(() => window.documentViewerHarness.hooksReady);
        const errors = collectErrors(page);

        const property = fc.asyncProperty(scenarioArb(fixed.texts.length), async (scenario) => {
          errors.length = 0;
          const outcome = await page.evaluate(runScenario, {
            fixtureUrl: fixture,
            scenario,
            texts: fixed.texts,
            pageWidth: fixed.pageWidth,
            checks,
          });
          const faults = [...outcome.violations, ...errors.filter((e) => /Cannot use the same canvas/i.test(e))];
          if (faults.length > 0) throw new Error(`${describeScenario(scenario)}\n${faults.join('\n')}`);
        });
        await fc.assert(property, { seed: seed + i, numRuns: count, endOnFailure: false, interruptAfterTimeLimit: 100000, markInterruptAsFailure: false });
      });
    }
  });
}

const collectErrors = (page: Page): string[] => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  return errors;
};
