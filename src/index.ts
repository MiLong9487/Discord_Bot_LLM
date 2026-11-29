import 'dotenv/config';
import { startBot } from './app/bootstrap.js';
import logger, { logOperationError } from './shared/logging/index.js';

void startBot().catch(error => {
    logOperationError(error, logger);
    process.exitCode = 1;
});
