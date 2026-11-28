import { chmodSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

export function basisEncoderPath() {
    // The npm tarball can leave this binary non-executable. Invoke it directly
    // so encoder failures propagate instead of being swallowed by its JS CLI.
    const command = require('basisu').path;
    if (process.platform !== 'win32') {
        const { mode } = statSync(command);
        if (!(mode & 0o100)) chmodSync(command, mode | 0o100);
    }
    return command;
}
