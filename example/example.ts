import { type ComponentProps, createElement } from 'react';
import { Viewer, goToPage, init, renderDocument, renderDocumentWith } from '../dist/es2020/index.js';
import { createRoot } from 'react-dom/client';

type ViewerProps = ComponentProps<typeof Viewer>;

declare global {
  interface Window {
    documentViewerHarness: {
      goToPage: typeof goToPage;
      mountViewer: (container: Element, props: ViewerProps) => { update: (props: ViewerProps) => void; unmount: () => void };
      renderDocument: typeof renderDocument;
      renderDocumentWith: typeof renderDocumentWith;
      workerSrc: string;
    };
  }
}

const workerSrc = 'http://localhost:8080/pdf.worker.min.mjs';

init(workerSrc);

const mountViewer = (container: Element, props: ViewerProps) => {
  const root = createRoot(container);
  root.render(createElement(Viewer, props));
  return {
    update: (next: ViewerProps) => { root.render(createElement(Viewer, next)); },
    unmount: () => { root.unmount(); },
  };
};

// Every export is reached through the package root, as a consumer would.
window.documentViewerHarness = { goToPage, mountViewer, renderDocument, renderDocumentWith, workerSrc };
