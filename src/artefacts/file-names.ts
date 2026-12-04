// Ids become folder and file names, so anything outside a safe set is replaced.
// A name made only of dots would mean "this folder" or "the folder above" to the file system, so it gets a prefix.
export function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9._-]/g, '_');
  return /^\.*$/.test(cleaned) ? `_${cleaned}` : cleaned;
}
