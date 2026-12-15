import * as assert from 'assert';
import { pickAccessToken, StoredCredential } from '../usageClient';

const NOW = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const cred = (accessToken: string, expiresAt?: number): StoredCredential => ({ accessToken, expiresAt });

suite('Credential choice (stale .credentials.json beside a live Keychain)', () => {
	test('expired file token loses to a live Keychain token', () => {
		const file = cred('file-expired', NOW - 5 * 24 * HOUR);
		const keychain = cred('keychain-live', NOW + 7 * HOUR);
		assert.strictEqual(pickAccessToken([file, keychain], NOW), 'keychain-live');
	});

	test('a live file token is kept over an older live Keychain token', () => {
		const file = cred('file-live', NOW + 7 * HOUR);
		const keychain = cred('keychain-live', NOW + 2 * HOUR);
		assert.strictEqual(pickAccessToken([file, keychain], NOW), 'file-live');
	});

	test('the later-expiring live token wins regardless of order', () => {
		const file = cred('file-live', NOW + 1 * HOUR);
		const keychain = cred('keychain-live', NOW + 7 * HOUR);
		assert.strictEqual(pickAccessToken([file, keychain], NOW), 'keychain-live');
		assert.strictEqual(pickAccessToken([keychain, file], NOW), 'keychain-live');
	});

	test('a known-live token beats one with no recorded expiry', () => {
		const file = cred('file-unknown');
		const keychain = cred('keychain-live', NOW + 7 * HOUR);
		assert.strictEqual(pickAccessToken([file, keychain], NOW), 'keychain-live');
		assert.strictEqual(pickAccessToken([keychain, file], NOW), 'keychain-live');
	});

	test('a token with no recorded expiry beats an expired one', () => {
		const file = cred('file-expired', NOW - HOUR);
		const keychain = cred('keychain-unknown');
		assert.strictEqual(pickAccessToken([file, keychain], NOW), 'keychain-unknown');
	});

	test('with only expired tokens the latest-expiring one is still returned', () => {
		const file = cred('file-expired', NOW - 5 * 24 * HOUR);
		const keychain = cred('keychain-expired', NOW - HOUR);
		assert.strictEqual(pickAccessToken([file, keychain], NOW), 'keychain-expired');
	});

	test('a token expiring exactly now counts as expired', () => {
		const file = cred('file-edge', NOW);
		const keychain = cred('keychain-live', NOW + HOUR);
		assert.strictEqual(pickAccessToken([file, keychain], NOW), 'keychain-live');
	});

	test('missing stores are skipped; none at all gives null', () => {
		assert.strictEqual(pickAccessToken([null, cred('only', NOW + HOUR)], NOW), 'only');
		assert.strictEqual(pickAccessToken([null, null], NOW), null);
		assert.strictEqual(pickAccessToken([], NOW), null);
	});
});
