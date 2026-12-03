import { z } from 'zod/v4';
import type { PageElement } from '../domain/elements.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { buildId, projectId, screenshotId } from './inputs.js';
import { presentScreenshot, variantLabel } from './present.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

const filterText = (what: string) => z.string().trim().min(1).max(200).optional().describe(what);
const pixel = (what: string, min = 0) => z.number().int().min(min).max(100_000).optional().describe(what);

function presentElement(element: PageElement) {
  return {
    element_id: element.elementId,
    tag: element.tag,
    ...(element.attrId ? { id: element.attrId } : {}),
    ...(element.classes.length ? { classes: element.classes } : {}),
    ...(element.text ? { text: element.text } : {}),
    box: element.box,
  };
}

export const getDom = defineTool({
  name: 'smartui_get_dom',
  title: 'Read or search the page elements of a screenshot',
  description:
    'The page elements captured with a screenshot: tag, id, classes, text and position in screenshot pixels. With no ' +
    'filter it lists them in page order; with filters it searches: text (contains, any case), tag, id, class_name, ' +
    'and a rectangle (x, y, width, height) to keep elements that overlap it. Filters combine with "and". Use it to ' +
    'find an element_id for smartui_edit_region or smartui_get_screenshot_history, or to see what is at a place on ' +
    'the page. side picks the current screenshot (default) or its baseline. Uploaded images and Figma screenshots ' +
    'have no page elements. Read-only.',
  input: z
    .object({
      project_id: projectId,
      build_id: buildId,
      screenshot_id: screenshotId,
      side: z.enum(['current', 'baseline']).default('current').describe('The current screenshot or the baseline it was compared with'),
      text: filterText('Keep elements whose text contains this, ignoring case'),
      tag: filterText('Keep elements with this tag, such as button or h1'),
      id: filterText('Keep the element with this id attribute'),
      class_name: filterText('Keep elements that have this class'),
      x: pixel('Left edge of a rectangle, with y, width and height: keep elements that overlap it'),
      y: pixel('Top edge of the rectangle'),
      width: pixel('Width of the rectangle', 1),
      height: pixel('Height of the rectangle', 1),
      page: z.number().int().min(1).max(10_000).default(1).describe('Page of results, starting at 1'),
      limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT).describe(`Elements per page (default ${DEFAULT_LIMIT}, max ${MAX_LIMIT})`),
    })
    .strict(),
  hints: READ_ONLY,
  pageContent: true,
  async run(input, { evidence }) {
    const screenshot = await evidence.findScreenshot({ projectId: input.project_id, buildId: input.build_id, screenshotId: input.screenshot_id });
    const label = `${screenshot.name} (${variantLabel(screenshot)})`;
    const elements = await evidence.elementsOf(screenshot, input.side);
    if (!elements) {
      return {
        summary: `${label}: no page elements were captured for the ${input.side} screenshot.`,
        data: { screenshot: presentScreenshot(screenshot), side: input.side, page_elements_available: false, elements: [] },
      };
    }
    const rect = [input.x, input.y, input.width, input.height];
    const hasRect = rect.every((v) => v !== undefined);
    const needle = input.text?.toLowerCase();
    const tag = input.tag?.toLowerCase();
    const matches = elements.filter(
      (e) =>
        (!needle || e.text.toLowerCase().includes(needle)) &&
        (!tag || e.tag.toLowerCase() === tag) &&
        (!input.id || e.attrId === input.id) &&
        (!input.class_name || e.classes.includes(input.class_name)) &&
        (!hasRect || overlaps(e.box, { x: input.x!, y: input.y!, width: input.width!, height: input.height! })),
    );
    const start = (input.page - 1) * input.limit;
    const shown = matches.slice(start, start + input.limit);
    const filtered = matches.length !== elements.length;
    const more = start + shown.length < matches.length ? ` ${matches.length - start - shown.length} more on the next page.` : '';
    return {
      summary: `${label}: ${filtered ? `${matches.length} of ${elements.length} element(s) match` : `${elements.length} element(s)`}; showing ${shown.length}.${more}`,
      data: {
        screenshot: presentScreenshot(screenshot),
        side: input.side,
        page_elements_available: true,
        total_elements: elements.length,
        matched: matches.length,
        elements: shown.map(presentElement),
        page: { page: input.page, limit: input.limit, has_more: start + shown.length < matches.length },
      },
    };
  },
});

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}
