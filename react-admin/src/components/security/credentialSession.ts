import { isCurrentStepUpPrompt, type SecurityPromptContext } from "@/store/security.store";

/** Do not dispatch a credential returned by the OS to a replacement session. */
export async function runSessionPasskey(
    owner: SecurityPromptContext,
    actions: {
        options: (token: string) => Promise<{ options: Record<string, unknown> }>;
        assert: (options: Record<string, unknown>) => Promise<Record<string, unknown>>;
        submit: (credential: Record<string, unknown>, token: string) => Promise<unknown>;
    },
): Promise<boolean> {
    if (!isCurrentStepUpPrompt(owner)) return false;
    const { options } = await actions.options(owner.token);
    if (!isCurrentStepUpPrompt(owner)) return false;
    const credential = await actions.assert(options);
    if (!isCurrentStepUpPrompt(owner)) return false;
    await actions.submit(credential, owner.token);
    return isCurrentStepUpPrompt(owner);
}
