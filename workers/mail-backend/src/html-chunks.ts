import { Parser, type Handler } from 'htmlparser2';

// htmlparser2 12.0.0 (pinned) keeps every written chunk until a later event
// slices past it, and builds each name and attribute value whole. Read in
// pieces, a large text part would be held whole by a long section no event
// slices or that its reader does not need: a comment, a declaration, a CDATA
// section, whitespace inside a tag, a name, or an attribute value (a data:
// URL). This parser releases the chunks of such a section, reports a name over
// TAG_CHARS characters by its start and a hash of all of it (`longName`), keeps
// of an attribute value only what its reader
// uses, and of a CDATA section in foreign content (reported as text) only the
// characters its reader reads (`textChars`).
//
// Per element, the stock parser also keeps every attribute and the open-tag
// stack, whose operations take time in its depth. This parser keeps only the
// attributes its reader uses, reports names of at most TAG_CHARS characters
// (copied, so no chunk stays reachable), and keeps the STACK_DEPTH innermost
// open elements: an element opened below them is dropped from the stack, as if
// closed without an event. Every other event it reports is the one the stock
// parser reports for the same input (text, as the stock parser does, may come
// in more pieces), for documents whose open elements stay within STACK_DEPTH;
// equivalence and memory tests fail if these internals change.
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
  endIndex: number;
  stack: string[];
  foreignContext: unknown[];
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

// No reader compares a name longer than TAG_CHARS, nor reads an element nested
// below STACK_DEPTH open elements (browsers nest at most 512 deep). A longer
// name is reported as its first characters, '#' and a 64-bit FNV-1a hash of
// all of it (lower-cased, as the parser compares tag names), so two long names
// still match only if they are equal (up to a hash collision).
export const TAG_CHARS = 64;
export const STACK_DEPTH = 1024;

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
  // A CDATA text kept whole for its event: where it starts, and the text.
  private held: { start: number; text: string } | null = null;
  // A name read across writes: where it starts and what is kept of it so far.
  private name: { start: number; read: number; kept: LongName } | null = null;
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
    } else if (NAMES.has(state) && sectionStart >= 0) {
      // A name that goes on past this write: keep its start and hash, and release.
      if (this.name?.start !== sectionStart) this.name = { start: sectionStart, read: sectionStart, kept: longName() };
      const { name } = this;
      name.kept.add(stockSlice.call(this, name.read, tokenizer.index));
      name.read = tokenizer.index;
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
    self.attribname = shortName(self.attribname);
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
    const self = this as unknown as Internals;
    const use = this.attribute;
    this.attribute = 'none';
    // An attribute the reader does not use is not kept (nor reported to onattribute, which no reader sets).
    if (use === 'none') {
      self.endIndex = endIndex;
      self.attribvalue = '';
      return;
    }
    if (typeof use === 'object') self.attribvalue = use.value();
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

// A copy of a short string, so that it keeps no chunk it was sliced from reachable.
const copy = (value: string) => value.length > 12 ? (` ${value}`).slice(1) : value;

// A name read in pieces: its first characters, its length and its hash.
type LongName = { add(piece: string): void; name(): string };
const HASH_START = TAG_CHARS - 17;
function longName(): LongName {
  let start = '';
  let length = 0;
  // Two 32-bit FNV-1a hashes, with different offsets.
  let a = 0x811c9dc5;
  let b = 0x050c5d1f;
  return {
    add(piece) {
      if (start.length < TAG_CHARS) start = copy((start + piece).slice(0, TAG_CHARS));
      length += piece.length;
      const lower = piece.toLowerCase();
      for (let i = 0; i < lower.length; i++) {
        const c = lower.charCodeAt(i);
        a = Math.imul(a ^ c, 0x01000193) >>> 0;
        b = Math.imul(b ^ c, 0x01000193) >>> 0;
      }
    },
    name: () => length <= TAG_CHARS ? start
      : `${start.slice(0, HASH_START)}#${a.toString(16).padStart(8, '0')}${b.toString(16).padStart(8, '0')}`,
  };
}
// A name of any length as the parser reports it.
function shortName(value: string): string {
  if (value.length <= TAG_CHARS) return copy(value);
  const kept = longName();
  kept.add(value);
  return kept.name();
}

// htmlparser2's elements that push a foreign context (Parser.ts foreignContextElements and htmlIntegrationElements).
const FOREIGN = new Set(['math', 'svg', 'mi', 'mo', 'mn', 'ms', 'mtext', 'annotation-xml', 'foreignObject', 'desc', 'title']);
type TagInternals = { readTagName(start: number, end: number): string; emitOpenTag(name: string): void };
const stockTag = Parser.prototype as unknown as TagInternals;
Object.defineProperty(ChunkedHtmlParser.prototype, 'readTagName', {
  configurable: true, writable: true,
  value(this: ChunkedHtmlParser, start: number, end: number): string {
    return shortName(stockTag.readTagName.call(this, start, end));
  },
});
Object.defineProperty(ChunkedHtmlParser.prototype, 'emitOpenTag', {
  configurable: true, writable: true,
  value(this: ChunkedHtmlParser, name: string): void {
    stockTag.emitOpenTag.call(this, name);
    const { stack, foreignContext } = this as unknown as Internals;
    if (stack.length <= STACK_DEPTH) return;
    // Drop the outermost element (index 0 is the innermost), and the foreign
    // context it pushed: the outermost one above the base entry.
    const dropped = stack.pop()!;
    if (FOREIGN.has(dropped) && foreignContext.length > 1) foreignContext.splice(foreignContext.length - 2, 1);
  },
});

// Parser.getSlice is private; every slice the parser takes goes through it.
// A held text or a name read across writes is reported as kept; a released
// section (one no reader reads) is ''.
const stockSlice = (Parser.prototype as unknown as Internals).getSlice;
Object.defineProperty(ChunkedHtmlParser.prototype, 'getSlice', {
  configurable: true, writable: true,
  value(this: ChunkedHtmlParser, start: number, end: number): string {
    const self = this as unknown as { held: { start: number; text: string } | null; name: { start: number; read: number; kept: LongName } | null };
    const { held, name } = self;
    if (held && start === held.start) {
      self.held = null;
      return held.text;
    }
    if (name && start === name.start) {
      self.name = null;
      name.kept.add(stockSlice.call(this, name.read, end));
      return name.kept.name();
    }
    if (start < (this as unknown as Internals).bufferOffset) return '';
    return stockSlice.call(this, start, end);
  },
});
