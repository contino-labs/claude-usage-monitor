import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as https from 'https';
import { execSync } from 'child_process';
import { QuotaBucket, UsageData, UsageLimit } from './types';

const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const CLIENT_NAME = 'claude-usage-monitor';
const BETA_HEADER = 'oauth-2025-04-20';
/** Guard against a nonsense header locking the status bar for days. */
const MAX_RETRY_AFTER_S = 6 * 60 * 60;

interface Credentials {
	claudeAiOauth?: {
		accessToken?: string;
		expiresAt?: number;
	};
}

/** One stored sign-in, read from a credentials file or the macOS Keychain. */
export interface StoredCredential {
	accessToken: string;
	/** Epoch milliseconds; undefined when the store does not record it. */
	expiresAt?: number;
}

/**
 * Carries the server's own `retry-after` so the caller can wait exactly as
 * long as it is told. Polling before that point keeps the rate limit window
 * saturated, which is how a single 429 turns into a permanent lockout.
 */
export class UsageHttpError extends Error {
	constructor(
		message: string,
		readonly statusCode: number | undefined,
		readonly retryAfterMs: number | null,
	) {
		super(message);
		this.name = 'UsageHttpError';
	}
}

/**
 * Node sends no User-Agent of its own, and an unidentified caller appears to
 * land in a much tighter rate limit bucket on this endpoint. Name ourselves
 * honestly: this is not Claude Code and must not pretend to be.
 */
let userAgent = CLIENT_NAME;

/** Called once at activation with the version from the extension manifest. */
export function setUserAgent(version: string): void {
	const clean = version.trim();
	userAgent = clean ? `${CLIENT_NAME}/${clean}` : CLIENT_NAME;
}

/**
 * Marker in a 429 message naming when the extension will try again. The status
 * bar and the panel rewrite these messages, and read it back with
 * {@link retryAtFromMessage} so the wait survives that rewrite.
 */
export const RETRY_AT_PREFIX = 'Retry at ';

function formatClock(at: Date): string {
	return at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

/** The clock time out of a 429 message, or null when the API did not say. */
export function retryAtFromMessage(message: string): string | null {
	const at = message.match(/Retry at ([^.]+)\./);
	return at ? at[1] : null;
}

/** `retry-after` is either a delta in seconds or an HTTP date. Both are valid. */
function parseRetryAfter(raw: string | string[] | undefined): number | null {
	if (typeof raw !== 'string' || !raw.trim()) { return null; }
	const seconds = Number(raw.trim());
	if (Number.isFinite(seconds)) {
		if (seconds < 0) { return null; }
		return Math.min(seconds, MAX_RETRY_AFTER_S) * 1000;
	}
	const at = Date.parse(raw);
	if (Number.isNaN(at)) { return null; }
	const ms = at - Date.now();
	if (ms <= 0) { return null; }
	return Math.min(ms, MAX_RETRY_AFTER_S * 1000);
}

/**
 * Mirrors the Claude Code extension's own config dir resolution:
 * CLAUDE_CONFIG_DIR env var, otherwise ~/.claude
 */
function getClaudeConfigDir(): string {
	const envDir = process.env.CLAUDE_CONFIG_DIR;
	if (envDir) {
		return envDir;
	}
	return path.join(os.homedir(), '.claude');
}

function toCredential(accessToken: unknown, expiresAt: unknown): StoredCredential | null {
	if (typeof accessToken !== 'string' || !accessToken) { return null; }
	return {
		accessToken,
		expiresAt: typeof expiresAt === 'number' && Number.isFinite(expiresAt) ? expiresAt : undefined,
	};
}

function readCredentialFile(): StoredCredential | null {
	const credPath = path.join(getClaudeConfigDir(), '.credentials.json');
	try {
		const creds: Credentials = JSON.parse(fs.readFileSync(credPath, 'utf-8'));
		return toCredential(creds.claudeAiOauth?.accessToken, creds.claudeAiOauth?.expiresAt);
	} catch {
		return null; // file missing or unreadable
	}
}

function readKeychainCredential(): StoredCredential | null {
	if (process.platform !== 'darwin') { return null; }
	try {
		const json = execSync(
			"security find-generic-password -s 'Claude Code-credentials' -w",
			{ timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] },
		).toString().trim();
		const parsed = JSON.parse(json);
		// Keychain output: { claudeAiOauth: { accessToken, refreshToken, expiresAt } }
		// Older format: { accessToken, refreshToken, expiresAt }
		const oauth = parsed?.claudeAiOauth ?? parsed;
		return toCredential(oauth?.accessToken, oauth?.expiresAt);
	} catch {
		return null;
	}
}

/** A token the store says is still valid; an unknown expiry does not count. */
function isLive(c: StoredCredential, now: number): boolean {
	return c.expiresAt !== undefined && c.expiresAt > now;
}

