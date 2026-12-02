import type {} from '../example/example.js';
import { Page, expect, test } from '@playwright/test';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

type Probe = { reported: number[]; snapshots: string[]; layers: string[]; goTo: (page: number) => void; teardown: () => void };
type EventKind = 'getPage' | 'gotPage' | 'textReady' | 'gotText' | 'render' | 'cancel' | 'painted' | 'cleanup';
type HoldPoint = 'getPage' | 'getTextContent' | 'render';
type Mount = {
  update: (props: { page?: number; log: string }) => void;
  updateInTransition: (props: { page?: number; log: string }, release: string) => void;
  unmount: () => void;
};

declare global {
  interface Window {
    wait: (ms: number) => Promise<void>;
    probes: Record<string, Probe>;
    mounts: Record<string, Mount>;
    logs: Record<string, number[]>;
    snaps: Record<string, string[]>;
    mappedTeardowns: Array<() => void>;
    releases: Record<string, () => void>;
  }
}

// The fault this guards against surfaced as an unhandled rejection out of
// pdf.js when a second render claimed a canvas the first still held.
// Pinned to the same ref as example/viewer.html.
const fixture = 'https://raw.githubusercontent.com/mozilla/pdf.js/ba2edeae/web/compressed.tracemonkey-pldi-09.pdf';

const sameCanvasError = /Cannot use the same canvas during multiple render/i;

// Superseded renders reject asynchronously; a negative assertion has to wait
// for them rather than read an empty array before they arrive.
const settle = (page: Page) => page.waitForTimeout(2000);

const collectErrors = (page: Page): string[] => {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  return errors;
};

