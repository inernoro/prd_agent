import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

const base = 'https://quick-creation-readiness-codex-prd-agent.miduo.org';
const runId = '329143f69b844e1ea93671519e2d36b4';
const output = process.argv[2];
assert.ok(output);
const login = await fetch(base + '/api/v1/auth/login', {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'X-Client': 'admin' },
  body: JSON.stringify({ username: process.env.E2E_USER, password: process.env.E2E_PASSWORD, clientType: 'admin' }),
});
assert.equal(login.status, 200);
const headers = { Authorization: 'Bearer ' + (await login.json()).data.accessToken, 'X-Client': 'admin' };
const url = `${base}/api/quick-creation/runs/${runId}/film-bundle`;
const [raw, player] = await Promise.all([fetch(url, { headers }), fetch(url + '?player=true', { headers })]);
assert.equal(raw.status, 200);
assert.equal(player.status, 200);
const payload = await raw.json();
const film = payload.data ?? payload;
assert.ok(Array.isArray(film.scenes) && film.scenes.length > 0 && typeof film.aac === 'string');
const html = await player.text();
console.log(JSON.stringify({ scenes: film.scenes.length, seconds: film.durationSec,
  aacBox: Buffer.from(film.aac, 'base64').toString('ascii', 4, 8), htmlBytes: Buffer.byteLength(html) }));
await writeFile(output, JSON.stringify({ html, aac: film.aac, durationSec: film.durationSec }), { mode: 0o600 });
