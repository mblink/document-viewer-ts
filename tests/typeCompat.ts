import { goToPage, renderDocument, renderDocumentWith } from '../src/index.js';

const divs = Array.from(document.getElementsByClassName('viewer-container'));

// Consumers have always been able to hand the curried renderer straight to forEach.
divs.forEach(renderDocument('worker.mjs'));
const teardowns: Array<() => void> = divs.map(renderDocument('worker.mjs'));

const teardown: () => void = renderDocumentWith('worker.mjs', { page: 2, onPageChange: (page: number) => page })(divs[0]!);
goToPage(divs[0]!)(3);

export { teardown, teardowns };
