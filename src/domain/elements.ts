import { z } from 'zod/v4';
import type { Box } from './types.js';

export interface PageElement {
  elementId: string;
  tag: string;
  attrId: string | null;
  classes: string[];
  text: string;
  box: Box;
  styles: Record<string, string>;
  state: string;
}

// Tag of an element that is a run of text from a PDF page: its size is its text, and it has no styles or state.
export const TEXT_RUN_TAG = 'text';

export interface CapturedElements {
  elements: PageElement[];
}

const MAX_TEXT = 300;

const rawBox = z.object({ x: z.number().nullish(), y: z.number().nullish(), width: z.number().nullish(), height: z.number().nullish() });
const rawElement = z.object({
  elementId: z.string().nullish(),
  tagName: z.string().nullish(),
  id: z.string().nullish(),
  classes: z.union([z.array(z.string()), z.string()]).nullish(),
  textContent: z.string().nullish(),
  box: rawBox.nullish(),
  styles: z.object({ relevant: z.record(z.string(), z.unknown()).nullish() }).nullish(),
  formState: z.unknown().optional(),
  elementState: z.unknown().optional(),
  mediaContent: z.unknown().optional(),
});
const rawCapture = z.object({ rect: rawBox.nullish() }).nullish();
// Older captures are a bare element array; v1 wraps the elements with the captured page region.
const rawElementsData = z.union([z.array(z.unknown()), z.object({ capture: rawCapture, elements: z.array(z.unknown()) })]);

export function parseElementsData(raw: unknown): CapturedElements {
  const parsed = rawElementsData.safeParse(raw);
  if (!parsed.success) return { elements: [] };
  const nodes = Array.isArray(parsed.data) ? parsed.data : parsed.data.elements;
  const capture = Array.isArray(parsed.data) ? null : parsed.data.capture;
  const origin = captureOrigin(capture?.rect);
  const elements: PageElement[] = [];
  for (const node of nodes) {
    const element = toElement(node, origin);
    if (element) elements.push(element);
  }
  return { elements };
}

function toElement(node: unknown, origin: { x: number; y: number }): PageElement | null {
  const parsed = rawElement.safeParse(node);
  if (!parsed.success || !parsed.data.elementId || !parsed.data.box) return null;
  const { x, y, width, height } = parsed.data.box;
  if (!width || !height || width <= 0 || height <= 0) return null;
  const data = parsed.data;
  return {
    elementId: parsed.data.elementId,
    tag: (data.tagName ?? '').toLowerCase(),
    attrId: data.id || null,
    classes: classList(data.classes),
    text: normalizeText(data.textContent),
    // Boxes are page coordinates; the screenshot shows the page from the capture origin.
    box: { x: (x ?? 0) - origin.x, y: (y ?? 0) - origin.y, width, height },
    styles: stringValues(data.styles?.relevant),
    state: JSON.stringify([data.formState ?? null, data.elementState ?? null, data.mediaContent ?? null]),
  };
}

function captureOrigin(rect: z.infer<typeof rawBox> | null | undefined): { x: number; y: number } {
  if (!rect || !rect.width || !rect.height || rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
  return { x: rect.x ?? 0, y: rect.y ?? 0 };
}

export function normalizeText(text: string | null | undefined): string {
  return (text ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
}

function stringValues(record: Record<string, unknown> | null | undefined): Record<string, string> {
  if (!record) return {};
  return Object.fromEntries(Object.entries(record).map(([key, value]) => [key, String(value)]));
}

export function depth(elementId: string): number {
  return elementId.split('/').length;
}

export function isAncestor(ancestorId: string, elementId: string): boolean {
  return elementId.startsWith(`${ancestorId}/`);
}

function classList(value: string[] | string | null | undefined): string[] {
  const list = Array.isArray(value) ? value : (value ?? '').split(/\s+/);
  return list.map((c) => c.trim()).filter(Boolean);
}
