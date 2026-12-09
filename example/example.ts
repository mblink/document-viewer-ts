import { type ComponentProps, Fragment, createElement, startTransition, useLayoutEffect } from 'react';
import { GlobalWorkerOptions, type PDFDocumentLoadingTask, type PDFDocumentProxy, type PDFPageProxy, TextLayer, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { type Outcome, type ScenarioInput, runScenario } from './model.js';
import { Viewer, goToPage, init, renderDocument, renderDocumentWith } from '../dist/es2020/index.js';
import type { RenderTask } from 'pdfjs-dist/types/src/display/api';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

type ViewerProps = ComponentProps<typeof Viewer>;

type HoldPoint = 'getPage' | 'getTextContent' | 'render';
export type HoldId = `hold#${number}`;
export type PdfEvent = {
  readonly kind: 'getPage' | 'pageReady' | 'gotPage' | 'getText' | 'textReady' | 'gotText' | 'render' | 'paintReady' | 'cancel' | 'painted' | 'cleanup';
  readonly page: number;
  readonly hidden: boolean;
  readonly hold: HoldId | undefined;
  readonly run: number;
};

type MountedViewer = {
  update: (props: ViewerProps) => void;
  updateInTransition: (props: ViewerProps, afterLayout: () => void) => void;
  unmount: () => void;
};

export type PdfHarness = {
  afterPdfTeardown: <T>(action: () => T) => Promise<T>;
  afterViewerResize: (viewer: Element, resize: () => void) => Promise<void>;
  afterRenderSettles: (page: number, run: () => void) => void;
  beginRun: () => number;
  goToPage: typeof goToPage;
  hold: (point: HoldPoint, page: number, id?: HoldId) => () => void;
  hooksReady: Promise<void>;
  nextTask: () => Promise<void>;
  mountViewer: (container: Element, props: ViewerProps) => MountedViewer;
  renderDocument: typeof renderDocument;
  pdfEvents: () => ReadonlyArray<PdfEvent>;
  untilPdfEvent: (matches: (event: PdfEvent) => boolean, description: string, occurrence?: number) => Promise<void>;
  untilQuiescent: (run: number, viewer: Element) => Promise<void>;
  withEventDeadline: <T>(event: Promise<T>, describe: () => string) => Promise<T>;
  watchPdfEvents: (listener: (event: PdfEvent) => void) => () => void;
  renderDocumentWith: typeof renderDocumentWith;
  workerSrc: string;
};

type Harness = PdfHarness & {
  runScenario: (arg: ScenarioInput) => Promise<Outcome>;
};

declare global {
  interface Window {
    documentViewerHarness: Harness;
  }
}

const workerSrc = 'http://localhost:8080/pdf.worker.min.mjs';

init(workerSrc);

const noop = (): void => undefined;

type CommitProbeProps = { readonly run: () => void };

const CommitProbe = (props: CommitProbeProps) => {
  useLayoutEffect(() => { props.run(); });
  return null;
};

const tree = (props: ViewerProps, afterLayout: () => void) =>
  createElement(Fragment, null, createElement(Viewer, props), createElement(CommitProbe, { run: afterLayout }));

// The probe renders after the viewer, so its layout effect runs once the
// viewer's own layout effects of the same commit have run and before any
// passive effect.
const mountViewer = (container: Element, props: ViewerProps): MountedViewer => {
  const root = createRoot(container);
  flushSync(() => { root.render(tree(props, noop)); });
  return {
    update: (next) => { flushSync(() => { root.render(tree(next, noop)); }); },
    updateInTransition: (next, afterLayout) => {
      startTransition(() => { root.render(tree(next, afterLayout)); });
    },
    unmount: () => { root.unmount(); },
  };
};

// A message delivery runs after microtasks and any observer delivery on
// the stack. A continuation that changes layout cannot re-enter that delivery.
const nextTask = (): Promise<void> => new Promise((resolve) => {
  const { port1, port2 } = new MessageChannel();
  port1.onmessage = () => {
    port1.close();
    port2.close();
    resolve();
  };
  port2.postMessage(null);
});

const events: PdfEvent[] = [];

// True when every page box on the page measures zero, which is how a hidden
// viewer looks from outside; recorded with each event so a test can tell pdf
// work done for a viewer nobody can see.
const boxesHidden = (): boolean => {
  const boxes = Array.from(document.querySelectorAll<HTMLElement>('.page-container'));
  return boxes.length > 0 && boxes.every((box) => box.offsetWidth === 0 || box.offsetHeight === 0);
};

const listeners = new Set<(event: PdfEvent) => void>();

const record = (kind: PdfEvent['kind'], page: number, held: Held | undefined, run: number): void => {
  const event: PdfEvent = { kind, page, hidden: boxesHidden(), hold: held?.id, run };
  events.push(event);
  workFor(run).revision += 1;
  listeners.forEach((listener) => { listener(event); });
};

const watchPdfEvents = (listener: (event: PdfEvent) => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const withEventDeadline = async <T>(event: Promise<T>, describe: () => string): Promise<T> => {
  let timeout: number | undefined;
  const expired = new Promise<never>((_, reject) => {
    timeout = window.setTimeout(() => { reject(new Error('Timed out after 20 seconds. ' + describe())); }, 20000);
  });
  try {
    return await Promise.race([event, expired]);
  } finally {
    window.clearTimeout(timeout);
  }
};

// Include events recorded before the waiter was installed. A repeated event
// must reach the requested occurrence, for example after a same-page redraw.
const untilPdfEvent = async (matches: (event: PdfEvent) => boolean, description: string, occurrence = 1): Promise<void> => {
  let remaining = occurrence - events.filter(matches).length;
  if (remaining <= 0) return;
  let stop = noop;
  const reached = new Promise<void>((resolve) => {
    stop = watchPdfEvents((event) => {
      if (!matches(event)) return;
      remaining -= 1;
      if (remaining === 0) resolve();
    });
  });
  try {
    await withEventDeadline(reached, () =>
      'Expected ' + occurrence + ' occurrence(s) of ' + description + '. Observed PDF events: ' + JSON.stringify(events));
  } finally {
    stop();
  }
};

const destroys = new Set<(done: Promise<void>) => void>();

// Scope the subscription to the synchronous action so another viewer cannot
// satisfy it. Both worker destruction and the load it interrupted must finish.
const afterPdfTeardown = async <T>(action: () => T): Promise<T> => {
  const pending: Array<Promise<void>> = [];
  const add = (done: Promise<void>) => { pending.push(done); };
  let result: T;
  destroys.add(add);
  try {
    result = action();
  } finally {
    destroys.delete(add);
  }
  if (pending.length === 0) throw new Error('Viewer teardown did not destroy its PDF loading task');
  await withEventDeadline(Promise.all(pending), () =>
    'Expected ' + pending.length + ' PDF loading task(s) to settle after destruction. Observed PDF events: ' + JSON.stringify(events));
  return result;
};

type Held = { readonly id: HoldId | undefined; readonly gate: Promise<void> };
const runs = { current: 0 };
type PdfWork = {
  revision: number;
  readonly pending: Set<{ readonly operation: string }>;
  readonly idleListeners: Set<() => void>;
};

const workByRun = new Map<number, PdfWork>();

const workFor = (run: number): PdfWork => {
  const existing = workByRun.get(run);
  if (existing !== undefined) return existing;
  const work: PdfWork = { revision: 0, pending: new Set(), idleListeners: new Set() };
  workByRun.set(run, work);
  return work;
};

const startWork = (run: number, operation: string): (() => void) => {
  const work = workFor(run);
  const call = { operation };
  work.pending.add(call);
  work.revision += 1;
  return () => {
    work.pending.delete(call);
    work.revision += 1;
    if (work.pending.size === 0) work.idleListeners.forEach((listener) => { listener(); });
  };
};

const track = <T>(promise: Promise<T>, run: number, operation: string): void => {
  const finish = startWork(run, operation);
  promise.then(finish, finish);
};

// Observe a layout opportunity after the last operation settles. A frame
// callback runs before that frame's resize delivery, so read on the following
// frame. Any PDF activity or viewer mutation moves the checkpoint forward.
const untilQuiescent = async (run: number, viewer: Element): Promise<void> => {
  const work = workFor(run);
  let mutations = 0;
  const observer = new MutationObserver((records) => { mutations += records.length; });
  observer.observe(viewer, { attributes: true, childList: true, subtree: true });

  let frame: number | undefined;
  let resolveQuiet: () => void = noop;
  const quiet = new Promise<void>((resolve) => { resolveQuiet = resolve; });
  const afterIdle = () => {
    if (work.pending.size > 0 || frame !== undefined) return;
    const revision = work.revision;
    const before = mutations + observer.takeRecords().length;
    mutations = before;
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = undefined;
        mutations += observer.takeRecords().length;
        if (work.pending.size === 0 && work.revision === revision && mutations === before) resolveQuiet();
        else afterIdle();
      });
    });
  };
  work.idleListeners.add(afterIdle);
  afterIdle();
  try {
    await withEventDeadline(quiet, () =>
      'Expected PDF run ' + run + ' to become quiescent. Pending: ' +
      JSON.stringify(Array.from(work.pending, (call) => call.operation)) +
      '. Recent events: ' + JSON.stringify(events.filter((event) => event.run === run).slice(-10)));
  } finally {
    if (frame !== undefined) cancelAnimationFrame(frame);
    work.idleListeners.delete(afterIdle);
    observer.disconnect();
  }
};

