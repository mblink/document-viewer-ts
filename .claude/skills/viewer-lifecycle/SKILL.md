---
name: viewer-lifecycle
description: The resource and cancellation rules in src/base.ts — the one-canvas-one-render invariant, superseded renders, the reconcile step, teardown, and pdf.js asset wiring. Use for any change to rendering, navigation, zoom, resize, teardown, or the React wrapper.
---

# Viewer Lifecycle

Almost every defect this library has shipped came from the same class: **a resource that outlived its owner.** A render task still holding a canvas, a listener still bound to a destroyed viewer, a text layer from a page the user already left. Nothing about these is caught by the type checker today, so the rules below are the safety net — read them before touching `base.ts`.

## The invariants

These are the properties that must hold. The mechanism enforcing them may change; these do not.

1. **One canvas, one live render.** pdf.js tracks live render tasks per canvas in an internal `WeakSet` and throws `Cannot use the same canvas during multiple render() operations` if a second render claims a canvas the first still holds. There is exactly one `<canvas>` per viewer and one page rendered at a time.
2. **A superseded render must not touch the DOM.** Not the canvas, not the text layer, not the page-number input. It has been overtaken; its output is wrong by definition.
3. **A cancelled render is a normal outcome, not an error.** `RenderingCancelledException` is expected every time a user navigates faster than a render completes. It is swallowed. Anything else reaches `handleError`.
4. **Teardown releases everything, exactly once.** In-flight render task, resize listener, the `PDFDocumentLoadingTask` (which owns a **worker** — leaking it leaks a thread).
5. **A container renders once.** `init()` calls into the viewer twice (immediately and again on `window.load`), and React StrictMode mounts effects twice. Re-rendering a container must tear down the previous render first.
6. **The user's intent wins over completion order.** The page shown must be the last page requested, not whichever render happened to finish last.
7. **Never display a page that is not `shown` and reported.** A cancelled render that already painted is not held until something replaces its pixels; it is cleared. While a replacement loads, the viewer is blank rather than showing the page it abandoned. (Transiently, a render's own pixels are visible while it extracts text; they stay unreported and are cleared if it is cancelled.)
8. **Layout never depends on a paint.** The page box (`.page-container`) is sized by CSS alone: its width is the zoom as an inline percentage of `.canvas-container`, its height comes from `aspect-ratio: var(--dvts-page-aspect)`, which a render publishes from `getViewport({ scale: 1 })` before painting. The canvas and text layer are absolutely positioned to fill the box, and the canvas bitmap is the measured box times `max(devicePixelRatio, 2.5 × 96/72)`, capped by pdf.js's area and side limits, so no consumer rule on the canvas or the wrapper can change what the viewer can paint and a 1x display keeps the oversampling pinch-zoom and print need. Shipped defaults use `:where(...)` so consumer CSS wins. A content-sized wrapper (`width: auto; max-width: …`) gets its preferred width from a zero-height `::before` on `.canvas-container` that is `--dvts-page-width` wide. Both custom properties are namespaced and set inline on viewer-owned elements (`.page-container`, `.canvas-container`) from creation, so a consumer's `--page-aspect`, an inherited value or a value on the caller's container cannot reach them; the viewer writes nothing to the caller's container. `--scale-factor` (the input pdf.js's text-layer CSS derives `--total-scale-factor` from) is set inline on the viewer-owned `.text-layer`, an ancestor of every `.textLayer`.
9. **Rendering is level-triggered from one measurement.** The measurement is the box's `offsetWidth` and `offsetHeight`; either being zero means hidden, and `measure()` is the one place that says so (the reconcile gate, `paint()` and every resumption read its result). A paint's identity is the render key `(page, zoom, box width, box height, devicePixelRatio)`. `reconcile()` compares the key the current measurements ask for with the key on screen (and the current render’s key), and starts a render whenever they differ and the box is non-zero. There is no retry budget, no remembered retry and no per-frame loop. Every await in a render resumes through `resume()`, which checks currency and layout in the step that continues it, so a viewer hidden since the request does no pdf work and a render that is superseded or hidden never attaches or reports (`Hidden` ends the render and clears what it painted). A render that ends normally runs `reconcile()` again, which picks up any drift.
10. **Becoming hidden re-arms the observer, once.** A `ResizeObserver` reports only changes from the size it last reported, so a box hidden and revealed between two frames reports nothing. When `reconcile()` first measures hidden (`state.hidden` goes from false to true) it unobserves and re-observes the box: a fresh observation always notifies with the current size, so the next non-zero measurement produces a notification. It never re-arms while a notification is being delivered (the size just delivered is the last reported, and observing then raises a ResizeObserver loop error), and never again while `state.hidden` is already set, so a viewer that stays hidden settles after one extra notification instead of looping. That is why every decision made on a hidden measurement is recoverable, and it is the only recovery mechanism.

## How they are enforced today

| Invariant | Mechanism |
| --- | --- |
| 1 | `canvasFree` — a render waits for the previous render task to settle before it paints, so a cancelled task has released the canvas first |
| 2, 6 | One `state` record (`requested`, `shown`, `render`, `reported`) and one `reconcile()` run after every event. A page request, resize or zoom replaces the `render`; each await in a render resumes through `resume()`, which checks currency and layout synchronously and then runs the continuation in the same step, so a superseded one never paints |
| 2 | The text layer is built detached; the currency check, `replaceChildren` and `show()` run in one synchronous step |
| 2 | `blank()` — the canvas and text layer hold only the `shown` page or nothing: `paint()` empties the text layer, and cancelling a render that painted empties both once the canvas is free (`blankWhenFree`), unless a later render has claimed it |
| 2 | `sweep()` — every page object a render fetched is released as soon as it is neither `shown` nor in the current `render`, painted or not |
| 3 | `isCancelled`, plus `!isCurrent()`, checked in the render's `catch` — covers `RenderingCancelledException`, a superseded render and teardown |
| 4 | An `AbortController`. `destroy()` is just `controller.abort()`; each resource registers its own release on the signal, and every listener is added with `{ signal }` so the DOM removes it |
| 5 | A module-level `WeakMap` of container → teardown. A teardown that is no longer the map's entry returns immediately — it belongs to a render that was already released, and re-running it would blank the live one |
| 5 | A module-level `WeakMap` of container → teardown; the previous teardown runs before a re-render |
| 8, 9 | `measure()`, `paint()` (reshapes the box then measures, in one synchronous step) and `resume()` at each await |
| 10 | `rearm()` in `reconcile()`, guarded by `state.hidden`: it re-observes the page box from a deferred task of its own (never inside an observer delivery), and that task returns first if `signal.aborted` |

Two details that look like style but are load-bearing:

- **`cancelRender()` runs synchronously inside `reconcile()`, before the replacement render starts.** The cancelled render's pdf.js task is cancelled and its pages swept at once; the replacement then waits on `canvasFree`.
- **Check currency where the await resumes, and run the continuation in the same step.** A `.then` that checks and returns the value for a later `await` leaves microtasks between the check and the resumption, so a navigation can cancel the render and the stale one still calls `render()`. `resume(p, next)` checks inside the `then` callback and calls `next` from it, so the check and the continuation are one synchronous step; a render is written only as nested `resume` calls, which is what makes a new await unable to skip the check.
- **A viewer with no layout renders nothing.** `reconcile()` returns when the page box measures hidden (see invariant 9), and a render that finds none after any await ends without painting; the reveal's notification renders it. Nothing may mark a page `shown` unless its canvas and text layer are both attached.
- **Never `cancel()` a `TextLayer`.** pdf.js nulls its reader on cancel and the pending chunk then reads it again, an uncaught `TypeError` that the model's `errors` check reports. A superseded layer finishes into its detached fragment and `resume()` discards it.
- **The text layer is rebuilt into a detached fragment and swapped in.** Two concurrent runs that each cleared and refilled the live container is what garbled it on resize. Build detached, check you are still current, then `replaceChildren`.

## The rules you must follow

- **Every `await` in a render path is a suspension point where the world may have changed.** After it, you may be torn down, superseded, or both. JavaScript has no cancellable `await`, so resumption has to be made conditional by hand — but not at each site. Await *through* the combinator:

  ```ts
  const upTo = <A>(p: Promise<A>): Promise<A> =>
    p.then((a) => { signal.throwIfAborted(); return a; });
  ```

  That leaves `throwIfAborted` at one site (this suits the load path, where nothing is started on resumption; a render path whose resumption starts work checks the render synchronously at the resumption site instead) and makes the guarded form the shorter one to write, so a bare `await` in a render path reads as obviously wrong rather than looking identical to a correct one. A throw also unwinds into the funnel that already handles cancellation, where an early `return` silently skips the rest of the function. Nothing in TypeScript can *reject* a bare `await` — this is the strongest available substitute.
- **An abort is not identifiable from the error alone.** pdf.js rejects in-flight work with a plain `Error` (`"Loading aborted"`) when the loading task is destroyed, so the funnel has to consult the signal directly — `ignorable = signal.aborted || isCancelled(err)`. Do not widen `isCancelled` to match `AbortError` by name instead: that swallows aborts the viewer did not cause (a service worker, a bfcache restore) and leaves the spinner up with no error shown.
- **Register listeners with `{ signal }`, never bare.** The listeners on `containerDiv` are the dangerous ones — that element is owned by the *caller* and outlives the viewer, so a bare listener retains the whole dead closure (document proxy, canvas backing store, text content) for the life of the page.
- **One `ResizeObserver` on the container and page box per viewer, not a window listener per page view.** A window listener never fires when a tab, accordion or modal reveals the container. Observe once and call `reconcile()`, which does nothing when the key on screen already matches the measured one. A `devicePixelRatio` change is watched with a `matchMedia` listener on the signal, because the observer does not report it.
- **Never fire a render without handling its rejection.** `@typescript-eslint/no-floating-promises` is an **error** here specifically because a discarded render promise is what let the canvas race go unnoticed. Use `void` only where the promise carries its own `.catch`.
- **Teardown is idempotent and must be safe to call at any point** — before load completes, mid-render, twice in a row.
- **The React wrapper requests a changed `page` in a layout effect declared before the one that installs the latest `onPageChange`.** A passive effect runs after microtasks, so a page the commit supersedes could still be reported to the callback the same commit installed.
- **The React effect must tear down and clear the container.** Its dependency array includes `workerSrc`, `documentUrl` and `documentId`: changing any of them is a *different document*, so the old one must be destroyed, not reused.

## pdf.js asset wiring

Two things must be right or the viewer fails in ways that look like code bugs:

- **`workerSrc`** is supplied by the consumer. Imports come from `pdfjs-dist/legacy/build/pdf.mjs`, so the worker must be the matching **legacy** build.
- **`wasmUrl`** is derived from `workerSrc` by `wasmUrlFor`. pdf.js 6 loads its JBIG2/OpenJPEG/QCMS decoders — *and the plain-JS fallbacks beside them* — from `wasmUrl`, whose default is page-relative and therefore 404s on any nested route. Consumers must copy `pdfjs-dist/wasm` next to the worker they serve. `server.cjs` mirrors this for the example.

**`pdfPage.view` is `[x0, y0, x1, y1]`, so the page width is the span, not `view[2]`.** A print-ready CropBox like `[9 9 621 801]` has `view[2] === 621` but a width of 612; dividing by the wrong one mis-sizes the text layer by ~1.5% across the page. Always `view[2] - view[0]`. The tracemonkey fixture is `[0 0 612 792]`, so no test in this repo can catch it.

The scale custom properties are likewise not optional. A render writes `--scale-factor` (the measured box width over the page's natural width) on `.text-layer`, but that is only the **input**: pdf.js 6 sizes each span from `--total-scale-factor` (derived in CSS as `calc(var(--scale-factor) * var(--user-unit))`) via `--text-scale-factor` and a per-span `--font-height`, and positions it with `--scale-x`/`--rotate`. `styles/styles.css` owns that derivation because it is a fork of pdf.js's own text-layer CSS — when upgrading pdf.js, diff it against `node_modules/pdfjs-dist/web/pdf_viewer.css`, which is the authoritative copy. Miss it and the layer silently renders every span at 16px.

## Reviewing a change here

Ask, in order:

1. Does this add an `await` in a render path? What is unguarded after it?
2. Does it add a listener, task, or worker? Where is it released, and is that release reachable from teardown?
3. Can two of these run concurrently? Which one wins, and does the loser touch the DOM?
4. Does it add a fire-and-forget promise? Who catches it?
5. Does it change a class name or a public export? Then `styles/styles.css`, `tests/pdfViewer.spec.ts`, and consumers are all in scope — see `conventions` and `releasing`.

## Anti-patterns

- Adding a guard after an `await` "to be safe" without knowing what it protects — if you cannot name the interleaving, you do not yet understand the change
- Fixing an overlap with a timeout or a delay
- Registering a listener inside a per-page code path
- Swallowing an error broadly to make a cancellation warning disappear — narrow it to *cancellation* or you will hide real faults
- Rendering into the live text-layer container instead of a detached fragment
- Assuming teardown only runs after a successful load
