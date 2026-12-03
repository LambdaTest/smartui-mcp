import type { ChangeLabel } from './classify.js';
import type { Area, DiffSource } from './types.js';

export interface ComparisonHint {
  kind: 'use_smart_ignore' | 'use_layout_comparison';
  reason: string;
  how: Record<string, unknown>;
}

export interface HintInput {
  source: DiffSource;
  screenshotName: string;
  labels: readonly ChangeLabel[];
  areas: readonly Area[];
  image: { width: number; height: number } | null;
}

// One shifted block makes strict comparison box everything below it.
const LARGE_AREA_FRACTION = 0.25;
const MIN_DYNAMIC_CHANGES = 3;
const DYNAMIC_SHARE = 0.6;

export function comparisonHints(input: HintInput): ComparisonHint[] {
  const hints: ComparisonHint[] = [];
  const knockOns = input.labels.filter((l) => l === 'knock_on').length;
  const largest = input.image ? Math.max(0, ...input.areas.map((a) => (a.rect.width * a.rect.height) / (input.image!.width * input.image!.height))) : 0;
  if (input.source === 'strict' && (knockOns > 0 || largest > LARGE_AREA_FRACTION)) {
    const why = knockOns > 0 ? `${knockOns} element(s) only moved because another element was inserted, removed or resized` : `one changed area covers ${Math.round(largest * 100)}% of the screenshot`;
    hints.push({
      kind: 'use_smart_ignore',
      reason: `This build uses strict comparison, which reports every pixel a layout shift moved: ${why}.`,
      how: {
        config_file: '.smartui.json',
        add: { smartIgnore: true },
        snippet: '"smartIgnore": true',
        effect: 'A top-level key of the SmartUI config the tests run with. Content that only shifted is no longer counted; it applies from the next build run with that config.',
      },
    });
  }
  const real = input.labels.filter((l) => l !== 'knock_on');
  const dynamic = real.filter((l) => l === 'dynamic_candidate').length;
  if (dynamic >= MIN_DYNAMIC_CHANGES || (dynamic >= 2 && dynamic / real.length >= DYNAMIC_SHARE)) {
    const options = { ignoreType: ['layout'] };
    hints.push({
      kind: 'use_layout_comparison',
      reason: `${dynamic} change(s) are values that differ between runs (prices, dates, times, counts); layout comparison checks the page's structure instead of its content.`,
      how: {
        snapshot_options: options,
        snippet: `await smartuiSnapshot(page, ${JSON.stringify(input.screenshotName)}, ${JSON.stringify(options)});`,
        effect: 'Only for snapshots taken with a SmartUI SDK. Text, image and colour changes are no longer compared on this snapshot; elements added to or removed from the layout still are.',
      },
    });
  }
  return hints;
}
