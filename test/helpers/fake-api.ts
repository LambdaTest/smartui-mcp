import type { Build, BuildScreenshots, DiffBoxes, Project } from '../../src/domain/types.js';
import type { SmartUIApi } from '../../src/smartui/smartui-api.js';

export class FakeSmartUIApi implements SmartUIApi {
  projects: Project[] = [];
  builds = new Map<string, Build>();
  latest: Build | null = null;
  screenshots: BuildScreenshots = { build: { id: '', name: '' }, screenshots: [] };
  diffBoxes = new Map<string, DiffBoxes>();
  readonly diffBoxRequests: string[] = [];

  async listProjects(search?: string): Promise<Project[]> {
    return search ? this.projects.filter((p) => p.name.toLowerCase().includes(search.toLowerCase())) : this.projects;
  }

  async getLatestBuild(): Promise<Build | null> {
    return this.latest;
  }

  async getBuild(_projectId: string, buildId: string): Promise<Build | null> {
    return this.builds.get(buildId) ?? null;
  }

  async getBuildScreenshots(): Promise<BuildScreenshots> {
    return this.screenshots;
  }

  async getDiffBoxes(key: string): Promise<DiffBoxes | null> {
    this.diffBoxRequests.push(key);
    return this.diffBoxes.get(key) ?? null;
  }
}
