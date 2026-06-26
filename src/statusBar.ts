import * as vscode from 'vscode';
import { ExtraUsage, QuotaBucket, UsageData } from './types';

type StatusBarMode = '5h' | '7d' | 'both' | 'spend' | 'all';
type ColorSource   = '5h' | '7d' | 'max' | 'spend';

interface StatusBarConfig {
	mode:             StatusBarMode;
	colorSource:      ColorSource;
	warningThreshold: number;
	errorThreshold:   number;
}

function readConfig(): StatusBarConfig {
	const cfg = vscode.workspace.getConfiguration('claude-usage-monitor');
	return {
		mode:             cfg.get<StatusBarMode>('statusBar', '5h'),
		colorSource:      cfg.get<ColorSource>('statusBarColorFrom', 'max'),
		warningThreshold: cfg.get<number>('warningThreshold', 60),
		errorThreshold:   cfg.get<number>('errorThreshold', 80),
	};
}

function timeAgo(date: Date): string {
	const sec = Math.floor((Date.now() - date.getTime()) / 1000);
	if (sec < 60) { return 'just now'; }
	if (sec < 3600) { const m = Math.floor(sec / 60); return `${m} minute${m === 1 ? '' : 's'} ago`; }
	const h = Math.floor(sec / 3600);
	return `${h} hour${h === 1 ? '' : 's'} ago`;
}

