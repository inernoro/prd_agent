import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const script = readFileSync(new URL('../prd-agent-log-ttl-protection.js', import.meta.url), 'utf8');
const temporary = [
  ['console_sso_tickets', 'ExpiresAt', 'ttl_console_sso_tickets_expires_at', 0],
  ['cds_sso_sessions', 'ExpiresAt', 'ttl_cds_sso_sessions_expires_at', 0],
  ['direct_video_job_ownerships', 'ExpiresAt', 'ttl_direct_video_job_expires_at', 0],
  ['mcp_usage_counters', 'DayUtc', 'ttl_mcp_usage_counters_90d', 7776000],
];

function inspect(database, entries, indexOverride = {}, options = {}) {
  let result;
  const db = {
    getMongo: () => ({ getDBNames: () => [database] }),
    getSiblingDB: () => ({
      getCollectionInfos: () => entries.map(([name]) => ({ name, options })),
      getCollection(collection) {
        const [, field, name, expireAfterSeconds] = entries.find(([c]) => c === collection);
        return { getIndexes: () => [{ key: { [field]: 1 }, name, expireAfterSeconds, ...indexOverride }] };
      },
    }),
  };
  vm.runInNewContext(script, { db, process: { env: {} }, print: value => { result = JSON.parse(value); } });
  return result;
}

test('only the declared MAP ephemeral lifetimes pass and audit does not modify indexes', () => {
  const result = inspect('prdagent', temporary);
  assert.deepEqual(result.temporary.map(x => x.collection), temporary.map(([name]) => name));
  assert.deepEqual(result.changed, []);
  for (const row of temporary) {
    assert.throws(() => inspect('another', [row]), /Unclassified/);
    for (const bad of [{ name: 'unknown' }, { unique: true }, { partialFilterExpression: {} },
      { key: { other: 1 } }, { key: { [row[1]]: 1, other: 1 } }, { expireAfterSeconds: row[3] + 1 }]) {
      assert.throws(() => inspect('prdagent', [row], bad), /Unclassified/);
    }
  }
  assert.throws(() => inspect('prdagent', temporary, {}, { expireAfterSeconds: 1 }), /Unclassified/);
});

test('expiration of request logs still blocks the global monitor', () => {
  const logs = inspect('llm_gateway', [['llmrequestlogs', 'StartedAt', 'ttl_llmgw_logs_started', 7776000]]);
  assert.equal(logs.protected.length, 1);
  assert.equal(logs.temporary.length, 0);
  assert.throws(() => inspect('prdagent', [['apirequestlogs', 'StartedAt', 'ttl_logs', 0]]), /Unclassified/);
});
