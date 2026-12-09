
# Document Viewer
## PDF and DOCX viewer for Vanilla JavaScript and React applications

![license](https://img.shields.io/npm/l/document-viewer-ts)
![npm](https://img.shields.io/npm/v/document-viewer-ts)
![npm bundle size](https://img.shields.io/bundlephobia/minzip/document-viewer-ts)

### Installation
Requires peer dependency `pdfjs-dist` (v6 or later):

```sh
npm install pdfjs-dist
```

Install the package:

```sh
npm install document-viewer-ts
```

### Serving the worker and the wasm decoders

Copy the pdf.js worker to a served location, and copy `pdfjs-dist/wasm` **into a
`wasm/` directory beside it**. The viewer derives pdf.js's `wasmUrl` from the
`workerSrc` you pass in; pdf.js's own default is page-relative and 404s on any
nested route, which takes down JBIG2/JPEG2000 image decoding along with it.

`webpack.config.ts`
```ts
import CopyPlugin from "copy-webpack-plugin";

...

const config = {
  ...
  plugins: [
    ...
    new CopyPlugin({
      patterns: [
        {
          from: "PATH/TO/NODE_MODULES/pdfjs-dist/legacy/build/pdf.worker.min.mjs",
          to: "PATH/TO/WORKER/pdf.worker.min.mjs"
        },
        {
          from: "PATH/TO/NODE_MODULES/pdfjs-dist/wasm",
          to: "PATH/TO/WORKER/wasm"
        }
      ]
    })
  ]
}

...

```

#### With HTML and Vanilla JS

Call the init script in the root of your JS application using the path to your worker file.

`index.js`
```js
import { init } from 'document-viewer-ts'

init("PATH/TO/WORKER/pdf.worker.min.mjs");
```

Wherever you want to include a document viewer in the HTML, include a `<div />` with `class="viewer-container"` and `id` being some unique key (on the page) and `data-document-url` being the url of the document you want to display. Also make sure you're importing `styles.css` from the package in your HTML head.

`index.html`
```html
<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8">
    <script src="./index.js"></script>
    <link rel="stylesheet" href="../node_modules/document-viewer-ts/styles/styles.css"></link>
  </head>
  <body>
    <div class="viewer-container" id="doc-1" data-document-url="https://raw.githubusercontent.com/mozilla/pdf.js/ba2edeae/web/compressed.tracemonkey-pldi-09.pdf"></div>
  </body>
</html>
```

### With React

Import the `Viewer` component and call it with the proper `documentId`, `documentUrl`, and `workerSrc` props. Also make sure to import `styles.css` in your app.

`index.jsx`
```jsx
import React from 'react'
import { Viewer } from 'document-viewer-ts'
export default () =>
  <Viewer
    documentId="doc-1"
    documentUrl="https://raw.githubusercontent.com/mozilla/pdf.js/ba2edeae/web/compressed.tracemonkey-pldi-09.pdf"
    workerSrc="PATH/TO/WORKER/pdf.worker.min.mjs"
  />
```

`renderDocument` returns a teardown function, and the React `Viewer` calls it on
unmount: it cancels any in-flight page render, removes the resize listener and
destroys the pdf.js document and its worker.

### Page API

Both props are optional; a viewer given neither behaves as before.

| React prop | Type | Meaning |
| --- | --- | --- |
| `page` | `number` | 1-based page to show. The viewer jumps to it whenever it changes. |
| `onPageChange` | `(page: number) => void` | Called with the 1-based page once it is displayed (its text layer is in the DOM) after the first load, the prev/next buttons, the page-number input, arrow keys or a `page` change. A page that was requested but superseded before it rendered, and a redraw of the same page (zoom, resize), are not reported. A viewer that is hidden (zero width) renders nothing; it renders, and reports its page, once it is revealed. |

```jsx
import React, { useState } from 'react'
import { Viewer } from 'document-viewer-ts'
export default () => {
  const [page, setPage] = useState(1);
  return <Viewer
    documentId="doc-1"
    documentUrl="https://example.com/doc.pdf"
    workerSrc="PATH/TO/WORKER/pdf.worker.min.mjs"
    page={page}
    onPageChange={setPage}
  />
}
```

Out-of-range pages are clamped to `1..numPages`, matching the page-number input. A `page` that is not an integer (`NaN`, `2.5`) is ignored. A `page` given before the document finishes loading is applied once it has. Only PDFs have pages; other document types ignore both props.

#### Vanilla JS

`init` renders every `.viewer-container` with default options. To use the page API, render a container yourself with `renderDocumentWith(workerSrc, options)(container)`; `renderDocument(workerSrc)(container)` is the same without options:

```js
import { goToPage, renderDocumentWith } from 'document-viewer-ts'

const container = document.getElementById('doc-1');
const teardown = renderDocumentWith(workerSrc, {
  page: 3,                                  // optional initial page
  onPageChange: (page) => console.log(page) // optional
})(container);

goToPage(container)(5); // jump later; same clamping rules
```
