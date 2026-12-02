export interface PageInfo {
  page: number;
  limit: number;
  total: number;
  has_more: boolean;
}

export function paginate<T>(items: readonly T[], page: number, limit: number): { items: T[]; page: PageInfo } {
  const start = (page - 1) * limit;
  return {
    items: items.slice(start, start + limit),
    page: { page, limit, total: items.length, has_more: start + limit < items.length },
  };
}
