import * as assert from 'assert';
import * as vscode from 'vscode';
import { fetchUsageData } from '../usageClient';
import { renderTemplate, tokenValues } from '../windows';
import { UsageData } from '../types';

// Runs inside a real VS Code against the live /api/oauth/usage response.
suite('Reset display (#17)', () => {
	const cfg = () => vscode.workspace.getConfiguration('claude-usage-monitor');
	const set = (key: string, value: unknown) => cfg().update(key, value, vscode.ConfigurationTarget.Global);
	let data: UsageData;

	suiteSetup(async function () {
		this.timeout(20_000);
		data = await fetchUsageData();
		// An idle account reports no 5-hour window (`five_hour: null`, no
		// `session` limit). The assertions only need a reset time to format,
		// so stand one in rather than fail on account state.
		if (!data.fiveHour?.resetsAt) {
			const resetsAt = new Date(Date.now() + (3 * 60 + 37) * 60_000).toISOString();
			data = { ...data, fiveHour: { utilization: 0, resetsAt } };
			console.log(`    [setup] live API has no 5h window; using a stand-in reset at ${resetsAt}`);
		}
		assert.ok(data.fiveHour?.resetsAt, 'a 5h reset time to format');
	});

	suiteTeardown(async () => {
		await set('resetDisplay', undefined);
		await set('clockFormat', undefined);
	});

	const show = (label: string) => {
		const t = tokenValues(data);
		console.log(`    [${label}] reset="${t['5h.reset']}" resetTime="${t['5h.resettime']}" 7d.reset="${t['7d.reset']}" bar="${renderTemplate('{5h.pct} · {5h.reset}', data)}"`);
		return t;
	};

	test('countdown (default) keeps "3h 37m"', async () => {
		await set('resetDisplay', undefined);
		const t = show('countdown');
		assert.match(t['5h.reset'], /^(\d+h )?\d+m$|^resetting$/);
	});

	test('clock shows local time, 24h', async () => {
		await set('clockFormat', '24h');
		await set('resetDisplay', 'clock');
		const t = show('clock 24h');
		assert.match(t['5h.reset'], /^(\w{3},? )?\d{1,2}:\d{2}$/);
		const d = new Date(data.fiveHour!.resetsAt);
		assert.ok(t['5h.reset'].endsWith(`${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`)
			|| t['5h.reset'].endsWith(`${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`), 'matches the real reset hour');
	});

	test('clock honours 12h', async () => {
		await set('clockFormat', '12h');
		await set('resetDisplay', 'clock');
		const t = show('clock 12h');
		assert.match(t['5h.reset'], /\d{1,2}:\d{2}\s?(AM|PM)$/i);
	});

	test('both combines countdown and clock', async () => {
		await set('clockFormat', '24h');
		await set('resetDisplay', 'both');
		const t = show('both');
		assert.match(t['5h.reset'], /^(\d+h )?\d+m \(.*\d{1,2}:\d{2}\)$/);
	});

	test('.resetTime is the clock regardless of mode', async () => {
		await set('resetDisplay', 'countdown');
		const t = show('resetTime');
		assert.match(t['5h.resettime'], /\d{1,2}:\d{2}/);
		assert.notStrictEqual(t['5h.resettime'], t['5h.reset']);
	});
});
