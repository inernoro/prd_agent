// Read-only Apollo subset for a private, disposable preview. No upstream or file access.
'use strict';
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');
const {
  APP_ID, CONFIG_HOST, ACCESS_SHA256, CACHE_HOST, CACHE_PASSWORD,
  CACHE_NAMESPACE, CACHE_KEY, LOG_NAMESPACE, LOG_KEY,
} = process.env;
if (![APP_ID, CONFIG_HOST, CACHE_HOST, CACHE_NAMESPACE, CACHE_KEY, LOG_NAMESPACE, LOG_KEY]
    .every(s => s && /^[a-zA-Z0-9_.-]{1,96}$/.test(s))
    || ![ACCESS_SHA256, CACHE_PASSWORD].every(s => s && /^[a-f0-9]{64}$/.test(s))) {
  throw Error('Invalid preview configuration');
}
const log = '<logconfig><appVersion value="1.0.0" /><appender name="ConsoleAppender" type="MDB.Log.ConsoleAppender" /><level value="WARN" /><default><appender-ref ref="ConsoleAppender" /></default></logconfig>';
const namespaces = new Map([[CACHE_NAMESPACE, {
  [CACHE_KEY]: CACHE_HOST + ':6379,password=' + CACHE_PASSWORD + ',defaultDatabase=0,abortConnect=true',
}]]);
namespaces.set(LOG_NAMESPACE, { ...namespaces.get(LOG_NAMESPACE), [LOG_KEY]: log });
const releaseKey = crypto.randomUUID();
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

// Check actual Redis authentication and a complete round trip, without a shell or client binary.
function probe(res) {
  const socket = net.createConnection({host: CACHE_HOST, port: 6379});
  let data = '';
  const done = ok => {
    socket.destroy();
    if (!res.writableEnded) res.writeHead(ok ? 204 : 503).end();
  };
  socket.setTimeout(1800, () => done(false));
  socket.on('error', () => done(false));
  socket.on('end', () => done(false));
  socket.on('connect', () => socket.write('AUTH ' + CACHE_PASSWORD + '\r\nPING\r\n'));
  socket.on('data', chunk => {
    data += chunk;
    if (data === '+OK\r\n+PONG\r\n') done(true);
    else if (!'+OK\r\n+PONG\r\n'.startsWith(data)) done(false);
  });
}
let waiting = 0;
const server = http.createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const fail = () => res.writeHead(404).end();
  if (req.method !== 'GET') return fail();
  if (req.url === '/health') return probe(res);
  let path, query;
  try {
    const url = new URL(req.url, 'http://localhost');
    path = url.pathname.split('/').slice(1).map(decodeURIComponent);
    query = url.searchParams;
  } catch { return fail(); }
  const token = path.shift();
  if (!/^[\da-f]{64}$/.test(token) || digest(token) !== ACCESS_SHA256) return fail();
  const send = value => res.writeHead(200, {'Content-Type':'application/json'}).end(JSON.stringify(value));
  const unchanged = () => res.writeHead(304).end();
  if (path.length === 2 && path[0] === 'services' && path[1] === 'config') {
    return send([{appName:'APOLLO-CONFIGSERVICE', instanceId:CONFIG_HOST + ':8080',
      homepageUrl:'http://' + CONFIG_HOST + ':8080/' + token + '/'}]);
  }
  if (path.length === 2 && path[0] === 'notifications' && path[1] === 'v2') {
    if (query.get('appId') !== APP_ID || query.get('cluster') !== 'default') return fail();
    if (waiting >= 64) return res.writeHead(503, {'Retry-After':'10'}).end();
    waiting++;
    const timer = setTimeout(unchanged, 30000);
    res.once('close', () => {clearTimeout(timer); waiting--;});
    return;
  }
  const [kind, appId, cluster, namespaceName] = path;
  if (path.length !== 4 || kind !== 'configs' || appId !== APP_ID
      || cluster !== 'default' || !namespaces.has(namespaceName)) return fail();
  if (query.get('releaseKey') === releaseKey) return unchanged();
  send({appId, cluster, namespaceName, releaseKey, configurations:namespaces.get(namespaceName)});
});
server.maxConnections = 96;
server.listen(8080, '0.0.0.0');
