// How a build's screenshots are compared. Layout mode is chosen per screenshot when it is taken; SmartUI reports the
// layout strategy for a build only when every one of its screenshot names is in layout mode, so a strict or Smart
// Ignore build can still hold layout snapshots.
export type Comparison = 'strict' | 'smart_ignore' | 'layout';

// The comparison a screenshot gets when it is not in layout mode, from the build's stored strategy, as the diff tools
// decide it. A stored "layout" only means every name has some ignore type (images, text, ...), not layout itself.
export function defaultComparison(strategy: string | null | undefined): Comparison {
  return strategy === 'p2p' || strategy === 'strict' ? 'strict' : 'smart_ignore';
}

// The build as a whole: mixed when only some of its screenshot names are in layout mode.
export function buildComparison(strategy: string | null | undefined, modes: { names: string[]; layout: string[] }): Comparison | 'mixed' {
  if (modes.layout.length === 0) return defaultComparison(strategy);
  return modes.layout.length === modes.names.length ? 'layout' : 'mixed';
}
