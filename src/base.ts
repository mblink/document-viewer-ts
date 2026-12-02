import { GlobalWorkerOptions, PDFDocumentProxy, PDFPageProxy, PageViewport, RenderingCancelledException, TextLayer, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { RenderTask, TextContent } from 'pdfjs-dist/types/src/display/api';

const chevronLeft = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-chevron-left" viewBox="0 0 16 16">
<path fill-rule="evenodd" d="M11.354 1.646a.5.5 0 0 1 0 .708L5.707 8l5.647 5.646a.5.5 0 0 1-.708.708l-6-6a.5.5 0 0 1 0-.708l6-6a.5.5 0 0 1 .708 0z"/>
</svg>`;

const chevronRight = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" class="bi bi-chevron-right" viewBox="0 0 16 16">
<path fill-rule="evenodd" d="M4.646 1.646a.5.5 0 0 1 .708 0l6 6a.5.5 0 0 1 0 .708l-6 6a.5.5 0 0 1-.708-.708L10.293 8 4.646 2.354a.5.5 0 0 1 0-.708z"/>
</svg>`;

const handleError = (containerDiv: Element) => (err: unknown) => {
  renderErrorMessage(containerDiv)(`There was an error fetching your document. Please try again later. Error: ${err}`);
};

const noop = () => undefined;

// pdf.js 6 fetches its JBIG2/OpenJPEG/QCMS decoders — and the plain-JS fallbacks
// that live beside them — from `wasmUrl`, which defaults to a page-relative
// "wasm" and so 404s on every nested route. Derive it from the worker instead,
// which the consumer already serves from a known location.
const wasmUrlFor = (workerSrc: string): string => String(workerSrc || '').replace(/[^/]*$/, 'wasm/');

const isCancelled = (err: unknown): boolean =>
  err instanceof RenderingCancelledException ||
  (typeof err === 'object' && err !== null && (err as { name?: string }).name === 'RenderingCancelledException');

// pdf.js's own ceilings (AppOptions maxCanvasPixels / maxCanvasDim). Past
// either one the browser hands back a blank canvas with no error, so a page
// whose box needs more is rendered at the largest bitmap that fits.
const maxCanvasPixels = 2 ** 25;
const maxCanvasDim = 32767;

type Bitmap = {
  readonly width: number;
  readonly height: number;
};

const pdfToCssPixels = 96 / 72;

// The bitmap is never sampled coarser than 2.5 times pdf.js's CSS-pixel scale,
// so pinch-zoom and print stay sharp on a 1x display.
const minBitmapScale = 2.5 * pdfToCssPixels;

const fittedBitmap = (box: Box): Bitmap => {
  const bitmapScale = Math.max(box.dpr, minBitmapScale);
  const width = box.width * bitmapScale;
  const height = box.height * bitmapScale;
  const fit = Math.min(1, Math.sqrt(maxCanvasPixels / (width * height)), maxCanvasDim / width, maxCanvasDim / height);
  const round = fit === 1 ? Math.round : Math.floor;
  return { width: Math.max(1, round(width * fit)), height: Math.max(1, round(height * fit)) };
};

const zoomValues = [50, 80, 100, 125, 150, 200, 300, 400];
const defaultWidth = 80;
const defaultAspect = '612 / 792';
const defaultPageWidth = '816px';

export type ViewerOptions = {
  readonly page?: number | undefined;
  readonly onPageChange?: ((page: number) => void) | undefined;
};

const integerPage = (page: number): number | undefined => Number.isInteger(page) ? page : undefined;

const clampPage = (numPages: number) => (page: number): number => Math.max(1, Math.min(page, numPages));

const pageJumps = new WeakMap<Element, (page: number) => void>();

export const goToPage = (containerDiv: Element) => (page: number): void => {
  pageJumps.get(containerDiv)?.(page);
};

type Box = {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
};

type Measure =
  | { readonly tag: 'hidden' }
  | { readonly tag: 'laidOut'; readonly box: Box };

type RenderKey = Box & {
  readonly page: number;
  readonly zoom: number;
};

const sameKey = (a: RenderKey, b: RenderKey): boolean =>
  a.page === b.page && a.zoom === b.zoom && a.width === b.width && a.height === b.height && a.dpr === b.dpr;

type Stage =
  | { readonly tag: 'loading' }
  | { readonly tag: 'fetched'; readonly pdfPage: PDFPageProxy }
  | { readonly tag: 'painting'; readonly pdfPage: PDFPageProxy; readonly task: RenderTask };

type Flight = {
  key: RenderKey;
  stage: Stage;
};

type Shown = {
  readonly key: RenderKey;
  readonly pdfPage: PDFPageProxy;
};

type ViewerState = {
  requested: number;
  shown: Shown | null;
  flight: Flight | null;
  reported: number | null;
  hidden: boolean;
};

type Phase =
  | { readonly tag: 'loading' }
  | { readonly tag: 'ready'; readonly pdfDocument: PDFDocumentProxy };

const stagePage = (stage: Stage): PDFPageProxy | null => {
  switch (stage.tag) {
    case 'loading':
      return null;
    case 'fetched':
    case 'painting':
      return stage.pdfPage;
  }
};

class Superseded extends Error {}

class Hidden extends Error {}

// A text layer is never cancelled: pdf.js nulls its reader on cancel and then
// reads it again from the pending chunk, an uncaught TypeError. A superseded
// layer finishes into its detached fragment, which resume() then discards.
const scaleTextLayer = async (
  textContent: TextContent,
  pdfPage: PDFPageProxy,
  scale: number,
): Promise<HTMLDivElement> => {
  const textLayerFragment = document.createElement('div');
  textLayerFragment.className = 'textLayer';
  const layer = new TextLayer({
    textContentSource: textContent,
    container: textLayerFragment,
    viewport: pdfPage.getViewport({ scale }),
  });
  await layer.render();
  return textLayerFragment;
};

const createLoadingIndicator = () => {
  const container = document.createElement('div');
  container.className = 'indicator-container';
  const indicator = document.createElement('div');
  indicator.className = 'lds-ring';
  indicator.innerHTML = '<div></div><div></div><div></div><div></div></div>';
  container.appendChild(indicator);
  return container;
};

export const renderPDF = (containerDiv: Element, documentUrl: string, options: ViewerOptions = {}): (() => void) => {
  const wrapperDiv = document.createElement('div');
  wrapperDiv.className = 'wrapper';
  containerDiv.appendChild(wrapperDiv);
  const loadingIndicator = createLoadingIndicator();
  wrapperDiv.appendChild(loadingIndicator);
  const documentId = containerDiv.id;

  const canvasContainer = document.createElement('div');
  canvasContainer.className = 'canvas-container';
  canvasContainer.style.setProperty('--dvts-page-width', defaultPageWidth);
  const controlsDiv = document.createElement('div');
  controlsDiv.className = 'viewer-controls';
  const fullPageNumberDiv = document.createElement('div');
  fullPageNumberDiv.className = 'page-number';
  const pageNumberInput = document.createElement('input');
  pageNumberInput.className = 'page-number-input';
  pageNumberInput.type = 'number';
  const pageDiv = document.createElement('div');
  pageDiv.className = 'page-label';
  const outOfDiv = document.createElement('div');
  const pageCountDiv = document.createElement('div');
  const nextButton = document.createElement('button');
  nextButton.className = 'next-button';
  const prevButton = document.createElement('button');
  prevButton.className = 'prev-button';
  const loadingTask = getDocument({
    url: documentUrl,
    wasmUrl: wasmUrlFor(GlobalWorkerOptions.workerSrc),
  });

  const zoomSelect = document.createElement('select');
  zoomSelect.className = 'zoom-select';
  zoomValues.forEach((v) => {
    const zoomOption = document.createElement('option');
    zoomOption.value = `${v}`;
    zoomOption.textContent = `${v}%`;
    zoomSelect.appendChild(zoomOption);
  });
  zoomSelect.value = `${defaultWidth}`;

  const canvas = document.createElement('canvas');
  const textLayerDiv = document.createElement('div');
  const pageContainer = document.createElement('div');
  pageContainer.className = 'page-container';
  pageContainer.style.width = `${defaultWidth}%`;
  pageContainer.style.setProperty('--dvts-page-aspect', defaultAspect);

  const currentZoom = () => parseInt(zoomSelect.value);

  // The page box is laid out by CSS alone, from the container's width, the zoom
  // and the page's aspect ratio, so measuring it never depends on a paint. A
  // box with no area, in either dimension, is a hidden viewer: this is the one
  // place that says so.
  const measure = (): Measure => {
    const width = pageContainer.offsetWidth;
    const height = pageContainer.offsetHeight;
    return width === 0 || height === 0 ? { tag: 'hidden' } : { tag: 'laidOut', box: { width, height, dpr: window.devicePixelRatio } };
  };

  const controller = new AbortController();
  const { signal } = controller;
  // JavaScript has no cancellable await, so resumption has to be made
  // conditional by hand. Awaiting through this rather than bare keeps the
  // guarded form the shorter one to write and the funnel the only exit.
  const upTo = <A>(p: Promise<A>): Promise<A> => p.then((a) => { signal.throwIfAborted(); return a; });
  // pdf.js rejects in-flight work with a plain Error when the loading task is
  // destroyed, so a cancelled render is not identifiable from the error alone.
  const ignorable = (err: unknown): boolean => signal.aborted || isCancelled(err);

  const state: ViewerState = {
    requested: (options.page === undefined ? undefined : integerPage(options.page)) ?? 1,
    shown: null,
    flight: null,
    reported: null,
    hidden: false,
  };
  let phase: Phase = { tag: 'loading' };
  // Every page object a flight fetched and nothing has released yet.
  const held = new Set<PDFPageProxy>();
  // pdf.js tracks live render tasks per canvas and throws if a second render
  // claims a canvas the first still holds, so a flight waits for this before
  // painting.
  let canvasFree: Promise<void> = Promise.resolve();

  // pdf.js caches every page it hands out; without this a long official
  // statement retains the operator list and decoded images of every page the
  // reader visited.
  const sweep = () => {
    held.forEach((pdfPage) => {
      const inUse = state.shown?.pdfPage === pdfPage ||
        (state.flight !== null && stagePage(state.flight.stage) === pdfPage);
      if (inUse) return;
      held.delete(pdfPage);
      pdfPage.cleanup();
    });
  };

  const blank = () => {
    canvas.width = 0;
    canvas.height = 0;
    textLayerDiv.replaceChildren();
  };

  // A cancelled render may still draw until it settles, so the pixels it
  // leaves are cleared once the canvas is free, unless a later render has
  // claimed it by then.
  const blankWhenFree = () => {
    const settled = canvasFree;
    void settled.then(() => { if (canvasFree === settled) blank(); });
  };

  const cancelFlight = () => {
    const flight = state.flight;
    state.flight = null;
    if (flight?.stage.tag === 'painting') {
      flight.stage.task.cancel();
      blankWhenFree();
    }
    sweep();
  };

  const report = (page: number) => {
    if (state.reported === page) return;
    state.reported = page;
    options.onPageChange?.(page);
  };

  const show = (flight: Flight, shown: Shown) => {
    if (signal.aborted || state.flight !== flight) return;
    state.shown = shown;
    state.flight = null;
    sweep();
    report(shown.key.page);
  };

  const adopt = (flight: Flight, pdfPage: PDFPageProxy) => {
    held.add(pdfPage);
    if (state.flight === flight) flight.stage = { tag: 'fetched', pdfPage };
    sweep();
  };

  // The page's own shape sizes the box: the aspect ratio gives it a height
  // from the width the container and zoom give it, and the natural width is
  // what a content-sized wrapper asks for. Both live on elements the viewer
  // owns, so nothing the consumer sets on or above its container can reach them.
  const shapeBox = (natural: PageViewport) => {
    pageContainer.style.setProperty('--dvts-page-aspect', `${natural.width} / ${natural.height}`);
    canvasContainer.style.setProperty('--dvts-page-width', `${natural.width * pdfToCssPixels}px`);
  };

  // Everything that leaves the screen showing the old page and starts a render
  // happens in one synchronous step, so the box is measured after it has been
  // reshaped and before anything awaits.
  const paint = (flight: Flight, pdfPage: PDFPageProxy, natural: PageViewport): RenderTask => {
    state.shown = null;
    textLayerDiv.replaceChildren();
    sweep();
    shapeBox(natural);
    const measured = measure();
    if (measured.tag === 'hidden') throw new Hidden();
    const box = measured.box;
    flight.key = { ...flight.key, ...box };
    const bitmap = fittedBitmap(box);
    const viewport = pdfPage.getViewport({ scale: box.width / natural.width });
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const task = pdfPage.render({
      canvas,
      viewport,
      transform: [bitmap.width / viewport.width, 0, 0, bitmap.height / viewport.height, 0, 0],
    });
    flight.stage = { tag: 'painting', pdfPage, task };
    canvasFree = task.promise.then(noop, noop);
    return task;
  };

  const run = async (pdfDocument: PDFDocumentProxy, flight: Flight): Promise<void> => {
    const isCurrent = () => !signal.aborted && state.flight === flight;
    // Every await in a flight resumes through here, so the flight is checked
    // for currency and layout in the same synchronous step that continues it:
    // a check made in a separate microtask leaves room for a navigation to
    // cancel the flight and the stale one still to start pdf work. A flight
    // that is superseded or hidden throws into the funnel below.
    const resume = <A>(p: Promise<A>, next: (a: A) => Promise<void> | undefined): Promise<void> =>
      p.then((a) => {
        if (!isCurrent()) throw new Superseded();
        if (measure().tag === 'hidden') throw new Hidden();
        return next(a);
      });
    let failed = false;
    try {
      await resume(
        pdfDocument.getPage(flight.key.page).then((pdfPage) => {
          adopt(flight, pdfPage);
          return pdfPage;
        }),
        (pdfPage) => resume(canvasFree, () => {
          const natural = pdfPage.getViewport({ scale: 1 });
          return resume(paint(flight, pdfPage, natural).promise, () =>
            resume(pdfPage.getTextContent(), (textContent) => {
              const scale = flight.key.width / natural.width;
              (containerDiv as HTMLElement).style.setProperty('--scale-factor', `${scale}`);
              return resume(scaleTextLayer(textContent, pdfPage, scale), (textLayer) => {
                textLayerDiv.replaceChildren(textLayer);
                show(flight, { key: flight.key, pdfPage });
                return undefined;
              });
            }));
        }),
      );
    } catch (err) {
      if (!isCurrent()) return;
      if (err instanceof Hidden) {
        if (state.shown === null) blank();
        return;
      }
      if (isCancelled(err)) return;
      failed = true;
      handleError(containerDiv)(err);
    } finally {
      const current = state.flight === flight;
      if (current) state.flight = null;
      sweep();
      if (current && !failed) reconcile();
    }
  };

  // Runs after every event that can change what should be on screen and
  // compares the paint the current measurements ask for with the one on screen,
  // so it needs no memory of earlier attempts. A viewer that has just become
  // hidden re-arms the observer, whose next notification is then the first
  // non-zero measurement even if the box was hidden and revealed between two
  // frames.
  const reconcile = () => {
    if (signal.aborted || phase.tag === 'loading') return;
    if (state.flight !== null && state.flight.key.page !== state.requested) cancelFlight();
    const measured = measure();
    if (measured.tag === 'hidden') {
      if (!state.hidden && !delivering.now) rearm();
      state.hidden = true;
      return;
    }
    state.hidden = false;
    const box = measured.box;
    const want: RenderKey = { ...box, page: state.requested, zoom: currentZoom() };
    if (state.shown !== null && sameKey(state.shown.key, want)) return;
    if (state.flight !== null && sameKey(state.flight.key, want)) return;
    cancelFlight();
    const flight: Flight = { key: want, stage: { tag: 'loading' } };
    state.flight = flight;
    void run(phase.pdfDocument, flight);
  };

  const request = (page: number) => {
    if (signal.aborted) return;
    const whole = integerPage(page);
    if (whole === undefined) return;
    state.requested = phase.tag === 'ready' ? clampPage(phase.pdfDocument.numPages)(whole) : whole;
    pageNumberInput.value = `${state.requested}`;
    reconcile();
  };

  // The page box and the container are observed for the viewer's lifetime: a
  // window listener misses a tab, accordion or modal revealing the container.
  // A notification already reports the size the observer last saw, so a
  // zero measured while one is being delivered needs no re-arm, and observing
  // during delivery would only raise a ResizeObserver loop error.
  const delivering = { now: false };
  const observer = new ResizeObserver(() => {
    delivering.now = true;
    try {
      reconcile();
    } finally {
      delivering.now = false;
    }
  });
  const observe = () => {
    observer.observe(containerDiv);
    observer.observe(pageContainer);
  };
  // Observing a box delivers its current size, so re-observing turns "it is
  // visible now" into a notification instead of waiting for a change nothing
  // may report.
  const rearm = () => {
    observer.unobserve(pageContainer);
    observer.observe(pageContainer);
  };
  observe();

  const watchPixelRatio = () => {
    matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener('change', () => {
      reconcile();
      watchPixelRatio();
    }, { signal, once: true });
  };
  watchPixelRatio();

  signal.addEventListener('abort', () => {
    observer.disconnect();
    cancelFlight();
    state.shown = null;
    sweep();
    wrapperDiv.remove();
    containerDiv.classList.remove('document-viewer-ts');
    containerDiv.removeAttribute('tabIndex');
    (containerDiv as HTMLElement).style.removeProperty('--scale-factor');
    loadingTask.destroy().catch(noop);
  });

  pageJumps.set(containerDiv, request);
  signal.addEventListener('abort', () => {
    if (pageJumps.get(containerDiv) === request) pageJumps.delete(containerDiv);
  });

  const destroy = () => { controller.abort(); };

  void (async () => {
    try {
      const pdfDocument: PDFDocumentProxy = await upTo(loadingTask.promise);
      wrapperDiv.removeChild(loadingIndicator);

      const isValidPage = (page: number) => page <= pdfDocument.numPages && page > 0;

      // initial viewer setup
      pageDiv.textContent = 'Page ';
      outOfDiv.textContent = '/';
      pageCountDiv.textContent = `${pdfDocument.numPages}`;
      fullPageNumberDiv.appendChild(pageDiv);
      fullPageNumberDiv.appendChild(pageNumberInput);
      fullPageNumberDiv.appendChild(outOfDiv);
      fullPageNumberDiv.appendChild(pageCountDiv);

      // page container setup
      canvasContainer.style.alignItems = 'center';
      canvasContainer.appendChild(pageContainer);
      canvas.className = 'pdf-viewer-canvas';
      canvas.id = `${documentId}-canvas`;
      pageContainer.appendChild(canvas);

      // text layer setup
      textLayerDiv.className = 'text-layer';
      pageContainer.appendChild(textLayerDiv);

      nextButton.innerHTML = chevronRight;
      prevButton.innerHTML = chevronLeft;

      wrapperDiv.appendChild(controlsDiv);
      controlsDiv.appendChild(prevButton);
      controlsDiv.appendChild(fullPageNumberDiv);
      controlsDiv.appendChild(nextButton);
      controlsDiv.appendChild(zoomSelect);
      wrapperDiv.appendChild(canvasContainer);

      zoomSelect.onchange = () => {
        const zoomVal = parseInt(zoomSelect.value);
        pageContainer.style.width = `${zoomSelect.value}%`;
        if (zoomVal > 100) {
          canvasContainer.style.alignItems = 'flex-start';
        } else {
          canvasContainer.style.alignItems = 'center';
        }
        reconcile();
      };

      const skipPage = (direction: number) => () => {
        const nextPageNumber = state.requested + direction;
        if (isValidPage(nextPageNumber)) request(nextPageNumber);
      };
      nextButton.onclick = skipPage(1);
      prevButton.onclick = skipPage(-1);

      pageNumberInput.onchange = () => {
        const parsed = parseInt(pageNumberInput.value);
        request(Number.isNaN(parsed) ? state.requested : parsed);
      };

      pageNumberInput.addEventListener('click', (e) => { e.stopPropagation(); }, { signal });
      zoomSelect.addEventListener('click', (e) => { e.stopPropagation(); }, { signal });

      containerDiv.addEventListener('keydown', (e) => {
        e.stopPropagation();
        switch ((e as KeyboardEvent).key) {
          case ('ArrowLeft'):
            skipPage(-1)();
            return;
          case ('ArrowRight'):
            skipPage(1)();
            return;
          default:
            return;
        }
      }, { signal });

      containerDiv.addEventListener('click', () => {
        (containerDiv as HTMLDivElement).focus();
      }, { signal });

      containerDiv.setAttribute('tabIndex', '1');

      (containerDiv as HTMLDivElement).focus();

      phase = { tag: 'ready', pdfDocument };
      request(state.requested);
    } catch (err) {
      if (ignorable(err)) return;
      // Releases the worker and the observer too; the wrapper goes with it.
      controller.abort();
      handleError(containerDiv)(err);
    }
  })();

  return destroy;
};

const renderDocx = (containerDiv: Element, documentUrl: string) => {
  const microsoftViewer = document.createElement('iframe');
  microsoftViewer.width = '100%';
  microsoftViewer.height = '100%';
  microsoftViewer.setAttribute('frameborder', '0');
  const params = new URLSearchParams({ src: documentUrl });
  microsoftViewer.setAttribute('src', `https://view.officeapps.live.com/op/embed.aspx?${params.toString()}`);
  containerDiv.appendChild(microsoftViewer);
};

const renderTxt = (containerDiv: Element, documentUrl: string) => {
  const embed = document.createElement('embed');
  embed.className = 'txt-embed';
  embed.setAttribute('src', documentUrl);
  containerDiv.appendChild(embed);
};

const renderErrorMessage = (containerDiv: Element) => (errorMessage: string) => {
  const errorDiv = document.createElement('div');
  errorDiv.className = 'error-message';
  errorDiv.textContent = errorMessage;
  containerDiv.appendChild(errorDiv);
};

// `init` renders on call and again on window load, and React StrictMode mounts
// twice; without this the earlier render's worker and resize listener outlive
// the DOM they were built for.
const teardowns = new WeakMap<Element, () => void>();

const renderDocumentIn = (workerSrc: string, options: ViewerOptions) => (containerDiv: Element): (() => void) => {
  try {
    containerDiv.innerHTML = '';
    const documentUrl = containerDiv.getAttribute('data-document-url');
    containerDiv.classList.add('document-viewer-ts');
    if (!documentUrl) throw new Error('No document url specified');
    const splitOnPeriods = documentUrl.split('.');
    const extension = splitOnPeriods[(splitOnPeriods.length - 1)]?.split('?')[0]?.toLowerCase();
    switch (extension) {
      case 'pdf':
        try {
          (() => globalThis)();
          new File([], 'test.txt');
          GlobalWorkerOptions.workerSrc = workerSrc;
          return renderPDF(containerDiv, documentUrl, options);
        } catch {
          renderErrorMessage(containerDiv)('Your browser does not support showing PDF previews. Click the download button to view this document.');
          return noop;
        }
      case 'doc': case 'docx': case 'ppt': case 'pptx': case 'xls': case 'xlsx': case 'xlt': case 'xlsm': case 'xlw': case 'pps': case 'ppxs': case 'ppsm': case 'sldx': case 'sldm':
        renderDocx(containerDiv, documentUrl);
        return noop;
      case 'txt':
        renderTxt(containerDiv, documentUrl);
        return noop;
      default:
        throw new Error('This file type is not supported for viewing in a web browser. Please click the “Download” button to view this document.');
    }
  } catch (err) {
    handleError(containerDiv)(err);
    return noop;
  }
};

export const renderDocumentWith = (workerSrc: string, options: ViewerOptions) => (containerDiv: Element): (() => void) => {
  teardowns.get(containerDiv)?.();
  const destroy = renderDocumentIn(workerSrc, options)(containerDiv);
  const teardown = () => {
    // A superseded render was already torn down when its replacement claimed
    // the container; running this again would blank the live viewer.
    if (teardowns.get(containerDiv) !== teardown) return;
    teardowns.delete(containerDiv);
    destroy();
    // Only the pdf path owns a destroy; the iframe, embed and error renderers
    // append straight to the container and would otherwise outlive teardown.
    containerDiv.replaceChildren();
  };
  teardowns.set(containerDiv, teardown);
  return teardown;
};

export const renderDocument = (workerSrc: string) => renderDocumentWith(workerSrc, {});

const loadDocuments = (workerSrc: string) => () => {
  const containerDivs = document.getElementsByClassName('viewer-container');
  Array.from(containerDivs).forEach(renderDocument(workerSrc));
};

export const init = (workerSrc: string) => {
  loadDocuments(workerSrc)();
  window.addEventListener('load', loadDocuments(workerSrc));
};
