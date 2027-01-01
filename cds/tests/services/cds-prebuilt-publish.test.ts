import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
type Step = { name: string; if?: string; run?: string; with?: Record<string, unknown>; env?: Record<string, string> };
const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/cds-prebuilt.yml'), 'utf8')) as {
  jobs: Record<string, { steps: Step[]; needs?: string[]; if?: string; 'timeout-minutes'?: number;
    strategy?: { matrix: { shard: (string | number)[] } } }>;
};
const publish = workflow.jobs.publish.steps;
const stamp = publish.find(s => s.name === 'Restamp the verified build for this commit')!;
const helper = 'cds/scripts/push-cds-image.sh';

// Exercise the exact workflow shell and real push helper without touching Docker or a registry.
// Each build waits for all three starts. Each auxiliary push waits for its peer.
function execute(script: string, failure = '') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-push-'));
  try {
    fs.mkdirSync(path.join(dir, path.dirname(helper)), { recursive: true });
    fs.copyFileSync(path.join(root, helper), path.join(dir, helper));
    const result = spawnSync('bash', ['-ec', String.raw`
      sleep() { if [[ "$1" != 2 ]]; then command sleep "$@"; fi; }
      await_file() {
        for _ in {1..150}; do
          if [[ -e "$RUNNER_TEMP/$1" ]]; then return 0; fi
          sleep 0.01
        done
        return 93
      }
      docker() {
        local image name
        case "$1" in
          build)
            shift
            while [[ "$#" -gt 0 && "$1" != -t ]]; do shift; done
            image=$2
            name=$(basename "$image" ":sha-$GITHUB_SHA")
            cat > "$RUNNER_TEMP/$name.dockerfile"
            for tag in cds-dist cds-design-cover cds-preview; do await_file "$tag.dockerfile" || return 91; done
            grep -Fx "FROM $IMAGES/$name:verified-$INPUTS" "$RUNNER_TEMP/$name.dockerfile" || return 92
            [[ "$FAIL" != "build-$name" ]] || return 41
            touch "$RUNNER_TEMP/$name.built"
            ;;
          create)
            for name in cds-dist cds-design-cover cds-preview; do [[ -f "$RUNNER_TEMP/$name.built" ]] || return 90; done
            echo fixture ;;
          cp)
            case "$2" in
              fixture:/manifest.json) cp manifest.json "$3" ;;
              fixture:/web-dist/.build-sha) cp build-sha "$3" ;;
              fixture:/dist/index.js) echo code > "$3" ;;
              *) return 72 ;;
            esac ;;
          rm) return 0 ;;
          run)
            if [[ "$FAIL" == verify && "$*" == *cds-preview* ]]; then echo wrong; return 0; fi
            if [[ "$*" == *manifest.json ]]; then cat manifest.json; else cat build-sha; fi ;;
          push)
            echo "$2" >> "$RUNNER_TEMP/pushes"
            name=$(basename "$2" ":sha-$GITHUB_SHA")
            if [[ "$2" == *:sha-* ]]; then
              touch "$RUNNER_TEMP/$name.started"
              if [[ "$name" == cds-dist ]]; then
                [[ -f "$RUNNER_TEMP/cds-preview.done" && -f "$RUNNER_TEMP/cds-design-cover.done" ]] || return 98
              else
                await_file cds-preview.started || return 86
                await_file cds-design-cover.started || return 87
              fi
            fi
            if [[ "$FAIL" == "push-$name" ]]; then echo denied; return 42; fi
            if [[ "$FAIL" == blob || ( "$FAIL" == once && ! -f "$RUNNER_TEMP/$name.tried" ) ]]; then
              touch "$RUNNER_TEMP/$name.tried"; echo 'unknown blob' >&2; return 43
            fi
            if [[ "$FAIL" == other ]]; then echo 'unknown blob'; echo denied; return 44; fi
            touch "$RUNNER_TEMP/$name.done" ;;
          *) return 73 ;;
        esac
      }
      export -f docker await_file sleep
    ` + '\n' + script], {
      cwd: dir, timeout: 9000, encoding: 'utf8',
      env: {
        PATH: process.env.PATH, GITHUB_WORKSPACE: dir, RUNNER_TEMP: dir, FAIL: failure, IMAGES: 'registry/test',
        GITHUB_SHA: 'release', REF_NAME: 'main', GITHUB_RUN_ID: '17', INPUTS: 'key',
      },
    });
    if (result.error) throw result.error;
    const log = path.join(dir, 'pushes');
    const pushes = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
    expect(fs.readdirSync(dir).filter(f => f.startsWith('cds-image-push.'))).toEqual([]);
    return { status: result.status, pushes };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('CDS release publication', () => {
  it('工作台整套单跑，其余五片无缺口，任一片失败都不能发布新构建', () => {
    const { tests, publish: gate } = workflow.jobs;
    const step = tests.steps.find(s => s.name === 'Test CDS before publishing executable artifacts')!;
    expect(step.env?.SHARD).toBe('${{ matrix.shard }}');
    const file = 'tests/web/design-v2-workspace.test.ts';
    const calls = tests.strategy!.matrix.shard.map(shard => {
      const result = spawnSync('bash', ['-ec', 'pnpm() { echo "$@"; }\n' + step.run], {
        env: { PATH: process.env.PATH, SHARD: String(shard) }, encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      return result.stdout.trim();
    });
    expect(calls.sort()).toEqual([
      ...[1, 2, 3, 4, 5].map(i => `-C cds exec vitest run --shard=${i}/5 --exclude=${file}`),
      '-C cds exec vitest run ' + file,
    ].sort());
    expect(tests['timeout-minutes']).toBe(6);
    expect(gate.needs).toContain('tests');
    expect(gate.if).toContain("needs.tests.result == 'success'");
  });

  it('checks out only the push helper on the verified path', () => {
    const checkout = publish.find(s => s.name === 'Checkout the verified push helper')!;
    expect(checkout.if).toBe(stamp.if);
    expect(checkout.with?.['sparse-checkout']).toBe('/' + helper);
    expect(publish.indexOf(checkout)).toBeLessThan(publish.indexOf(stamp));
  });

  it.each(['', 'once'])('joins independent builds and publishes dist last (%s)', failure => {
    const { status, pushes } = execute(stamp.run!, failure);
    expect(status).toBe(0);
    const copies = failure ? 2 : 1;
    expect(pushes).toHaveLength(3 * copies);
    expect(pushes.slice(-copies)).toEqual(Array(copies).fill('registry/test/cds-dist:sha-release'));
    for (const name of ['cds-design-cover', 'cds-preview']) {
      expect(pushes.filter(t => t === 'registry/test/' + name + ':sha-release')).toHaveLength(copies);
    }
  });

  it.each(['build-cds-preview', 'build-cds-dist', 'build-cds-design-cover', 'verify',
    'push-cds-preview', 'push-cds-design-cover', 'blob'])('blocks the update on %s', failure => {
    const { status, pushes } = execute(stamp.run!, failure);
    expect(status).not.toBe(0);
    if (failure === 'verify' || failure.startsWith('build-')) expect(pushes).toEqual([]);
    else expect(pushes).toHaveLength(failure === 'blob' ? 4 : 2);
    expect(pushes).not.toContain('registry/test/cds-dist:sha-release');
  });

  it.each(['cds-preview', 'cds-design-cover', 'cds-runtime'])('retries only the same %s candidate on the exact diagnostic', name => {
    const steps = workflow.jobs['build-and-push'].steps;
    const push = steps.find(s => s.run?.includes(helper) && s.run.includes('/' + name + ':candidate-'))!;
    const tag = 'registry/test/' + name + ':candidate-release';
    expect(execute(push.run!, 'once')).toEqual({ pushes: [tag, tag], status: 0 });
    expect(execute(push.run!, 'blob')).toEqual({ pushes: [tag, tag], status: 43 });
    expect(execute(push.run!, 'other')).toEqual({ pushes: [tag], status: 44 });
  });
});
