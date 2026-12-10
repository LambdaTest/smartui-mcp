import { z } from 'zod/v4';
import { paginate } from '../domain/paging.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';
import { limit, page } from './inputs.js';
import { presentProject } from './present.js';

// A project id: 26 letters and digits, with no spaces.
const PROJECT_ID = /^[0-9A-Za-z]{26}$/;

export const listProjects = defineTool({
  name: 'smartui_list_projects',
  title: 'List SmartUI projects',
  description:
    'List the SmartUI visual testing projects in the account, optionally filtered by a case-insensitive name search ' +
    'or by a project_id. Returns project_id, name, platform, type, baseline_strategy (single_baseline or ' +
    'git_branching: what later builds are compared against), build count and the latest build status. Paged. Read-only.',
  input: z.object({
    search: z.string().trim().min(1).max(200).optional().describe('Part of the project name to match, or a whole project_id'),
    page,
    limit,
  }).strict(),
  hints: READ_ONLY,
  async run(input, { api }) {
    // SmartUI searches projects by name only, so a project id is looked for in the whole list.
    const byName = await api.listProjects(input.search);
    const projects = byName.length === 0 && input.search && PROJECT_ID.test(input.search) ? (await api.listProjects()).filter((project) => project.id === input.search) : byName;
    const { items, page: pageInfo } = paginate(projects, input.page, input.limit);
    const scope = input.search ? ` matching "${input.search}"` : '';
    return {
      summary: `${pageInfo.total} project(s)${scope}; showing ${items.length}.`,
      data: { projects: items.map(presentProject), page: pageInfo },
    };
  },
});
