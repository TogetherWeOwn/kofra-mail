import { caseRand, pick, type Rand } from '../../../../workers/mail-content/test-rust/sanitise-gen.ts';

export interface BenignMail {
  index: number;
  family: string;
  raw: Uint8Array<ArrayBuffer>;
  verdict: 'none' | 'spam' | 'suspicious' | 'phishing';
  /** Text the frame must hold, in order. */
  kept: string[];
  /** How many of `kept` the sender hides, such as a preheader. */
  hidden: number;
  /** Text inside elements the sanitiser removes. */
  dropped: string[];
  links: string[];
  inlineImages: number;
  dataImages: number;
  remoteImages: string[];
  /** Remote images set in CSS. */
  remoteBackgrounds: string[];
}

const languages = [
  { charsets: ['utf-8', 'us-ascii', 'windows-1252'], dir: 'ltr', text: ['Lunch moved to 12:30', 'Q&A notes from R&D', 'Keep 5 < 6 and 8 > 7', 'Put <draft> in the title', 'She said "see you soon"', "It's ready; total: $1,204.50", 'Terms © 2026 — “as agreed”…'] },
  { charsets: ['utf-8', 'iso-8859-1', 'windows-1252'], dir: 'ltr', text: ['Réunion à 14 h, côté façade', 'Größenänderung für Straße 12', 'Mañana a las 9, ¿te va bien?'] },
  { charsets: ['utf-8', 'iso-8859-2', 'windows-1250'], dir: 'ltr', text: ['Zażółć gęślą jaźń', 'Příští schůzka v úterý'] },
  { charsets: ['utf-8', 'windows-1251', 'koi8-r'], dir: 'ltr', text: ['Встреча перенесена на вторник', 'Счёт за декабрь'] },
  { charsets: ['utf-8', 'windows-1256'], dir: 'rtl', text: ['تم تأكيد موعدك يوم الثلاثاء', 'شكرا لك'] },
  { charsets: ['utf-8', 'windows-1255'], dir: 'rtl', text: ['הפגישה אושרה ליום שלישי', 'תודה רבה'] },
  { charsets: ['utf-8', 'shift_jis', 'euc-jp', 'iso-2022-jp'], dir: 'ltr', text: ['会議は火曜日に変更されました', 'ご確認ください'] },
  { charsets: ['utf-8', 'gb18030', 'gbk'], dir: 'ltr', text: ['会议改到星期二', '发票已附上'] },
  { charsets: ['utf-8', 'big5'], dir: 'ltr', text: ['會議改到星期二', '發票已附上'] },
  { charsets: ['utf-8', 'euc-kr'], dir: 'ltr', text: ['회의가 화요일로 변경되었습니다', '감사합니다'] },
  { charsets: ['utf-8'], dir: 'ltr', text: ['Happy birthday 🎂 from all of us 👩‍👩‍👧', 'See you at the café ☕'] },
] as const;

const encoders = new Map<string, Map<string, number[]>>();
function encoder(charset: string): Map<string, number[]> {
  let table = encoders.get(charset);
  if (table) return table;
  encoders.set(charset, table = new Map());
  const decoder = new TextDecoder(charset === 'iso-2022-jp' ? 'euc-jp' : charset);
  const add = (...bytes: number[]) => {
    const char = decoder.decode(Uint8Array.from(bytes));
    if ([...char].length === 1 && char !== '\ufffd' && !table.has(char)) table.set(char, bytes);
  };
  for (let byte = 0; byte < (charset === 'us-ascii' ? 0x80 : 0x100); byte++) add(byte);
  if (/^(?:gb|big5|euc|shift|iso-2022)/.test(charset)) for (let lead = 0x81; lead < 0xff; lead++) for (let trail = 0x40; trail < 0xff; trail++) add(lead, trail);
  return table;
}

function encodeText(text: string, charset: string): Buffer {
  if (charset === 'utf-8') return Buffer.from(text);
  const table = encoder(charset);
  const jis = charset === 'iso-2022-jp';
  const bytes: number[] = [];
  let wide = false;
  for (const char of text) {
    const code = table.get(char);
    if (!code) throw new Error(`${charset} has no ${char}`);
    if (jis && wide !== code.length > 1) {
      wide = !wide;
      bytes.push(0x1b, ...(wide ? [0x24, 0x42] : [0x28, 0x42]));
    }
    for (const byte of code) bytes.push(jis ? byte & 0x7f : byte);
  }
  if (wide) bytes.push(0x1b, 0x28, 0x42);
  return Buffer.from(bytes);
}

