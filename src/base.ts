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
// either one the browser hands back a blank canvas with no error, so a zoom
// that would exceed them is rendered at the largest scale that fits.
const maxCanvasPixels = 2 ** 25;
const maxCanvasDim = 32767;

const fittedScale = (pdfPage: PDFPageProxy, scale: number): number => {
  const { width, height } = pdfPage.getViewport({ scale });
  const byArea = Math.sqrt(maxCanvasPixels / (width * height));
  const bySide = Math.min(maxCanvasDim / width, maxCanvasDim / height);
  return scale * Math.min(1, byArea, bySide);
};

const zoomValues = [50, 80, 100, 125, 150, 200, 300, 400];
const defaultWidth = 80;

const PDFtoCSSConvert = 96 / 72;
const defaultPageWidth = 700;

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

type RenderKey = {
  readonly page: number;
  readonly width: number;
  readonly zoom: number;
};

const sameKey = (a: RenderKey, b: RenderKey): boolean =>
  a.page === b.page && a.width === b.width && a.zoom === b.zoom;

type Stage =
  | { readonly tag: 'loading' }
  | { readonly tag: 'fetched'; readonly pdfPage: PDFPageProxy }
  | { readonly tag: 'painting'; readonly pdfPage: PDFPageProxy; readonly task: RenderTask };

