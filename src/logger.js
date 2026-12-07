const stamp = () => new Date().toISOString();

function createLogger({ verbose = false } = {}) {
    return {
        debug: (...args) => { if (verbose) console.log(stamp(), '[DEBUG]', ...args); },
        info: (...args) => console.log(stamp(), '[INFO]', ...args),
        warn: (...args) => console.warn(stamp(), '[WARN]', ...args),
        error: (...args) => console.error(stamp(), '[ERROR]', ...args),
    };
}

module.exports = { createLogger };