const CRLF = '\r\n';
const pixel = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const fold = (text: string) => text.replace(/.{76}(?=.)/g, `$&${CRLF}`);
const chance = (rand: Rand, p: number) => rand() < p;
const count = (rand: Rand, min: number, max: number) => min + Math.floor(rand() * (max - min + 1));
const times = (n: number, make: (i: number) => string) => Array.from({ length: n }, (_, i) => make(i)).join('');

function quotedPrintable(bytes: Buffer): string {
  let line = '', out = '';
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 13 && bytes[i + 1] === 10) {
      out += line.replace(/[ \t]$/, (end) => (end === ' ' ? '=20' : '=09')) + CRLF;
      line = '';
      i++;
      continue;
    }
    const unit = byte === 61 || byte < 32 || byte > 126 ? `=${byte.toString(16).toUpperCase().padStart(2, '0')}` : String.fromCharCode(byte);
    if (line.length + unit.length > 75) { out += `${line}=${CRLF}`; line = ''; }
    line += unit;
  }
  return out + line;
}

type Part = { headers: string[]; body: Buffer };
const join = (headers: string[], body: Buffer): Buffer => Buffer.concat([Buffer.from(headers.join(CRLF) + CRLF + CRLF), body]);

class Draft {
  kept: string[] = []; hidden = 0; dropped: string[] = []; links: string[] = [];
  dataImages = 0; remoteImages: string[] = []; remoteBackgrounds: string[] = []; inline: string[] = []; files: Part[] = [];
  readonly index: number; readonly rand: Rand; readonly charset: string; readonly dir: string;
  readonly phrases: readonly string[];
  private serial = 0;