type Flight = {
  readonly key: RenderKey;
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

type LayerSlot = { current: TextLayer | null };

const scaleTextLayer = async (
  textContent: TextContent,
  pdfPage: PDFPageProxy,
  canvas: HTMLCanvasElement,
  viewport: PageViewport,
  renderScale: number,
  slot: LayerSlot,
): Promise<HTMLDivElement> => {
  const textLayerFragment = document.createElement('div');
  textLayerFragment.className = 'textLayer';
  // renderScale is the scale the viewport was actually built at, so this
  // reduces to cssWidth / rawPageWidth even when fittedScale clamped it.
  const scale = renderScale * (canvas.offsetWidth / viewport.width);
  const vs = pdfPage.getViewport({ scale });
  const layer = new TextLayer({
    textContentSource: textContent,
    container: textLayerFragment,
    viewport: vs,
  });
  slot.current?.cancel();
  slot.current = layer;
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

  const getZoomVal = (originalPageWidth: number) => {
    const pageWidth = (containerDiv as HTMLElement).clientWidth * (parseInt(zoomSelect.value) / 100);
    const scaledBy = pageWidth / originalPageWidth;
    const scaleVal = scaledBy * 2.5 * PDFtoCSSConvert;
    return scaleVal;
  };

  const canvas = document.createElement('canvas');
  canvas.width = 0;
  canvas.height = 0;
  const textLayerDiv = document.createElement('div');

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
  };
  let phase: Phase = { tag: 'loading' };
  // Every page object a flight fetched and nothing has released yet.
  const held = new Set<PDFPageProxy>();
  const layerSlot: LayerSlot = { current: null };
  // pdf.js tracks live render tasks per canvas and throws if a second render
  // claims a canvas the first still holds, so a flight waits for this before
  // painting.
  let canvasFree: Promise<void> = Promise.resolve();
  let retried: RenderKey | null = null;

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
    layerSlot.current?.cancel();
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
    retried = null;
    sweep();
    report(shown.key.page);
  };

  const adopt = (flight: Flight, pdfPage: PDFPageProxy) => {
    held.add(pdfPage);
    if (state.flight === flight) flight.stage = { tag: 'fetched', pdfPage };
    sweep();
  };

  const paint = (flight: Flight, pdfPage: PDFPageProxy, viewport: PageViewport): RenderTask => {
    state.shown = null;
    textLayerDiv.replaceChildren();
    sweep();
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    canvas.style.width = '100%';
    const task = pdfPage.render({ canvas, viewport });
    flight.stage = { tag: 'painting', pdfPage, task };
    canvasFree = task.promise.then(noop, noop);
    return task;
  };

  const run = async (pdfDocument: PDFDocumentProxy, flight: Flight): Promise<void> => {
    const isCurrent = () => !signal.aborted && state.flight === flight;
    // Checked synchronously where an await resumes: a check made inside a
    // helper promise leaves microtasks between it and the resumption.
    const stillCurrent = () => {
      if (!isCurrent()) throw new Superseded();
    };
    let unlaid = false;
    try {
      const pdfPage = await pdfDocument.getPage(flight.key.page);
      adopt(flight, pdfPage);
      await canvasFree;
      stillCurrent();
      // A viewer hidden since the request has no width to render at; it
      // renders when it is revealed.
      const width = (containerDiv as HTMLElement).clientWidth;
      if (width === 0) {
        unlaid = true;
        return;
      }
      const zoom = parseInt(zoomSelect.value);
      const originalPageWidth = Number(pdfPage.view[2]) - Number(pdfPage.view[0]) || defaultPageWidth;
      const renderScale = fittedScale(pdfPage, getZoomVal(originalPageWidth));
      const viewport = pdfPage.getViewport({ scale: renderScale });
      await paint(flight, pdfPage, viewport).promise;
      stillCurrent();
      const textContent = await pdfPage.getTextContent();
      stillCurrent();
      // pdf.js sizes the layer as --total-scale-factor * the raw page width, so
      // this must come from the laid-out canvas: deriving it from the container
      // overshoots wherever .wrapper reserves a classic scrollbar. A canvas
      // that is not laid out cannot carry a text layer.
      if (canvas.offsetWidth === 0 || viewport.width === 0) {
        blank();
        unlaid = true;
        return;
      }
      (containerDiv as HTMLElement).style
        .setProperty('--scale-factor', `${canvas.offsetWidth / originalPageWidth}`);
      const textLayer = await scaleTextLayer(textContent, pdfPage, canvas, viewport, renderScale, layerSlot);
      stillCurrent();
      textLayerDiv.replaceChildren(textLayer);
      show(flight, { key: { page: flight.key.page, width, zoom }, pdfPage });
    } catch (err) {
      if (!isCurrent() || isCancelled(err)) return;
      handleError(containerDiv)(err);
    } finally {
      const current = state.flight === flight;
      if (current) state.flight = null;
      sweep();
      if (current && unlaid) retry(flight.key);
    }
  };

  // Runs after every event that can change what should be on screen: a page
  // request, a zoom change, a resize or reveal, and the document loading.
  const reconcile = () => {
    if (signal.aborted || phase.tag === 'loading') return;
    if (state.flight !== null && state.flight.key.page !== state.requested) cancelFlight();
    const want: RenderKey = {
      page: state.requested,
      width: (containerDiv as HTMLElement).clientWidth,
      zoom: parseInt(zoomSelect.value),
    };
    if (want.width === 0) return;
    if (state.shown !== null && sameKey(state.shown.key, want)) return;
    if (state.flight !== null && sameKey(state.flight.key, want)) return;
    cancelFlight();
    const flight: Flight = { key: want, stage: { tag: 'loading' } };
    state.flight = flight;
    void run(phase.pdfDocument, flight);
  };

  // An animated reveal or a dragged split pane changes width every frame, so
  // reconciling is debounced to the frame. A page requested while hidden also
  // reconciles on the next frame, because a viewer hidden and revealed within
  // one frame produces no resize notification.
  let resizeFrame = 0;
  const scheduleReconcile = () => {
    if (resizeFrame !== 0) cancelAnimationFrame(resizeFrame);
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = 0;
      reconcile();
    });
  };

  // A flight that ended because the viewer had no layout leaves its page
  // unshown, and a viewer hidden and revealed within one frame produces no
  // resize notification, so the next frame reconciles. The same key is retried
  // once, which keeps a viewer that never lays out from rendering every frame.
  const retry = (key: RenderKey) => {
    if (retried !== null && sameKey(retried, key)) return;
    retried = key;
    scheduleReconcile();
  };

  const request = (page: number) => {
    if (signal.aborted) return;
    const whole = integerPage(page);
    if (whole === undefined) return;
    state.requested = phase.tag === 'ready' ? clampPage(phase.pdfDocument.numPages)(whole) : whole;
    pageNumberInput.value = `${state.requested}`;
    reconcile();
    scheduleReconcile();
  };

  // One observer for the container's lifetime: a window listener misses the
  // container being resized by anything other than the viewport — a tab,
  // accordion or modal revealing it, most importantly.
  const observer = new ResizeObserver(scheduleReconcile);
  observer.observe(containerDiv);

  signal.addEventListener('abort', () => {
    observer.disconnect();
    if (resizeFrame !== 0) cancelAnimationFrame(resizeFrame);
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
      const pageContainer = document.createElement('div');
      pageContainer.className = 'page-container';
      pageContainer.style.width = `${defaultWidth}%`;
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
