/** Expected rejection of a user's input, permission check, or stale interaction state (logged at INFO). */
export class UserActionError extends Error {
    override name = 'UserActionError';
}

/** Configuration, environment, command ownership conflict, or missing Bot permission issue requiring operator attention (logged at WARN). */
export class ConfigurationError extends Error {
    override name = 'ConfigurationError';
}
