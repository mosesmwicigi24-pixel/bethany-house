import { Link, useLocation } from 'react-router-dom'
import { clsx } from 'clsx'
import { usePermissions } from '@/hooks/usePermissions'
import { useHomePath, useIsFloorWorker } from '@/hooks/useHomePath'
import { MY_TASKS_PATH } from '@/lib/homePath'
import { useVisualViewport } from '@/lib/useVisualViewport'
import { useAttention } from '@/lib/commsAttention'

/*
 * Mobile app shell: a five-slot bottom tab bar, phone-only (md:hidden).
 *
 * The hub is installed to phones as a PWA, so on a handset it should behave
 * like an app rather than a desktop admin squeezed into 390px. The four
 * destinations below are the ones actually opened every day; everything else
 * stays reachable through "More", which opens the existing drawer rather than
 * duplicating the navigation tree — Sidebar's NAV array remains the single
 * source of truth for navigation and permissions.
 *
 * Tabs the user cannot access are dropped rather than shown-and-refused, and
 * the bar keeps its shape by filling the freed slots (a 3-tab bar looks
 * deliberate; a bar with gaps looks broken).
 *
 * Sits above the iPhone home indicator via env(safe-area-inset-bottom);
 * index.html already sets viewport-fit=cover, which that inset requires.
 *
 * Deliberately NOT position:fixed. It is a flex sibling of <main> inside the
 * content column, so the flex layout reserves its height and the shell's
 * h-screen-safe workaround keeps working — a fixed bar would occlude the last
 * row of every list, which is the exact bug the comment block at the top of
 * AdminLayout documents having been bitten by once already.
 */

interface Tab {
    /** Tabs whose target depends on who is signed in (see visibleTabs). */
    kind?: 'home' | 'production'
    label: string
    href: string
    /** Route prefixes that should light this tab up. */
    match: string[]
    permission?: string
    icon: JSX.Element
}

const TABS: Tab[] = [
    {
        kind: 'home',
        label: 'Home',
        href: '/dashboard',
        match: ['/dashboard'],
        icon: (
            <>
                <path d="M3 10.5 12 3l9 7.5" />
                <path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5" />
            </>
        ),
    },
    {
        label: 'Messages',
        href: '/comms',
        match: ['/comms'],
        icon: (
            <>
                <path d="M21 11.5a8.4 8.4 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.4 8.4 0 0 1-3.8-.9L3 21l1.9-5.7a8.4 8.4 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.4 8.4 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z" />
            </>
        ),
    },
    {
        label: 'Me',
        href: '/me',
        match: ['/me'],
        icon: (
            <>
                <circle cx="12" cy="12" r="9" />
                <path d="M12 7v5l3 2" />
            </>
        ),
    },
    {
        kind: 'production',
        label: 'Production',
        href: '/production/orders',
        match: ['/production'],
        permission: 'production.view',
        icon: (
            <>
                <path d="M3 21h18" />
                <path d="M4 21V9l5 3.5V9l5 3.5V9l5 3.5V21" />
                <path d="M9 21v-3.5h3V21" />
            </>
        ),
    },
    {
        label: 'Orders',
        href: '/sales/online-orders',
        match: ['/sales'],
        permission: 'orders.view',
        icon: (
            <>
                <path d="M6 2 4 6v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V6l-2-4z" />
                <path d="M4 6h16" />
                <path d="M16 10a4 4 0 0 1-8 0" />
            </>
        ),
    },
]

const MORE_ICON = (
    <>
        <path d="M4 7h16M4 12h16M4 17h16" />
    </>
)

// Restrained colour makes each destination easier to recognise while the
// orange background remains reserved for the selected page.
const TAB_COLOURS: Record<string, string> = {
    Home: 'text-[#315d80] bg-[#eaf2f9]',
    'My Tasks': 'text-[#315d80] bg-[#eaf2f9]',
    Messages: 'text-[#236e5a] bg-[#e7f5ef]',
    Me: 'text-[#695294] bg-[#f1edf9]',
    Production: 'text-[#8a5a25] bg-[#fbf1e2]',
    Orders: 'text-[#a23c20] bg-[#fff0e9]',
}

/**
 * Home follows the user's own home page (lib/homePath) instead of a fixed
 * /dashboard some roles cannot open. A floor worker's home IS My Tasks, so
 * their Home tab becomes "My Tasks" and the Production tab — which would
 * open the same screen — is dropped rather than shown twice.
 */
function visibleTabs(can: (p: string) => boolean, home: string, floorWorker: boolean): Tab[] {
    return TABS.flatMap((t): Tab[] => {
        if (t.permission && !can(t.permission)) return []
        if (t.kind === 'home') {
            return floorWorker
                ? [{ ...t, label: 'My Tasks', href: MY_TASKS_PATH, match: [MY_TASKS_PATH] }]
                : [{ ...t, href: home, match: [home] }]
        }
        if (t.kind === 'production' && floorWorker) return []
        return [t]
    })
}

