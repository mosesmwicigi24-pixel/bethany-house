import { create } from "zustand";

/**
 * Sign-in safety prompts (Phase 4C) that can interrupt any request:
 *
 *   PIN lock   the server holds a clerk's idle session (423 pin_locked) until
 *              the terminal PIN is entered. Every request made meanwhile waits
 *              and is repeated once the session is unlocked.
 *   step-up    a privileged action needs the person to confirm it is them
 *              (403 step_up_required). The request waits for the dialog and is
 *              repeated after a successful confirmation, or fails if cancelled.
 *
 * api/client.ts opens these; PinLockOverlay and StepUpDialog answer them.
 */

/** How the person confirms it's them: a passkey (Touch ID / Face ID / key) when one is enrolled, else the code or the password. */
export type StepUpMethod = "password" | "totp" | "passkey";

interface SecurityPromptState {
    pinLocked: boolean;
    pinPromptId: number | null;
    /** `fallback` is the code-or-password way when `method` is a passkey the device cannot use right now. */
    stepUp: { id: number; method: StepUpMethod; fallback: Exclude<StepUpMethod, "passkey"> } | null;
}

export const useSecurityPrompts = create<SecurityPromptState>(() => ({
    pinLocked: false,
    pinPromptId: null,
    stepUp: null,
}));

type Waiter<T> = { resolve: (v: T) => void; reject: (e: unknown) => void };

let pinWaiters: Waiter<void>[] = [];
let stepUpWaiters: Waiter<boolean>[] = [];
let nextPromptId = 0;
export type SecurityPromptContext = { id: number; token: string };
let pinOwner: SecurityPromptContext | null = null;
let stepUpOwner: SecurityPromptContext | null = null;

// Kept local to avoid a client -> prompt store -> client import cycle.
function currentToken(): string | null {
    try { return localStorage.getItem("bh_admin_token"); } catch { return null; }
}
function sameOwner(a: SecurityPromptContext | null, b: SecurityPromptContext | null): boolean {
    return !!a && !!b && a.id === b.id && a.token === b.token;
}
export function currentPinPrompt(): SecurityPromptContext | null { return pinOwner; }
export function currentStepUpPrompt(): SecurityPromptContext | null { return stepUpOwner; }
export function isCurrentPinPrompt(context: SecurityPromptContext | null): boolean {
    return sameOwner(pinOwner, context) && currentToken() === context?.token;
}
export function isCurrentStepUpPrompt(context: SecurityPromptContext | null): boolean {
    return sameOwner(stepUpOwner, context) && currentToken() === context?.token;
}
const changed = () => ({ reason: "session_changed", message: "Your session changed. Please try again.", errors: {} });

/** Resolves when the session is unlocked; rejects if the person signs out instead. */
export function waitForPinUnlock(expectedToken?: string): Promise<void> {
    const token = expectedToken ?? currentToken();
    if (!token || currentToken() !== token) return Promise.reject(changed());
    if (pinOwner && pinOwner.token !== token) pinUnlockAbandoned(changed());
    if (!pinOwner) pinOwner = { id: ++nextPromptId, token };
    useSecurityPrompts.setState({ pinLocked: true, pinPromptId: pinOwner.id });
    return new Promise<void>((resolve, reject) => pinWaiters.push({ resolve, reject }));
}

export function pinUnlocked(context: SecurityPromptContext): void {
    if (!sameOwner(pinOwner, context)) return;
    if (!isCurrentPinPrompt(context)) { pinUnlockAbandoned(changed()); return; }
    const waiting = pinWaiters;
    pinWaiters = [];
    pinOwner = null;
    useSecurityPrompts.setState({ pinLocked: false, pinPromptId: null });
    waiting.forEach((w) => w.resolve());
}

export function pinUnlockAbandoned(reason: unknown): void {
    const waiting = pinWaiters;
    pinWaiters = [];
    pinOwner = null;
    useSecurityPrompts.setState({ pinLocked: false, pinPromptId: null });
    waiting.forEach((w) => w.reject(reason));
}

/** Resolves true once confirmed, false if the person cancels. */
export function waitForStepUp(method: StepUpMethod, fallback: Exclude<StepUpMethod, "passkey"> = "password", expectedToken?: string): Promise<boolean> {
    const token = expectedToken ?? currentToken();
    if (!token || currentToken() !== token) return Promise.resolve(false);
    if (stepUpOwner && stepUpOwner.token !== token) stepUpFinished(false);
    if (!stepUpOwner) {
        stepUpOwner = { id: ++nextPromptId, token };
        useSecurityPrompts.setState({ stepUp: { id: stepUpOwner.id, method, fallback } });
    }
    return new Promise<boolean>((resolve, reject) => stepUpWaiters.push({ resolve, reject }));
}

export function stepUpFinished(confirmed: boolean, context?: SecurityPromptContext): void {
    if (context && !sameOwner(stepUpOwner, context)) return;
    if (confirmed && (!context || !isCurrentStepUpPrompt(context))) confirmed = false;
    const waiting = stepUpWaiters;
    stepUpWaiters = [];
    stepUpOwner = null;
    useSecurityPrompts.setState({ stepUp: null });
    waiting.forEach((w) => w.resolve(confirmed));
}

/** Signed out: nothing is waiting any more. */
export function resetSecurityPrompts(): void {
    pinUnlockAbandoned({ status: 401, message: "Signed out.", errors: {} });
    stepUpFinished(false);
}
