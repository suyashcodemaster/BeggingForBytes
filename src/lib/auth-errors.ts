// Both callback parameters and provider responses can contain arbitrary text.
export function signInErrorMessage(code?: string) {
  switch (code?.toLowerCase()) {
    case 'service_unavailable':
    case 'internal_server_error':
      return 'Sign-in is temporarily unavailable. Try again in a minute.';
    case 'state_mismatch':
    case 'state_not_found':
    case 'state_invalid':
    case 'please_restart_the_process':
      return 'This sign-in expired or opened in another tab. Choose a provider again and finish in this tab within five minutes.';
    case 'access_denied':
      return 'Sign-in was canceled. Choose a provider below to try again.';
    case 'unable_to_create_user':
      return 'Check that your email is verified with your provider, then try again.';
    case 'email_not_found':
      return 'Your provider did not share an email address. Allow email access and try again.';
    case 'account_not_linked':
    case 'unable_to_link_account':
      return 'Use the same provider you used when you first signed in.';
    default:
      return 'Check your connection, then choose a provider to try again.';
  }
}

// Better Auth includes OAuth state and other request data in some error objects.
// Log fixed categories only, including when the message itself is dynamic.
export function logAuthEvent(level: string, message: string, cause?: unknown) {
  const stateError = cause instanceof Error && 'code' in cause &&
    typeof cause.code === 'string' && cause.code.startsWith('state_');
  if (message === 'State not found' || (message === 'Failed to parse state' && stateError)) {
    console.warn('[auth] Sign-in state rejected.');
  } else if (message === 'Failed to parse state') {
    console.error('[auth] Could not check sign-in state.');
  } else if (message === 'Failed to create verification') {
    console.error('[auth] Could not save sign-in verification.');
  } else if (level === 'error') {
    console.error('[auth] Authentication failed.');
  } else if (level === 'warn') {
    console.warn('[auth] Authentication warning.');
  }
}
