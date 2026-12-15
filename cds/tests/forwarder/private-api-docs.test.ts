import { describe, expect, it } from 'vitest';
import { isPrivateApiDocPath } from '../../src/forwarder/private-api-docs.js';
import { normalizeWebEntryPath, parseWebEntryLabels, resolveWebEntry } from '../../src/services/web-entry.js';

describe('公开预览不能发布私有接口文档', () => {
  it.each([
    '/swagger', '/Swagger/Index.html?x=1', '/api/swagger/v1/swagger.json',
    '/swagger-ui.html', '/swagger-ui/index.html', '/swagger-resources/configuration/ui',
    '/v3/api-docs', '/v2/api-docs.yaml', '/redoc', '/openapi', '/api/openapi.yaml',
    '/api/openapi/v1.json', '/api/openapi.json?download', '/SWAGGER.YML',
    '/api/%73wagger/index.html', '/api%252Fswagger%252Findex.html',
    '/api//Swagger;v=3/index.html', '/api%5cSWAGGER%5cindex.html',
    '/swagger%3fignored', '/api/%zz/%73wagger', '/api/%2525252573wagger',
  ])('拒绝历史配置和新声明 %s', (path) => {
    expect(isPrivateApiDocPath(path)).toBe(true);
    expect(normalizeWebEntryPath(path)).toBeNull();
    expect(resolveWebEntry({ webEntry: { name: 'API', path } })).toBeNull();
    expect(parseWebEntryLabels({ 'cds.web-entry-name': 'API', 'cds.web-entry-path': path })).toBeUndefined();
  });

  it.each([
    '/', '/health', '/healthz', '/ready', '/api/version', '/api/swagger-tools',
    '/api/data?next=/swagger', '/openapi/customers', '/openapi/v1/chat/completions',
    '/news/openapi-guide', '/docs', '/products/100%25', '/assets/openapi.js',
  ])('保留业务请求 %s', (path) => {
    expect(isPrivateApiDocPath(path)).toBe(false);
  });
});
