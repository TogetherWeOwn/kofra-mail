import { Parser, type Handler } from 'htmlparser2';

// htmlparser2 12.0.0 (pinned) keeps every written chunk until a later event
// slices past it, and builds each name and attribute value whole. Read in
// pieces, a large text part would be held whole by a long section no event
// slices or that its reader does not need: a comment, a declaration, a CDATA
// section, whitespace inside a tag, a name, or an attribute value (a data:
// URL). This parser releases the chunks of such a section, cuts names to
// NAME_CHARS characters, keeps of an attribute value only what its reader
// uses, and of a CDATA section in foreign content (reported as text) only the
// characters its reader reads (`textChars`). Every other event it reports is
// the one the stock parser reports for the same input (text, as the stock
// parser does, may come in more pieces); equivalence and memory tests fail if
// these internals change.
type Internals = {
  tokenizer: {
    state: number; sectionStart: number; index: number; running: boolean; sequenceIndex: number; currentSequence: Uint8Array;
    baseState: number; entityStart: number; entityDecoder: { state: number; consumed: number };
  };
  buffers: string[];
  bufferOffset: number;
  attribname: string;
  attribvalue: string;
  tagname: string;
  shiftBuffer(): void;
  getSlice(start: number, end: number): string;
  isInForeignContext(): boolean;
  ontext(start: number, endIndex: number): void;
};

// Tokenizer states (htmlparser2's State enum).
const TEXT = 1;
const IN_TAG_NAME = 3;
const IN_SELF_CLOSING_TAG = 4;
const IN_CLOSING_TAG_NAME = 6;
const AFTER_CLOSING_TAG_NAME = 7;
const BEFORE_ATTRIBUTE_NAME = 8;
const IN_ATTRIBUTE_NAME = 9;
const AFTER_ATTRIBUTE_NAME = 10;
const BEFORE_ATTRIBUTE_VALUE = 11;
const IN_DECLARATION = 16;
const IN_PROCESSING_INSTRUCTION = 17;
const IN_SPECIAL_COMMENT = 21;
const IN_COMMENT_LIKE = 22;
const IN_SPECIAL_TAG = 24;
const IN_ENTITY = 26;
// entities' EntityDecoderState for a numeric reference, and what it has
// consumed ('&#', '&#x') before its first digit.
const NUMERIC_DECIMAL = 2;
const NUMERIC_HEX = 3;
// States whose pending section no event slices: only its end index is reported.
const UNSLICED = new Set([IN_SELF_CLOSING_TAG, AFTER_CLOSING_TAG_NAME, BEFORE_ATTRIBUTE_NAME, AFTER_ATTRIBUTE_NAME, BEFORE_ATTRIBUTE_VALUE]);
const NAMES = new Set([IN_TAG_NAME, IN_CLOSING_TAG_NAME, IN_ATTRIBUTE_NAME]);
// In IN_COMMENT_LIKE, the end sequence tells a comment ('--!>') from CDATA (']]>').
const isCdataEnd = (sequence: Uint8Array) => sequence.length === 3 && sequence[0] === 0x5d;

// No reader compares a name this long: tag and attribute names are reported
// cut to this many characters.
export const NAME_CHARS = 64 * 1024;

// What a reader needs of an attribute value: nothing, its first characters
// after leading whitespace (as `value.trimStart()` begins), or what a reader
// of its own makes of the value in pieces (`value()` is then reported).
export type ValueReader = { add(piece: string): void; value(): string };
export type AttributeUse = 'none' | 'start' | ValueReader;
const START_CHARS = 16;

export class ChunkedHtmlParser extends Parser {
  private readonly use: (name: string, tag: string) => AttributeUse;
  private readonly comments: boolean;
  private readonly instructions: boolean;
  private readonly text?: (data: string) => void;
  private readonly textChars: number;
  private attribute: AttributeUse = 'none';
  // A CDATA section in foreign content: where it starts, what is kept of it and up to where it is read.
  private cdata: { start: number; read: number; kept: Kept } | null = null;
  // A name over NAME_CHARS: where it starts and its first NAME_CHARS characters.
  private held: { start: number; text: string } | null = null;
  // `textChars`: what a reader of text reads of a text at most, as characters
  // after its leading whitespace (trimStart's); a reader without ontext reads none.
  constructor(cbs: Partial<Handler>, use: (name: string, tag: string) => AttributeUse, textChars = Infinity) {
    super(cbs, { decodeEntities: true });
    this.use = use;
    this.textChars = textChars;
    this.comments = !!(cbs.oncomment || cbs.oncommentend);
    this.instructions = !!cbs.onprocessinginstruction;
    this.text = cbs.ontext;
  }

