// Ids become folder and file names, so anything outside a safe set is replaced.
export function safeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, '_');
}
