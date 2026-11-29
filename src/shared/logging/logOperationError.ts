import defaultLogger, { type AppLogger } from './logger.js';
import { ConfigurationError, UserActionError } from './operationErrors.js';

/**
 * Unclassified failures stay ERROR with stack; never infer log severity from error message text.
 */
export function logOperationError(error: unknown, log: AppLogger = defaultLogger): void {
    if (error instanceof UserActionError) {
        log.info(error.message);
    } else if (error instanceof ConfigurationError) {
        log.warn(error.message);
    } else {
        log.error(error);
    }
}
