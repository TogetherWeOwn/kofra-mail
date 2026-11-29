import type { Handler } from 'htmlparser2';
import { ChunkedHtmlParser } from './html-chunks.ts';

type HtmlReader = { write(chunk: string): void; end(): void; pause(): void };
const chunked = (cbs: Partial<Handler>): HtmlReader => new ChunkedHtmlParser(cbs, () => 'none', INDEX_BODY_BYTES, TRACKED, BREAK);

const INDEX_BODY_BYTES = 64 * 1024;
// A mail author can omit </head>; skip head-only elements, not the optional container.
const OMIT = new Set(['title', 'script', 'style', 'template', 'noscript', 'noframes']);
const BREAK = new Set(['p', 'br', 'hr', 'div', 'pre', 'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'table', 'tr', 'td', 'th',
  'blockquote', 'section', 'article', 'header', 'footer', 'main', 'aside', 'nav', 'figure', 'figcaption',
  'address', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

// The elements whose close events the index text reads.
const TRACKED = new Set([...OMIT, ...BREAK]);

export function bodyForIndex(text: string | undefined, html: string | undefined): string {
  return bodyFromChunks(text ? [text] : undefined, html ? [html] : undefined);
}

// bodyForIndex over a text or HTML given in pieces (undefined when it is empty
// or absent). No piece ends inside a surrogate pair.
// `reader` is the HTML parser (tests compare the stock one).
export function bodyFromChunks(text: Iterable<string> | undefined, html: Iterable<string> | undefined, reader = chunked): string {
  const buffer = new Uint8Array(INDEX_BODY_BYTES);
  const encoder = new TextEncoder();
  let offset = 0;
  if (text) {
    for (const chunk of text) {
      const { read, written } = encoder.encodeInto(chunk, buffer.subarray(offset));
      offset += written;
      if (read < chunk.length) break;
    }
  } else if (html) {
    let hidden = 0;
    let capped = false;
    const append = (fragment: string) => {
      if (hidden || capped) return;
      if (offset === 0) fragment = fragment.trimStart();
      const { written, read } = encoder.encodeInto(fragment, buffer.subarray(offset));
      offset += written;
      if (offset === buffer.length || read < fragment.length) {
        capped = true;
        parser.pause();
      }
    };
    // Attribute values are not read here.
    const parser = reader({
      onopentagname: name => {
        if (OMIT.has(name)) hidden++;
        else if (BREAK.has(name)) append(' ');
      },
      onclosetag: name => {
        if (OMIT.has(name)) hidden = Math.max(0, hidden - 1);
        else if (BREAK.has(name)) append(' ');
      },
      ontext: append,
    });
    for (const chunk of html) {
      parser.write(chunk);
      if (capped) break;
    }
    if (!capped) parser.end();
  }
  return new TextDecoder().decode(buffer.subarray(0, offset));
}
