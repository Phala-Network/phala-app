// Node runs `npm run check` on this file as is, so a value import names its file.
import { ServiceError } from "./error-message.ts";
import { UNAVAILABLE_STATE } from "../contracts.generated.ts";
import type { AppState, ConfidentialProfile } from "../contracts";

/**
 * What the window shows when it cannot read the backend's state: the reason
 * the backend or the desktop shell gave, or that it is unavailable. Not the
 * advice of an unexplained failure, which the Overview card already gives.
 */
export function unavailableState(error: unknown): AppState {
  return error instanceof ServiceError && error.message ? { ...UNAVAILABLE_STATE, error: error.message, errorCode: error.code } : UNAVAILABLE_STATE;
}

export function profileIsAvailable(profile: ConfidentialProfile | undefined, state: AppState): boolean {
  return Boolean(profile && profile.credentialSaved && (profile.id !== state.activeProfileId || state.apiKeySaved));
}

export function hasLiveVerification(state: AppState): boolean {
  // The runtime admits a session only after sidecar verification and catalog loading.
  return state.protection.phase === "protected" && state.identity?.trustLevel === "hardware_verified";
}

export function activeProfile(state: AppState): ConfidentialProfile | undefined {
  return state.profiles.find((profile) => profile.id === state.activeProfileId);
}

/**
 * A check's detail without the sentence that repeats its warning, for a view
 * that shows the warning on its own line. The detail joins its sentences with
 * ". " ("WARNING: TCB status … requires attention. TDX quote verified …").
 */
export function detailWithoutWarning(detail: string, warning: string): string {
  return detail.split(". ").filter((sentence) => !sentence.includes(warning)).join(". ");
}
