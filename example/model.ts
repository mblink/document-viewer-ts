import type { HoldId, PdfHarness } from './example.js';

export type Level = 'container' | 'wrapper' | 'page' | 'pageWidth' | 'pageHeight';
export type Rule = 'width60' | 'contentSized' | 'canvasMaxWidth0' | 'inheritedProps';
export type Point = 'getPage' | 'getTextContent' | 'render';

export type Action =
  | { readonly kind: 'delivered'; readonly point: Point; readonly page: number }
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
  | { readonly kind: 'pageInput' }
  | { readonly kind: 'consumerObserver'; readonly target: 'page' | 'host'; readonly wait: boolean }
  | { readonly kind: 'teardown' };

type ActionId = `a${number}`;
export type CallbackId = `cb#${number}`;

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
  | `held:${Level}`
  | `consumer:${'page' | 'host'}:guarded`;
type CallbackStepKind = `consumer:${'page' | 'host'}:${'hide' | 'navigate' | 'reveal'}`;

// A step is its kind and the id of the cause that produced it: a hold for what
// a held pdf call does, an action for what a layout or request action leaves
// on the page (a `painted` action for a delivery nobody held), a consumer
// callback for what that one invocation did. A declared step is satisfied only
// by the same step from the same cause.
export type Step =
  | `${HoldStepKind}@${HoldId}`
  | `${ActionStepKind}@${ActionId}`
  | `${CallbackStepKind}@${CallbackId}`;

export type Scenario = {
  readonly mode: 'vanilla' | 'react';
  readonly initial: number | undefined;
  readonly actions: ReadonlyArray<Action>;
  readonly declared?: ReadonlyArray<Step>;
  readonly mustCap?: true;
};

export type FixedScenario = Scenario & { readonly declared: readonly [Step, ...Step[]] };

export type CappedScenario = FixedScenario & { readonly mustCap: true };

export type ScenarioInput = {
  readonly fixtureUrl: string;
  readonly scenario: Scenario;
  readonly texts: ReadonlyArray<string>;
  readonly pageWidth: number;
};

export type Outcome = { readonly violations: ReadonlyArray<string>; readonly errors: ReadonlyArray<string> };

const oversample = 2.5 * (96 / 72);