function formatTimeRemaining(resetsAt: string): string {
	const ms = new Date(resetsAt).getTime() - Date.now();
	if (ms <= 0) { return 'resetting'; }
	const totalMin = Math.floor(ms / 60_000);
	const h = Math.floor(totalMin / 60);
	const m = totalMin % 60;
	if (h >= 24) {
		return new Date(resetsAt).toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
	}
	return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function utilizationColor(pct: number, warnT: number, errT: number): vscode.ThemeColor | undefined {
	if (pct >= errT)  { return new vscode.ThemeColor('statusBarItem.errorBackground'); }
	if (pct >= warnT) { return new vscode.ThemeColor('statusBarItem.warningBackground'); }
	return undefined;
}

function pickColorPct(
	colorSource: ColorSource,
	fh: QuotaBucket,
	sd: QuotaBucket | null,
	eu: ExtraUsage | null,
): number {
	switch (colorSource) {
		case '5h':    return fh.utilization;
		case '7d':    return sd ? sd.utilization : fh.utilization;
		case 'spend': return eu?.utilization ?? fh.utilization;
		case 'max':   return sd ? Math.max(fh.utilization, sd.utilization) : fh.utilization;
	}
}

function formatMoney(cents: number): string {
	return `$${(cents / 100).toFixed(2)}`;
}

/** Compact spend segment for combined status bar text, or null if no spend data. */
function spendSegment(eu: ExtraUsage): string | null {
	if (eu.usedCredits === null && eu.monthlyLimit === null) { return null; }
	const spent = eu.usedCredits !== null ? formatMoney(eu.usedCredits) : '—';
	const pct   = eu.utilization !== null ? ` ${eu.utilization.toFixed(0)}%` : '';
	if (eu.monthlyLimit !== null) {
		return `${spent} / ${formatMoney(eu.monthlyLimit)}${pct}`;
	}
	return `${spent}${pct}`;
}

/**
 * Status bar text for pay-as-you-go spend only. Used on plans (e.g. Enterprise)
 * where the 5h/7d quota windows aren't returned but a spend limit is.
 */
function renderSpendText(eu: ExtraUsage, withWarning: boolean): string {
	const suffix = withWarning ? ' $(warning)' : '';
	const spent  = eu.usedCredits !== null ? formatMoney(eu.usedCredits) : '—';
	const pct    = eu.utilization !== null ? ` · ${eu.utilization.toFixed(0)}%` : '';
	if (eu.monthlyLimit !== null) {
		return `$(claude-icon) ${spent} / ${formatMoney(eu.monthlyLimit)}${pct}${suffix}`;
	}
	return `$(claude-icon) ${spent} spent${suffix}`;
}

function renderText(
	mode: StatusBarMode,
	fh: QuotaBucket,
	sd: QuotaBucket | null,
	eu: ExtraUsage | null,
	withWarning: boolean,
): string {
	const suffix = withWarning ? ' $(warning)' : '';
	const fhPct  = fh.utilization.toFixed(0);
	const fhTime = formatTimeRemaining(fh.resetsAt);

	if (mode === '7d' && sd) {
		const sdPct  = sd.utilization.toFixed(0);
		const sdTime = formatTimeRemaining(sd.resetsAt);
		return `$(claude-icon) 7d ${sdPct}% · ${sdTime}${suffix}`;
	}

	// 'both' (windows only) and 'all' (windows + spend) share the windows layout.
	if ((mode === 'both' || mode === 'all') && sd) {
		const parts = [`5h ${fhPct}% (${fhTime})`, `7d ${sd.utilization.toFixed(0)}%`];
		if (mode === 'all' && eu) {
			const seg = spendSegment(eu);
			if (seg) { parts.push(seg); }
		}
		return `$(claude-icon) ${parts.join(' · ')}${suffix}`;
	}

	// 'all' with no 7-day window: 5h + spend.
	if (mode === 'all') {
		const parts = [`${fhPct}% · ${fhTime}`];
		if (eu) {
			const seg = spendSegment(eu);
			if (seg) { parts.push(seg); }
		}
		return `$(claude-icon) ${parts.join(' · ')}${suffix}`;
	}

	// '5h' mode, or '7d'/'both' fallback when sevenDay is missing
	return `$(claude-icon) ${fhPct}% · ${fhTime}${suffix}`;
}

export class StatusBarManager {
	private item: vscode.StatusBarItem;
	private lastData:  UsageData | null = null;
	private lastError: string | null    = null;
	private configSub: vscode.Disposable;

	constructor() {
		this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
		this.item.command = 'claude-usage-monitor.showPopup';
		this.item.show();

		this.configSub = vscode.workspace.onDidChangeConfiguration((e) => {
			if (
				e.affectsConfiguration('claude-usage-monitor.statusBar') ||
				e.affectsConfiguration('claude-usage-monitor.statusBarColorFrom') ||
				e.affectsConfiguration('claude-usage-monitor.warningThreshold') ||
				e.affectsConfiguration('claude-usage-monitor.errorThreshold')
			) {
				if (this.lastData) {
					this.update(this.lastData, this.lastError);
				}
			}
		});
	}

	public update(data: UsageData, error: string | null = null) {
		this.lastData  = data;
		this.lastError = error;

		const { mode, colorSource, warningThreshold, errorThreshold } = readConfig();
		const fh = data.fiveHour;
		const sd = data.sevenDay;
		const eu = data.extraUsage;

		const warnBg = new vscode.ThemeColor('statusBarItem.warningBackground');

		// Show spend when explicitly selected, or when there is no 5-hour window
		// (e.g. Enterprise plans expose a spend limit instead of quota windows).
		// Gate on the presence of spend data, NOT extra_usage.is_enabled — the API
		// reports a real spend/limit even when the usage-credits toggle is off
		// (e.g. disabled_reason "org_level_disabled_until" on Enterprise).
		const hasSpendData = !!eu && (eu.usedCredits !== null || eu.monthlyLimit !== null);
		const showSpend = hasSpendData && (mode === 'spend' || !fh);

		if (showSpend && eu) {
			this.item.text = renderSpendText(eu, !!error);
			this.item.backgroundColor = error
				? warnBg
				: utilizationColor(eu.utilization ?? 0, warningThreshold, errorThreshold);
			this.item.tooltip = this.buildTooltip(data, error, warningThreshold, errorThreshold);
			return;
		}

		if (!fh) {
			this.item.text = '$(claude-icon) No data';
			this.item.tooltip = 'No quota or spend data returned from API';
			this.item.backgroundColor = undefined;
			return;
		}

		this.item.text = renderText(mode, fh, sd, eu, !!error);

		const colorPct = pickColorPct(colorSource, fh, sd, eu);
		this.item.backgroundColor = error
			? warnBg
			: utilizationColor(colorPct, warningThreshold, errorThreshold);

		this.item.tooltip = this.buildTooltip(data, error, warningThreshold, errorThreshold);
	}

	private buildTooltip(
		data: UsageData,
		error: string | null,
		warningThreshold: number,
		errorThreshold: number,
	): vscode.MarkdownString {
		const bar = (p: number) => {
			const filled = Math.round(Math.min(p, 100) / 10);
			const color  = p >= errorThreshold ? '🔴' : p >= warningThreshold ? '🟡' : '🟢';
			return `[${('█'.repeat(filled)).padEnd(10, '—')}] ${p.toFixed(0)}% ${color}`;
		};

		const lines: string[] = [
			`$(claude-icon) **Claude Usage**`,
			`---`,
		];

		if (data.fiveHour) {
			lines.push(
				`**5-Hour Window**`,
				`\`${bar(data.fiveHour.utilization)}\``,
				`↻ Resets in **${formatTimeRemaining(data.fiveHour.resetsAt)}**`,
			);
		}

		if (data.sevenDay) {
			lines.push(
				`\n**7-Day Window**`,
				`\`${bar(data.sevenDay.utilization)}\``,
				`↻ Resets in **${formatTimeRemaining(data.sevenDay.resetsAt)}**`,
			);
		}

		if (data.sevenDaySonnet) {
			lines.push(`**7-Day Sonnet** \`${bar(data.sevenDaySonnet.utilization)}\``);
		}
		if (data.sevenDayOpus) {
			lines.push(`**7-Day Opus** \`${bar(data.sevenDayOpus.utilization)}\``);
		}

		const eu = data.extraUsage;
		if (eu && (eu.usedCredits !== null || eu.monthlyLimit !== null)) {
			const spent = eu.usedCredits !== null ? `$${(eu.usedCredits / 100).toFixed(2)}` : '—';
			const cap   = eu.monthlyLimit !== null ? ` / $${(eu.monthlyLimit / 100).toFixed(2)}` : '';
			const pct   = eu.utilization !== null ? `  ${bar(eu.utilization)}` : '';
			lines.push(`\n**Extra Usage (Pay-as-you-go)**  💳 ${spent}${cap} ${eu.currency ?? ''}${pct}`);
		}

		if (error) {
			lines.push(`\n⚠️ *Poll failed — showing cached data*`);
		}

		lines.push(`\n---\n_Updated ${timeAgo(data.fetchedAt)} · Click to open panel_`);

		const md = new vscode.MarkdownString(lines.join('\n\n'));
		md.supportThemeIcons = true;
		return md;
	}

	public showInitializing() {
		this.item.text = '$(claude-icon) Connecting…';
		this.item.tooltip = 'Fetching Claude usage data…';
		this.item.backgroundColor = undefined;
	}

	public showError(message: string) {
		this.item.text = '$(claude-icon) Error';
		this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');

		let displayMsg = message;
		let hint: string | null = null;
		if (message.includes('401')) {
			displayMsg = 'HTTP 401 — Token expired or invalid.';
			hint = 'Fix: run `claude` in terminal to start a session, then Ctrl+Shift+P → Claude: Refresh Usage. Or: `claude logout` and log back in.';
		} else if (message.includes('403')) {
			displayMsg = 'HTTP 403 — Account lacks API access.';
			hint = 'Fix: ensure you are logged in to Claude Code with a Pro or Max subscription.';
		} else if (message.includes('429')) {
			displayMsg = 'HTTP 429 — Rate limited.';
			hint = 'The extension will retry automatically.';
		} else if (message.includes('timed out') || message.includes('ECONNREFUSED') || message.includes('ENOTFOUND')) {
			displayMsg = 'Network error — cannot reach api.anthropic.com.';
			hint = 'Fix: check your internet connection, then Ctrl+Shift+P → Claude: Refresh Usage.';
		} else if (message.includes('No OAuth token')) {
			displayMsg = 'Not logged in to Claude Code.';
			hint = 'Fix: run `claude` in terminal to log in, then Ctrl+Shift+P → Claude: Refresh Usage.';
		}

		const md = new vscode.MarkdownString(
			hint
				? `**Error:** ${displayMsg}\n\n${hint}`
				: `**Error:** ${displayMsg}`
		);
		md.supportThemeIcons = true;
		this.item.tooltip = md;
	}

	public dispose() {
		this.item.dispose();
		this.configSub.dispose();
	}
}
