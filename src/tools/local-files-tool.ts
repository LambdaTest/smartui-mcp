import { z } from 'zod/v4';
import { defineTool } from '../mcp/tool.js';

export const cleanLocalFiles = defineTool({
  name: 'smartui_clean_local_files',
  title: 'Clean up local SmartUI files',
  description:
    'Delete the files this server keeps on this machine that no open review needs: image crops, finished review ' +
    'files and the download cache (downloaded again when needed). Crops and files of a review that still has ' +
    'unjudged groups are kept; finish or reset that review first. Nothing in SmartUI is changed.',
  input: z.object({}).strict(),
  hints: { readOnly: false, destructive: true, idempotent: true, openWorld: false },
  async run(_input, { files }) {
    const report = await files.clean();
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
