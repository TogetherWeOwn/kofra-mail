import { Parser, type Handler } from 'htmlparser2';

// htmlparser2 12.0.0 (pinned) keeps every written chunk until a later event
// slices past it, and builds each name and attribute value whole. Per element,
// the stock parser also keeps every attribute and the open-tag stack, whose
// operations take time in its depth.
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
// below STACK_DEPTH open elements (browsers nest at most 512 deep).
export const TAG_CHARS = 64;
export const STACK_DEPTH = 1024;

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
  private cdata: { start: number; read: number; kept: Kept } | null = null;
  private held: { start: number; text: string } | null = null;
  private name: { start: number; read: number; kept: LongName } | null = null;
  private longForm: string | null = null;
  private readonly seed = crypto.getRandomValues(new Uint32Array(2));
  private readonly tracked: ReadonlySet<string>;
  private readonly dropped = new Map<string, number>();
  private droppedAny = false;
  private readonly separating: ReadonlySet<string>;
  private ghost: string | null = null;
  constructor(cbs: Partial<Handler>, use: (name: string, tag: string) => AttributeUse, textChars = Infinity,
    tracked: ReadonlySet<string> = new Set(), separating: ReadonlySet<string> = new Set()) {
    super(cbs, { decodeEntities: true });
    this.use = use;
    this.textChars = textChars;
    this.tracked = tracked;
    this.separating = separating;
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
      // it is a comment).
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
      // are never sliced.
      const { state: decoding, consumed } = tokenizer.entityDecoder;
      if (!(decoding === NUMERIC_DECIMAL ? consumed > 2 : decoding === NUMERIC_HEX && consumed > 3)) return;
      const { entityStart, baseState } = tokenizer;
      if (sectionStart < entityStart) {
        if (baseState === TEXT || baseState === IN_SPECIAL_TAG) self.ontext(sectionStart, entityStart);
        else this.onattribdata(sectionStart, entityStart);
        tokenizer.sectionStart = entityStart;
      }
    } else if (NAMES.has(state) && sectionStart >= 0) {
      if (this.name?.start !== sectionStart) this.name = { start: sectionStart, read: sectionStart, kept: longName(this.seed) };
      const { name } = this;
      name.kept.add(stockSlice.call(this, name.read, tokenizer.index));
      name.read = tokenizer.index;
    } else if (!(sectionStart < 0 || UNSLICED.has(state) || this.unread(state))) return;
    while (self.buffers.length > 1) self.shiftBuffer();
  }

  private unread(state: number): boolean {
    if (state === IN_SPECIAL_COMMENT) return !this.comments;
    // A comment, or CDATA: in HTML content it is reported as a comment (in
    // foreign content as text).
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
    this.longForm = null;
    super.onattribname(start, endIndex);
    const self = this as unknown as Internals;
    self.attribname = this.reported(self.attribname, start, endIndex);
    this.attribute = this.use(self.attribname, self.tagname);
  }

  private reported(lowered: string, start: number, end: number): string {
    const form = this.longForm;
    this.longForm = null;
    if (form) return form;
    if (end - start <= TAG_CHARS) return copy(lowered);
    const kept = longName(this.seed);
    kept.add(stockSlice.call(this, start, end));
    return kept.form();
  }

  onopentagname(start: number, endIndex: number): void {
    super.onopentagname(start, endIndex);
    const { stack, foreignContext } = this as unknown as Internals;
    if (stack.length <= STACK_DEPTH) return;
    // Index 0 is the innermost; the dropped element's foreign context is the outermost above the base entry.
    const dropped = stack.pop()!;
    if (FOREIGN.has(dropped) && foreignContext.length > 1) foreignContext.splice(foreignContext.length - 2, 1);
    if (this.tracked.has(dropped)) this.dropped.set(dropped, (this.dropped.get(dropped) ?? 0) + 1);
    this.droppedAny = true;
  }

  onclosetag(start: number, endIndex: number): void {
    const self = this as unknown as Internals & ParserInternals;
    const name = self.readTagName(start, endIndex);
    self.endIndex = endIndex;
    if (this.droppedAny && !self.isVoidElement(name) && !self.stack.includes(name)) {
      const { ghost } = this;
      while (self.stack.length) {
        if (this.separating.has(self.stack[0])) this.ghost = self.stack[0];
        self.popElement(true);
      }
      const own = this.dropped.get(name) ?? 0;
      this.dropped.delete(name);
      for (const [element, count] of this.dropped) {
        if (this.separating.has(element)) this.ghost = element;
        for (let i = 0; i < count; i++) self.cbs.onclosetag?.(element, true);
      }
      for (let i = 0; i < own; i++) self.cbs.onclosetag?.(name, i < own - 1);
      if (own && this.separating.has(name)) this.ghost = name;
      this.dropped.clear();
      if (ghost) self.cbs.onclosetag?.(ghost, true);
      closeTag.call(this, name, endIndex);
      return;
    }
    closeTag.call(this, name, endIndex);
  }

  onend(): void {
    const self = this as unknown as Internals & ParserInternals;
    if (self.cbs.onclosetag) {
      self.endIndex = self.startIndex;
      for (const element of self.stack) self.cbs.onclosetag(element, true);
      self.stack.length = 0;
      for (const [element, count] of this.dropped) for (let i = 0; i < count; i++) self.cbs.onclosetag(element, true);
      this.dropped.clear();
    }
    self.cbs.onend?.();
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
    if (use === 'none') {
      self.endIndex = endIndex;
      self.attribvalue = '';
      return;
    }
    if (typeof use === 'object') self.attribvalue = use.value();
    super.onattribend(quote, endIndex);
  }
}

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

