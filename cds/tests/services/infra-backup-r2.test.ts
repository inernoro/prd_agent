import crypto from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  downloadAndVerifyR2Backup,
  r2BackupConfigFromEnv,
  uploadAndVerifyR2Backup,
  uploadAndVerifyR2Object,
} from '../../src/services/infra-backup-r2.js';

const created: string[] = [];
afterEach(() => {
  for (const file of created.splice(0)) fs.rmSync(file, { force: true });
});

describe('R2 离机备份', () => {
  it.each(['size', 'checksum', 'caller-mutated'] as const)('已核对对象被%s替换时不GET、不覆盖原文件', async (replacement) => {
    const file = path.join(os.tmpdir(), `cds-r2-pin-${replacement}-${process.pid}.bin`);
    created.push(file); fs.writeFileSync(file, 'known-good');
    const approved = { bytes: 7, sha256: 'a'.repeat(64) };
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls.push(String(init?.method));
      if (replacement === 'caller-mutated') approved.sha256 = 'b'.repeat(64);
      return new Response(null, { headers: { 'content-length': String(replacement === 'size' ? 8 : 7),
        'x-amz-meta-sha256': replacement === 'size' ? 'a'.repeat(64) : 'b'.repeat(64) } });
    };
    await expect(downloadAndVerifyR2Backup({ config: { endpoint: 'https://storage.invalid', bucket: 'b', prefix: '', accessKeyId: 'fake', secretAccessKey: 'fake' },
      objectKey: 'reviewed', filePath: file, expectedBackup: approved, fetchImpl })).rejects.toThrow('已核对对象不一致');
    expect(calls).toEqual(['HEAD']); expect(fs.readFileSync(file, 'utf8')).toBe('known-good');
  });

  it.each([{ bytes: 0, sha256: 'a'.repeat(64) }, { bytes: 1, sha256: 'invalid' },
    { bytes: Number.MAX_SAFE_INTEGER + 1, sha256: 'a'.repeat(64) }])('无效固定身份在网络和文件写入前拒绝 %j', async (expectedBackup) => {
    let calls = 0;
    await expect(downloadAndVerifyR2Backup({ config: { endpoint: 'https://storage.invalid', bucket: 'b', prefix: '', accessKeyId: 'fake', secretAccessKey: 'fake' },
      objectKey: 'reviewed', filePath: '/unused', expectedBackup,
      fetchImpl: async () => { calls++; return new Response(null); } })).rejects.toThrow('大小或 sha256 无效');
    expect(calls).toBe(0);
  });

  it.each([false, true])('固定对象真实下载；HEAD后替换字节%s时拒绝转正', async (swapAfterHead) => {
    const file = path.join(os.tmpdir(), `cds-r2-pin-get-${swapAfterHead}-${process.pid}.bin`);
    created.push(file); fs.writeFileSync(file, 'known-good');
    const body = Buffer.from('reviewed-archive');
    const expectedBackup = { bytes: body.length, sha256: crypto.createHash('sha256').update(body).digest('hex') };
    const fetchImpl: typeof fetch = async (_url, init) => init?.method === 'HEAD'
      ? new Response(null, { headers: { 'content-length': String(body.length), 'x-amz-meta-sha256': expectedBackup.sha256 } })
      : new Response(swapAfterHead ? Buffer.alloc(body.length) : body);
    const operation = downloadAndVerifyR2Backup({ config: { endpoint: 'https://storage.invalid', bucket: 'b', prefix: '', accessKeyId: 'fake', secretAccessKey: 'fake' },
      objectKey: 'reviewed', filePath: file, expectedBackup, fetchImpl });
    if (swapAfterHead) {
      await expect(operation).rejects.toThrow('checksum'); expect(fs.readFileSync(file, 'utf8')).toBe('known-good');
    } else {
      expect(await operation).toEqual({ objectKey: 'reviewed', ...expectedBackup }); expect(fs.readFileSync(file)).toEqual(body);
    }
    expect(fs.readdirSync(os.tmpdir()).some((name) => name.startsWith(`${path.basename(file)}.tmp-`))).toBe(false);
  });

  it('恢复下载先检查空间预算，超限不发起GET', async () => {
    const calls: string[] = [];
    const file = path.join(os.tmpdir(), `cds-r2-budget-${process.pid}.bin`);
    created.push(file);
    const fetchImpl: typeof fetch = async (_url, init) => {
      calls.push(String(init?.method));
      return new Response(null, { headers: { 'content-length': '1024', 'x-amz-meta-sha256': 'a'.repeat(64) } });
    };
    await expect(downloadAndVerifyR2Backup({ config: { endpoint: 'https://storage.invalid', bucket: 'b', prefix: '', accessKeyId: 'fake', secretAccessKey: 'fake' },
      objectKey: 'synthetic', filePath: file, maxBytes: 100, fetchImpl })).rejects.toThrow('空间预算');
    expect(calls).toEqual(['HEAD']); expect(fs.existsSync(file)).toBe(false);
  });

  it('响应超过HEAD声明时立即拒绝并保留既有目标', async () => {
    const file = path.join(os.tmpdir(), `cds-r2-stream-budget-${process.pid}.bin`);
    created.push(file); fs.writeFileSync(file, 'known-good');
    const fetchImpl: typeof fetch = async (_url, init) => init?.method === 'HEAD'
      ? new Response(null, { headers: { 'content-length': '1', 'x-amz-meta-sha256': 'a'.repeat(64) } }) : new Response(Buffer.alloc(128));
    await expect(downloadAndVerifyR2Backup({ config: { endpoint: 'https://storage.invalid', bucket: 'b', prefix: '', accessKeyId: 'fake', secretAccessKey: 'fake' },
      objectKey: 'synthetic', filePath: file, maxBytes: 100, fetchImpl })).rejects.toThrow('超过已验证大小');
    expect(fs.readFileSync(file, 'utf8')).toBe('known-good');
    expect(fs.readdirSync(os.tmpdir()).some((name) => name.startsWith(`cds-r2-stream-budget-${process.pid}.bin.tmp-`))).toBe(false);
  });
  it('配置缺项时返回未知而不是假装已配置', () => {
    expect(r2BackupConfigFromEnv({ R2_ENDPOINT: 'https://storage.invalid' })).toBeNull();
  });

  it('远端拒绝时保留结构化错误码以区分权限与签名问题', async () => {
    const file = path.join(os.tmpdir(), `cds-r2-download-denied-${process.pid}.bin`);
    created.push(file);
    const fetchImpl = async (): Promise<Response> => new Response(
      '<Error><Code>AccessDenied</Code><Message>source address is not allowed</Message></Error>',
      { status: 403 },
    );
    await expect(downloadAndVerifyR2Backup({
      config: {
        endpoint: 'https://storage.invalid', bucket: 'backup', prefix: 'cds',
        accessKeyId: 'access-id', secretAccessKey: 'secret-key',
      },
      objectKey: 'cds/snapshot.bin',
      filePath: file,
      fetchImpl: fetchImpl as typeof fetch,
    })).rejects.toThrow('AccessDenied: source address is not allowed');
  });

  it.each(['stream', 'object'] as const)('签名写入 %s 和回读都不得保留重定向副本', async mode => {
    const config = { endpoint: 'https://storage.invalid', bucket: 'b', prefix: '', accessKeyId: 'fake', secretAccessKey: 'fake' };
    const body = Buffer.alloc(256 * 1024, 42);
    const file = path.join(os.tmpdir(), `cds-r2-stream-${mode}-${process.pid}.bin`);
    created.push(file);
    fs.writeFileSync(file, body);
    const modes: Array<[string | undefined, RequestInit['redirect']]> = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      modes.push([init?.method, init?.redirect]);
      if (init?.method === 'PUT' && mode === 'stream') {
        expect(init.body).toBeInstanceOf(fs.ReadStream);
        const hash = crypto.createHash('sha256');
        for await (const chunk of init.body as unknown as fs.ReadStream) hash.update(chunk);
        expect(hash.digest('hex')).toBe(crypto.createHash('sha256').update(body).digest('hex'));
      }
      return new Response(null, { headers: {
        'content-length': String(body.length), 'x-amz-meta-sha256': crypto.createHash('sha256').update(body).digest('hex'),
      } });
    };
    if (mode === 'stream') await uploadAndVerifyR2Backup({ config, filePath: file, fileName: 'snapshot', fetchImpl });
    else await uploadAndVerifyR2Object({ config, objectKey: 'report', body, fetchImpl });
    expect(modes).toEqual([['PUT', 'error'], ['HEAD', 'error']]);
  });

  it.each(['redirect', 'disconnect', 'wrong-size', 'ok'] as const)('真实 HTTP 流式写入 %s 仅在回读一致时通过', async mode => {
    const file = path.join(os.tmpdir(), `cds-r2-local-${mode}-${process.pid}.bin`);
    created.push(file);
    const bytes = Buffer.alloc(512 * 1024, 7);
    fs.writeFileSync(file, bytes);
    const calls: string[] = [];
    let stored = 0;
    const hash = crypto.createHash('sha256');
    const server = createServer((req, res) => {
      calls.push(req.method + ' ' + req.url);
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-length': String(stored + Number(mode === 'wrong-size')),
          'x-amz-meta-sha256': hash.digest('hex') });
        res.end();
        return;
      }
      if (req.method !== 'PUT') { res.writeHead(400).end(); return; }
      if (mode === 'disconnect') { req.socket.destroy(); return; }
      req.on('data', chunk => { stored += chunk.length; hash.update(chunk); });
      req.on('end', () => {
        if (mode === 'redirect') res.writeHead(303, { location: '/other' }).end();
        else res.writeHead(200).end();
      });
    });
    await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('expected loopback listener');
      const config = { endpoint: `http://127.0.0.1:${address.port}`, bucket: 'b', prefix: '', accessKeyId: 'fake', secretAccessKey: 'fake' };
      const task = uploadAndVerifyR2Backup({ config, filePath: file, fileName: 'snapshot' });
      if (mode === 'ok') await expect(task).resolves.toMatchObject({ bytes: bytes.length });
      else await expect(task).rejects.toThrow();
      expect(calls).toEqual(mode === 'redirect' || mode === 'disconnect'
        ? ['PUT /b/snapshot'] : ['PUT /b/snapshot', 'HEAD /b/snapshot']);
      expect(fs.readFileSync(file).equals(bytes)).toBe(true);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it('最后一块已交付但 end 尚未触发时，等待真实 EOF 后再回读', async () => {
    const file = path.join(os.tmpdir(), `cds-r2-eof-${process.pid}.bin`);
    created.push(file);
    const body = Buffer.alloc(64 * 1024, 42);
    fs.writeFileSync(file, body);
    let stream: fs.ReadStream | undefined;
    const calls: string[] = [];
    await uploadAndVerifyR2Backup({
      config: { endpoint: 'https://storage.invalid', bucket: 'b', prefix: '', accessKeyId: 'fake', secretAccessKey: 'fake' },
      filePath: file, fileName: 'snapshot', fetchImpl: async (_input, init) => {
        calls.push(String(init?.method));
        if (init?.method === 'PUT') {
          const source = stream = init.body as unknown as fs.ReadStream;
          await new Promise<void>((resolve, reject) => {
            source.once('error', reject);
            source.once('data', () => { source.pause(); resolve(); });
          });
          expect(source.bytesRead).toBe(body.length);
          expect(source.readableEnded).toBe(false);
          return new Response(null);
        }
        expect(stream?.readableEnded).toBe(true);
        return new Response(null, { headers: {
          'content-length': String(body.length), 'x-amz-meta-sha256': crypto.createHash('sha256').update(body).digest('hex'),
        } });
      },
    });
    expect(calls).toEqual(['PUT', 'HEAD']);
  });

  it('上传没有消耗完文件就提前返回成功时，不能凭历史回读放行', async () => {
    const file = path.join(os.tmpdir(), `cds-r2-incomplete-${process.pid}.bin`);
    created.push(file);
    fs.writeFileSync(file, 'fixture');
    const calls: string[] = [];
    await expect(uploadAndVerifyR2Backup({
      config: { endpoint: 'https://storage.invalid', bucket: 'b', prefix: '', accessKeyId: 'fake', secretAccessKey: 'fake' },
      filePath: file, fileName: 'snapshot', fetchImpl: async (_input, init) => {
        calls.push(String(init?.method));
        return new Response(null, { headers: {
          'content-length': '7', 'x-amz-meta-sha256': crypto.createHash('sha256').update('fixture').digest('hex'),
        } });
      },
    })).rejects.toThrow('未完整读取文件');
    expect(calls).toEqual(['PUT']);
  });

  it('远端提前拒收时关闭文件，限制错误正文并保留状态与诊断', async () => {
    const file = path.join(os.tmpdir(), `cds-r2-early-${process.pid}.bin`);
    created.push(file);
    fs.writeFileSync(file, 'fixture');
    let stream: fs.ReadStream | undefined;
    let cancelled = false;
    let reads = 0;
    const fetchImpl: typeof fetch = async (_input, init) => {
      stream = init?.body as unknown as fs.ReadStream;
      return new Response(new ReadableStream({
        pull(controller) {
          controller.enqueue(Buffer.from('<Code>AccessDenied</Code>' + 'x'.repeat(8192)));
          if (++reads >= 6) controller.close();
        },
        cancel() { cancelled = true; },
      }), { status: 403 });
    };
    await expect(uploadAndVerifyR2Backup({
      config: { endpoint: 'https://storage.invalid', bucket: 'b', prefix: '', accessKeyId: 'fake', secretAccessKey: 'fake' },
      filePath: file, fileName: 'snapshot', fetchImpl,
    })).rejects.toThrow('HTTP 403，AccessDenied');
    expect(stream?.destroyed).toBe(true);
    expect(cancelled).toBe(true);
    expect(reads).toBeLessThan(6);
  });

  it('上传后必须按大小和 sha256 回读校验', async () => {
    const file = path.join(os.tmpdir(), `cds-r2-test-${process.pid}.bin`);
    created.push(file);
    fs.writeFileSync(file, 'verified-backup');
    const calls: Array<{ method: string; authorization: string }> = [];
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      calls.push({ method: String(init?.method), authorization: String(headers.get('authorization')) });
      if (init?.method === 'PUT') {
        const body = init.body as unknown as AsyncIterable<Buffer>;
        for await (const _chunk of body) { /* consume the production stream */ }
        return new Response('', { status: 200 });
      }
      return new Response('', {
        status: 200,
        headers: {
          'content-length': String(Buffer.byteLength('verified-backup')),
          'x-amz-meta-sha256': 'd236906afac4baaba89924427135f1f0f5d22fbb1c46a0e176e276aabb215add',
        },
      });
    };
    const out = await uploadAndVerifyR2Backup({
      config: {
        endpoint: 'https://storage.invalid', bucket: 'backup', prefix: 'cds',
        accessKeyId: 'access-id', secretAccessKey: 'secret-key',
      },
      filePath: file,
      fileName: 'snapshot.bin',
      now: new Date('2026-08-17T00:00:00Z'),
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(out.objectKey).toBe('cds/snapshot.bin');
    expect(out.bytes).toBe(Buffer.byteLength('verified-backup'));
    expect(calls.map((call) => call.method)).toEqual(['PUT', 'HEAD']);
    expect(calls.every((call) => call.authorization.startsWith('AWS4-HMAC-SHA256'))).toBe(true);
  });

  it('远端 checksum 不一致时失败', async () => {
    const file = path.join(os.tmpdir(), `cds-r2-test-bad-${process.pid}.bin`);
    created.push(file);
    fs.writeFileSync(file, 'verified-backup');
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'PUT') {
        const body = init.body as unknown as AsyncIterable<Buffer>;
        for await (const _chunk of body) { /* consume the production stream */ }
        return new Response('', { status: 200 });
      }
      return new Response('', { status: 200, headers: { 'content-length': '15', 'x-amz-meta-sha256': 'wrong' } });
    };
    await expect(uploadAndVerifyR2Backup({
      config: {
        endpoint: 'https://storage.invalid', bucket: 'backup', prefix: 'cds',
        accessKeyId: 'access-id', secretAccessKey: 'secret-key',
      },
      filePath: file,
      fileName: 'snapshot.bin',
      fetchImpl: fetchImpl as typeof fetch,
    })).rejects.toThrow('checksum');
  });

  it('下载后按远端大小和 sha256 校验再原子落盘', async () => {
    const file = path.join(os.tmpdir(), `cds-r2-download-${process.pid}.bin`);
    created.push(file);
    const body = Buffer.from('restorable-backup');
    const sha256 = '75cc973cdc0b77c0a27d9bb21caa779c6e40a041e067cbb4ff612d206da8b56c';
    const calls: string[] = [];
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls.push(String(init?.method));
      if (init?.method === 'HEAD') {
        return new Response('', {
          status: 200,
          headers: { 'content-length': String(body.byteLength), 'x-amz-meta-sha256': sha256 },
        });
      }
      return new Response(body, { status: 200, headers: { 'content-length': String(body.byteLength) } });
    };
    const out = await downloadAndVerifyR2Backup({
      config: {
        endpoint: 'https://storage.invalid', bucket: 'backup', prefix: 'cds',
        accessKeyId: 'access-id', secretAccessKey: 'secret-key',
      },
      objectKey: 'cds/snapshot.bin',
      filePath: file,
      now: new Date('2026-08-17T00:00:00Z'),
      fetchImpl: fetchImpl as typeof fetch,
    });
    expect(calls).toEqual(['HEAD', 'GET']);
    expect(out).toEqual({ objectKey: 'cds/snapshot.bin', bytes: body.byteLength, sha256 });
    expect(fs.readFileSync(file)).toEqual(body);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(os.tmpdir()).some((name) => name.startsWith(`cds-r2-download-${process.pid}.bin.tmp-`))).toBe(false);
  });

  it('下载校验失败时删除临时文件且不覆盖既有目标', async () => {
    const file = path.join(os.tmpdir(), `cds-r2-download-bad-${process.pid}.bin`);
    created.push(file);
    fs.writeFileSync(file, 'known-good');
    const body = Buffer.from('corrupted');
    const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      if (init?.method === 'HEAD') {
        return new Response('', {
          status: 200,
          headers: {
            'content-length': String(body.byteLength),
            'x-amz-meta-sha256': 'a'.repeat(64),
          },
        });
      }
      return new Response(body, { status: 200 });
    };
    await expect(downloadAndVerifyR2Backup({
      config: {
        endpoint: 'https://storage.invalid', bucket: 'backup', prefix: 'cds',
        accessKeyId: 'access-id', secretAccessKey: 'secret-key',
      },
      objectKey: 'cds/snapshot.bin',
      filePath: file,
      fetchImpl: fetchImpl as typeof fetch,
    })).rejects.toThrow('checksum');
    expect(fs.readFileSync(file, 'utf8')).toBe('known-good');
    expect(fs.readdirSync(os.tmpdir()).some((name) => name.startsWith(`cds-r2-download-bad-${process.pid}.bin.tmp-`))).toBe(false);
  });

  describe('内存对象上传（验收报告 / 审计日志）', () => {
    const config = {
      endpoint: 'https://storage.invalid', bucket: 'reports', prefix: 'cds',
      accessKeyId: 'access-id', secretAccessKey: 'secret-key',
    };
    const html = Buffer.from('<!doctype html><title>验收报告</title>'.repeat(40));
    const sha = crypto.createHash('sha256').update(html).digest('hex');

    function edgeLikeFetch(seen: Array<{ method: string; headers: Headers }>) {
      return async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const headers = new Headers(init?.headers);
        seen.push({ method: String(init?.method), headers });
        if (init?.method === 'PUT') return new Response('', { status: 200 });
        const identity = headers.get('accept-encoding') === 'identity';
        return new Response(null, {
          status: 200,
          headers: identity
            ? { 'content-length': String(html.byteLength), 'x-amz-meta-sha256': sha }
            : { 'content-length': '97', 'content-encoding': 'gzip', 'x-amz-meta-sha256': sha },
        });
      };
    }

    it('回读校验声明不压缩，文本对象的长度按原始字节比对', async () => {
      const seen: Array<{ method: string; headers: Headers }> = [];
      const out = await uploadAndVerifyR2Object({
        config, objectKey: 'cds-acceptance-reports/p/r.html', body: html,
        contentType: 'text/html; charset=utf-8', fetchImpl: edgeLikeFetch(seen) as typeof fetch,
      });
      expect(out).toEqual({ objectKey: 'cds-acceptance-reports/p/r.html', bytes: html.byteLength, sha256: sha });
      const head = seen.find((call) => call.method === 'HEAD');
      expect(head?.headers.get('accept-encoding')).toBe('identity');
      expect(head?.headers.get('authorization')).not.toContain('accept-encoding');
    });

    it('长度与 checksum 分开报，便于区分传输层和对象本身问题', async () => {
      const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        if (init?.method === 'PUT') return new Response('', { status: 200 });
        return new Response(null, { status: 200, headers: { 'content-length': '97', 'content-encoding': 'gzip' } });
      };
      await expect(uploadAndVerifyR2Object({
        config, objectKey: 'k.html', body: html, fetchImpl: fetchImpl as typeof fetch,
      })).rejects.toThrow(`长度不一致：本地 ${html.byteLength} 字节，远端回应 97 字节（content-encoding=gzip）；远端没有返回 sha256 元数据`);
    });
  });
});