test.describe('pdf viewer', () => {
  test.beforeEach(async ({ page }) => {
    // These specs wait on renders that report completion only as DOM changes,
    // so the wait belongs in the page rather than inline at seven call sites.
    await page.addInitScript(() => {
      window.wait = (ms) => new Promise((r) => { setTimeout(r, ms); });
      window.probes = {};
      window.mounts = {};
      window.logs = {};
      window.snaps = {};
      window.releases = {};
    });
    // Go to the starting url before each test.
    await page.goto('./viewer.html');
  });

  test('viewer loads', async ({ page }) => {
    const doc1 = page.locator('#doc-1');
    await expect(doc1).toBeAttached();
  });

  test('loads canvas', async ({ page }) => {
    const canvasElement = page.locator('#doc-1-canvas');
    await expect(canvasElement).toBeAttached();
  });

  test('loads textLayer', async ({ page }) => {
    const doc1 = page.locator('#doc-1');
    const textLayer = doc1.locator('.textLayer');
    await expect(textLayer).toBeAttached();
  });

  test('controls work', async ({ page }) => {
    const doc1 = page.locator('#doc-1');
    const pageNumber = doc1.locator('input.page-number-input');
    await expect(pageNumber).toHaveValue('1');
    await pageNumber.fill('3');
    await pageNumber.blur();
    await expect(pageNumber).toHaveValue('3');

    const pageBack = doc1.locator('.prev-button');
    const pageForward = doc1.locator('.next-button');
    await pageBack.click();
    await expect(pageNumber).toHaveValue('2');
    await pageForward.click();
    await pageForward.click();
    await expect(pageNumber).toHaveValue('4');

    const pageContainer = doc1.locator('.page-container');
    await expect.poll(() => pageContainer.evaluate((e) => e instanceof HTMLElement ? e.style.width : '')).toBe('80%');
    const zoomSelect = doc1.locator('.zoom-select');
    await expect(zoomSelect).toHaveValue('80');
    await zoomSelect.selectOption('100');
    await expect(zoomSelect).toHaveValue('100');
    await expect.poll(() => pageContainer.evaluate((e) => e instanceof HTMLElement ? e.style.width : '')).toBe('100%');
  });

  test('rapid page navigation does not race the canvas', async ({ page }) => {
    const errors = collectErrors(page);
    const doc1 = page.locator('#doc-1');
    await expect(doc1.locator('.textLayer')).toBeAttached();

    const pageForward = doc1.locator('.next-button');
    // Faster than a render can finish, which is what claimed the canvas twice.
    for (let i = 0; i < 10; i++) {
      await pageForward.click({ noWaitAfter: true });
    }

    const pageNumber = doc1.locator('input.page-number-input');
    await expect(pageNumber).toHaveValue('11');
    await expect(doc1.locator('.textLayer')).toBeAttached();
    // The failure arrives as an async rejection, so let superseded renders settle.
    await settle(page);
    expect(errors.filter((e) => sameCanvasError.test(e))).toEqual([]);
  });

  test('holding a key to skip pages settles on the landed page', async ({ page }) => {
    const errors = collectErrors(page);
    const doc1 = page.locator('#doc-1');
    await expect(doc1.locator('.textLayer')).toBeAttached();
    await doc1.click({ position: { x: 5, y: 5 } });

    // Dispatched in one synchronous burst: this is what auto-repeat does while
    // a key is held, and awaiting each press instead would hide the overlap.
    await doc1.evaluate((el, n) => {
      for (let i = 0; i < n; i++) {
        el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      }
    }, 8);

    const pageNumber = doc1.locator('input.page-number-input');
    await expect(pageNumber).toHaveValue('9');
    await settle(page);
    // scaleTextLayer replaces rather than appends, so a count can never catch a
    // superseded run winning; compare the text itself against the same page
    // reached without a burst.
    const burstText = await doc1.locator('.text-layer > .textLayer').innerText();

    await page.goto('./viewer.html');
    await expect(doc1.locator('.textLayer span').first()).toBeAttached();
    await doc1.locator('input.page-number-input').fill('9');
    await doc1.locator('input.page-number-input').blur();
    await settle(page);
    const directText = await doc1.locator('.text-layer > .textLayer').innerText();

    expect(burstText.length).toBeGreaterThan(0);
    expect(burstText).toBe(directText);
    expect(errors.filter((e) => sameCanvasError.test(e))).toEqual([]);
  });

  test('resizing leaves exactly one text layer', async ({ page }) => {
    const doc1 = page.locator('#doc-1');
    await expect(doc1.locator('.textLayer')).toBeAttached();

    const pageForward = doc1.locator('.next-button');
    // Each page view used to add its own resize listener, so N pages meant N
    // concurrent handlers all rewriting the layer on a single resize.
    for (let i = 0; i < 4; i++) {
      await pageForward.click();
    }

    // Resizes fire outside the render chain, so several scaleTextLayer runs are
    // in flight at once and the newest must be the one that lands.
    await page.setViewportSize({ width: 900, height: 700 });
    await page.setViewportSize({ width: 1100, height: 700 });
    await page.setViewportSize({ width: 1280, height: 720 });
    await settle(page);

    await expect(doc1.locator('.text-layer > .textLayer')).toHaveCount(1);
    await expect(doc1.locator('.textLayer span').first()).toBeAttached();

    // A stale run landing last leaves the layer sized for the width it was
    // built at, which a count assertion cannot see.
    const box = await page.evaluate(() => {
      const canvas = document.querySelector('#doc-1-canvas');
      const layer = document.querySelector('#doc-1 .text-layer > .textLayer');
      if (canvas === null || layer === null) return null;
      return {
        canvas: Math.round(canvas.getBoundingClientRect().width),
        layer: Math.round(layer.getBoundingClientRect().width),
      };
    });
    expect(box).not.toBeNull();
    expect(Math.abs(box!.layer - box!.canvas)).toBeLessThanOrEqual(2);
  });

  test('teardown releases the viewer and its listeners', async ({ page }) => {
    const errors = collectErrors(page);
    const result = await page.evaluate(async (fixtureUrl) => {
      const { renderDocument, workerSrc } = window.documentViewerHarness;
      const div = document.createElement('div');
      div.className = 'viewer-container';
      div.id = 'probe';
      div.setAttribute('data-document-url', fixtureUrl);
      document.body.appendChild(div);

      const teardown = renderDocument(workerSrc)(div);
      await window.wait(2500);
      const rendered = div.querySelectorAll('canvas').length;

      teardown();
      await window.wait(2500);
      const afterTeardown = div.children.length;

      // A leaked keydown listener would still drive the torn-down closure.
      div.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
      await window.wait(2500);
      const afterKey = div.children.length;

      return { rendered, afterTeardown, afterKey };
    }, fixture);

    expect(result.rendered).toBe(1);
    // destroy() must remove the viewer it built, not just stop rendering into it.
    expect(result.afterTeardown).toBe(0);
    expect(result.afterKey).toBe(0);
    await settle(page);
    expect(errors.filter((e) => sameCanvasError.test(e))).toEqual([]);
  });

  test('tearing down mid-load does not surface an error to the user', async ({ page }) => {
    const errors = collectErrors(page);
    const result = await page.evaluate(async (fixtureUrl) => {
      const { renderDocument, workerSrc } = window.documentViewerHarness;
      const div = document.createElement('div');
      div.className = 'viewer-container';
      div.id = 'probe-3';
      div.setAttribute('data-document-url', fixtureUrl);
      document.body.appendChild(div);

      // Destroyed while the document is still loading: pdf.js rejects the
      // loading promise with a plain Error, which must not reach handleError.
      const teardown = renderDocument(workerSrc)(div);
      teardown();
      await window.wait(3000);

      return {
        errorMessages: div.querySelectorAll('.error-message').length,
        children: div.children.length,
      };
    }, fixture);

    expect(result.errorMessages).toBe(0);
    expect(result.children).toBe(0);
    await settle(page);
    expect(errors.filter((e) => sameCanvasError.test(e))).toEqual([]);
  });

  test('re-rendering a container leaves exactly one viewer', async ({ page }) => {
    const errors = collectErrors(page);
    const counts = await page.evaluate(async (fixtureUrl) => {
      const { renderDocument, workerSrc } = window.documentViewerHarness;
      const div = document.createElement('div');
      div.className = 'viewer-container';
      div.id = 'probe-2';
      div.setAttribute('data-document-url', fixtureUrl);
      document.body.appendChild(div);

      // What init() does on call and on load, and what StrictMode does on mount.
      renderDocument(workerSrc)(div);
      renderDocument(workerSrc)(div);
      await window.wait(3000);
      return {
        wrappers: div.querySelectorAll('.wrapper').length,
        canvases: div.querySelectorAll('canvas').length,
      };
    }, fixture);

    expect(counts.wrappers).toBe(1);
    expect(counts.canvases).toBe(1);
    await settle(page);
    expect(errors.filter((e) => sameCanvasError.test(e))).toEqual([]);
  });

  test('a superseded teardown leaves the live render alone', async ({ page }) => {
    const result = await page.evaluate(async (fixtureUrl) => {
      const { renderDocument, workerSrc } = window.documentViewerHarness;
      const div = document.createElement('div');
      div.className = 'viewer-container';
      div.id = 'probe-4';
      div.setAttribute('data-document-url', fixtureUrl);
      document.body.appendChild(div);

      const teardownA = renderDocument(workerSrc)(div);
      await window.wait(2500);
      renderDocument(workerSrc)(div);
      await window.wait(2500);
      const live = div.querySelectorAll('canvas').length;

      // A holds a teardown for a render that no longer owns the container.
      teardownA();
      await window.wait(2500);
      return { live, afterStale: div.querySelectorAll('canvas').length };
    }, fixture);

    expect(result.live).toBe(1);
    expect(result.afterStale).toBe(1);
  });

  test('a document that fails to load leaves no spinner behind', async ({ page }) => {
    const result = await page.evaluate(async () => {
      const { renderDocument, workerSrc } = window.documentViewerHarness;
      const div = document.createElement('div');
      div.className = 'viewer-container';
      div.id = 'probe-5';
      div.setAttribute('data-document-url', '/definitely-not-a-real-document.pdf');
      document.body.appendChild(div);
      renderDocument(workerSrc)(div);
      await window.wait(6000);
      return {
        spinners: div.querySelectorAll('.lds-ring').length,
        errors: div.querySelectorAll('.error-message').length,
        // A failed load must release the worker, not only the DOM. The class is
        // removed by the abort handler, so its absence is the observable proof
        // that teardown ran rather than just the wrapper being detached.
        released: !div.classList.contains('document-viewer-ts'),
      };
    });

    expect(result.errors).toBe(1);
    expect(result.spinners).toBe(0);
    expect(result.released).toBe(true);
  });

  test('the highest zoom still renders pixels', async ({ page }) => {
    const doc1 = page.locator('#doc-1');
    await expect(doc1.locator('.textLayer span').first()).toBeAttached();
    await doc1.locator('.zoom-select').selectOption('400');
    await page.waitForTimeout(4000);

    const canvas = await page.evaluate(() => {
      const el = document.querySelector('#doc-1-canvas');
      if (!(el instanceof HTMLCanvasElement)) return null;
      const ctx = el.getContext('2d');
      const sample = ctx === null ? null : ctx.getImageData(0, 0, 400, 400).data;
      let opaque = 0;
      if (sample !== null) for (let i = 3; i < sample.length; i += 4) if (sample[i] !== 0) opaque++;
      return { width: el.width, height: el.height, pixels: el.width * el.height, opaque };
    });

    // Past the browser's cap the canvas comes back blank with no error raised.
    expect(canvas).not.toBeNull();
    expect(canvas!.width).toBeLessThanOrEqual(32767);
    expect(canvas!.height).toBeLessThanOrEqual(32767);
    expect(canvas!.pixels).toBeLessThanOrEqual(2 ** 25);

    // The clamp shrinks the backing store but must not desynchronise the text
    // layer from the canvas it annotates.
    const box = await page.evaluate(() => {
      const c = document.querySelector('#doc-1-canvas');
      const l = document.querySelector('#doc-1 .text-layer > .textLayer');
      if (c === null || l === null) return null;
      return { canvas: c.getBoundingClientRect().width, layer: l.getBoundingClientRect().width };
    });
    expect(box).not.toBeNull();
    expect(Math.abs(box!.layer - box!.canvas)).toBeLessThanOrEqual(2);
  });

  test('a container revealed after render still paints', async ({ page }) => {
    // The harness page renders no viewer of its own, so every pdf event after
    // this point belongs to the probe.
    await page.goto('./harness.html');
    await page.evaluate(() => window.documentViewerHarness.hooksReady);
    const result = await page.evaluate(async (fixtureUrl) => {
      const { renderDocument, workerSrc } = window.documentViewerHarness;
      const host = document.createElement('div');
      host.style.display = 'none';
      const div = document.createElement('div');
      div.className = 'viewer-container';
      div.id = 'probe-6';
      div.setAttribute('data-document-url', fixtureUrl);
      host.appendChild(div);
      document.body.appendChild(host);

      const start = window.documentViewerHarness.pdfEvents().length;
      renderDocument(workerSrc)(div);

      // The viewer marks the container focusable only once the document has
      // loaded and its controls are built, so hiding is tested against a
      // viewer that is ready, not one still fetching.
      const until = async (done: () => boolean, ms: number): Promise<boolean> => {
        const deadline = Date.now() + ms;
        while (!done() && Date.now() < deadline) await window.wait(25);
        return done();
      };
      const loadedWhileHidden = await until(() => div.hasAttribute('tabindex'), 15000);
      await window.wait(500);
      const whileHidden = div.querySelectorAll('.textLayer span').length;
      const beforeReveal = window.documentViewerHarness.pdfEvents().slice(start);

      // A tab, accordion or modal opening fires no window resize event.
      const revealedAt = window.documentViewerHarness.pdfEvents().length;
      host.style.display = 'block';
      const paintedAfterReveal = await until(
        () => window.documentViewerHarness.pdfEvents().slice(revealedAt).some((e) => e.kind === 'painted' && !e.hidden)
          && div.querySelectorAll('.textLayer span').length > 0,
        10000,
      );
      await window.wait(100);
      const shown = div.querySelector('canvas');
      const layer = div.querySelector('.text-layer > .textLayer');
      return {
        loadedWhileHidden,
        whileHidden,
        workWhileHidden: beforeReveal.filter((e) => e.kind === 'getPage' || e.kind === 'render' || e.kind === 'getText').length,
        paintedAfterReveal,
        width: shown instanceof HTMLCanvasElement ? shown.width : -1,
        layerWidth: layer === null ? -1 : Math.round(layer.getBoundingClientRect().width),
        canvasCss: shown === null ? -1 : Math.round(shown.getBoundingClientRect().width),
      };
    }, fixture);

    expect(result.loadedWhileHidden).toBe(true);
    expect(result.whileHidden).toBe(0);
    expect(result.workWhileHidden).toBe(0);
    expect(result.paintedAfterReveal).toBe(true);
    expect(result.width).toBeGreaterThan(0);
    expect(Math.abs(result.layerWidth - result.canvasCss)).toBeLessThanOrEqual(2);
  });

  test('the text layer tracks the canvas when a scrollbar takes width', async ({ page }) => {
    const doc1 = page.locator('#doc-1');
    await expect(doc1.locator('.textLayer span').first()).toBeAttached();

    // What a classic, non-overlay scrollbar does on Windows and Linux: the
    // canvas lays out inside .wrapper, so it is narrower than the container
    // that --scale-factor would otherwise be derived from.
    await page.addStyleTag({ content: '.document-viewer-ts .wrapper { border-right: 15px solid transparent; }' });
    await page.setViewportSize({ width: 1100, height: 800 });
    await settle(page);

    const box = await page.evaluate(() => {
      const c = document.querySelector('#doc-1-canvas');
      const l = document.querySelector('#doc-1 .text-layer > .textLayer');
      if (c === null || l === null) return null;
      return { canvas: c.getBoundingClientRect().width, layer: l.getBoundingClientRect().width };
    });

    expect(box).not.toBeNull();
    expect(Math.abs(box!.layer - box!.canvas)).toBeLessThanOrEqual(2);
  });

  test('a consumer width on the wrapper sets the page width and scroll range at 50% and 400% zoom', async ({ page }) => {
    const doc1 = page.locator('#doc-1');
    await expect(doc1.locator('.textLayer span').first()).toBeAttached();
    await page.addStyleTag({ content: '.document-viewer-ts .wrapper { width: 60%; }' });

    const measure = () => page.evaluate(() => {
      const w = document.querySelector('#doc-1 .wrapper');
      const c = document.querySelector('#doc-1 .page-container');
      const host = document.querySelector('#doc-1');
      if (w === null || c === null || host === null) return null;
      return {
        host: host.clientWidth,
        wrapper: w.getBoundingClientRect().width,
        wrapperClient: w.clientWidth,
        page: c.getBoundingClientRect().width,
        range: w.scrollWidth - w.clientWidth,
      };
    });

    for (const zoom of [50, 400]) {
      await doc1.locator('.zoom-select').selectOption(`${zoom}`);
      await settle(page);
      const m = await measure();
      expect(m).not.toBeNull();
      expect(Math.abs(m!.wrapper - m!.host * 0.6)).toBeLessThanOrEqual(2);
      expect(Math.abs(m!.page - m!.wrapperClient * (zoom / 100))).toBeLessThanOrEqual(2);
      expect(Math.abs(m!.range - Math.max(0, m!.page - m!.wrapperClient))).toBeLessThanOrEqual(2);
    }
  });

  const consumerStyle = (css: string) => `
    const s = document.createElement('style');
    s.id = 'consumer-style';
    s.textContent = ${JSON.stringify(css)};
    new MutationObserver((_, o) => {
      if (document.head === null) return;
      document.head.append(s);
      o.disconnect();
    }).observe(document, { childList: true, subtree: true });
  `;

  test('a content-sized consumer wrapper renders at its max-width', async ({ page }) => {
    await page.addInitScript(consumerStyle('.document-viewer-ts .wrapper { width: auto; max-width: 420px; margin-inline: auto; }'));
    await page.goto('./viewer.html');
    const doc1 = page.locator('#doc-1');
    await expect(doc1.locator('.textLayer span').first()).toBeAttached({ timeout: 20000 });

    const m = await page.evaluate(() => {
      const w = document.querySelector('#doc-1 .wrapper');
      const c = document.querySelector('#doc-1-canvas');
      if (w === null || c === null) return null;
      return { wrapper: w.getBoundingClientRect().width, canvas: c.getBoundingClientRect().width };
    });
    expect(m).not.toBeNull();
    expect(Math.abs(m!.wrapper - 420)).toBeLessThanOrEqual(2);
    expect(m!.canvas).toBeGreaterThan(300);
    expect(m!.canvas).toBeLessThanOrEqual(420);
  });

  test('a viewer whose wrapper starts display:none renders once the consumer reveals it', async ({ page }) => {
    await page.addInitScript(consumerStyle('.document-viewer-ts .wrapper { display: none; }'));
    await page.goto('./viewer.html');
    const doc1 = page.locator('#doc-1');
    await expect(doc1.locator('input.page-number-input')).toBeAttached({ timeout: 20000 });
    await settle(page);
    await expect(doc1.locator('.textLayer span')).toHaveCount(0);

    await page.evaluate(() => document.querySelector('#consumer-style')?.remove());
    await expect(doc1.locator('.textLayer span').first()).toBeAttached({ timeout: 20000 });
    const width = await page.evaluate(() => document.querySelector('#doc-1-canvas')?.getBoundingClientRect().width ?? 0);
    expect(width).toBeGreaterThan(0);
  });

  test('serves the pdfjs wasm decoders beside the worker', async ({ page }) => {
    const notFound: string[] = [];
    page.on('response', (r) => {
      if (r.status() === 404 && /wasm/i.test(r.url())) notFound.push(r.url());
    });

    await page.goto('./viewer.html');
    await expect(page.locator('#doc-1').locator('.textLayer')).toBeAttached();

    // pdf.js 6 resolves its JBIG2/OpenJPEG/QCMS decoders against `wasmUrl`,
    // which defaults to a page-relative "wasm" and 404s on nested routes.
    const probe = await page.request.get('/wasm/openjpeg_nowasm_fallback.js');
    expect(probe.status()).toBe(200);
    expect(notFound).toEqual([]);
  });

  test.describe('page api', () => {
    const within = { timeout: 20000 };
    const squash = (text: string) => text.replace(/\s+/g, '');

    // Text of every page, read by pdf.js directly from the fixture rather than
    // through the viewer under test.
    const loadPageTexts = async (): Promise<string[]> => {
      const data = new Uint8Array(await (await fetch(fixture)).arrayBuffer());
      const doc = await getDocument({ data }).promise;
      return await Promise.all(Array.from({ length: doc.numPages }, async (_, i) => {
        const content = await (await doc.getPage(i + 1)).getTextContent();
        return squash(content.items.map((item) => ('str' in item ? item.str : '')).join(''));
      }));
    };
    let pageTexts: Promise<string[]> | undefined;
    const expectedText = async (n: number): Promise<string> => (await (pageTexts ??= loadPageTexts()))[n - 1] ?? '';

    const openVanilla = (page: Page, id: string, opts: { initial?: number; jumps?: number[]; hidden?: boolean } = {}) =>
      page.evaluate(({ fixtureUrl, id: probeId, opts: o }) => {
        const { goToPage, renderDocumentWith, workerSrc } = window.documentViewerHarness;
        const div = document.createElement('div');
        div.className = 'viewer-container';
        div.id = probeId;
        div.setAttribute('data-document-url', fixtureUrl);
        const host = document.createElement('div');
        host.style.display = o.hidden === true ? 'none' : 'block';
        host.appendChild(div);
        document.body.appendChild(host);
        const reported: number[] = [];
        const snapshots: string[] = [];
        const layers: string[] = [];
        new MutationObserver((records) => {
          records.forEach((r) => {
            r.addedNodes.forEach((n) => {
              if (n instanceof Element && n.classList.contains('textLayer')) layers.push(n.textContent);
            });
          });
        }).observe(div, { childList: true, subtree: true });
        const teardown = renderDocumentWith(workerSrc, {
          page: o.initial,
          onPageChange: (p) => {
            reported.push(p);
            snapshots.push(div.querySelector('.text-layer')?.textContent ?? '');
          },
        })(div);
        const goTo = goToPage(div);
        window.probes[probeId] = { reported, snapshots, layers, goTo, teardown };
        const loading = div.querySelector('input.page-number-input') === null;
        (o.jumps ?? []).forEach(goTo);
        return loading;
      }, { fixtureUrl: fixture, id, opts });

    const jump = (page: Page, id: string, target: number) =>
      page.evaluate(({ id: probeId, target: n }) => { window.probes[probeId]?.goTo(n); }, { id, target });

    const reportedOf = (page: Page, id: string) =>
      page.evaluate((probeId) => window.probes[probeId]?.reported.slice() ?? [], id);

    const expectReported = (page: Page, id: string, pages: number[]) =>
      expect.poll(() => reportedOf(page, id), within).toEqual(pages);

    const expectText = async (page: Page, id: string, n: number) => {
      const expected = await expectedText(n);
      expect(expected.length).toBeGreaterThan(0);
      await expect.poll(async () => squash((await page.locator(`#${id} .text-layer`).textContent()) ?? ''), within)
        .toBe(expected);
    };

    // The text the viewer held at the instant each report was made.
    const expectSnapshots = async (page: Page, id: string, pages: number[]) => {
      const snapshots = await page.evaluate((probeId) => window.probes[probeId]?.snapshots.slice() ?? [], id);
      expect(snapshots.map(squash)).toEqual(await Promise.all(pages.map(expectedText)));
    };

    const numPagesOf = async (page: Page, id: string) =>
      Number(await page.locator(`#${id} .page-number > div:last-child`).textContent());

    type ReactProps = { page?: number; log: string };

    const mountReact = (page: Page, id: string, props: ReactProps) =>
      page.evaluate(({ fixtureUrl, id: mountId, props: first }) => {
        const { mountViewer, workerSrc } = window.documentViewerHarness;
        const host = document.createElement('div');
        document.body.appendChild(host);
        const toProps = (p: ReactProps) => ({
          documentId: mountId,
          documentUrl: fixtureUrl,
          workerSrc,
          page: p.page,
          onPageChange: (n: number) => {
            (window.logs[p.log] ??= []).push(n);
            (window.snaps[p.log] ??= []).push(document.getElementById(mountId)?.querySelector('.text-layer')?.textContent ?? '');
          },
        });
        const mounted = mountViewer(host, toProps(first));
        window.mounts[mountId] = {
          update: (p) => { mounted.update(toProps(p)); },
          updateInTransition: (p, release) => {
            mounted.updateInTransition(toProps(p), () => { window.releases[release]?.(); });
          },
          unmount: mounted.unmount,
        };
      }, { fixtureUrl: fixture, id, props });

    const updateReact = (page: Page, id: string, props: ReactProps) =>
      page.evaluate(({ id: mountId, props: next }) => { window.mounts[mountId]?.update(next); }, { id, props });

    const transitionReact = (page: Page, id: string, props: ReactProps, release: string) =>
      page.evaluate(({ id: mountId, props: next, release: key }) => {
        window.mounts[mountId]?.updateInTransition(next, key);
      }, { id, props, release });

    const logOf = (page: Page, log: string) =>
      page.evaluate((name) => (window.logs[name] ?? []).slice(), log);

    const expectLog = (page: Page, log: string, pages: number[]) =>
      expect.poll(() => logOf(page, log), within).toEqual(pages);

    test('the fixture pages have distinct text', async () => {
      const texts = await Promise.all([1, 2, 3, 4, 5, 6, 7].map(expectedText));
      expect(new Set(texts).size).toBe(texts.length);
      expect(texts.every((t) => t.length > 0)).toBe(true);
    });

    test('opens on the page option and reports it once the page is displayed', async ({ page }) => {
      expect(await openVanilla(page, 'p1', { initial: 4 })).toBe(true);
      await expectReported(page, 'p1', [4]);
      await expectText(page, 'p1', 4);
      await expectSnapshots(page, 'p1', [4]);
    });

    test('jumps on goToPage, and neither a repeat nor a same-page redraw is reported again', async ({ page }) => {
      await openVanilla(page, 'p2');
      await expectReported(page, 'p2', [1]);
      await expectText(page, 'p2', 1);

      await jump(page, 'p2', 3);
      await expectReported(page, 'p2', [1, 3]);
      await expectText(page, 'p2', 3);
      await jump(page, 'p2', 3);

      const layer = page.locator('#p2 .text-layer > .textLayer');
      await layer.evaluate((el) => { el.setAttribute('data-stale', ''); });
      await page.locator('#p2 .zoom-select').selectOption('100');
      await expect(page.locator('#p2 .text-layer > .textLayer[data-stale]')).toHaveCount(0, within);
      await expectText(page, 'p2', 3);

      await jump(page, 'p2', 5);
      await expectReported(page, 'p2', [1, 3, 5]);
      await expectText(page, 'p2', 5);
      await expectSnapshots(page, 'p2', [1, 3, 5]);
    });

    test('reports pages reached through the controls', async ({ page }) => {
      await openVanilla(page, 'p3');
      await expectReported(page, 'p3', [1]);

      await page.locator('#p3 .next-button').click();
      await expectReported(page, 'p3', [1, 2]);
      await expectText(page, 'p3', 2);

      const input = page.locator('#p3 input.page-number-input');
      await input.fill('7');
      await input.blur();
      await expectReported(page, 'p3', [1, 2, 7]);
      await expectText(page, 'p3', 7);
      await expectSnapshots(page, 'p3', [1, 2, 7]);
    });

    test('clamps out-of-range pages to the first and last page', async ({ page }) => {
      await openVanilla(page, 'p4', { initial: 4 });
      await expectReported(page, 'p4', [4]);
      const last = await numPagesOf(page, 'p4');
      expect(last).toBeGreaterThan(4);

      await jump(page, 'p4', 0);
      await expectReported(page, 'p4', [4, 1]);
      await expectText(page, 'p4', 1);
      await jump(page, 'p4', 4);
      await expectReported(page, 'p4', [4, 1, 4]);
      await jump(page, 'p4', -5);
      await expectReported(page, 'p4', [4, 1, 4, 1]);
      await expectText(page, 'p4', 1);
      await jump(page, 'p4', 100000);
      await expectReported(page, 'p4', [4, 1, 4, 1, last]);
      await expectText(page, 'p4', last);

      await openVanilla(page, 'p4-initial', { initial: 100000 });
      await expectReported(page, 'p4-initial', [last]);
      await expectText(page, 'p4-initial', last);
    });

    test('ignores jumps to non-integer pages without moving the selected page', async ({ page }) => {
      await openVanilla(page, 'p5', { initial: 4 });
      await expectReported(page, 'p5', [4]);

      // Neither truncating nor rounding any of these lands on page 4.
      const selected = await page.evaluate(() => [6.4, 1.6, Number.NaN, Number.POSITIVE_INFINITY].map((target) => {
        window.probes.p5?.goTo(target);
        return document.querySelector<HTMLInputElement>('#p5 input.page-number-input')?.value;
      }));
      expect(selected).toEqual(['4', '4', '4', '4']);

      await jump(page, 'p5', 3);
      await expectReported(page, 'p5', [4, 3]);
      await expectText(page, 'p5', 3);
    });

    test('a non-integer jump while loading keeps the earlier pending page', async ({ page }) => {
      expect(await openVanilla(page, 'p6', { initial: 4, jumps: [2.5, Number.NaN] })).toBe(true);
      await expectReported(page, 'p6', [4]);
      await expectText(page, 'p6', 4);
    });

    test.describe('against hooked pdf.js', () => {
      test.beforeEach(async ({ page }) => {
        await page.goto('./harness.html');
        await page.evaluate(() => window.documentViewerHarness.hooksReady);
      });

      const holdAt = (page: Page, point: HoldPoint, n: number) =>
        page.evaluate(({ point: p, n: target }) => {
          window.releases[`${p}:${target}`] = window.documentViewerHarness.hold(p, target);
        }, { point, n });

      const releaseAt = (page: Page, point: HoldPoint, n: number) =>
        page.evaluate(({ point: p, n: target }) => { window.releases[`${p}:${target}`]?.(); }, { point, n });

      const eventsOf = (page: Page, kind: EventKind) =>
        page.evaluate((k) => window.documentViewerHarness.pdfEvents().filter((e) => e.kind === k).map((e) => e.page), kind);

      const expectEvent = (page: Page, kind: EventKind, n: number) =>
        expect.poll(() => eventsOf(page, kind), within).toContain(n);

      // Continuations of a released pdf.js call are microtasks, which a
      // macrotask turn flushes.
      const flush = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => { setTimeout(resolve, 0); }));

      const nextFrames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => {
        requestAnimationFrame(() => { requestAnimationFrame(() => { resolve(); }); });
      }));

      const setShown = (page: Page, id: string, shown: boolean) =>
        page.evaluate(({ id: probeId, shown: visible }) => {
          const host = document.getElementById(probeId)?.parentElement;
          if (host) host.style.display = visible ? 'block' : 'none';
        }, { id, shown });

      const layersOf = async (page: Page, id: string) =>
        (await page.evaluate((probeId) => window.probes[probeId]?.layers.slice() ?? [], id)).map(squash);

      test('a request superseded while its page is loading is never painted', async ({ page }) => {
        await openVanilla(page, 'p8');
        await expectReported(page, 'p8', [1]);
        await holdAt(page, 'getPage', 2);
        await jump(page, 'p8', 2);
        await expectEvent(page, 'getPage', 2);
        expect(await eventsOf(page, 'gotPage')).not.toContain(2);

        await jump(page, 'p8', 3);
        await expectReported(page, 'p8', [1, 3]);
        await expectText(page, 'p8', 3);

        await releaseAt(page, 'getPage', 2);
        await expectEvent(page, 'gotPage', 2);
        await flush(page);
        expect(await eventsOf(page, 'render')).not.toContain(2);
        expect(await layersOf(page, 'p8')).not.toContain(await expectedText(2));
        expect(await reportedOf(page, 'p8')).toEqual([1, 3]);
        await expectText(page, 'p8', 3);
      });

      test('a request abandoned by returning to the displayed page is never painted or reported once it loads', async ({ page }) => {
        await openVanilla(page, 'p7');
        await expectReported(page, 'p7', [1]);
        await holdAt(page, 'getPage', 2);
        await jump(page, 'p7', 2);
        await expectEvent(page, 'getPage', 2);
        await jump(page, 'p7', 1);

        await releaseAt(page, 'getPage', 2);
        await expectEvent(page, 'gotPage', 2);
        await flush(page);
        await nextFrames(page);
        expect(await eventsOf(page, 'render')).toEqual([1]);
        expect(await reportedOf(page, 'p7')).toEqual([1]);
        expect(await layersOf(page, 'p7')).not.toContain(await expectedText(2));
        await expectText(page, 'p7', 1);
      });

      test('a render never starts for a flight that was superseded while it waited for the canvas', async ({ page }) => {
        await openVanilla(page, 'p18');
        await expectReported(page, 'p18', [1]);
        await holdAt(page, 'render', 2);
        await holdAt(page, 'getPage', 4);
        await jump(page, 'p18', 2);
        await expectEvent(page, 'render', 2);
        await jump(page, 'p18', 3);
        await expectEvent(page, 'gotPage', 3);
        await flush(page);
        expect(await eventsOf(page, 'render')).toEqual([1, 2]);

        // Lands page 4's request between the microtask that sees page 3's
        // flight still current and the one that resumes it to paint.
        await page.evaluate(() => {
          window.documentViewerHarness.afterRenderSettles(2, () => { window.probes.p18?.goTo(4); });
        });
        await releaseAt(page, 'render', 2);
        await expectEvent(page, 'getPage', 4);
        await flush(page);

        const log = await page.evaluate(() => window.documentViewerHarness.pdfEvents().map((e) => `${e.kind}:${e.page}`));
        const cleanedAt = log.indexOf('cleanup:3');
        expect(cleanedAt).toBeGreaterThanOrEqual(0);
        expect(log.slice(cleanedAt)).not.toContain('render:3');
        expect(await eventsOf(page, 'painted')).not.toContain(3);
        await expect.poll(() => page.locator('#p18 canvas').evaluate((el) => el instanceof HTMLCanvasElement ? el.width : -1), within).toBe(0);

        await releaseAt(page, 'getPage', 4);
        await expectReported(page, 'p18', [1, 4]);
        await expectText(page, 'p18', 4);
      });

      test('a cancelled page leaves neither its pixels nor a text layer behind while its replacement loads', async ({ page }) => {
        await openVanilla(page, 'p19');
        await expectReported(page, 'p19', [1]);
        await holdAt(page, 'getTextContent', 2);
        await jump(page, 'p19', 2);
        await expectEvent(page, 'painted', 2);
        await expect.poll(() => page.locator('#p19 canvas').evaluate((el) => el instanceof HTMLCanvasElement ? el.width : -1), within)
          .toBeGreaterThan(0);

        await holdAt(page, 'getPage', 3);
        await jump(page, 'p19', 3);
        await expect.poll(() => page.locator('#p19 canvas').evaluate((el) => el instanceof HTMLCanvasElement ? el.width : -1), within).toBe(0);
        await expect(page.locator('#p19 .text-layer > *')).toHaveCount(0);
        expect(await reportedOf(page, 'p19')).toEqual([1]);

        await releaseAt(page, 'getPage', 3);
        await releaseAt(page, 'getTextContent', 2);
        await expectReported(page, 'p19', [1, 3]);
        await expectText(page, 'p19', 3);
      });

      test('a viewer hidden and revealed within one frame as its text arrives displays and reports its page', async ({ page }) => {
        await openVanilla(page, 'p20');
        await expectReported(page, 'p20', [1]);
        await holdAt(page, 'getTextContent', 2);
        await jump(page, 'p20', 2);
        await expectEvent(page, 'painted', 2);
        await expectEvent(page, 'textReady', 2);

        // Only microtasks separate hiding from revealing, so no frame, and no
        // resize notification, falls between them.
        const heardWhileHidden = await page.evaluate(async () => {
          const host = document.getElementById('p20')?.parentElement;
          if (!host) return false;
          host.style.display = 'none';
          window.releases['getTextContent:2']?.();
          const heard = () => window.documentViewerHarness.pdfEvents().some((e) => e.kind === 'gotText' && e.page === 2);
          for (let i = 0; i < 10000 && !heard(); i++) await Promise.resolve();
          for (let i = 0; i < 100; i++) await Promise.resolve();
          const received = heard() && getComputedStyle(host).display === 'none';
          host.style.display = 'block';
          return received;
        });
        expect(heardWhileHidden).toBe(true);

        await expectReported(page, 'p20', [1, 2]);
        await expectText(page, 'p20', 2);
      });

      test('a viewer whose first reveal retry found no layout still recovers from a later same-frame hide and reveal', async ({ page }) => {
        await openVanilla(page, 'p23');
        await expectReported(page, 'p23', [1]);
        await holdAt(page, 'getTextContent', 2);
        await jump(page, 'p23', 2);
        await expectEvent(page, 'textReady', 2);

        await setShown(page, 'p23', false);
        await releaseAt(page, 'getTextContent', 2);
        await expectEvent(page, 'gotText', 2);
        await flush(page);
        await nextFrames(page);
        await nextFrames(page);
        expect(await reportedOf(page, 'p23')).toEqual([1]);

        await holdAt(page, 'getTextContent', 2);
        await setShown(page, 'p23', true);
        await expect.poll(async () => (await eventsOf(page, 'textReady')).filter((n) => n === 2).length, within).toBe(2);

        await page.evaluate(async () => {
          const host = document.getElementById('p23')?.parentElement;
          if (!host) return;
          host.style.display = 'none';
          window.releases['getTextContent:2']?.();
          const heard = () => window.documentViewerHarness.pdfEvents().filter((e) => e.kind === 'gotText' && e.page === 2).length === 2;
          for (let i = 0; i < 10000 && !heard(); i++) await Promise.resolve();
          for (let i = 0; i < 100; i++) await Promise.resolve();
          host.style.display = 'block';
        });
        await expectReported(page, 'p23', [1, 2]);
        await expectText(page, 'p23', 2);
      });

      test('a viewer whose page container is hidden does no pdf work until it is revealed, then displays the requested page', async ({ page }) => {
        await page.addStyleTag({ content: '#p24 .page-container { display: none; }' });
        await openVanilla(page, 'p24');
        await expect(page.locator('#p24 input.page-number-input')).toBeAttached(within);
        await jump(page, 'p24', 2);
        for (let i = 0; i < 12; i++) await nextFrames(page);
        for (const kind of ['getPage', 'render', 'textReady', 'cleanup'] as const) {
          expect(await eventsOf(page, kind)).toEqual([]);
        }
        expect(await reportedOf(page, 'p24')).toEqual([]);

        await page.addStyleTag({ content: '#p24 .page-container { display: block; }' });
        await expectReported(page, 'p24', [2]);
        await expectText(page, 'p24', 2);
      });

      test('a page painted and then superseded is released and never displayed or reported', async ({ page }) => {
        await openVanilla(page, 'p10');
        await expectReported(page, 'p10', [1]);
        await holdAt(page, 'getTextContent', 2);
        await jump(page, 'p10', 2);
        await expectEvent(page, 'painted', 2);
        expect(await eventsOf(page, 'cleanup')).not.toContain(2);

        await holdAt(page, 'getPage', 3);
        await jump(page, 'p10', 3);
        expect(await eventsOf(page, 'cleanup')).toContain(2);

        await releaseAt(page, 'getPage', 3);
        await releaseAt(page, 'getTextContent', 2);
        await expectEvent(page, 'gotText', 2);
        await expectReported(page, 'p10', [1, 3]);
        await expectText(page, 'p10', 3);
        expect(await layersOf(page, 'p10')).not.toContain(await expectedText(2));
        expect(await eventsOf(page, 'cleanup')).not.toContain(3);
      });

      test('a page is released when navigation replaces it, never while it is displayed', async ({ page }) => {
        await openVanilla(page, 'p11');
        await expectReported(page, 'p11', [1]);
        expect(await eventsOf(page, 'cleanup')).toEqual([]);

        await holdAt(page, 'getPage', 3);
        await jump(page, 'p11', 3);
        await expectEvent(page, 'getPage', 3);
        await flush(page);
        await nextFrames(page);
        expect(await eventsOf(page, 'cleanup')).toEqual([]);
        expect(await reportedOf(page, 'p11')).toEqual([1]);
        await expectText(page, 'p11', 1);

        await releaseAt(page, 'getPage', 3);
        await expectReported(page, 'p11', [1, 3]);
        await expectText(page, 'p11', 3);
        expect(await eventsOf(page, 'cleanup')).toEqual([1]);

        await page.locator('#p11 .zoom-select').selectOption('100');
        await expectEvent(page, 'painted', 3);
        await expect.poll(async () => (await eventsOf(page, 'painted')).length, within).toBe(3);
        await expectText(page, 'p11', 3);
        expect(await eventsOf(page, 'cleanup')).toEqual([1]);
      });

      test('a viewer hidden when it renders renders nothing until it is revealed', async ({ page }) => {
        await openVanilla(page, 'p9', { hidden: true });
        await expect(page.locator('#p9 input.page-number-input')).toBeAttached(within);
        expect(await page.locator('#p9 canvas').evaluate((el) => el instanceof HTMLCanvasElement ? el.width : -1)).toBe(300);
        expect(await eventsOf(page, 'getPage')).toEqual([]);
        expect(await eventsOf(page, 'render')).toEqual([]);
        expect(await reportedOf(page, 'p9')).toEqual([]);

        await setShown(page, 'p9', true);
        await expectReported(page, 'p9', [1]);
        await expectText(page, 'p9', 1);
        await expectSnapshots(page, 'p9', [1]);
      });

      test('a viewer hidden while its page loads renders once it is revealed', async ({ page }) => {
        await holdAt(page, 'getPage', 1);
        await openVanilla(page, 'p12');
        await expectEvent(page, 'getPage', 1);
        await setShown(page, 'p12', false);
        await releaseAt(page, 'getPage', 1);
        await expectEvent(page, 'gotPage', 1);
        await flush(page);
        expect(await eventsOf(page, 'render')).toEqual([]);
        expect(await reportedOf(page, 'p12')).toEqual([]);

        await setShown(page, 'p12', true);
        await expectReported(page, 'p12', [1]);
        await expectText(page, 'p12', 1);
        expect(await eventsOf(page, 'render')).toEqual([1]);
      });

      test('a viewer hidden and revealed while its text is being extracted completes the same render', async ({ page }) => {
        await holdAt(page, 'getTextContent', 1);
        await openVanilla(page, 'p13');
        await expectEvent(page, 'painted', 1);
        await setShown(page, 'p13', false);
        await nextFrames(page);
        await setShown(page, 'p13', true);
        await nextFrames(page);
        expect(await reportedOf(page, 'p13')).toEqual([]);
        expect(await eventsOf(page, 'gotText')).toEqual([]);

        await releaseAt(page, 'getTextContent', 1);
        await expectReported(page, 'p13', [1]);
        await expectText(page, 'p13', 1);
        expect(await eventsOf(page, 'render')).toEqual([1]);
      });

      test('a viewer whose text arrives while it is hidden renders again once it is revealed', async ({ page }) => {
        await holdAt(page, 'getTextContent', 1);
        await openVanilla(page, 'p21');
        await expectEvent(page, 'painted', 1);
        await setShown(page, 'p21', false);
        await releaseAt(page, 'getTextContent', 1);
        await expectEvent(page, 'gotText', 1);
        await flush(page);
        expect(await reportedOf(page, 'p21')).toEqual([]);

        await setShown(page, 'p21', true);
        await expectReported(page, 'p21', [1]);
        await expectText(page, 'p21', 1);
        expect(await eventsOf(page, 'render')).toEqual([1, 1]);
      });

      test('a viewer hidden, navigated and revealed at the same width displays and reports the requested page', async ({ page }) => {
        await openVanilla(page, 'p14');
        await expectReported(page, 'p14', [1]);
        await expectText(page, 'p14', 1);

        await setShown(page, 'p14', false);
        await nextFrames(page);
        await jump(page, 'p14', 3);
        expect(await eventsOf(page, 'getPage')).toEqual([1]);
        expect(await reportedOf(page, 'p14')).toEqual([1]);

        await setShown(page, 'p14', true);
        await expectReported(page, 'p14', [1, 3]);
        await expectText(page, 'p14', 3);
        await expectSnapshots(page, 'p14', [1, 3]);
      });

      test('a viewer hidden, navigated and revealed within one frame displays and reports the requested page', async ({ page }) => {
        await openVanilla(page, 'p17');
        await expectReported(page, 'p17', [1]);
        await expectText(page, 'p17', 1);

        await page.evaluate(() => {
          const host = document.getElementById('p17')?.parentElement;
          if (!host) return;
          host.style.display = 'none';
          window.probes.p17?.goTo(3);
          host.style.display = 'block';
        });
        await expectReported(page, 'p17', [1, 3]);
        await expectText(page, 'p17', 3);
      });

      test('an invalid page never replaces a valid request that is still loading', async ({ page }) => {
        await openVanilla(page, 'p15');
        await expectReported(page, 'p15', [1]);
        await holdAt(page, 'getPage', 3);
        await jump(page, 'p15', 3);
        await expectEvent(page, 'getPage', 3);

        const shown = await page.evaluate(() => [Number.NaN, 2.5, Number.POSITIVE_INFINITY].map((target) => {
          window.probes.p15?.goTo(target);
          return document.querySelector<HTMLInputElement>('#p15 input.page-number-input')?.value;
        }));
        expect(shown).toEqual(['3', '3', '3']);

        await releaseAt(page, 'getPage', 3);
        await expectReported(page, 'p15', [1, 3]);
        await expectText(page, 'p15', 3);
        expect(await eventsOf(page, 'getPage')).toEqual([1, 3]);
      });

      test('teardown while a text result is held releases every page and ignores later jumps', async ({ page }) => {
        await openVanilla(page, 'p16');
        await expectReported(page, 'p16', [1]);
        await holdAt(page, 'getTextContent', 2);
        await jump(page, 'p16', 2);
        await expectEvent(page, 'painted', 2);
        await expectEvent(page, 'textReady', 2);

        await page.evaluate(() => { window.probes.p16?.teardown(); });
        expect((await eventsOf(page, 'cleanup')).slice().sort()).toEqual([1, 2]);
        await jump(page, 'p16', 4);
        await releaseAt(page, 'getTextContent', 2);
        await expectEvent(page, 'gotText', 2);
        await flush(page);
        await nextFrames(page);
        expect(await eventsOf(page, 'getPage')).toEqual([1, 2]);
        expect(await reportedOf(page, 'p16')).toEqual([1]);
        await expect(page.locator('#p16 > *')).toHaveCount(0);
      });

      test('teardown cancels a render that has not yet settled, and its settling later changes nothing', async ({ page }) => {
        await openVanilla(page, 'p22');
        await expectReported(page, 'p22', [1]);
        await holdAt(page, 'render', 2);
        await jump(page, 'p22', 2);
        await expectEvent(page, 'render', 2);
        expect(await eventsOf(page, 'cancel')).toEqual([]);

        await page.evaluate(() => { window.probes.p22?.teardown(); });
        expect(await eventsOf(page, 'cancel')).toEqual([2]);
        expect((await eventsOf(page, 'cleanup')).slice().sort()).toEqual([1, 2]);

        await jump(page, 'p22', 4);
        await releaseAt(page, 'render', 2);
        await flush(page);
        await nextFrames(page);
        expect(await eventsOf(page, 'painted')).toEqual([1]);
        expect(await eventsOf(page, 'getPage')).toEqual([1, 2]);
        expect(await reportedOf(page, 'p22')).toEqual([1]);
        await expect(page.locator('#p22 > *')).toHaveCount(0);
      });
    });

    test('the curried renderer maps over a list of containers and each teardown works', async ({ page }) => {
      const count = await page.evaluate(({ fixtureUrl }) => {
        const { renderDocument, workerSrc } = window.documentViewerHarness;
        const divs = [0, 1].map((i) => {
          const div = document.createElement('div');
          div.className = 'viewer-container';
          div.id = `mapped-${i}`;
          div.setAttribute('data-document-url', fixtureUrl);
          document.body.appendChild(div);
          return div;
        });
        window.mappedTeardowns = divs.map(renderDocument(workerSrc));
        return window.mappedTeardowns.length;
      }, { fixtureUrl: fixture });
      expect(count).toBe(2);
      await expect(page.locator('#mapped-0 .textLayer')).toBeAttached(within);
      await expect(page.locator('#mapped-1 .textLayer')).toBeAttached(within);

      await page.evaluate(() => { window.mappedTeardowns.forEach((teardown) => { teardown(); }); });
      await expect(page.locator('#mapped-0 > *')).toHaveCount(0);
      await expect(page.locator('#mapped-1 > *')).toHaveCount(0);
      await expect(page.locator('#mapped-0')).not.toHaveClass(/document-viewer-ts/);
      await expect(page.locator('#mapped-1')).not.toHaveClass(/document-viewer-ts/);
    });

    test('react: a page prop change after load jumps the viewer', async ({ page }) => {
      await mountReact(page, 'r1', { page: 3, log: 'r1' });
      await expectLog(page, 'r1', [3]);
      await expectText(page, 'r1', 3);
      await updateReact(page, 'r1', { page: 5, log: 'r1' });
      await expectLog(page, 'r1', [3, 5]);
      await expectText(page, 'r1', 5);
      const snaps = await page.evaluate(() => (window.snaps.r1 ?? []).slice());
      expect(snaps.map(squash)).toEqual(await Promise.all([3, 5].map(expectedText)));
    });

    test('react: a page prop changed while loading wins, and a non-integer one is ignored', async ({ page }) => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let requested: () => void = () => undefined;
      const requestSeen = new Promise<void>((resolve) => { requested = resolve; });
      await page.route(fixture, async (route) => {
        requested();
        await gate;
        await route.continue();
      });

      await mountReact(page, 'r2', { page: 2, log: 'r2' });
      await requestSeen;
      await updateReact(page, 'r2', { page: 4, log: 'r2' });
      await updateReact(page, 'r2', { page: 2.5, log: 'r2' });
      expect(await page.locator('#r2 input.page-number-input').count()).toBe(0);
      expect(await logOf(page, 'r2')).toEqual([]);

      release();
      await expectLog(page, 'r2', [4]);
      await expectText(page, 'r2', 4);
    });

    test('react: a replaced onPageChange receives later reports', async ({ page }) => {
      await mountReact(page, 'r3', { log: 'r3-a' });
      await expectLog(page, 'r3-a', [1]);
      await updateReact(page, 'r3', { page: 3, log: 'r3-b' });
      await expectLog(page, 'r3-b', [3]);
      expect(await logOf(page, 'r3-a')).toEqual([1]);
    });

    test('react: a page committed in a transition is requested before the new callback can be told a superseded page', async ({ page }) => {
      await page.goto('./harness.html');
      await page.evaluate(() => window.documentViewerHarness.hooksReady);
      await mountReact(page, 'r5', { log: 'r5-a' });
      await expectLog(page, 'r5-a', [1]);
      await page.evaluate(() => { window.releases['getTextContent:2'] = window.documentViewerHarness.hold('getTextContent', 2); });
      await updateReact(page, 'r5', { page: 2, log: 'r5-a' });
      await expect.poll(() => page.evaluate(() => window.documentViewerHarness.pdfEvents().some((e) => e.kind === 'painted' && e.page === 2)), within)
        .toBe(true);
      await expect.poll(() => page.evaluate(() => window.documentViewerHarness.pdfEvents().some((e) => e.kind === 'textReady' && e.page === 2)), within)
        .toBe(true);

      await transitionReact(page, 'r5', { page: 3, log: 'r5-b' }, 'getTextContent:2');
      await expectLog(page, 'r5-b', [3]);
      await expectText(page, 'r5', 3);
      expect(await page.evaluate(() => window.documentViewerHarness.pdfEvents().some((e) => e.kind === 'gotText' && e.page === 2))).toBe(true);
      expect(await logOf(page, 'r5-b')).toEqual([3]);
      expect(await logOf(page, 'r5-a')).toEqual([1]);
    });

    test('react: unmounting tears the viewer down without errors', async ({ page }) => {
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(String(e)));
      await mountReact(page, 'r4', { page: 2, log: 'r4' });
      await expectLog(page, 'r4', [2]);
      const state = await page.evaluate(() => {
        const mount = window.mounts.r4;
        const viewer = document.getElementById('r4');
        const input = viewer?.querySelector<HTMLInputElement>('input.page-number-input');
        if (mount === undefined || !viewer || !input) return null;
        mount.unmount();
        window.documentViewerHarness.goToPage(viewer)(3);
        return {
          detachedInput: input.value,
          children: viewer.children.length,
          rendered: viewer.classList.contains('document-viewer-ts'),
        };
      });
      expect(state).toEqual({ detachedInput: '2', children: 0, rendered: false });
      await settle(page);
      expect(await logOf(page, 'r4')).toEqual([2]);
      expect(errors).toEqual([]);
    });
  });
});