const beginRun = (): number => {
  runs.current += 1;
  return runs.current;
};
const holds = new Map<string, Held>();
const holdKey = (point: HoldPoint, page: number) => `${point}:${page}`;

// Every event of a call carries the id of the hold that was in place when the
// call was made, and every event, held or not, carries the run the call was
// made in, so a test can tell whose event it is even when a later run reuses
// a hold's id or a call of an earlier run settles late.
const hold = (point: HoldPoint, page: number, id?: HoldId): (() => void) => {
  const key = holdKey(point, page);
  const release = { run: noop };
  holds.set(key, { id, gate: new Promise<void>((resolve) => { release.run = resolve; }) });
  return () => {
    holds.delete(key);
    release.run();
  };
};

class HeldRenderCancelled extends Error {
  override name = 'RenderingCancelledException';
}

const settledRenders = new Map<number, Promise<void>>();

// Runs `run` in a microtask queued by the first reaction to the page's render
// settling that comes after the viewer's own, which is how a test lands a
// navigation between two microtasks of the viewer.
const afterRenderSettles = (page: number, run: () => void): void => {
  const queue = () => { queueMicrotask(run); };
  settledRenders.get(page)?.then(queue, queue);
};

// A held render settles only once released, as one that is slow to finish
// does; its paint finishes meanwhile and is recorded as paintReady. A cancel
// while held is recorded and applies on release.
const instrumentRender = (task: RenderTask, page: number, held: Held | undefined, run: number): void => {
  const gate = held?.gate;
  const real = task.promise;
  track(real, run, 'paint for page ' + page);
  real.then(() => { record('paintReady', page, held, run); }, noop);
  const cancelled = { value: false };
  const cancelReal = task.cancel.bind(task);
  task.cancel = (extraDelay?: number) => {
    record('cancel', page, held, run);
    cancelled.value = true;
    cancelReal(extraDelay);
  };
  const promise = gate === undefined
    ? real
    : gate.then(async () => {
      if (cancelled.value) throw new HeldRenderCancelled('held render cancelled');
      await real;
    });
  Object.defineProperty(task, 'promise', { value: promise });
  settledRenders.set(page, promise);
  if (gate !== undefined) track(promise, run, 'held paint delivery for page ' + page);
  promise.then(() => { record('painted', page, held, run); }, noop);
};

