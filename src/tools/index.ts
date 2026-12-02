import type { ToolDefinition } from '../mcp/tool.js';
import { getBuild } from './get-build.js';
import { getDiffAreas } from './get-diff-areas.js';
import { listProjects } from './list-projects.js';
import { listScreenshots } from './list-screenshots.js';

export const allTools: readonly ToolDefinition[] = [listProjects, getBuild, listScreenshots, getDiffAreas];