type LongName = { add(piece: string): void; length: number; raw: string; form(): string };
const HASH_START = TAG_CHARS - 17;
// A-Z folded to a-z (and nothing else, unlike toLowerCase, whose
// result depends on the characters around).
const foldAZ = (value: string) => value.replace(/[A-Z]+/g, upper => upper.toLowerCase());
function longName(seed: Uint32Array): LongName {
  let a = seed[0];
  let b = seed[1] ^ 0x5bd1e995;
  const kept = {
    length: 0, raw: '',
    add(piece: string) {
      if (kept.raw.length <= TAG_CHARS) kept.raw = copy((kept.raw + piece).slice(0, TAG_CHARS + 1));
      kept.length += piece.length;
      for (let i = 0; i < piece.length; i++) {
        let c = piece.charCodeAt(i);
        if (c >= 0x41 && c <= 0x5a) c += 0x20;
        a = Math.imul(a ^ c, 0x01000193) >>> 0;
        b = Math.imul(b ^ c, 0x01000193) >>> 0;
      }
    },
    form() {
      const h = (x: number) => (Math.imul(x ^ kept.length, 0x01000193) >>> 0).toString(16).padStart(8, '0');
      return `${foldAZ(kept.raw.slice(0, HASH_START))}#${h(a)}${h(b)}`;
    },
  };
  return kept;
}

// htmlparser2's elements that push a foreign context (Parser.ts foreignContextElements and htmlIntegrationElements).
const FOREIGN = new Set(['math', 'svg', 'mi', 'mo', 'mn', 'ms', 'mtext', 'annotation-xml', 'foreignObject', 'desc', 'title']);
type ParserInternals = {
  cbs: Partial<Handler>; startIndex: number; htmlMode: boolean;
  readTagName(start: number, end: number): string; isVoidElement(name: string): boolean;
  popElement(implied: boolean): void; emitOpenTag(name: string): void; closeCurrentTag(isOpenImplied: boolean): void;
};
const stockTag = Parser.prototype as unknown as ParserInternals;
Object.defineProperty(ChunkedHtmlParser.prototype, 'readTagName', {
  configurable: true, writable: true,
  value(this: ChunkedHtmlParser, start: number, end: number): string {
    const self = this as unknown as { longForm: string | null; reported(lowered: string, start: number, end: number): string };
    self.longForm = null;
    return self.reported(stockTag.readTagName.call(this, start, end), start, end);
  },
});
// Parser.onclosetag after its name is read (htmlparser2 12.0.0).
function closeTag(this: ChunkedHtmlParser, name: string, endIndex: number): void {
  const self = this as unknown as Internals & ParserInternals;
  if (!self.isVoidElement(name)) {
    const pos = self.stack.indexOf(name);
    if (pos !== -1) {
      for (let index = 0; index < pos; index++) self.popElement(true);
      self.popElement(false);
    } else if (self.htmlMode && name === 'p') {
      self.emitOpenTag('p');
      self.closeCurrentTag(true);
    }
  } else if (self.htmlMode && name === 'br') {
    self.cbs.onopentagname?.('br');
    self.cbs.onopentag?.('br', {}, true);
    self.cbs.onclosetag?.('br', false);
  }
  self.startIndex = endIndex + 1;
}

// Parser.getSlice is private; every slice the parser takes goes through it.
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
      if (name.kept.length <= TAG_CHARS) return name.kept.raw;
      (this as unknown as { longForm: string | null }).longForm = name.kept.form();
      return (this as unknown as { longForm: string }).longForm;
    }
    if (start < (this as unknown as Internals).bufferOffset) return '';
    return stockSlice.call(this, start, end);
  },
});
