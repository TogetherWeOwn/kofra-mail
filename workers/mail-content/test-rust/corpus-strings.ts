// Every string of the shared corpus that can reach the URL and CSS code: attribute values, <style> text, url()
// arguments and href/src values, raw and entity-decoded. Both differential tests run all of them.
import { decodeAttribute } from '../src/urls.ts';
import { vectors } from '../test/corpus.ts';

export function corpusStrings(): string[] {
  const found = new Set<string>();
  for (const vector of vectors) {
    found.add(vector.html);
    for (const url of [...(vector.anchorUrls ?? []), ...(vector.imageUrls ?? [])]) found.add(url);
    for (const match of vector.html.matchAll(/[\s/]([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) found.add(match[2] ?? match[3] ?? '');
    for (const match of vector.html.matchAll(/<style[^>]*>([^]*?)<\/style/gi)) found.add(match[1]);
    for (const match of vector.html.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"'()]+))/gi)) found.add(match[1] ?? match[2] ?? match[3]);
    for (const match of vector.html.matchAll(/(?:href|src)\s*=\s*([^\s>"']+)/gi)) found.add(match[1]);
  }
  const strings = new Set<string>();
  for (const value of found) {
    strings.add(value);
    const decoded = decodeAttribute(value);
    if (decoded !== undefined) strings.add(decoded);
    strings.add(value.trim());
  }
  return [...strings];
}
