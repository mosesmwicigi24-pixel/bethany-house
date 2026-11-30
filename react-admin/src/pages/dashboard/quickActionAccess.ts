/** Presentation gates mirror the corresponding ProtectedRoute in App.tsx.
 * API authorization remains authoritative. Unknown destinations stay hidden.
 */
export const QUICK_ACTION_GATES: Record<string, readonly string[]> = {
    '/production/my-tasks': ['production.worker'],
    '/production': ['production.view'],
    '/production/orders': ['production.view'],
    '/production/wip': ['production.view'],
    '/production/calendar': ['production.view'],
    '/production/qc': ['production.submit_qc', 'production.approve_qc'],
    '/sales/orders': ['orders.view'],
    '/sales/customers': ['customers.view'],
    '/sales/shipments': ['shipment.view'],
    '/pos': ['pos.access'],
    '/inventory/stock-levels': ['inventory.view'],
    '/inventory/materials': ['inventory.view'],
    '/inventory/transfers': ['inventory.view'],
    '/procurement/purchase-orders': ['procurement.view'],
    '/procurement/goods-receipt': ['procurement.view'],
    '/procurement/suppliers': ['procurement.view'],
    '/notifications': ['notifications.view'],
    '/reports': ['reports.executive'],
    '/approvals': ['procurement.approve', 'inventory.approve', 'expenses.approve', 'approvals.finance_sign', 'payments.void', 'payments.reassign', 'payments.approve_international', 'payments.request_void', 'payments.request_reassign', 'procurement.create', 'inventory.adjust', 'inventory.transfer', 'expenses.create', 'products.edit', 'products.edit_cost', 'orders.set_deposit', 'settings.financial_propose', 'settings.pricing_rate_propose'],
    // These routes require a signed-in user but have no additional permission.
    '/comms': [],
    '/settings/profile': [],
};

export function canOpenQuickAction(href: string, can: (permission: string) => boolean): boolean {
    const permissions = QUICK_ACTION_GATES[href];
    return permissions !== undefined && (permissions.length === 0 || permissions.some(can));
}
