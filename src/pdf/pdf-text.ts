import { getDocumentProxy } from 'unpdf';
import { normalizeText, TEXT_RUN_TAG, type PageElement } from '../domain/elements.js';

// SmartUI renders PDF pages at 300 DPI, and PDF coordinates are in points (72 per inch).
export const PDF_RENDER_SCALE = 300 / 72;

export interface TextRun {
  text: string;
  x: number;
  // Top of the run and its baseline, in page-image pixels from the top-left corner.
  top: number;
  baseline: number;
  width: number;
  height: number;
}

export interface PdfTextReader {
  // The text of one page as elements in page-image pixels; null when the page does not exist or cannot be read.
  pageElements(pdf: Buffer, pageNumber: number): Promise<PageElement[] | null>;
}

export class UnpdfTextReader implements PdfTextReader {
  async pageElements(pdf: Buffer, pageNumber: number): Promise<PageElement[] | null> {
    // The reader takes ownership of the bytes it is given, so it gets a copy.
    const document = await getDocumentProxy(new Uint8Array(pdf));
    try {
      if (pageNumber < 1 || pageNumber > document.numPages) return null;
      const page = await document.getPage(pageNumber);
      const viewport = page.getViewport({ scale: PDF_RENDER_SCALE });
      const [a, b, c, d, e, f] = viewport.transform as number[];
      const content = await page.getTextContent();
      const runs: TextRun[] = [];
      for (const item of content.items) {
        if (!('str' in item) || !item.str.trim()) continue;
        const [, , , , tx, ty] = item.transform as number[];
        const height = item.height * PDF_RENDER_SCALE;
        const baseline = b! * tx! + d! * ty! + f!;
        runs.push({ text: item.str, x: a! * tx! + c! * ty! + e!, top: baseline - height, baseline, width: item.width * PDF_RENDER_SCALE, height });
      }
      return toTextElements(runs);
    } finally {
      await document.loadingTask.destroy();
    }
  }
}

// Runs further apart than this many line heights on one line are separate elements (table cells, columns).
const COLUMN_GAP_HEIGHTS = 2.5;
const SAME_LINE_HEIGHTS = 0.5;
const WORD_GAP_HEIGHTS = 0.15;

// Text runs become elements in reading order: runs on one baseline join into a line, and a wide gap starts a new element.
export function toTextElements(runs: readonly TextRun[]): PageElement[] {
  const lines: TextRun[][] = [];
  for (const run of [...runs].sort((p, q) => p.baseline - q.baseline || p.x - q.x)) {
    const line = lines.find((l) => Math.abs(l[0]!.baseline - run.baseline) <= SAME_LINE_HEIGHTS * Math.max(l[0]!.height, run.height));
    if (line) line.push(run);
    else lines.push([run]);
  }
  const elements: PageElement[] = [];
  for (const line of lines) {
    let group: TextRun[] = [];
    const flush = () => {
      if (group.length > 0) elements.push(toElement(group, elements.length + 1));
      group = [];
    };
    for (const run of line.sort((p, q) => p.x - q.x)) {
      const previous = group[group.length - 1];
      if (previous && run.x - (previous.x + previous.width) > COLUMN_GAP_HEIGHTS * run.height) flush();
      group.push(run);
    }
    flush();
  }
  return elements;
}

function toElement(runs: readonly TextRun[], index: number): PageElement {
  let text = '';
  runs.forEach((run, i) => {
    const previous = runs[i - 1];
    const gap = previous ? run.x - (previous.x + previous.width) : 0;
    text += previous && gap > WORD_GAP_HEIGHTS * run.height && !text.endsWith(' ') ? ` ${run.text}` : run.text;
  });
  const x = Math.min(...runs.map((r) => r.x));
  const y = Math.min(...runs.map((r) => r.top));
  const right = Math.max(...runs.map((r) => r.x + r.width));
  const bottom = Math.max(...runs.map((r) => r.top + r.height));
  return {
    elementId: `/pdf/${TEXT_RUN_TAG}[${index}]`,
    tag: TEXT_RUN_TAG,
    attrId: null,
    classes: [],
    text: normalizeText(text),
    box: { x: round(x), y: round(y), width: round(right - x), height: round(bottom - y) },
    styles: {},
    state: '',
  };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}
