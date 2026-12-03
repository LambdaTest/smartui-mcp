import { cleanLocalFiles } from './local-files-tool.js';
import { addRegion, approveScreenshots, proposeRegions, createProject, getAIDiff, getScreenshotRegions, moveToBaseline, rejectScreenshots, removeRegion, runAIDiff } from './action-tools.js';
import type { ToolDefinition } from '../mcp/tool.js';
import { getBuild } from './get-build.js';
import { getChangeEvidence } from './get-change-evidence.js';
import { getCrops } from './get-crops.js';
import { getDiffAreas } from './get-diff-areas.js';
import { getDomChanges } from './get-dom-changes.js';
import { getScreenshotHistory } from './get-screenshot-history.js';
import { listProjects } from './list-projects.js';
import { listScreenshots } from './list-screenshots.js';
import { finishReview, getReviewNext, resetReview, submitReviewFinding } from './review-tools.js';

export const allTools: readonly ToolDefinition[] = [
  listProjects,
  getBuild,
  listScreenshots,
  getDiffAreas,
  getDomChanges,
  getChangeEvidence,
  getCrops,
  getScreenshotHistory,
  getReviewNext,
  submitReviewFinding,
  finishReview,
  resetReview,
  cleanLocalFiles,
  approveScreenshots,
  rejectScreenshots,
  moveToBaseline,
  getScreenshotRegions,
  proposeRegions,
  addRegion,
  removeRegion,
  getAIDiff,
  runAIDiff,
  createProject,
];
