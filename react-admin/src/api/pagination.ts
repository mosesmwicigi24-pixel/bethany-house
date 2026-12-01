export type PaginationMeta = { total: number; current_page: number; last_page: number };

/** Laravel paginators may return metadata either at the top level or in meta. */
export function paginationMeta(result: { meta?: PaginationMeta } & Partial<PaginationMeta>): PaginationMeta | undefined {
    if (result.meta) return result.meta;
    if (typeof result.total !== "number" || typeof result.last_page !== "number") return undefined;
    return { total: result.total, current_page: result.current_page ?? 1, last_page: result.last_page };
}
