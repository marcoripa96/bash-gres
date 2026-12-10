import { performance } from "node:perf_hooks";

/**
 * `performance.now`, bound when the module loads: just-bash blocks
 * `globalThis.performance` while a script runs, and the filesystem reads
 * the time from inside its commands (trace durations, the stat cache).
 */
export const monotonicNow: () => number = performance.now.bind(performance);
