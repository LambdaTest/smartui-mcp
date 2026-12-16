import { z } from 'zod/v4';
import { paginate } from '../domain/paging.js';
import { byLastUpdate } from '../domain/projects.js';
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
    'or by a project_id. Most recently updated first (updated_at moves when a build starts or the project is changed). ' +
    'Returns project_id, name, platform, type, baseline_strategy (single_baseline or git_branching: what later builds ' +
    'are compared against), build count, the latest build status and updated_at. Paged. Read-only.',
  input: z.object({
    search: z.string().trim().min(1).max(200).optional().describe('Part of the project name to match, or a whole project_id'),
    page,
    limit,
  }).strict(),
  hints: READ_ONLY,
  async run(input, { api }) {
    // SmartUI searches projects by name only, so a project id is looked for in the whole list.
    const byName = await api.listProjects(input.search);
    const byId = byName.projects.length === 0 && input.search !== undefined && PROJECT_ID.test(input.search);
    const list = byId ? await api.listProjects() : byName;
    const projects = byId ? list.projects.filter((project) => project.id === input.search) : list.projects;
    // A project found by id is the whole answer, however much of the list was read.
    const complete = list.complete || (byId && projects.length > 0);
    const { items, page: pageInfo } = paginate(byLastUpdate(projects), input.page, input.limit);
    const scope = input.search ? ` matching "${input.search}"` : '';
    let note = '';
    if (!complete && byId) note = ` SmartUI's project list could only be read in part, so project ${input.search} may still exist; try again, or search by its name.`;
    else if (!complete) {
      const counted = list.totalInAccount === null ? '' : ` of ${list.totalInAccount} in the account`;
      note = ` Only part of the list could be read (${list.projects.length}${counted}): the most recently updated projects. Narrow it with search to reach others.`;
    }
    return {
      summary: `${pageInfo.total} project(s)${scope}; showing ${items.length}.${note}`,
      data: {
        projects: items.map(presentProject),
        // The end of an incomplete list is not the end of the account's projects, so has_more is not claimed false.
        page: complete || pageInfo.has_more ? pageInfo : { ...pageInfo, has_more: null },
        ...(complete ? {} : { complete: false, total_in_account: list.totalInAccount }),
      },
    };
  },
});
