import { type ComponentProps, createElement } from 'react';
import { GlobalWorkerOptions, type PDFDocumentProxy, type PDFPageProxy, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { Viewer, goToPage, init, renderDocument, renderDocumentWith } from '../dist/es2020/index.js';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';

type ViewerProps = ComponentProps<typeof Viewer>;

type HoldPoint = 'getPage' | 'getTextContent';
type PdfEvent = {
  readonly kind: 'getPage' | 'gotPage' | 'gotText' | 'render' | 'painted' | 'cleanup';
  readonly page: number;
};

declare global {
  interface Window {
    documentViewerHarness: {
      goToPage: typeof goToPage;
      hold: (point: HoldPoint, page: number) => () => void;
      hooksReady: Promise<void>;
      mountViewer: (container: Element, props: ViewerProps) => { update: (props: ViewerProps) => void; unmount: () => void };
      renderDocument: typeof renderDocument;
      pdfEvents: () => ReadonlyArray<PdfEvent>;
      renderDocumentWith: typeof renderDocumentWith;
      workerSrc: string;
    };
  }
}

const workerSrc = 'http://localhost:8080/pdf.worker.min.mjs';

init(workerSrc);

const mountViewer = (container: Element, props: ViewerProps) => {
  const root = createRoot(container);
  flushSync(() => { root.render(createElement(Viewer, props)); });
  return {
    update: (next: ViewerProps) => { flushSync(() => { root.render(createElement(Viewer, next)); }); },
    unmount: () => { root.unmount(); },
  };
};

const noop = (): void => undefined;
const events: PdfEvent[] = [];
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
    events.push({ kind: 'getPage', page: pageNumber });
    await holds.get(holdKey('getPage', pageNumber));
    const pdfPage = await originalGetPage.call(this, pageNumber);
    events.push({ kind: 'gotPage', page: pageNumber });
    return pdfPage;
  };

  const originalGetTextContent = pageProto.getTextContent;
  pageProto.getTextContent = async function (params?: Parameters<PDFPageProxy['getTextContent']>[0]) {
    await holds.get(holdKey('getTextContent', this.pageNumber));
    const content = await originalGetTextContent.call(this, params);
    events.push({ kind: 'gotText', page: this.pageNumber });
    return content;
  };

  const originalRender = pageProto.render;
  pageProto.render = function (params: Parameters<PDFPageProxy['render']>[0]) {
    const task = originalRender.call(this, params);
    const page = this.pageNumber;
    events.push({ kind: 'render', page });
    task.promise.then(() => events.push({ kind: 'painted', page }), () => undefined);
    return task;
  };

  const originalCleanup = pageProto.cleanup;
  pageProto.cleanup = function (resetStats?: boolean) {
    events.push({ kind: 'cleanup', page: this.pageNumber });
    return originalCleanup.call(this, resetStats);
  };
};

// Every export is reached through the package root, as a consumer would.
window.documentViewerHarness = {
  goToPage,
  hold,
  hooksReady: installHooks(),
  mountViewer,
  pdfEvents: () => events.slice(),
  renderDocument,
  renderDocumentWith,
  workerSrc,
};
