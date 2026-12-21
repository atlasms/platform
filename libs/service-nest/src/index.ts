// @atlas/service-nest — the shell every Nest service runs in (ADR-0014).
export { createServiceApp, problemOfError, type ServiceShellOptions } from './shell.ts';
export { callerOf, CallerOf, Correlation, INTERNAL_HEADERS, type Caller } from './caller.ts';
