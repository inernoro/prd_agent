import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { DeploymentFailurePath } from '../../web/src/components/deployment/DeploymentFailurePath.js';
import { deploymentPath } from '../../src/services/deployment-path.js';
import type { DeploymentRun } from '../../src/types.js';

it('renders the observed boundary without claiming a successful build or blaming CDS', () => {
  const run = {
    id: 'dr_1', status: 'failed', phase: 'artifact-wait-ended', events: [],
    failure: { code: 'registry.authentication_required', owner: 'unknown' },
  } as unknown as DeploymentRun;
  const html = renderToStaticMarkup(createElement(DeploymentFailurePath, {
    path: deploymentPath(run)!, runId: run.id, code: run.failure!.code,
  }));
  expect(html).toContain('aria-label="部署链路"');
  expect(html.match(/aria-current="step"/g)).toHaveLength(1);
  expect(html).toMatch(/上游构建.*待确认.*镜像核验.*中断.*应用启动.*未执行.*健康检查.*未执行/);
  expect(html).toContain('CDS 管理员与项目管理员');
  expect(html).toContain('复制诊断');
  expect(html).not.toContain('责任侧');
});
