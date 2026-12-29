import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const sha = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value) ? value : undefined;
export const repo = 'inernoro/prd_agent';
export const remote = 'https://github.com/' + repo + '.git';

type Operation = 'refs' | 'push' | 'list' | 'create' | 'confirm';
type Scope = { branch: string; head: string; attempts: string[] };

// Do not store command lines, user data, unrecognized refs, request bodies, or exception text.
export function responseFacts(op: Operation, stdout: string, scope: Scope) {
  if (op === 'refs' || op === 'push') {
    const refs = stdout.split('\n').filter(line => line.endsWith('\trefs/heads/main') ||
      line.endsWith('\trefs/heads/' + scope.branch)).slice(0, 2).map(line => sha(line.split('\t')[0]));
    return { data: stdout, facts: { refs, format: 'git' } };
  }
  const header = /^(HTTP\/[\d.]+ (\d+)[^\n]*\n[\s\S]*?)\r?\n\r?\n/.exec(stdout);
  const body = stdout.slice(header?.[0].length ?? 0);
  const requestId = /^x-github-request-id:\s*([A-F\d:-]{1,100})\s*$/im.exec(header?.[1] ?? '')?.[1];
  const status = header ? Number(header[2]) : undefined;
  const facts = { requestId, status, bytes: Buffer.byteLength(body),
    contentType: /^content-type:\s*(application\/(?:problem\+)?json)\b/im.exec(header?.[1] ?? '')?.[1] };
  try {
    const data = JSON.parse(body);
    const prs = (Array.isArray(data) ? data : [data]).slice(0, 2).map(item => ({
      number: Number.isSafeInteger(item?.number) ? item.number : undefined,
      state: ['open', 'closed'].includes(item?.state) ? item.state : undefined,
      head: sha(item?.head?.sha), sameHead: item?.head?.sha === scope.head, sameBranch: item?.head?.ref === scope.branch,
      sameRepo: item?.base?.repo?.full_name === repo && item?.head?.repo?.full_name === repo,
      main: item?.base?.ref === 'main', draft: item?.draft === true, autoMerge: item?.auto_merge != null,
    }));
    return { data: body, facts: { ...facts, format: 'json', prs } };
  } catch {
    return { data: undefined, facts: { ...facts, format: body ? 'invalid' : 'empty' } };
  }
}

/** A private persistent directory on the trusted verifier, outside the untrusted checkout. */
export async function auditDirectory() {
  const dir = process.env.CDS_HEALING_REVIEW_AUDIT_DIR;
  if (!dir || !path.isAbsolute(dir)) throw new Error('missing_audit_directory');
  const actual = await realpath(dir);
  const root = await realpath('..');
  if (actual === root || actual.startsWith(root + path.sep)) throw new Error('unsafe_audit_directory');
  await access(actual, constants.W_OK | constants.X_OK);
  return actual;
}

export function github(scope: Scope) {
  let attempt = 0;
  return async (op: Operation, ...args: string[]): Promise<string> => {
    if (!sha(scope.head)) throw new Error('invalid_audit_target');
    const filename = path.join(await auditDirectory(), scope.head + '.jsonl');
    const file = await open(filename, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      const transport = op === 'refs' || op === 'push' ? 'git' : 'gh';
      const method = op === 'create' ? 'POST' : 'GET';
      const argv = transport === 'git' ? args :
        ['api', '--hostname', 'github.com', '--include', '--method', method, ...args];
      const start = Date.now();
      let code: number | string = 0, stdout = '';
      try {
        ({ stdout } = await execute(transport, argv, { timeout: 45_000, maxBuffer: 1_000_000,
          env: { ...process.env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0' } }));
      } catch (error) {
        const failed = error as { code?: number; stdout?: string; killed?: boolean };
        code = failed.killed ? 'timeout' : Number.isSafeInteger(failed.code) ? failed.code! : 'transport_failed';
        stdout = typeof failed.stdout === 'string' ? failed.stdout : '';
      }
      const { data, facts } = responseFacts(op, stdout, scope);
      const end = Date.now();
      const record = { head: scope.head, attempts: scope.attempts, repo, op, attempt: ++attempt, start, end,
        durationMs: end - start, transport, method: transport === 'git' ? op : method, code, received: !!stdout, facts };
      try {
        await file.writeFile(JSON.stringify(record) + '\n');
        await file.sync();
      } catch { throw new Error('audit_failed'); }
      if (code !== 0 || data === undefined) throw new Error('github_response_unconfirmed');
      return data.trim();
    } finally { await file.close(); }
  };
}