const isLoadingTaskProto = (proto: unknown): proto is PDFDocumentLoadingTask =>
  typeof proto === 'object' && proto !== null && 'destroy' in proto;

const isDocumentProto = (proto: unknown): proto is PDFDocumentProxy =>
  typeof proto === 'object' && proto !== null && 'getPage' in proto;

const isPageProto = (proto: unknown): proto is PDFPageProxy =>
  typeof proto === 'object' && proto !== null && 'getTextContent' in proto && 'cleanup' in proto;

const blankPdf = new TextEncoder().encode([
  '%PDF-1.1',
  '1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj',
  '2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj',
  '3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>endobj',
  'trailer<</Root 1 0 R>>',
].join('\n'));

// pdf.js exports its document and page classes as types only, so the prototypes
// are reached through a throwaway document and patched to record and hold calls.
const installHooks = async (): Promise<void> => {
  GlobalWorkerOptions.workerSrc = workerSrc;
  const loadingTask = getDocument({ data: blankPdf });
  const loadingProto: unknown = Object.getPrototypeOf(loadingTask);
  const doc = await loadingTask.promise;
  const docProto: unknown = Object.getPrototypeOf(doc);
  const pageProto: unknown = Object.getPrototypeOf(await doc.getPage(1));
  await loadingTask.destroy();
  if (!isDocumentProto(docProto) || !isPageProto(pageProto)) throw new Error('pdf.js prototypes not found');

  if (!isLoadingTaskProto(loadingProto)) throw new Error('pdf.js loading task prototype not found');
  const originalDestroy = loadingProto.destroy;
  loadingProto.destroy = function () {
    const done = originalDestroy.call(this);
    if (destroys.size > 0) {
      const settled = Promise.all([done, this.promise.then(noop, noop)]).then(noop);
      destroys.forEach((listen) => { listen(settled); });
    }
    return done;
  };

  const originalGetPage = docProto.getPage;
  docProto.getPage = async function (pageNumber: number) {
    const run = runs.current;
    const held = holds.get(holdKey('getPage', pageNumber));
    const finish = startWork(run, 'getPage for page ' + pageNumber);
    try {
      record('getPage', pageNumber, held, run);
      const pdfPage = await originalGetPage.call(this, pageNumber);
      record('pageReady', pageNumber, held, run);
      await held?.gate;
      record('gotPage', pageNumber, held, run);
      return pdfPage;
    } finally {
      finish();
    }
  };

  // The call runs at once and only its result is held, so a released call
  // resumes its caller within microtasks rather than after a worker round trip.
  // A result is recorded as ready once the worker has answered and as delivered
  // once the hold lets it through.
  const originalGetTextContent = pageProto.getTextContent;
  pageProto.getTextContent = async function (params?: Parameters<PDFPageProxy['getTextContent']>[0]) {
    const run = runs.current;
    const held = holds.get(holdKey('getTextContent', this.pageNumber));
    const finish = startWork(run, 'getTextContent for page ' + this.pageNumber);
    try {
      record('getText', this.pageNumber, held, run);
      const content = await originalGetTextContent.call(this, params);
      record('textReady', this.pageNumber, held, run);
      await held?.gate;
      record('gotText', this.pageNumber, held, run);
      return content;
    } finally {
      finish();
    }
  };

  const originalTextLayerRender = TextLayer.prototype.render;
  TextLayer.prototype.render = function () {
    const run = runs.current;
    const done = originalTextLayerRender.call(this);
    track(done, run, 'text layer');
    return done;
  };

  const originalRender = pageProto.render;
  pageProto.render = function (params: Parameters<PDFPageProxy['render']>[0]) {
    const run = runs.current;
    const task = originalRender.call(this, params);
    const held = holds.get(holdKey('render', this.pageNumber));
    record('render', this.pageNumber, held, run);
    instrumentRender(task, this.pageNumber, held, run);
    return task;
  };

  const originalCleanup = pageProto.cleanup;
  pageProto.cleanup = function (resetStats?: boolean) {
    record('cleanup', this.pageNumber, undefined, runs.current);
    return originalCleanup.call(this, resetStats);
  };
};

