import { goToPage, renderDocument } from '../dist/es2020/base.js';
import { init } from '../dist/es2020/index.js';

declare global {
  interface Window {
    documentViewerHarness: { goToPage: typeof goToPage; renderDocument: typeof renderDocument; workerSrc: string };
  }
}

const workerSrc = 'http://localhost:8080/pdf.worker.min.mjs';

init(workerSrc);

// The teardown contract has no other observable surface for tests to drive.
window.documentViewerHarness = { goToPage, renderDocument, workerSrc };