// Runs in the page, against the built example.
export const runScenario = (h: PdfHarness) => async (arg: ScenarioInput): Promise<Outcome> => {
  const { scenario, texts } = arg;
  const flat = (text: string) => text.replace(/\s+/g, '');
  // Scenario inputs deliberately space actions across tasks and keep some
  // boxes hidden across frames. Only those perturbations use elapsed time.
  const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });
  const progress = new Set<() => void>();
  const notifyProgress = () => { progress.forEach((check) => { check(); }); };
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

  const layoutWatch = new MutationObserver(notifyProgress);
  layoutWatch.observe(host, { childList: true, attributes: true, subtree: true });

  const runId = h.beginRun();
  const ownEvents = () => h.pdfEvents().filter((e) => e.run === runId);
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
    if (point !== undefined && e.hold !== undefined && e.run === runId && recording.open) steps.push(holdStep(e.hold, `delivered:${point}:${e.page}:${e.hidden ? 'collapsed' : 'visible'}`));
    if (e.run === runId) notifyProgress();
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
  // reading on DOM mutations and pdf events while its action's window is open (the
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
    const check = () => {
      if (recording.open && patience.within()) {
        if (!holds()) return;
        steps.push(step);
      }
      progress.delete(check);
    };
    progress.add(check);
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
    notifyProgress();
    if (life.torn) return;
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
  const waitFor = (done: () => boolean, bound = 5000): Promise<boolean> => new Promise((resolve) => {
    if (done()) {
      resolve(true);
      return;
    }
    const finish = (reached: boolean) => {
      clearTimeout(timeout);
      progress.delete(check);
      resolve(reached);
    };
    const check = () => { if (done()) finish(true); };
    const timeout = setTimeout(() => { finish(false); }, bound);
    progress.add(check);
  });
  const until = async (what: string, done: () => boolean, bound?: number): Promise<boolean> => {
    const reached = await waitFor(done, bound);
    if (!reached) unreached.push(what + ' never happened');
    return reached;
  };

  let teardownDone: Promise<void> = Promise.resolve();
  const destroyViewer = () => {
    teardownDone = h.afterPdfTeardown(teardown).catch((error: unknown) => { errors.push(String(error)); });
  };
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
    transition = async (page, changed) => {
      const commit = { done: false };
      mounted.updateInTransition(reactProps(page), () => {
        if (changed && Number.isInteger(page)) inEffect.page = page ?? inEffect.page;
        commit.done = true;
        notifyProgress();
      });
      await until('the React transition committing', () => commit.done);
    };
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

  const hiddenBy = new Map<Level, ActionId>();

  const setHidden = (id: ActionId, level: Level, hidden: boolean) => {
    if (hidden) hiddenBy.set(level, id);
    else hiddenBy.delete(level);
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
  const deliveredKind: Record<Point, 'gotPage' | 'gotText' | 'painted'> = { getPage: 'gotPage', getTextContent: 'gotText', render: 'painted' };
  const deliveries = Object.values(deliveredKind);
  const holdEvents = (id: HoldId) => ownEvents().filter((e) => e.hold === id);
  const holdLive = (id: HoldId) => !released.has(id) && !holdEvents(id).some((e) => deliveries.some((kind) => kind === e.kind));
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
        observe(actionStep(id, `goTo:${a.page}`), () => from !== undefined && Number.isInteger(a.page) && pageInput()?.value !== from && pageInput()?.value === `${clampPage(a.page)}`, { within: open });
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
      case 'delivered': {
        const held = holdIds.get(a.point + ':' + a.page);
        return until(a.point + '(' + a.page + ') reaching the viewer', () =>
          held !== undefined && holdEvents(held).some((e) => e.kind === deliveredKind[a.point] && e.page === a.page))
          .then(() => undefined);
      }
      case 'pageInput':
        return until('the viewer to have its page input', () => pageInput() !== null).then(() => undefined);
      case 'painted': {
        const unheld = () => ownEvents().some((e) => e.kind === 'painted' && e.page === a.page && !e.hidden && e.hold === undefined);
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
              const cause = hiddenBy.get('wrapper') ?? hiddenBy.get('container');
              if (cause !== undefined) observe(actionStep(cause, `consumer:${a.target}:guarded`), () => !rendered(wrapper), 'now');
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
            observe(callbackStep(call, `consumer:${a.target}:navigate`), () => from !== undefined && pageInput()?.value !== from && pageInput()?.value === `${clampPage(asked)}`, { within: open });
            queueMicrotask(() => {
              wrapper.style.display = '';
              observe(callbackStep(call, `consumer:${a.target}:reveal`), () => rendered(wrapper), 'now');
              notifyProgress();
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
          await until('the consumer observer revealing the wrapper', () => steps.some(
            (step) => step.startsWith('consumer:' + a.target + ':reveal@'),
          ));
          await h.nextTask();
        });
      }
      case 'teardown':
        if (life.torn) return undefined;
        life.torn = true;
        tornEvents = ownEvents().filter((e) => e.kind === 'getPage' || e.kind === 'render' || e.kind === 'getText').length;
        tornReports = reported.length;
        destroyViewer();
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
  notifyProgress();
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
      if (root !== null && root.children.length > 0) out.push('the container still has children after teardown');
      if (root?.classList.contains('document-viewer-ts') === true) out.push('the container is still marked as a viewer after teardown');
      const work = ownEvents().filter((e) => e.kind === 'getPage' || e.kind === 'render' || e.kind === 'getText').length;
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
    if (bw === 0 || bh === 0) out.push(`the page box measures ${bw}x${bh} while everything is shown`);
    const shownText = flat(layer?.textContent ?? '');
    if (shownText !== texts[expected - 1]) {
      const which = texts.findIndex((t) => t === shownText) + 1;
      out.push(`page ${expected} is requested but ${which === 0 ? 'no page' : `page ${which}`} is displayed`);
    }
    if (reported[reported.length - 1] !== expected) out.push(`reports end with ${reported[reported.length - 1]}, not ${expected}`);
    const props = hostProps(root);
    if (props.length > 0) out.push(`the viewer wrote ${props.join(', ')} onto the caller's container`);
    const factor = Math.max(dpr, oversample);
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
    const rect = layer?.getBoundingClientRect();
    if (rect === undefined) out.push('the text layer is missing');
    else if (Math.abs(rect.width - bw) > 1.5 || Math.abs(rect.height - bh) > 1.5) {
      out.push(`the text layer is ${rect.width}x${rect.height} in a ${bw}x${bh} box`);
    }
    const scaleFactor = Number(root.querySelector<HTMLElement>('.text-layer')?.style.getPropertyValue('--scale-factor'));
    if (!(Math.abs(scaleFactor - bw / arg.pageWidth) < 0.002)) out.push(`--scale-factor is ${scaleFactor}, not ${bw / arg.pageWidth}`);
    return out;
  };

  // Deliver layout changes caused by cleanup, then observe the final paint's
  // bitmap, layer and report. A missing event leaves the state diagnostics.
  await frame();
  await frame();
  if (life.torn) await teardownDone;
  else await until('the final bitmap, layer and page report to agree', () => stateChecks().length === 0, 3500);
  // The correct page can already be visible while an older worker result
  // or detached text layer is still pending. Drain that work before reading
  // the final state, including results released by cleanup.
  try {
    await h.untilQuiescent(runId, host);
  } catch (error) {
    unreached.push(String(error));
  }
  const out = [...stateChecks(), ...unreached, ...missing];
  const events = ownEvents();
  const bad = events.filter((e) => e.hidden && (e.kind === 'getPage' || e.kind === 'render' || e.kind === 'getText'));
  if (bad.length > 0) out.push(`pdf work while the page box measured 0: ${bad.map((e) => `${e.kind}(${e.page})`).join(', ')}`);
  reported.forEach((p, i) => { if (i > 0 && reported[i - 1] === p) out.push(`page ${p} was reported twice in a row`); });
  out.push(...transient);
  if (life.torn) out.push(...stateChecks());
  document.querySelectorAll('style[data-model-rule]').forEach((s) => { s.remove(); });
  if (!life.torn) destroyViewer();
  await teardownDone;
  await frame();
  await frame();
  stopWatching();
  layoutWatch.disconnect();
  settleStyleWrites();
  styleWatch.disconnect();
  if (customWrites.size > 0) out.push(`the viewer wrote ${Array.from(customWrites).join(', ')} onto the caller's container during the run`);
  host.remove();
  await frame();
  window.removeEventListener('error', onError);
  return { violations: out, errors };
};
