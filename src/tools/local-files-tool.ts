import { z } from 'zod/v4';
import { InvalidInputError } from '../errors.js';
import { defineTool } from '../mcp/tool.js';
import { buildId, projectId } from './inputs.js';

export const cleanLocalFiles = defineTool({
  name: 'smartui_clean_local_files',
  title: 'Clean up local SmartUI files',
  description:
    'Delete files this server keeps on this machine. With no input: everything no open review needs (image crops, ' +
    'finished review files and the download cache, which is downloaded again when needed); reviews that still have ' +
    'unjudged groups are kept. With project_id and build_id: the saved review of that build with its findings and ' +
    'crops, so the next smartui_get_review_next plans it from scratch. Nothing in SmartUI is changed.',
  input: z
    .object({
      project_id: projectId.optional().describe('With build_id: delete the saved review of that build instead of cleaning up'),
      build_id: buildId.optional().describe('With project_id: the build whose saved review is deleted'),
    })
    .strict(),
  hints: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
  write: {
    local: true,
    // Cleaning up never touches a review that is still open. Deleting one build's review does, so that asks first.
    async describe(input, { review }) {
      if (!input.project_id || !input.build_id) return null;
      const saved = await review.savedAll(input.project_id, input.build_id);
      const judged = saved.reduce((sum, file) => sum + file.groups.filter((g) => g.finding !== null).length, 0);
      const groups = saved.reduce((sum, file) => sum + file.groups.length, 0);
      if (judged === 0) return null;
      const count = saved.length > 1 ? `the ${saved.length} saved reviews` : 'the saved review';
      return `Delete ${count} of build "${saved[0]?.buildName || input.build_id}": ${judged} of ${groups} change group(s) have findings, and they are removed with their crops. Nothing in SmartUI changes.`;
    },
  },
  async run(input, { files, review, evidence }) {
    if (input.project_id || input.build_id) {
      if (!input.project_id || !input.build_id) throw new InvalidInputError('Give project_id and build_id together, or neither.');
      const removed = await review.reset(input.project_id, input.build_id);
      return { summary: removed ? `Deleted the saved review of build ${input.build_id}.` : `There was no saved review of build ${input.build_id}.`, data: { deleted: removed } };
    }
    const report = await files.clean();
    evidence.forgetAll();
    const kept = report.keptReviews.length > 0 ? ` Kept ${report.keptReviews.length} open review(s) and their crops.` : '';
    return {
      summary: `Freed ${formatBytes(report.bytesFreed)}: ${report.cropFolders} crop folder(s), ${report.reviewFiles} finished review(s), ${report.cacheFiles} cached file(s).${kept}`,
      data: {
        bytes_freed: report.bytesFreed,
        removed: { crop_folders: report.cropFolders, review_files: report.reviewFiles, cache_files: report.cacheFiles },
        kept_reviews: report.keptReviews.map((r) => ({ project_id: r.projectId, build_id: r.buildId, build_name: r.buildName, reviewed: r.reviewed, total: r.total })),
      },
    };
  },
});

function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
