'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../cli/preview_apollo.cjs'), 'utf8');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const token = crypto.randomBytes(32).toString('hex');
const password = crypto.randomBytes(32).toString('hex');
const prefix = '/' + token;
const config = prefix + '/configs/preview/default/';
const poll = prefix + '/notifications/v2?appId=preview&cluster=default';

// Exercise the exact service entry point without inheriting credentials, opening ports or waiting 30s.
function fixture(overrides = {}) {
  const env = {
    APP_ID: 'preview', CONFIG_HOST: 'private-config', ACCESS_SHA256: digest(token),
    CACHE_HOST: 'private-cache', CACHE_PASSWORD: password,
    CACHE_NAMESPACE: 'Infrastructure.UCC', CACHE_KEY: 'RedisConnStr',
    LOG_NAMESPACE: 'Infrastructure.Log', LOG_KEY: 'LogConfig', ...overrides,
  };
  const sockets = [];
  const timers = new Set();
  let handler;
  const http = { createServer(fn) { handler = fn; return { listen() {} }; } };
  const net = {
    createConnection({ host, port }) {
      assert.equal(host, env.CACHE_HOST);
      assert.equal(port, 6379);
      const socket = Object.assign(new EventEmitter(), {
        sent: '', destroyed: false,
        write(text) { this.sent += text; },
        setTimeout(ms, cb) { this.timeoutMs = ms; this.once('timeout', cb); },
        destroy() { this.destroyed = true; },
      });
      sockets.push(socket);
      return socket;
    },
  };
  vm.runInNewContext(source, {
    process: { env }, URL,
    require(name) {
      if (name === 'node:http') return http;
      if (name === 'node:net') return net;
      if (name === 'node:crypto') return crypto;
      assert.fail('Unexpected dependency in preview server');
    },
    setTimeout(fn, ms) { const timer = { fn, ms }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  });
  function request(url, method = 'GET') {
    const res = Object.assign(new EventEmitter(), {
      headers: {}, writableEnded: false,
      setHeader(k, v) { this.headers[k] = v; },
      writeHead(status, headers) {
        assert.equal(this.writableEnded, false);
        this.status = status;
        Object.assign(this.headers, headers);
        return this;
      },
      end(body = '') { this.body = body; this.writableEnded = true; this.emit('close'); },
    });
    handler({ method, url, headers: { host: 'untrusted.invalid' } }, res);
    assert.equal(res.headers['Cache-Control'], 'no-store');
    for (const secret of [token, password, digest(token)]) {
      assert.ok(!JSON.stringify(res.headers).includes(secret));
    }
    return res;
  }
  return { request, sockets, timers };
}

test('invalid settings fail before serving, without printing their values', () => {
  for (const overrides of [{ CACHE_PASSWORD: 'short' }, { ACCESS_SHA256: '' },
    { CONFIG_HOST: 'wrong/host' }, { CACHE_KEY: 'invalid key' }]) {
    assert.throws(() => fixture(overrides), { message: 'Invalid preview configuration' });
  }
});

test('read access requires the path token, allowed app, cluster and namespace', () => {
  const { request, sockets, timers } = fixture();
  for (const url of [
    '/services/config', '/services/config?token=' + token, '/' + digest(token) + '/services/config',
    '/%ZZ/services/config', '/configs/preview/default/Infrastructure.UCC',
    prefix + '/configs/other/default/Infrastructure.UCC', prefix + '/configs/preview/prod/Infrastructure.UCC',
    config + 'other', config + 'constructor', config + 'Infrastructure.UCC/extra',
    poll.replace('preview', 'other'), poll.replace('default', 'prod'), '/notifications/v2',
  ]) {
    const res = request(url);
    assert.equal(res.status, 404);
    assert.equal(res.body, '');
  }
  for (const url of ['/health', prefix + '/services/config', config + 'Infrastructure.UCC']) {
    assert.equal(request(url, 'POST').status, 404);
  }
  assert.equal(sockets.length, 0);
  assert.equal(timers.size, 0);
});

test('discovery returns the private origin, and only the cache namespace contains its password', () => {
  const { request } = fixture();
  const discovery = request(prefix + '/services/config');
  assert.equal(discovery.status, 200);
  assert.deepEqual(JSON.parse(discovery.body), [{
    appName: 'APOLLO-CONFIGSERVICE', instanceId: 'private-config:8080',
    homepageUrl: 'http://private-config:8080' + prefix + '/',
  }]);
  const cache = request(config + 'Infrastructure.UCC');
  const log = request(config + 'Infrastructure.Log');
  for (const res of [cache, log]) {
    assert.equal(res.status, 200);
    assert.equal(res.headers['Content-Type'], 'application/json');
    assert.ok(!res.body.includes(token) && !res.body.includes(digest(token)));
  }
  const data = JSON.parse(cache.body);
  assert.equal(data.appId, 'preview');
  assert.equal(data.cluster, 'default');
  assert.equal(data.namespaceName, 'Infrastructure.UCC');
  assert.deepEqual(data.configurations, {
    RedisConnStr: 'private-cache:6379,password=' + password + ',defaultDatabase=0,abortConnect=true',
  });
  assert.ok(!log.body.includes(password));
  assert.match(JSON.parse(log.body).configurations.LogConfig, /ConsoleAppender/);
});

test('one namespace can serve both configuration keys', () => {
  const { request } = fixture({ LOG_NAMESPACE: 'Infrastructure.UCC' });
  const { configurations } = JSON.parse(request(config + 'Infrastructure.UCC').body);
  assert.deepEqual(Object.keys(configurations).sort(), ['LogConfig', 'RedisConnStr']);
  assert.equal(request(config + 'Infrastructure.Log').status, 404);
});

test('release keys give an empty 304 only after authorization and change on restart', () => {
  const { request } = fixture();
  const url = config + 'Infrastructure.UCC';
  const { releaseKey } = JSON.parse(request(url).body);
  assert.ok(releaseKey);
  const suffix = '?releaseKey=' + encodeURIComponent(releaseKey);
  const cached = request(url + suffix);
  assert.equal(cached.status, 304);
  assert.equal(cached.body, '');
  assert.equal(request(config + 'other' + suffix).status, 404);
  assert.equal(request(url.replace(prefix, '') + suffix).status, 404);
  assert.equal(fixture().request(url + suffix).status, 200);
});

test('health requires authenticated Redis PONG, including split socket reads', () => {
  const { request, sockets } = fixture();
  const response = request('/health');
  const [socket] = sockets;
  socket.emit('connect');
  assert.equal(socket.sent, 'AUTH ' + password + '\r\nPING\r\n');
  socket.emit('data', Buffer.from('+OK\r\n+PO'));
  assert.equal(response.writableEnded, false);
  socket.emit('data', Buffer.from('NG\r\n'));
  assert.equal(response.status, 204);
  assert.equal(response.body, '');
  assert.ok(socket.destroyed);
  socket.emit('end');
  assert.equal(response.status, 204);
});

test('Redis denial, partial replies, disconnects and timeouts fail closed without echoing errors', () => {
  for (const [event, value] of [['data', '-WRONGPASS ' + password + '\r\n'], ['data', '+PONG\r\n'],
    ['data', '+OK\r\n-ERR\r\n'], ['error', Error(password)], ['timeout'], ['end']]) {
    const { request, sockets } = fixture();
    const response = request('/health');
    const [socket] = sockets;
    assert.ok(socket.timeoutMs > 0 && socket.timeoutMs < 3000);
    socket.emit('connect');
    if (event === 'end') socket.emit('data', '+OK\r\n');
    socket.emit(event, value);
    assert.equal(response.status, 503);
    assert.equal(response.body, '');
    assert.ok(socket.destroyed);
  }
});

test('long polls are bounded and release slots on client close and timeout', () => {
  const { request, timers } = fixture();
  const clients = Array.from({ length: 64 }, () => request(poll));
  assert.ok(clients.every(res => !res.writableEnded));
  assert.equal(timers.size, 64);
  const full = request(poll);
  assert.equal(full.status, 503);
  assert.equal(full.headers['Retry-After'], '10');
  assert.equal(full.body, '');
  assert.equal(request(config + 'Infrastructure.Log').status, 200);
  clients.shift().emit('close');
  assert.equal(timers.size, 63);
  clients.push(request(poll));
  assert.equal(timers.size, 64);
  assert.equal(request(poll).status, 503);
  for (const timer of [...timers]) {
    assert.equal(timer.ms, 30000);
    timer.fn();
  }
  assert.ok(clients.every(res => res.status === 304 && res.body === ''));
  assert.equal(timers.size, 0);
  const next = request(poll);
  assert.equal(next.writableEnded, false);
  next.emit('close');
  assert.equal(timers.size, 0);
});