  constructor(index: number, rand: Rand) {
    const language = pick(rand, languages);
    this.index = index; this.rand = rand;
    this.charset = pick(rand, language.charsets); this.dir = language.dir; this.phrases = language.text;
  }
  unique(text: string) { return `${text} [${this.index}.${this.serial++}]`; }
  escape(text: string) {
    const known = this.charset === 'utf-8' ? undefined : encoder(this.charset);
    return Array.from(text, (char, i) => {
      if (char === '<') return pick(this.rand, ['&lt;', '&lt;', '&#60;']);
      if (char === '>') return pick(this.rand, ['&gt;', '>', '&#x3E;']);
      if (char === '&') return pick(this.rand, ['&amp;', '&amp;', '&#38;', /[a-z\d#]/.test(text[i + 1] ?? '') ? '&amp;' : '&']);
      if (char === '"') return pick(this.rand, ['"', '&quot;']);
      if (char === '©') return pick(this.rand, ['&copy;', '&#169;']);
      return known && !known.has(char) ? `&#${char.codePointAt(0)};` : char;
    }).join('');
  }
  say(text = pick(this.rand, this.phrases)) {
    const line = this.unique(text);
    this.kept.push(line);
    return this.escape(line);
  }
  hide(text?: string) { this.hidden++; return this.say(text); }
  drop(text: string) {
    const line = this.unique(text);
    this.dropped.push(line);
    return this.escape(line);
  }
  link(label?: string, extra = '') {
    const url = pick(this.rand, [`https://news.sender.example/r/${this.index}?id=${this.serial}&utm_source=mail`, `http://sender.example/orders/${this.index}#item-${this.serial}`, `mailto:team+${this.index}@sender.example?subject=Hello%20there`]);
    this.links.push(url);
    return `<a href="${url.replaceAll('&', pick(this.rand, ['&amp;', '&']))}"${extra}>${this.say(label)}</a>`;
  }
  remote(attributes = '') {
    const url = `https://images.sender.example/${this.index}/${this.remoteImages.length}.png?w=600&v=2`;
    this.remoteImages.push(url);
    return `<img src="${url.replaceAll('&', '&amp;')}"${attributes}>`;
  }
  cid(attributes = '') {
    const id = pick(this.rand, [`image00${this.inline.length + 1}.png@01DC7A3B.${this.index.toString(16).toUpperCase()}`, `ii_${this.index}_${this.inline.length}`, `photo%2B${this.inline.length}.${this.index}@sender.example`]);
    this.inline.push(decodeURIComponent(id));
    return `<img src="cid:${id}"${attributes}>`;
  }
  background() {
    const url = `https://images.sender.example/${this.index}/background.png`;
    this.remoteBackgrounds.push(url);
    return `url(${url})`;
  }
  data(attributes = '') { this.dataImages++; return `<img src="data:image/png;base64,${pixel}"${attributes}>`; }

  text(subtype: string, value: string, parameters = ''): Part {
    const bytes = encodeText(value, this.charset);
    const ascii = bytes.every((byte) => byte < 0x80) && value.split(CRLF).every((line) => line.length < 900);
    const encoding = pick(this.rand, ascii ? ['7bit', 'quoted-printable', 'base64'] : ['quoted-printable', 'base64', 'base64']);
    const label = pick(this.rand, [this.charset, this.charset.toUpperCase(), `"${this.charset}"`]);
    return {
      headers: [`Content-Type: text/${subtype}; charset=${label}${parameters}`, `Content-Transfer-Encoding: ${encoding}`],
      body: encoding === 'base64' ? Buffer.from(fold(bytes.toString('base64'))) : encoding === 'quoted-printable' ? Buffer.from(quotedPrintable(bytes)) : bytes,
    };
  }
  multipart(subtype: string, parts: Part[]): Part {
    const boundary = pick(this.rand, [`----=_Part_${this.index}_${this.serial++}_`, `_000_${this.index}_${this.serial++}_sender_`, `00000000000${this.index}b${this.serial++}f`]);
    return {
      headers: [`Content-Type: multipart/${subtype}; boundary="${boundary}"`],
      body: Buffer.concat([...parts.flatMap(({ headers, body }) => [Buffer.from(`--${boundary}${CRLF}`), join(headers, body), Buffer.from(CRLF)]), Buffer.from(`--${boundary}--${CRLF}`)]),
    };
  }
  file(type: string, name: string, body: string, disposition = 'attachment'): void {
    this.files.push({ headers: [`Content-Type: ${type}`, `Content-Disposition: ${disposition}; filename="${name}"`, 'Content-Transfer-Encoding: base64'], body: Buffer.from(fold(Buffer.from(body).toString('base64'))) });
  }
}

const paragraph = (d: Draft) => `<p style="margin:0 0 12px;line-height:1.5">${d.say()}</p>${CRLF}`;
const page = (head: string, body: string) => `<!DOCTYPE html>${CRLF}<html lang="en"><head><meta http-equiv="Content-Type" content="text/html"><meta name="viewport" content="width=device-width">${head}</head>${CRLF}<body style="margin:0;background-color:#f4f4f4">${body}</body></html>`;

// Add only what ordinary senders produce, never markup written to defeat a control.
const families: Record<string, (d: Draft) => string> = {
  reply(d) {
    const quote = (depth: number): string => `<div class="gmail_quote"><div dir="ltr" class="gmail_attr">${d.say('Casey Example')} wrote:<br></div><blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex"><div dir="auto">${d.say()}</div>${depth ? quote(depth - 1) : ''}</blockquote></div>`;
    return `<div dir="${d.dir}">${d.say()}<div><br></div><div>${d.link()}</div>${times(count(d.rand, 0, 4), () => `<div>${d.say()}</div>`)}</div><br>${quote(count(d.rand, 0, 6))}`;
  },
  office(d) {
    const style = `<style><!--${CRLF}/* Font Definitions */${CRLF}@font-face {font-family:"Cambria Math"; panose-1:2 4 5 3 5 4 6 3 2 4;}${CRLF}p.MsoNormal, li.MsoNormal {margin:0in; font-size:11.0pt; font-family:"Calibri",sans-serif;}${CRLF}@page WordSection1 {size:8.5in 11.0in; margin:1.0in;}${CRLF}div.WordSection1 {page:WordSection1;}${CRLF}--></style><!--[if gte mso 9]><xml><o:shapedefaults v:ext="edit" spidmax="1026" /></xml><![endif]-->`;
    return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns="http://www.w3.org/TR/REC-html40"><head><meta name=Generator content="Microsoft Word 15 (filtered medium)">${style}</head><body lang=EN-US link="#0563C1" vlink="#954F72"><div class=WordSection1>`
      + times(count(d.rand, 1, 5), () => `<p class=MsoNormal><span style='color:#1F497D'>${d.say()}<o:p></o:p></span></p><p class=MsoNormal><o:p>&nbsp;</o:p></p>${CRLF}`)
      + times(count(d.rand, 0, 3), (i) => `<p class=MsoListParagraph style='text-indent:-.25in;mso-list:l0 level1 lfo1'><![if !supportLists]><span style='mso-list:Ignore'>${i + 1}.<span style='font:7.0pt "Times New Roman"'>&nbsp;&nbsp; </span></span><![endif]>${d.say()}<o:p></o:p></p>`)
      + `<p class=MsoNormal>${d.cid(' border=0 width=96 height=48 style=\'width:1.0in;height:.5in\' alt="Company logo"')}<o:p></o:p></p></div></body></html>`;
  },
  newsletter(d) {
    const head = `<title>${d.drop('December offers')}</title><link rel="stylesheet" href="https://fonts.sender.example/css?family=Inter"><style type="text/css">@import url("https://fonts.sender.example/inter.css");${CRLF}body, td { font-family: Inter, Arial, sans-serif; } a.button { display: inline-block; padding: 12px 24px; background: #1a73e8; color: #fff; }${CRLF}@media only screen and (max-width: 480px) { .column { display: block !important; width: 100% !important; } }</style>`;
    return page(head, `<div style="display:none;max-height:0;overflow:hidden">${d.hide()}</div><table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#f4f4f4"><tr><td align="center">`
      + `<table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff ${d.background()} no-repeat"><tr><td>${d.remote(' width="600" alt="Banner" style="display:block" border="0"')}</td></tr>`
      + times(count(d.rand, 1, 8), () => `<tr><td class="column" width="50%" valign="top" style="padding:16px">${d.remote(' width="120" height="80" alt=""')}<h2 style="font-size:18px">${d.say()}</h2>${paragraph(d)}${d.link(undefined, ' class="button" target="_blank"')}</td></tr>${CRLF}`)
      + `<tr><td style="font-size:11px;color:#777">${d.say()} | ${d.link('Unsubscribe')}</td></tr></table></td></tr></table>${d.remote(' width="1" height="1" alt="" style="display:none"')}`);
  },
  receipt(d) {
    const order = `<script type="application/ld+json">{"@context":"https://schema.org","@type":"Order","orderNumber":"${d.drop('A')}","acceptedOffer":{"price":"12.00"}}</script>`;
    return page(order, `${d.data(' width="64" height="64" alt="Shop"')}<h1>${d.say()}</h1><table border="0" width="100%" cellspacing="0" cellpadding="6"><thead><tr><th align="left">${d.say('Item')}</th><th align="right">${d.say('Price')}</th></tr></thead><tbody>`
      + times(count(d.rand, 1, 12), (i) => `<tr style="background-color:${i % 2 ? '#fff' : '#fafafa'}"><td>${d.say()}</td><td align="right">${d.say(`$${count(d.rand, 1, 999)}.00`)}</td></tr>`)
      + `</tbody><tfoot><tr><td colspan="2" align="right"><strong>${d.say('Total')}</strong></td></tr></tfoot></table><hr>${d.link()}`);
  },
  invitation(d) {
    d.file('text/calendar; charset=utf-8; method=REQUEST', 'invite.ics', `BEGIN:VCALENDAR${CRLF}VERSION:2.0${CRLF}METHOD:REQUEST${CRLF}BEGIN:VEVENT${CRLF}UID:${d.index}@sender.example${CRLF}DTSTART:20261224T090000Z${CRLF}SUMMARY:Planning${CRLF}END:VEVENT${CRLF}END:VCALENDAR${CRLF}`);
    return page('', `<table cellpadding="8" style="border:1px solid #dadce0;border-radius:8px"><tr><td colspan="2" style="background-image:${d.background()}"><h2>${d.say()}</h2></td></tr><tr><td>${d.say('When')}</td><td>${d.say()}</td></tr><tr><td>${d.say('Where')}</td><td>${d.say()}</td></tr></table><p>${d.link('Yes')} ${d.link('No')} ${d.link('Maybe')}</p>`);
  },
  photos(d) {
    return `<div dir="${d.dir}">${paragraph(d)}${times(count(d.rand, 1, 6), () => `<div>${d.cid(' alt="Photo" style="max-width:100%;height:auto"')}<br><i>${d.say()}</i></div>`)}</div>`;
  },
  code(d) {
    return page('', `${paragraph(d)}<pre style="background:#f6f8fa;padding:12px"><code>${times(count(d.rand, 2, 20), (i) => `<span style="color:${i % 2 ? '#22863a' : '#b31d28'}">${d.say(pick(d.rand, ['+ <div class="row">&amp;</div>', '- if (a < b && c > d) return "x";', '  const list = items.map(item => item.id);']))}</span>${CRLF}`)}</code></pre><p>${d.link('View it on the site')}</p>`);
  },
  builder(d) {
    return page(`<script>window.dataLayer = window.dataLayer || []; window.dataLayer.push({ event: 'open' });</script><base target="_blank">`,
      `<svg width="24" height="24" viewBox="0 0 24 24"><title>${d.drop('Logo')}</title><circle cx="12" cy="12" r="10"></circle></svg><section><h1 onclick="return true">${d.say()}</h1>${paragraph(d)}</section><video width="320" controls poster="https://images.sender.example/poster.png"><source src="https://images.sender.example/clip.mp4" type="video/mp4">${d.drop('Watch the clip')}</video>`
      + `<iframe width="320" height="180" title="Map" src="https://maps.sender.example/embed?q=office"></iframe><article>${paragraph(d)}<button type="button">${d.drop('Shop now')}</button> ${d.link()}</article><noscript><img height="1" width="1" src="https://images.sender.example/pixel.gif" alt=""></noscript><footer>${d.say()}</footer>`);
  },
  survey(d) {
    return page('', `${paragraph(d)}<form action="https://forms.sender.example/answer" method="post"><label>${d.drop('How was your visit?')}</label><input type="radio" name="score" value="5"><select name="store"><option>${d.drop('Main Street')}</option></select><textarea name="note">${d.drop('Anything else')}</textarea><input type="submit" value="Send"></form><p>${d.link('Answer on the web')}</p>${paragraph(d)}`);
  },
  untidy(d) {
    return `<FONT COLOR=navy SIZE=2 face=Arial>${d.say()}</FONT><BR><b><i>${d.say()}</b></i><p>${d.say()}<p align=center>${d.say()}<ul><li>${d.say()}<li>${d.say()}</ul></div><br/><table><tr><td>${d.say()}<td nowrap>${d.say()}</table><center>${d.link()}</center><img alt="No source" width=10>${times(count(d.rand, 0, 5), () => `<P>${d.say()}`)}`;
  },
  archive(d) {
    return page('<style>p { color: #222; }</style>', times(count(d.rand, 150, 400), () => paragraph(d)));
  },
  plain() { return ''; },
};
const names = Object.keys(families);

export function benignMail(seed: number, index: number): BenignMail {
  const rand = caseRand(seed, index);
  const d = new Draft(index, rand);
  // `archive` messages are up to 100 times larger, so they take one slot in 50.
  const family = index % 50 === 49 ? 'archive' : names.filter((name) => name !== 'archive')[index % (names.length - 1)];
  let content: Part;
  if (family === 'plain') {
    const known = d.charset === 'utf-8' ? undefined : encoder(d.charset);
    const phrases = [...d.phrases.filter((phrase) => !known || [...phrase].every((char) => known.has(char))), 'See https://sender.example/a?b=1&c=2', 'a < b && c > d', '<b>not bold</b> &amp; literal'];
    const lines = Array.from({ length: count(rand, 1, 30) }, (_, i) => `${i % 4 === 3 ? '> ' : ''}${d.unique(pick(rand, phrases))}`);
    d.kept.push(...lines);
    content = d.text('plain', lines.join(CRLF) + CRLF);
  } else {
    const html = d.text('html', families[family](d));
    const images = d.inline.map((id, i): Part => ({ headers: [`Content-Type: image/png; name="image${i}.png"`, `Content-ID: <${id}>`, `Content-Disposition: inline; filename="image${i}.png"`, 'Content-Transfer-Encoding: base64'], body: Buffer.from(fold(pixel)) }));
    content = images.length ? d.multipart('related', [html, ...images]) : html;
    if (chance(rand, 0.8)) content = d.multipart('alternative', [{ headers: ['Content-Type: text/plain; charset=utf-8'], body: Buffer.from(`Plain copy of message ${index}`) }, content]);
  }
  if (chance(rand, 0.15)) d.file('application/pdf', `report-${index}.pdf`, '%PDF-1.4 synthetic');
  if (d.files.length) content = d.multipart('mixed', [content, ...d.files]);
  const headers = [`From: Casey Example <casey@sender.example>`, 'To: Alex Morgan <alex@example.com>', `Subject: Message ${index}`, `Message-ID: <${index}.${seed}@sender.example>`, 'Date: Tue, 22 Dec 2026 09:00:00 +0000', 'MIME-Version: 1.0'];
  return {
    index, family, raw: new Uint8Array(join([...headers, ...content.headers], content.body)),
    verdict: pick(rand, [...Array<'none'>(17).fill('none'), 'spam', 'suspicious', 'phishing'] as const),
    kept: d.kept, hidden: d.hidden, dropped: d.dropped, links: d.links, inlineImages: d.inline.length, dataImages: d.dataImages, remoteImages: d.remoteImages, remoteBackgrounds: d.remoteBackgrounds,
  };
}
