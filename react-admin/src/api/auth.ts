import { anonymousSession, get, post, put, sessionBound } from './client'
import type { LoginCredentials, LoginResponse, User } from '@/types'

export const authApi = {
  login: (credentials: LoginCredentials) =>
    post<LoginResponse>('/v1/admin/auth/login', credentials, anonymousSession()),

  logout: (token: string) =>
    post<{ message: string }>('/v1/admin/auth/logout', undefined, sessionBound(token, { nonInteractive: true })),

  me: (token: string) =>
    get<{ user: User; location_capture?: { event_id: string } | null }>('/v1/admin/auth/me', sessionBound(token)),

  // `challenge` is the one-time proof the password step returned; the server
  // refuses the code without it. A recovery code may stand in for the code.
  verify2fa: (userId: number, code: string, challenge: string, useRecoveryCode = false) =>
    post<LoginResponse>('/v1/admin/auth/2fa/verify', useRecoveryCode
      ? { user_id: userId, recovery_code: code, challenge }
      : { user_id: userId, code, challenge }, anonymousSession()),

  // Staged 2FA rollout: set up two-step sign-in during sign-in (Phase 4C).
  setup2fa: (userId: number, setupToken: string) =>
    post<{ secret_key: string; qr_code_url: string }>('/v1/admin/auth/2fa/setup', { user_id: userId, setup_token: setupToken }, anonymousSession()),

  confirm2faSetup: (userId: number, setupToken: string, code: string) =>
    post<LoginResponse>('/v1/admin/auth/2fa/setup/confirm', { user_id: userId, setup_token: setupToken, code }, anonymousSession()),

  // Re-confirm identity for a privileged action (password, or the 2FA code).
  stepUp: (payload: { password?: string; code?: string }, token: string) =>
    post<{ confirmed_until: string }>('/v1/admin/auth/step-up', payload, sessionBound(token, { nonInteractive: true })),

  // Re-confirm identity with a passkey (Touch ID / Face ID / security key):
  // the server's options for the device, then its signed answer.
  passkeyStepUpOptions: (token: string) =>
    post<{ options: Record<string, unknown> }>('/v1/admin/auth/step-up/passkey/options', undefined, sessionBound(token, { nonInteractive: true })),
  passkeyStepUp: (credential: Record<string, unknown>, token: string) =>
    post<{ confirmed_until: string; passkey: string }>('/v1/admin/auth/step-up/passkey', { credential }, sessionBound(token, { nonInteractive: true })),

  // Release a PIN-locked session.
  unlockWithPin: (pin: string, token: string) =>
    post<{ message: string; unlocked: boolean }>('/v1/admin/auth/pin/unlock', { pin }, sessionBound(token, { nonInteractive: true })),

  regenerateRecoveryCodes: () =>
    post<{ recovery_codes: string[] }>('/v1/admin/auth/2fa/recovery-codes'),

  setTerminalPin: (payload: { pin: string; pin_confirmation: string; current_password: string }) =>
    put<{ message: string; terminal_pin_set: boolean }>('/v1/admin/profile/terminal-pin', payload),

  forgotPassword: (email: string) =>
    post<{ message: string }>('/v1/admin/auth/forgot-password', { email }, anonymousSession()),

  resetPassword: (payload: { token: string; email: string; password: string; password_confirmation: string }) =>
    post<{ message: string }>('/v1/admin/auth/reset-password', payload, anonymousSession()),
}