  write(chunk: string): void {
    super.write(chunk);
    const self = this as unknown as Internals;
    const tokenizer = self.tokenizer;
    if (!tokenizer.running) return;
    const { state, sectionStart } = tokenizer;
    if (state === IN_COMMENT_LIKE && isCdataEnd(tokenizer.currentSequence) && self.isInForeignContext() && this.text) {
      // CDATA in foreign content is reported as text once it ends (unended,
      // it is a comment): keep what the reader reads of it, short of an end
      // sequence it may be starting, and release the chunks read.
      if (this.cdata?.start !== sectionStart) this.cdata = { start: sectionStart, read: sectionStart, kept: kept(this.textChars) };
      const { cdata } = this;
      const end = tokenizer.index - tokenizer.sequenceIndex;
      if (end > cdata.read) { cdata.kept.add(stockSlice.call(this, cdata.read, end)); cdata.read = end; }
      while (self.buffers.length > 1 && self.bufferOffset + self.buffers[0].length <= cdata.read) self.shiftBuffer();
      return;
    }
    if (state === IN_ENTITY) {
      // A numeric reference with a digit is decoded however it ends (not in
      // strict mode), so its characters, which can be any number of digits,
      // are never sliced. Report the text or value before it now, and release.
      const { state: decoding, consumed } = tokenizer.entityDecoder;
      if (!(decoding === NUMERIC_DECIMAL ? consumed > 2 : decoding === NUMERIC_HEX && consumed > 3)) return;
      const { entityStart, baseState } = tokenizer;
      if (sectionStart < entityStart) {
        if (baseState === TEXT || baseState === IN_SPECIAL_TAG) self.ontext(sectionStart, entityStart);
        else this.onattribdata(sectionStart, entityStart);
        tokenizer.sectionStart = entityStart;
      }
    } else if (NAMES.has(state) && sectionStart >= 0 && tokenizer.index - sectionStart > NAME_CHARS) {
      if (this.held?.start !== sectionStart) this.held = { start: sectionStart, text: stockSlice.call(this, sectionStart, sectionStart + NAME_CHARS) };
    } else if (!(sectionStart < 0 || UNSLICED.has(state) || this.unread(state))) return;
    while (self.buffers.length > 1) self.shiftBuffer();
  }

  // Sections whose text is sliced only for a handler this reader does not set.
  private unread(state: number): boolean {
    if (state === IN_SPECIAL_COMMENT) return !this.comments;
    // A comment, or CDATA: in HTML content it is reported as a comment (in
    // foreign content as text, which write() keeps).
    if (state === IN_COMMENT_LIKE) return !this.comments;
    return (state === IN_DECLARATION || state === IN_PROCESSING_INSTRUCTION) && !this.instructions;
  }

  oncdata(start: number, endIndex: number, offset: number): void {
    const { cdata } = this;
    this.cdata = null;
    if (cdata?.start === start) {
      cdata.kept.add(stockSlice.call(this, Math.min(cdata.read, endIndex - offset), endIndex - offset));
      this.held = { start, text: cdata.kept.text() };
    }
    super.oncdata(start, endIndex, offset);
  }

  onattribname(start: number, endIndex: number): void {
    super.onattribname(start, endIndex);
    const self = this as unknown as Internals;
    this.attribute = this.use(self.attribname, self.tagname);
  }

  private keep(value: string): void {
    const self = this as unknown as Internals;
    const use = this.attribute;
    if (use === 'start') self.attribvalue = (self.attribvalue + value).trimStart().slice(0, START_CHARS);
    else if (use !== 'none') use.add(value);
  }

  onattribdata(start: number, endIndex: number): void {
    // The slice also releases the chunks before it.
    this.keep((this as unknown as Internals).getSlice(start, endIndex));
  }

  onattribentity(cp: number): void {
    this.keep(String.fromCodePoint(cp));
  }

  onattribend(quote: Parameters<Parser['onattribend']>[0], endIndex: number): void {
    if (typeof this.attribute === 'object') (this as unknown as Internals).attribvalue = this.attribute.value();
    this.attribute = 'none';
    super.onattribend(quote, endIndex);
  }
}

// Of a text read in pieces, its leading whitespace and then `chars`
// characters, each cut at `chars`: what a reader of `chars` characters after
// trimStart() reads, with or without the whitespace.
type Kept = { add(piece: string): void; text(): string };
function kept(chars: number): Kept {
  let space = '';
  let rest = '';
  return {
    add(piece) {
      if (!rest) {
        const run = /^\s*/.exec(piece)![0].length;
        space = (space + piece.slice(0, run)).slice(0, chars);
        piece = piece.slice(run);
      }
      if (rest.length < chars) rest = (rest + piece).slice(0, chars);
    },
    text: () => space + rest,
  };
}

// Parser.getSlice is private; every slice the parser takes goes through it.
// A held name is reported cut; a released section (one no reader reads) is ''.
const stockSlice = (Parser.prototype as unknown as Internals).getSlice;
Object.defineProperty(ChunkedHtmlParser.prototype, 'getSlice', {
  configurable: true, writable: true,
  value(this: ChunkedHtmlParser, start: number, end: number): string {
    const self = this as unknown as { held: { start: number; text: string } | null };
    const { held } = self;
    if (held && start === held.start) {
      self.held = null;
      return held.text;
    }
    if (start < (this as unknown as Internals).bufferOffset) return '';
    return stockSlice.call(this, start, end);
  },
});
