import { z } from 'zod/v4';
import { paginate } from '../domain/paging.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { limit, page } from './inputs.js';
import { presentProject } from './present.js';

export const listProjects = defineTool({
  name: 'smartui_list_projects',
  title: 'List SmartUI projects',
  description:
    'List the SmartUI visual testing projects in the account, optionally filtered by a case-insensitive name search. ' +
    'Returns project_id, name, platform, type, build count and the latest build status. Paged. Read-only.',
  input: z.object({
    search: z.string().trim().min(1).max(200).optional().describe('Part of the project name to match'),
    page,
    limit,
  }).strict(),
  hints: READ_ONLY,
  async run(input, { api }) {
    const projects = await api.listProjects(input.search);
    const { items, page: pageInfo } = paginate(projects, input.page, input.limit);
    const scope = input.search ? ` matching "${input.search}"` : '';
    return {
      summary: `${pageInfo.total} project(s)${scope}; showing ${items.length}.`,
      data: { projects: items.map(presentProject), page: pageInfo },
    };
  },
});
