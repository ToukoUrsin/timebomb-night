// Why a repo failed: "infrastructure" (the machine, the network, a registry or a cache let it down; worth a retry once
// that is fixed) or "code" (its own install or suite; never retried).
import { hasInstallFallback } from './detect.ts';
import type { JobRecord } from './ledger.ts';

/** Said after an install error when its fallbacks were tried too: another retry would only repeat them. */
export const AFTER_FALLBACKS = 'after the install fallbacks';

export type FailureClass = 'infrastructure' | 'code';

/** Errors that say nothing about the repo's code. */
const INFRASTRUCTURE: Array<[what: string, pattern: RegExp]> = [
  ['no disk space', /\bENOSPC\b|No space left on device/i],
  ['out of memory', /\bENOMEM\b|heap out of memory|Cannot allocate memory/i],
  ['network error', /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/],
  ['registry error', /\bE5\d\d\b|\b5\d\d (?:Internal Server Error|Bad Gateway|Service Unavailable|Gateway Time-?out)\b/i],
  ['npm cache integrity error', /\bEINTEGRITY\b|integrity checksum failed/i],
  ['git clone failed', /\bgit clone failed\b/],
];

/** What kind of infrastructure failure `error` is ("no disk space", ...), or undefined for a failure of the code. */
export function infrastructureReason(error: string): string | undefined {
  return INFRASTRUCTURE.find(([, pattern]) => pattern.test(error))?.[0];
}

export const classifyFailure = (error: string): FailureClass => (infrastructureReason(error) ? 'infrastructure' : 'code');

/** The class of a failed job: the stored one, else from its error (older records); a crash quarantine is infrastructure. */
export function failureOf(job: JobRecord | undefined): FailureClass | undefined {
  if (job?.status !== 'failed') return undefined;
  const stored = job.detail?.failure;
  if (stored === 'infrastructure' || stored === 'code') return stored;
  return job.detail?.quarantined === true ? 'infrastructure' : classifyFailure(String(job.detail?.error ?? ''));
}

/**
 * An install that failed before its fallback existed (src/detect.ts installFallback): stored as a code failure, but a
 * retry now gets around it.
 */
export function fixableInstall(job: JobRecord | undefined): boolean {
  const error = String(job?.detail?.error ?? '');
  return job?.status === 'failed' && error.startsWith('install failed') && !error.includes(AFTER_FALLBACKS) && hasInstallFallback(error);
}

/** Why a failed job could not be set up tonight, in a few words, for the report. */
export function failureReason(job: JobRecord): string {
  if (job.detail?.quarantined === true) return 'crashed the crew';
  return infrastructureReason(String(job.detail?.error ?? '')) ?? 'infrastructure error';
}
