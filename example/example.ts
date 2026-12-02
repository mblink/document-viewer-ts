import { type ComponentProps, Fragment, createElement, startTransition, useLayoutEffect } from 'react';
import { GlobalWorkerOptions, type PDFDocumentProxy, type PDFPageProxy, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { Viewer, goToPage, init, renderDocument, renderDocumentWith } from '../dist/es2020/index.js';
import type { RenderTask } from 'pdfjs-dist/types/src/display/api';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

type ViewerProps = ComponentProps<typeof Viewer>;

type HoldPoint = 'getPage' | 'getTextContent' | 'render';
type PdfEvent = {
  readonly kind: 'getPage' | 'pageReady' | 'gotPage' | 'getText' | 'textReady' | 'gotText' | 'render' | 'paintReady' | 'cancel' | 'painted' | 'cleanup';
  readonly page: number;
  readonly hidden: boolean;
};

type MountedViewer = {
  update: (props: ViewerProps) => void;
  updateInTransition: (props: ViewerProps, afterLayout: () => void) => void;
  unmount: () => void;
};

declare global {
  interface Window {
    documentViewerHarness: {
      afterRenderSettles: (page: number, run: () => void) => void;
      goToPage: typeof goToPage;
      hold: (point: HoldPoint, page: number) => () => void;
      hooksReady: Promise<void>;
      mountViewer: (container: Element, props: ViewerProps) => MountedViewer;
      renderDocument: typeof renderDocument;
      pdfEvents: () => ReadonlyArray<PdfEvent>;
      watchPdfEvents: (listener: (event: PdfEvent) => void) => () => void;
      renderDocumentWith: typeof renderDocumentWith;
      workerSrc: string;
    };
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

const events: PdfEvent[] = [];

// True when every page box on the page measures zero, which is how a hidden
// viewer looks from outside; recorded with each event so a test can tell pdf
// work done for a viewer nobody can see.
const boxesHidden = (): boolean => {
  const boxes = Array.from(document.querySelectorAll<HTMLElement>('.page-container'));
  return boxes.length > 0 && boxes.every((box) => box.offsetWidth === 0 || box.offsetHeight === 0);
};

const listeners = new Set<(event: PdfEvent) => void>();

const record = (kind: PdfEvent['kind'], page: number): void => {
  const event: PdfEvent = { kind, page, hidden: boxesHidden() };
  events.push(event);
  listeners.forEach((listener) => { listener(event); });
};

const watchPdfEvents = (listener: (event: PdfEvent) => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
const holds = new Map<string, Promise<void>>();
const holdKey = (point: HoldPoint, page: number) => `${point}:${page}`;

const hold = (point: HoldPoint, page: number): (() => void) => {
  const key = holdKey(point, page);
  const release = { run: noop };
  holds.set(key, new Promise<void>((resolve) => { release.run = resolve; }));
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
const instrumentRender = (task: RenderTask, page: number): void => {
  const gate = holds.get(holdKey('render', page));
  const real = task.promise;
  real.then(() => { record('paintReady', page); }, noop);
  const cancelled = { value: false };
  const cancelReal = task.cancel.bind(task);
  task.cancel = (extraDelay?: number) => {
    record('cancel', page);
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
  promise.then(() => { record('painted', page); }, noop);
};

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
  const doc = await loadingTask.promise;
  const docProto: unknown = Object.getPrototypeOf(doc);
  const pageProto: unknown = Object.getPrototypeOf(await doc.getPage(1));
  await loadingTask.destroy();
  if (!isDocumentProto(docProto) || !isPageProto(pageProto)) throw new Error('pdf.js prototypes not found');

  const originalGetPage = docProto.getPage;
  docProto.getPage = async function (pageNumber: number) {
    record('getPage', pageNumber);
    const gate = holds.get(holdKey('getPage', pageNumber));
    const pdfPage = await originalGetPage.call(this, pageNumber);
    record('pageReady', pageNumber);
    await gate;
    record('gotPage', pageNumber);
    return pdfPage;
  };

  // The call runs at once and only its result is held, so a released call
  // resumes its caller within microtasks rather than after a worker round trip.
  // A result is recorded as ready once the worker has answered and as delivered
  // once the hold lets it through.
  const originalGetTextContent = pageProto.getTextContent;
  pageProto.getTextContent = async function (params?: Parameters<PDFPageProxy['getTextContent']>[0]) {
    record('getText', this.pageNumber);
    const gate = holds.get(holdKey('getTextContent', this.pageNumber));
    const content = await originalGetTextContent.call(this, params);
    record('textReady', this.pageNumber);
    await gate;
    record('gotText', this.pageNumber);
    return content;
  };

  const originalRender = pageProto.render;
  pageProto.render = function (params: Parameters<PDFPageProxy['render']>[0]) {
    const task = originalRender.call(this, params);
    record('render', this.pageNumber);
    instrumentRender(task, this.pageNumber);
    return task;
  };

  const originalCleanup = pageProto.cleanup;
  pageProto.cleanup = function (resetStats?: boolean) {
    record('cleanup', this.pageNumber);
    return originalCleanup.call(this, resetStats);
  };
};

// Every export is reached through the package root, as a consumer would.
window.documentViewerHarness = {
  afterRenderSettles,
  goToPage,
  hold,
  hooksReady: installHooks(),
  mountViewer,
  pdfEvents: () => events.slice(),
  watchPdfEvents,
  renderDocument,
  renderDocumentWith,
  workerSrc,
};
