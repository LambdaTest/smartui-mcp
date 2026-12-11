import { cleanLocalFiles } from './local-files-tool.js';
import { aiSummaryAction } from './ai-summary-tools.js';
import { createProject, editRegion, getAIDiff, getScreenshotRegions, proposeRegions, runAIDiff, setScreenshotStatus } from './action-tools.js';
import type { ToolDefinition } from '../mcp/tool.js';
import { getBuild } from './get-build.js';
import { getChangeEvidence } from './get-change-evidence.js';
import { getCrops } from './get-crops.js';
import { getDiffAreas } from './get-diff-areas.js';
import { getDom } from './get-dom.js';
import { getDomChanges } from './get-dom-changes.js';
import { checkSetup } from './check-setup.js';
import { getSetupGuide } from './get-setup-guide.js';
import { getScreenshotHistory } from './get-screenshot-history.js';
import { listProjects } from './list-projects.js';
import { listScreenshots } from './list-screenshots.js';
import { finishReview, getReviewNext, submitReviewFinding } from './review-tools.js';

export const allTools: readonly ToolDefinition[] = [
  listProjects,
  getBuild,
  listScreenshots,
  getDiffAreas,
  getDomChanges,
  getDom,
  getChangeEvidence,
  getCrops,
  getScreenshotHistory,
  getReviewNext,
  submitReviewFinding,
  finishReview,
  cleanLocalFiles,
  setScreenshotStatus,
  getScreenshotRegions,
  proposeRegions,
  editRegion,
  getAIDiff,
  runAIDiff,
  aiSummaryAction,
  createProject,
  getSetupGuide,
  checkSetup,
];
