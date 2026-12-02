import type { z } from 'zod/v4';
import { API_PATH } from '../constants/index.js';
import { ApiError, ErrorCode, NotFoundError } from '../errors.js';
import type { Build, BuildScreenshots, DiffBoxes, Project } from '../domain/types.js';
import type { HttpClient } from '../http/http-client.js';
import { buildListDto, buildScreenshotsDto, diffBoxesDto, projectListDto } from './dto.js';
import { toBuild, toProject, toScreenshot } from './mappers.js';

export interface SmartUIApi {
  listProjects(search?: string): Promise<Project[]>;
  getLatestBuild(projectId: string): Promise<Build | null>;
  getBuild(projectId: string, buildId: string): Promise<Build | null>;
  getBuildScreenshots(projectId: string, buildId: string): Promise<BuildScreenshots>;
  getDiffBoxes(diffBoxesKey: string): Promise<DiffBoxes | null>;
}

export class DesSmartUIApi implements SmartUIApi {
  constructor(private readonly http: HttpClient) {}

  async listProjects(search?: string): Promise<Project[]> {
    const raw = await this.http.json('POST', API_PATH.PROJECTS, { body: search ? { Keyword: search } : {} });
    return (parse(projectListDto, raw, API_PATH.PROJECTS).data ?? []).map(toProject);
  }

  // DES's latestBuild=true means most recently updated and drops the number and date; the list is newest-created first.
  async getLatestBuild(projectId: string): Promise<Build | null> {
    const raw = await this.http.json('GET', API_PATH.BUILDS, { query: { projectId, limit: 1 } });
    const first = parse(buildListDto, raw, API_PATH.BUILDS).data?.[0];
    return first ? toBuild(first) : null;
  }

  async getBuild(projectId: string, buildId: string): Promise<Build | null> {
    const raw = await this.http.json('GET', API_PATH.BUILDS, { query: { projectId, buildId } });
    const builds = parse(buildListDto, raw, API_PATH.BUILDS).data ?? [];
    // DES finds a build by id alone, so the project is checked here.
    const match = builds.find((b) => b.buildId === buildId && (!b.projectId || b.projectId === projectId));
    return match ? toBuild(match) : null;
  }

  async getBuildScreenshots(projectId: string, buildId: string): Promise<BuildScreenshots> {
    const raw = await this.http.json('GET', API_PATH.SCREENSHOTS, { query: { project_id: projectId, build_id: buildId } });
    const dto = parse(buildScreenshotsDto, raw, API_PATH.SCREENSHOTS);
    return {
      build: { id: dto.build?.build_id ?? buildId, name: dto.build?.name ?? '' },
      screenshots: (dto.screenshots ?? []).map(toScreenshot),
    };
  }

  async getDiffBoxes(diffBoxesKey: string): Promise<DiffBoxes | null> {
    let location: string;
    try {
      location = await this.http.redirectLocation(API_PATH.ARTEFACT, { path: Buffer.from(diffBoxesKey).toString('base64url') });
    } catch (error) {
      if (error instanceof ApiError && error.code === ErrorCode.NotFound) return null;
      throw error;
    }
    let bytes: Buffer;
    try {
      bytes = await this.http.downloadSignedUrl(location);
    } catch (error) {
      // A signed link to a missing object answers 403 or 404 from S3.
      if (error instanceof ApiError && (error.status === 403 || error.status === 404)) return null;
      throw error;
    }
    const dto = parse(diffBoxesDto, JSON.parse(bytes.toString('utf8')), 'diff boxes');
    return { baseline: dto.baselineDiffs ?? [], current: dto.capturedDiffs ?? [] };
  }
}

function parse<T extends z.ZodType>(schema: T, raw: unknown, source: string): z.infer<T> {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  throw new ApiError(`Unexpected response from ${source}: ${issue?.path.join('.') || 'root'} ${issue?.message ?? ''}`.trim(), {
    path: source,
  });
}

export function requireFound<T>(value: T | null, message: string, hint?: string): T {
  if (value === null) throw new NotFoundError(message, hint);
  return value;
}
