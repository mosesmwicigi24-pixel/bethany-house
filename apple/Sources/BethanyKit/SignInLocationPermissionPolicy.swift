import Foundation

/// A sign-in permission request is made only once per install. An expired
/// Allow Once grant or an interrupted request must not cause repeated prompts.
public enum SignInLocationPermissionPolicy {
    public static func shouldRequest(authorizationUndetermined: Bool, requestedPreviously: Bool) -> Bool {
        authorizationUndetermined && !requestedPreviously
    }
}
