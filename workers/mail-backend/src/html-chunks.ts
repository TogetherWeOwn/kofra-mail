import { Parser, type Handler } from 'htmlparser2';

// htmlparser2 12.0.0 (pinned) keeps every written chunk until a later event
// slices past it, and builds each attribute value whole. Read in pieces, a
// large text part would be held whole by either: a long comment (no event
// slices it, since no comment handler is set) or a long attribute value (a
// data: URL). This parser releases the chunks a comment spans, and keeps only
// the part of an attribute value its reader uses. Every event it reports is
// the one the stock parser reports for the same input; equivalence and memory
// tests fail if these internals change.
type Internals = {
  tokenizer: { state: number; currentSequence: Uint8Array };
  buffers: string[];
  attribname: string;
  attribvalue: string;
  shiftBuffer(): void;
  getSlice(start: number, end: number): string;
};
// Tokenizer states, and the end sequence of a comment (a CDATA section, which
// is reported with its text, ends with ']]>').
const IN_SPECIAL_COMMENT = 21;
const IN_COMMENT_LIKE = 22;
const isCommentEnd = (sequence: Uint8Array) => sequence.length === 4 && sequence[0] === 0x2d && sequence[3] === 0x3e;

// What a reader needs of an attribute value: nothing, its first characters after
// leading whitespace (as `value.trimStart()` begins), or all of it.
export type AttributeUse = 'none' | 'start' | 'all';
const START_CHARS = 16;

export class ChunkedHtmlParser extends Parser {
  private readonly use: (name: string) => AttributeUse;
  private readonly comments: boolean;
  constructor(cbs: Partial<Handler>, use: (name: string) => AttributeUse) {
    super(cbs, { decodeEntities: true });
    this.use = use;
    this.comments = !!(cbs.oncomment || cbs.oncommentend);
  }

  write(chunk: string): void {
    super.write(chunk);
    const self = this as unknown as Internals;
    const { state, currentSequence } = self.tokenizer;
    // Inside a comment no event will slice the chunks it spans.
    if (this.comments || !(state === IN_SPECIAL_COMMENT || (state === IN_COMMENT_LIKE && isCommentEnd(currentSequence)))) return;
    while (self.buffers.length > 1) self.shiftBuffer();
  }

  private keep(value: string): void {
    const self = this as unknown as Internals;
    const use = this.use(self.attribname);
    if (use === 'all') self.attribvalue += value;
    else if (use === 'start') self.attribvalue = (self.attribvalue + value).trimStart().slice(0, START_CHARS);
  }

  onattribdata(start: number, endIndex: number): void {
    // The slice also releases the chunks before it.
    this.keep((this as unknown as Internals).getSlice(start, endIndex));
  }

  onattribentity(cp: number): void {
    this.keep(String.fromCodePoint(cp));
  }
}
