import { Link } from "react-router-dom";
import { usePermissions } from "@/hooks/usePermissions";

/** Carry the current text without placing customer contact details in the URL. */
export function SearchAllSalesLink({ search }: { search?: string }) {
    const { canAny } = usePermissions();
    if (!canAny("orders.view", "quotations.view")) return null;
    return <Link to="/sales/search" state={{ salesSearch: search?.trim() ?? "" }} className="inline-flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline">
        Search all sales and documents <span aria-hidden="true">→</span>
    </Link>;
}
