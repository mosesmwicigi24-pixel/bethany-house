import type { NavGate } from '@/lib/navGate'
// ─── Auth & User ──────────────────────────────────────────────────────────────

export type UserType = 'system' | 'staff' | 'customer'

export interface User {
  id: number
  uuid: string
  first_name: string
  last_name: string
  name: string
  email: string
  phone: string | null
  user_type: UserType
  status: 'active' | 'inactive' | 'suspended'
  outlet_id: number | null
  two_factor_enabled: boolean
  must_setup_2fa: boolean
  email_verified_at: string | null
  created_at: string
  updated_at: string
  outlet?: Outlet
  roles?: Role[]
  permissions?: string[]
  // Sign-in safety (Phase 4C) — sent with the signed-in user (login / me)
  session_policy?: { idle_minutes: number; absolute_minutes: number; on_idle: 'sign_out' | 'pin_lock' } | null
  terminal_pin_set?: boolean
  two_factor_required?: boolean
  recovery_codes_left?: number | null
  /** The named device this session is on (null when the console sent no device key). */
  current_device?: DeviceInfo | null
  // Account lock state (Users screen)
  locked_at?: string | null
  locked_until?: string | null
  lock_reason?: string | null
  /** The most this user may discount at the till / on an order / on a quotation, in percent —
   *  their role's limit (Setup → Discount limits); null = no ceiling (super_admin). */
  discount_cap_percent?: number | null
  /** The global ceiling on promotions, coupons and sale prices this user may set; null = super_admin. */
  promotion_cap_percent?: number | null
  /** The owner account (as a super admin): owner-only actions such as the
   *  maker-checker override on expenses are shown to it alone. */
  is_owner?: boolean
  /** Whose money figures this person sees and for how long (owner, 2026-10-15):
   *  'any' period only for the owner; everyone else sees today, in their range. */
  money_view?: { range: 'business' | 'outlet' | 'team' | 'own' | 'none'; period: 'any' | 'today'; label: string }
  /** The line manager this person reports to (user id), if any. */
  reports_to?: number | null
}

/** A device someone has signed in on (named sign-in devices). */
export interface DeviceInfo {
  id: number
  name: string | null
  kind: string
  kind_label: string
  browser: string | null
  /** "iPhone · Chrome" — what the browser reports. */
  facts: string
  /** "Moses' MacBook (Mac · Chrome)", or the facts when unnamed. */
  label: string
  name_source: 'self' | 'admin' | null
  named_by: string | null
  needs_name: boolean
  /** Per-account association, never a hardware identity or a 2FA bypass. */
  association_status?: 'legacy' | 'pending' | 'accepted' | 'declined'
  association_name?: string | null
}

export interface DeviceRow extends DeviceInfo {
  first_seen: string
  last_seen: string
  active_sessions: number
  is_current: boolean
}

export interface AuthState {
  user: User | null
  token: string | null
  isAuthenticated: boolean
  isLoading: boolean
}

export interface LoginCredentials {
  email: string
  password: string
  remember_me?: boolean
}

export interface LoginResponse {
  message: string
  user: User
  token: string
  requires_2fa?: boolean
  user_id?: number
  challenge?: string
  // Staged 2FA rollout: the role requires 2FA and the account has none yet
  requires_2fa_setup?: boolean
  setup_token?: string
  // Shown once, after 2FA is switched on
  recovery_codes?: string[]
  recovery_codes_left?: number
  location_capture?: { event_id: string } | null
}

// ─── RBAC ─────────────────────────────────────────────────────────────────────

export interface Role {
  id: number
  name: string
  display_name?: string
  description?: string
  guard_name: string
  user_type: UserType
  is_active: boolean
  users_count?: number
  permissions?: Permission[]
}

export interface Permission {
  id: number
  name: string
  display_name?: string
  description?: string
  group?: string
}

// ─── Outlet ───────────────────────────────────────────────────────────────────

export interface Outlet {
  id: number
  name: string
  code: string
  type: 'warehouse' | 'store' | 'outlet'
  address?: string
  city?: string
  phone?: string
  email?: string
  is_active: boolean
  is_default: boolean
  created_at: string
}

// ─── API Response shapes ──────────────────────────────────────────────────────

export interface ApiError {
  message: string
  /** The HTTP status, when there was a response — the retry rule needs it. */
  status?: number
  errors?: Record<string, string[]>
  /**
   * Machine-readable refusal code from the API, when it sends one. Several
   * order endpoints already do — `overpayment`, `reduce_shipping_forbidden`,
   * `already_in_production`, and the line editor's `confirm_paid_change` —
   * and callers need it to tell "ask the user to confirm" apart from "this is
   * never going to be allowed" without string-matching the message.
   */
  reason?: string
  /** The refusal's own fields (e.g. suggested_currency on a 409), when it sent any. */
  detail?: Record<string, unknown>
}

export interface PaginatedResponse<T> {
  data: T[]
  meta: {
    current_page: number
    last_page: number
    per_page: number
    total: number
    from: number
    to: number
  }
  links: {
    first: string | null
    last: string | null
    prev: string | null
    next: string | null
  }
}

// ─── Dashboard ────────────────────────────────────────────────────────────────

export interface DashboardStats {
  total_users: number
  active_users: number
  system_users: number
  staff_users: number
  customers: number
  total_orders?: number
  pending_orders?: number
  today_orders?: number
  total_products?: number
  low_stock_products?: number
  today_sales?: number
}

export interface ActivityItem {
  type: string
  description: string
  user: string
  time: string
}

// ─── Navigation ───────────────────────────────────────────────────────────────

/** The gate fields (permission / anyOfPermissions / allOfPermissions / superAdminOnly) — see lib/navGate. */
export interface NavItem extends NavGate {
  label: string
  href: string
  icon: string
  badge?: string | number
  children?: NavItem[]
}

export interface NavGroup {
  label: string
  items: NavItem[]
}

// ─── Shared UI ────────────────────────────────────────────────────────────────

export type ToastVariant = 'success' | 'error' | 'warning' | 'info'

export interface Toast {
  id: string
  message: string
  variant: ToastVariant
  duration?: number
}

export interface TableColumn<T> {
  key: keyof T | string
  label: string
  sortable?: boolean
  width?: string
  render?: (row: T) => React.ReactNode
}

export interface TableState {
  page: number
  perPage: number
  sortBy: string
  sortDir: 'asc' | 'desc'
  search: string
}
