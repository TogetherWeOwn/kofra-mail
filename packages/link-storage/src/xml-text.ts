const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Reads one XML element's text, decoding references once (including numeric references). */
export function xmlText(xml: string, name: string): string | undefined {
  const raw = new RegExp(`<${name}>([^<>]*)</${name}>`).exec(xml)?.[1];
  if (raw === undefined) return undefined;
  let invalid = false;
  const text = raw.replace(/&(?:([A-Za-z]+)|#([0-9]+)|#x([0-9A-Fa-f]+));|&/g, (_match, entity, decimal, hex) => {
    if (entity && Object.hasOwn(named, entity)) return named[entity];
    const code = decimal ? Number(decimal) : hex ? Number.parseInt(hex, 16) : NaN;
    if (code === 9 || code === 10 || code === 13 || (code >= 0x20 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd) ||
        (code >= 0x10000 && code <= 0x10ffff)) return String.fromCodePoint(code);
    invalid = true;
    return '';
  });
  return invalid ? undefined : text;
}
