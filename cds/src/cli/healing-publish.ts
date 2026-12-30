// Optional publisher in the external worker only. The default transport uses the host's publisher.
import { github, remote, repo } from './healing-github.js';
import { ensure } from './healing-verification.js';

export interface PublishRequest {
  stage: 'publish';
  base: 'main';
  head: string;
  branch: string;
  repo: typeof repo;
  attempts: string[];
  changes: { title: string; reproduction: string; fix: string; assertions: number }[];
}

export async function publish(request: PublishRequest, base: string, run = github(request)) {
  const { branch, head, changes } = request;
  ensure(request.repo === repo && request.base === 'main' &&
    /^codex\/cds-healing-[a-z0-9][a-z0-9-]{0,69}$/.test(branch) &&
    [base, head].every(value => /^[a-f0-9]{40}$/.test(value)), 'invalid_publish_target');
  const refs = await run('refs', 'ls-remote', '--heads', remote, 'refs/heads/main', 'refs/heads/' + branch);
  const main = refs.split('\n').find(line => line.endsWith('\trefs/heads/main'));
  const current = refs.split('\n').find(line => line.endsWith('\trefs/heads/' + branch));
  ensure(!current || current === head + '\trefs/heads/' + branch, 'remote_branch_changed');
  const pulls = 'repos/' + repo + '/pulls';
  const find = async (): Promise<{ number: number } | undefined> => {
    const query = new URLSearchParams({ head: 'inernoro:' + branch, state: 'all', per_page: '2' });
    const prs = JSON.parse(await run('list', pulls + '?' + query));
    ensure(Array.isArray(prs), 'invalid_proposal_list');
    if (prs.length === 0) return;
    const [pr] = prs;
    ensure(prs.length === 1 && pr.state === 'open' && pr.base.ref === 'main' && pr.head.sha === head &&
      pr.head.ref === branch && pr.head.repo.full_name === repo && Number.isSafeInteger(pr.number) && pr.number > 0,
      'proposal_conflict');
    return { number: pr.number };
  };
  const existing = await find();
  if (existing) return existing;
  ensure(main === base + '\trefs/heads/main', 'main_changed');
  if (!current) await run('push', 'push', '--no-follow-tags', remote, head + ':refs/heads/' + branch);
  const body = [
    '## 摘要', '自愈中心根据同一项目的脱敏观测，在隔离工作区复现问题并提交修复。', '',
    '## 改动 diff', ...changes.map(c => '- ' + c.title + '，修复提交 ' + c.fix), '',
    '## 测试', ...changes.map(c => '- [x] ' + c.reproduction + ' 中有 ' + c.assertions + ' 项断言失败，修复后同组测试通过。'),
    '- [ ] 远端 CI 和人工评审待完成。', '', '## 风险与已知边界', '没有重放线上操作，提案通过验证不代表生产已恢复。',
    '', '## 后续事项', '请核对改动范围、分支检查和原始问题的恢复证据。',
  ].join('\n');
  // Only one create attempt. A transport timeout can mean GitHub accepted it. Never suppress an audit failure.
  try {
    await run('create', pulls, '-f', 'base=main', '-f', 'head=' + branch, '-f',
      'title=fix(cds): ' + changes.map(c => c.title).join('、'), '-f', 'body=' + body);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'github_response_unconfirmed') throw error;
  }
  const result = await find();
  ensure(result, 'missing_proposal');
  return result;
}
