import { z } from 'zod/v4';
import { ID_PATTERN, PAGE } from '../constants/index.js';

const id = (what: string) => z.string().regex(ID_PATTERN, `${what} must be letters, digits, '.', '_', ':' or '-'`);

export const projectId = id('project_id').describe('SmartUI project id, from smartui_list_projects');
export const buildId = id('build_id').describe('Build id, from smartui_get_build');
export const screenshotId = id('screenshot_id').describe('Screenshot id (ss_id), from smartui_list_screenshots');

export const areaIds = z
  .array(z.string().regex(/^a\d{1,4}$/))
  .min(1)
  .max(200)
  .optional()
  .describe('Only these area ids (such as a1, a3) from smartui_get_diff_areas; all areas when left out');

export const page =z.number().int().min(1).max(10_000).default(1).describe('Page number, starting at 1');
export const limit = z
  .number()
  .int()
  .min(1)
  .max(PAGE.MAX_LIMIT)
  .default(PAGE.DEFAULT_LIMIT)
  .describe(`Results per page (default ${PAGE.DEFAULT_LIMIT}, max ${PAGE.MAX_LIMIT})`);