/** The one that lapses later; a known expiry beats an unknown one; a tie keeps `a`. */
function laterOf(a: StoredCredential, b: StoredCredential): StoredCredential {
	if (a.expiresAt === undefined) { return b.expiresAt === undefined ? a : b; }
	if (b.expiresAt === undefined) { return a; }
	return b.expiresAt > a.expiresAt ? b : a;
}

/**
 * Chooses the token to send from every store that had one, in the order given.
 *
 * Claude Code keeps its sign-in in the macOS Keychain on newer versions, and a
 * leftover `.credentials.json` can outlive it holding an expired token. Taking
 * the file whenever it had any token sent that dead token on every poll (HTTP
 * 401 for days) while the Keychain held a live one. So: an unexpired token
 * wins, and among those the one that expires last. With none unexpired, the
 * latest-expiring one is still returned so the 401 path keeps its hints.
 */
export function pickAccessToken(candidates: Array<StoredCredential | null>, now: number = Date.now()): string | null {
	const found = candidates.filter((c): c is StoredCredential => c !== null);
	if (found.length === 0) { return null; }
	const live = found.filter((c) => isLive(c, now));
	const unexpired = live.length > 0 ? live : found.filter((c) => c.expiresAt === undefined);
	const pool = unexpired.length > 0 ? unexpired : found;
	return pool.reduce(laterOf).accessToken;
}

function readAccessToken(): string | null {
	const now = Date.now();
	const file = readCredentialFile();
	// A file token known to be live is the common case; no need to shell out.
	if (file && isLive(file, now)) { return file.accessToken; }
	return pickAccessToken([file, readKeychainCredential()], now);
}

function httpsGet(url: string, headers: Record<string, string>): Promise<string> {
	return new Promise((resolve, reject) => {
		const req = https.get(url, { headers }, (res) => {
			let body = '';
			res.on('data', (chunk: Buffer) => (body += chunk.toString()));
			res.on('end', () => {
				if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
					resolve(body);
				} else {
					reject(new UsageHttpError(
						`HTTP ${res.statusCode}: ${body}`,
						res.statusCode,
						parseRetryAfter(res.headers['retry-after']),
					));
				}
			});
		});
		req.on('error', reject);
		req.setTimeout(8000, () => {
			req.destroy(new Error('Request timed out'));
		});
	});
}

function parseQuotaBucket(raw: { utilization: number; resets_at: string } | null) {
	if (!raw) { return null; }
	return { utilization: raw.utilization, resetsAt: raw.resets_at };
}

/**
 * Parse the newer `limits` array generically — no hardcoded model names.
 * Skips malformed entries instead of throwing so one bad entry can't blank
 * every bar. Note: entries are rendered regardless of `is_active` (the
 * scoped per-model entries report is_active: false while still meaningful).
 */
function parseLimits(raw: unknown): UsageLimit[] {
	if (!Array.isArray(raw)) { return []; }
	const limits: UsageLimit[] = [];
	for (const e of raw) {
		if (!e || typeof e !== 'object') { continue; }
		const entry = e as Record<string, unknown>;
		if (typeof entry.percent !== 'number' || !isFinite(entry.percent)) { continue; }
		const scope = (entry.scope ?? null) as { model?: { display_name?: unknown }; surface?: unknown } | null;
		limits.push({
			kind:      typeof entry.kind === 'string' ? entry.kind : 'unknown',
			group:     typeof entry.group === 'string' ? entry.group : null,
			percent:   entry.percent,
			severity:  typeof entry.severity === 'string' ? entry.severity : null,
			resetsAt:  typeof entry.resets_at === 'string' && entry.resets_at ? entry.resets_at : null,
			isActive:  entry.is_active === true,
			modelName: typeof scope?.model?.display_name === 'string' ? scope.model.display_name : null,
			surface:   typeof scope?.surface === 'string' ? scope.surface : null,
		});
	}
	return limits;
}

/**
 * Backward-compat shim: on accounts where a legacy window field is null but
 * the equivalent `limits` entry exists, synthesize a QuotaBucket from it so
 * the status bar (which reads fiveHour/sevenDay) keeps working.
 */
function bucketFromLimit(limits: UsageLimit[], kind: string): QuotaBucket | null {
	const l = limits.find((x) => x.kind === kind && x.resetsAt !== null && x.modelName === null);
	if (!l) { return null; }
	return { utilization: l.percent, resetsAt: l.resetsAt! };
}

