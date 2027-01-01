import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import yaml from 'js-yaml';

const repoRoot = path.resolve(__dirname, '../../..');
const scriptPath = path.join(repoRoot, 'cds', 'exec_cds.sh');

describe('exec_cds.sh nginx template guard', () => {
  it('通配及自定义预览域名尊重源站缓存限制，主控和直连代理仍保持原规则', () => {
    const script = fs.readFileSync(scriptPath, 'utf8');
    const core = script.slice(script.indexOf('proxy_core() {'), script.indexOf('nginx_compose() {'));
    const rendered = execFileSync('bash', ['-eu', '-c', [
      core, 'NGINX_CERTS_DIR=/dev/null', 'emit_server_blocks example.test',
      'emit_custom_preview_server_block custom.test',
      'emit_direct_proxy_server_block direct.test http://127.0.0.1:8080',
    ].join('\n')], { encoding: 'utf8' });
    const [dashboard, wildcard, custom, direct] = rendered.split(/^server \{/m).slice(1);
    for (const server of [dashboard, direct]) {
      expect(server).toMatch(/add_header Cache-Control\s+"no-cache" always;/);
      expect(server).not.toContain('$cds_preview_cache_guard');
    }
    for (const server of [wildcard, custom]) {
      expect(server).toContain('add_header Cache-Control "no-cache, no-store, must-revalidate" always;');
      const location = server.slice(server.indexOf('location / {'));
      expect(location).toContain('proxy_cache     off;');
      expect(location.match(/add_header Cache-Control.*$/gm))
        .toEqual(['add_header Cache-Control $cds_preview_cache_guard always;']);
    }
    expect(core).toContain('map $upstream_http_cache_control $cds_preview_cache_guard');
  });

  it('does not enable upstream keepalive for cds_worker preview traffic', () => {
    const script = fs.readFileSync(scriptPath, 'utf8');
    expect(script).toContain('upstream cds_worker { server 127.0.0.1:${worker}; }');
    expect(script).not.toMatch(/upstream cds_worker \{[^}]*keepalive/i);
  });
});

it('generated nginx Compose limits json-file logging to three 50m files', () => {
  const script = fs.readFileSync(scriptPath, 'utf8');
  const body = script.match(/compose_content=\$\(cat <<EOF\n([\s\S]*?)\nEOF\n\)/)![1];
  const generated = execFileSync('/bin/bash', ['-c', 'NGINX_CONTAINER=test_nginx; cat <<EOF\n'+body+'\nEOF'], {encoding:'utf8'});
  const compose = yaml.load(generated) as any;
  expect(compose.services.nginx.logging).toEqual({driver:'json-file',options:{'max-size':'50m','max-file':'3'}});
});

it('Nginx writes to the bounded Docker streams explicitly',()=>{
 const source=fs.readFileSync(scriptPath,'utf8');
 expect(source).toContain('access_log  /dev/stdout;');
 expect(source).toContain('error_log   /dev/stderr warn;');
});
