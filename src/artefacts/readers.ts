import { parseElementsData, type CapturedElements } from '../domain/elements.js';
import type { DiffBoxes } from '../domain/types.js';
import { diffBoxesDto } from '../smartui/dto.js';
import { parse } from '../smartui/parse.js';
import type { ArtefactStore, RowVersion } from './artefact-store.js';

export async function readDiffBoxes(store: ArtefactStore, key: string, row: RowVersion): Promise<DiffBoxes | null> {
  const raw = await readJson(store, key, row);
  if (raw === null) return null;
  const dto = parse(diffBoxesDto, raw, 'diff boxes');
  return { baseline: dto.baselineDiffs ?? [], current: dto.capturedDiffs ?? [] };
}

export async function readElements(store: ArtefactStore, key: string | null, row: RowVersion): Promise<CapturedElements | null> {
  if (!key) return null;
  const raw = await readJson(store, key, row);
  return raw === null ? null : parseElementsData(raw);
}

async function readJson(store: ArtefactStore, key: string, row: RowVersion): Promise<unknown> {
  const bytes = await store.get(key, row);
  if (!bytes) return null;
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}