export async function fetchUsageData(): Promise<UsageData> {
	const token = readAccessToken();
	if (!token) {
		const credPath = path.join(getClaudeConfigDir(), '.credentials.json');
		const macNote = process.platform === 'darwin' ? ' and macOS Keychain (Claude Code-credentials)' : '';
		throw new Error(`No OAuth token found. Looked in: ${credPath}${macNote}. Make sure you are logged in to Claude Code.`);
	}

	let body: string;
	try {
		body = await httpsGet(USAGE_URL, {
			'Authorization': `Bearer ${token}`,
			'Content-Type': 'application/json',
			'anthropic-beta': BETA_HEADER,
			'User-Agent': userAgent,
		});
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (msg.includes('HTTP 401')) {
			throw new Error('HTTP 401 — Unauthorized: Your session token has expired or is invalid. Fix: start a new Claude Code session, then run "Claude: Refresh Usage" in the VS Code command palette. If that fails, log out and log back in to Claude Code.');
		}
		if (msg.includes('HTTP 403')) {
			throw new Error('HTTP 403 — Forbidden: Your account may not have access to the usage API. Fix: make sure you are logged in to Claude Code with a valid Pro/Max subscription.');
		}
		if (msg.includes('HTTP 429')) {
			const retryAfterMs = err instanceof UsageHttpError ? err.retryAfterMs : null;
			// An absolute time, so the message stays true however long the
			// error sits on screen. A relative one would age into a lie.
			const wait = retryAfterMs === null
				? 'The extension will retry automatically with backoff.'
				: `${RETRY_AT_PREFIX}${formatClock(new Date(Date.now() + retryAfterMs))}.`;
			throw new UsageHttpError(`HTTP 429 — Rate limited by Anthropic API. ${wait}`, 429, retryAfterMs);
		}
		if (msg.includes('timed out') || msg.includes('ECONNREFUSED') || msg.includes('ENOTFOUND')) {
			throw new Error(`Network error: ${msg}. Fix: check your internet connection and try running "Claude: Refresh Usage".`);
		}
		throw err;
	}

	const raw = JSON.parse(body);

	if (raw.type === 'error') {
		throw new Error(`API error: ${raw.error?.message ?? JSON.stringify(raw.error)}`);
	}

	return parseUsageBody(raw, new Date(), 'api');
}

/**
 * Claude Code's global config file, resolved the way Claude Code itself does
 * on every platform: a legacy `<config dir>/.config.json` wins if it exists,
 * otherwise `.claude.json` in CLAUDE_CONFIG_DIR, or in the home directory.
 */
function claudeCodeConfigPath(): string {
	const legacy = path.join(getClaudeConfigDir(), '.config.json');
	if (fs.existsSync(legacy)) { return legacy; }
	return path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json');
}

/**
 * The last usage reading Claude Code saved for itself (`cachedUsageUtilization`
 * in its global config). It is the same /api/oauth/usage body we fetch, so it
 * costs no request. An internal field: anything unexpected yields null and the
 * caller carries on with its own fetches. A reading saved under a different
 * account than the one now logged in is ignored.
 */
export async function readClaudeCodeSnapshot(): Promise<UsageData | null> {
	try {
		const config = JSON.parse(await fs.promises.readFile(claudeCodeConfigPath(), 'utf-8'));
		const snap = config?.cachedUsageUtilization;
		const at = snap?.fetchedAtMs;
		if (typeof at !== 'number' || !isFinite(at) || !snap.utilization || typeof snap.utilization !== 'object') { return null; }
		const account = config?.oauthAccount?.accountUuid;
		if (snap.accountUuid && account && snap.accountUuid !== account) { return null; }
		// A clock-skewed future time would otherwise beat every real fetch.
		return parseUsageBody(snap.utilization, new Date(Math.min(at, Date.now())), 'claude-code');
	} catch {
		return null;
	}
}

/** The most recently fetched of several readings. */
export function newest(...readings: (UsageData | null | undefined)[]): UsageData | null {
	return readings.reduce<UsageData | null>(
		(a, b) => (b && (!a || b.fetchedAt.getTime() > a.fetchedAt.getTime()) ? b : a), null);
}

function parseUsageBody(raw: any, fetchedAt: Date, source: UsageData['source']): UsageData {
	const limits = parseLimits(raw.limits);

	return {
		fiveHour: parseQuotaBucket(raw.five_hour) ?? bucketFromLimit(limits, 'session'),
		sevenDay: parseQuotaBucket(raw.seven_day) ?? bucketFromLimit(limits, 'weekly_all'),
		sevenDaySonnet: parseQuotaBucket(raw.seven_day_sonnet),
		sevenDayOpus: parseQuotaBucket(raw.seven_day_opus),
		sevenDayOauthApps: parseQuotaBucket(raw.seven_day_oauth_apps),
		limits,
		extraUsage: raw.extra_usage
			? {
				isEnabled: raw.extra_usage.is_enabled ?? false,
				monthlyLimit: raw.extra_usage.monthly_limit ?? null,
				usedCredits: raw.extra_usage.used_credits ?? null,
				utilization: raw.extra_usage.utilization ?? null,
				currency: raw.extra_usage.currency ?? null,
			}
			: null,
		fetchedAt,
		source,
	};
}