const resizeListeners = new WeakMap<Element, Set<() => void>>();

// The viewer constructs its observer during the synchronous mount. Wrap that
// callback and signal only when it has processed an entry for the outer viewer.
const withResizeEvents = <T>(viewer: Element, mount: () => T): T => {
  const NativeResizeObserver = window.ResizeObserver;
  window.ResizeObserver = class extends NativeResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      super((entries, observer) => {
        callback(entries, observer);
        if (entries.some((entry) => entry.target === viewer)) {
          resizeListeners.get(viewer)?.forEach((listener) => { listener(); });
        }
      });
    }
  };
  try {
    return mount();
  } finally {
    window.ResizeObserver = NativeResizeObserver;
  }
};

const afterViewerResize = async (viewer: Element, resize: () => void): Promise<void> => {
  const callbacks = resizeListeners.get(viewer) ?? new Set<() => void>();
  resizeListeners.set(viewer, callbacks);
  let resolveResize: () => void = noop;
  const resized = new Promise<void>((resolve) => { resolveResize = resolve; });
  callbacks.add(resolveResize);
  try {
    resize();
    await withEventDeadline(resized, () => 'Expected the viewer resize observer to handle ' + viewer.id +
      '. Observed size: ' + viewer.clientWidth + 'x' + viewer.clientHeight);
  } finally {
    callbacks.delete(resolveResize);
  }
};

// Every export is reached through the package root, as a consumer would.
const pdfHarness: PdfHarness = {
  afterPdfTeardown,
  afterRenderSettles,
  afterViewerResize,
  beginRun,
  goToPage,
  hold,
  hooksReady: installHooks(),
  mountViewer,
  nextTask,
  pdfEvents: () => events.slice(),
  untilPdfEvent,
  untilQuiescent,
  watchPdfEvents,
  renderDocument: (worker) => (viewer) => withResizeEvents(viewer, () => renderDocument(worker)(viewer)),
  renderDocumentWith: (worker, options) => (viewer) => withResizeEvents(viewer, () => renderDocumentWith(worker, options)(viewer)),
  workerSrc,
  withEventDeadline,
};

window.documentViewerHarness = { ...pdfHarness, runScenario: runScenario(pdfHarness) };