export function BottomTabBar({ onOpenMenu }: { onOpenMenu: () => void }) {
    const { pathname } = useLocation()
    const { can } = usePermissions()
    const { keyboardOpen } = useVisualViewport()
    const home = useHomePath()
    const floorWorker = useIsFloorWorker()

    const visible = visibleTabs(can, home, floorWorker)

    // With the keyboard up the shell is only ~400px tall, and this bar was
    // spending 56px of it plus the home-indicator inset sitting directly over
    // the field being typed into — on the product Pricing tab it cut the Cost
    // Price box in half. Nobody navigates while typing, so stand down until
    // the keyboard closes; the flex column reclaims the height immediately.
    // Unread messages on the Messages tab — red when something has waited
    // on your reply past the escalation time (owner, 2026-11-02).
    const { data: attention } = useAttention()
    const unread    = attention?.totals.unread ?? 0
    const escalated = (attention?.totals.escalated ?? 0) > 0

    if (keyboardOpen) return null

    return (
        <nav
            aria-label="Primary"
            className="md:hidden shrink-0 border-t border-white/80 bg-[#f4f5f2] px-2 pt-1.5
                       pb-[max(0.375rem,env(safe-area-inset-bottom))]"
        >
            <ul className="flex items-stretch overflow-x-auto rounded-[20px] border border-white bg-white p-0.5 shadow-[0_4px_20px_rgba(26,36,30,0.08)]">
                {visible.map((tab) => {
                    const active = tab.match.some(
                        (m) => pathname === m || pathname.startsWith(`${m}/`),
                    )
                    return (
                        <li key={tab.href} className={clsx('flex-1', tab.label === 'Production' ? 'min-w-[54px]' : 'min-w-[44px]')}>
                            <Link
                                to={tab.href}
                                aria-current={active ? 'page' : undefined}
                                className={clsx(
                                    // 56px of tappable height before the safe-area inset —
                                    // comfortably past the 44px minimum target.
                                    'flex h-14 flex-col items-center justify-center gap-0.5 rounded-2xl px-0.5',
                                    'transition-colors',
                                    active ? 'bg-brand-50 text-brand-700' : 'text-surface-600 hover:bg-surface-50',
                                )}
                            >
                                <span className={clsx('relative flex h-7 w-9 items-center justify-center rounded-xl', active ? 'bg-brand-100 text-brand-700' : TAB_COLOURS[tab.label])}>
                                <svg
                                    className="h-5 w-5 transition-colors"
                                    fill="none"
                                    viewBox="0 0 24 24"
                                    stroke="currentColor"
                                    strokeWidth={active ? 2.2 : 1.8}
                                    strokeLinecap="round"
                                    strokeLinejoin="round"
                                    aria-hidden="true"
                                >
                                    {tab.icon}
                                </svg>
                                {tab.href === '/comms' && unread > 0 && (
                                    <span
                                        aria-label={`${unread} unread message${unread === 1 ? '' : 's'}`}
                                        className={clsx(
                                            'absolute -top-1.5 -right-2 min-w-[18px] h-[18px] px-1 rounded-full text-[10px] font-bold leading-[18px] text-center text-white ring-2 ring-white tabular-nums',
                                            escalated ? 'bg-danger-500' : 'bg-brand-500',
                                        )}
                                    >
                                        {unread > 99 ? '99+' : unread}
                                    </span>
                                )}
                                </span>
                                <span
                                    className={clsx(
                                        'whitespace-nowrap text-[10px] leading-none tracking-tight',
                                        active ? 'font-bold' : 'font-medium',
                                    )}
                                >
                                    {tab.label}
                                </span>
                            </Link>
                        </li>
                    )
                })}

                {/* "More" opens the existing drawer — one navigation tree, not two. */}
                <li className="min-w-[44px] flex-1">
                    <button
                        type="button"
                        onClick={onOpenMenu}
                        aria-haspopup="menu"
                        className="flex h-14 w-full flex-col items-center justify-center gap-0.5 rounded-2xl px-0.5
                                   text-surface-600 transition-colors hover:bg-surface-50"
                    >
                        <span className="flex h-7 w-9 items-center justify-center rounded-xl bg-[#edf1f2] text-[#4d6169]">
                        <svg
                            className="h-5 w-5"
                            fill="none"
                            viewBox="0 0 24 24"
                            stroke="currentColor"
                            strokeWidth={1.8}
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            aria-hidden="true"
                        >
                            {MORE_ICON}
                        </svg>
                        </span>
                        <span className="text-[10px] leading-none tracking-tight font-medium">More</span>
                    </button>
                </li>
            </ul>
        </nav>
    )
}
