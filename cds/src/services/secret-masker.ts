import { retiredExtraIds } from './branch-retirement.js';
/**
 * Secret masking helper for container exec / log output.
 *
 * Background: `POST /branches/:id/container-exec` and `POST /branches/:id/container-logs`
 * stream `docker exec` / `docker logs` output back to the API caller. If the
 * caller is the cdscli or an AI Agent (most common case during onboarding /
 * UAT), the output ends up in the AI's transcript or in CI logs — which means
 * any container env var like `GITHUB_PAT=...`, `MYSQL_ROOT_PASSWORD=...`,
 * `JWT_SECRET=...`, etc. that happens to appear in the output would be leaked.
 *
 * This is a HIGH severity finding from the 2026-05-02 onboarding UAT (F15).
 *
 * The masker covers two common shapes:
 *
 *   1. KEY=VALUE shell exports (`env`, `printenv`, build logs that echo env)
 *      — matched against a whitelist of well-known sensitive key names so
 *        normal config like `LOG_LEVEL=info` or `NODE_ENV=production` is
 *        never mangled.
 *   2. HTTP auth headers (`Authorization: Bearer <token>`,
 *      `Authorization: Basic <b64>`) — matched generically since they are
 *        always sensitive regardless of context.
 *
 * The replacement is `***[masked]***` — a 1-token marker so the operator can
 * still tell that *something* was filtered without seeing the secret. This is
 * deliberately not the empty string (which would let an attacker probe for
 * "is the masker active here?" by counting characters).
 *
 * Admins / debugging cases can opt out by passing `mask: false` (the route
 * layer maps `?unmask=1` query string → `mask: false`). This is a manual
 * escalation path — by default any output that flows to an API consumer is
 * masked.
 */

/**
 * Whitelist of sensitive env var names. Each entry is matched
 * case-insensitively against the key portion of `KEY=value` patterns.
 *
 * Add a new entry here when a new infra service is integrated. We keep this
 * list centralized rather than inlining names at each call site so the
 * coverage audit is a single grep.
 *
 * Patterns are deliberately broad — substring match — because real-world env
 * names have many variants (`MYSQL_PASSWORD`, `MYSQL_ROOT_PASSWORD`,
 * `MYSQL_PWD`, `DATABASE_PASSWORD`, ...). Better to over-mask than leak.
 */
/**
 * Underscore-friendly word boundary helper. In env var names (`GITHUB_PAT`,
 * `MYSQL_ROOT_PASSWORD`), `_` is a regex word char so `\b` never fires
 * around it. We instead use `(^|_)` / `(_|$)` which behaves like a true
 * boundary for SCREAMING_SNAKE keys.
 *
 * Sensitive substrings to look for. Each entry is a regex source string;
 * `isSensitiveKey` runs each one with the underscore-aware boundary applied.
 */
const SENSITIVE_KEY_PATTERNS: RegExp[] = [
  // Tokens / API keys
  /(?:^|_)TOKEN(?:_|$)/i,
  /(?:^|_)API_?KEYS?(?:_|$)/i,
  /(?:^|_)SECRETS?(?:_|$)/i,
  /(?:^|_)PAT(?:_|$)/i, // GitHub Personal Access Token (e.g. GITHUB_PAT)
  /(?:^|_)PRIVATE_?KEYS?(?:_|$)/i,
  /(?:^|_)ACCESS_?KEYS?(?:_|$)/i, // R2_ACCESS_KEY, AWS_ACCESS_KEY
  /(?:^|_)SECRET_?KEYS?(?:_|$)/i,
  /(?:^|_)KEYS?(?:_|$)/i, // last fallback (catches lone XYZ_KEY)
  /^DatabaseMigration(?:__|:)(?:ConnectionString|Redis)$/i,
  // Passwords / credentials
  /(?:^|_)PASSWORDS?(?:_|$)/i,
  /(?:^|_)PWD(?:_|$)/i,
  /(?:^|_)PASSPHRASES?(?:_|$)/i,
  /(?:^|_)CREDENTIALS?(?:_|$)/i,
  /(?:^|_)AUTH(?:_|$)/i,
  // Specific high-value secrets
  /(?:^|_)JWT(?:_|$)/i, // JWT_SECRET, JWT_KEY
  /(?:^|_)CLIENT_SECRET(?:_|$)/i,
  /(?:^|_)WEBHOOK(?:_|$)/i, // SMTP / webhook URLs often contain creds
  /(?:^|_)SMTP_(?:PASSWORD|USER|PASS|HOST|URL)(?:_|$)/i,
];

/**
 * Tests whether a key name (left side of `KEY=value`) looks sensitive.
 * Used by the line-by-line masker.
 *
 * Exported for unit tests so we can verify the pattern coverage directly
 * without going through full string masking.
 */
/**
 * Insert `_` at camelCase / PascalCase word boundaries so the SCREAMING_SNAKE
 * `(?:^|_)WORD(?:_|$)` patterns also fire on .NET-style config keys.
 *
 * The provenance endpoint surfaces keys like `Changelog__GitHubToken`,
 * `GitHubOAuth__ClientSecret`, `ApiKeyCrypto__LegacySecrets` — the sensitive
 * words (Token / Secret / Key) sit at camelCase boundaries that `_`-anchored
 * patterns never see, so those secrets were returned in plaintext. Normalizing
 * `GitHubToken` -> `Git_Hub_Token`, `ClientSecret` -> `Client_Secret`,
 * `ApiKeyCrypto` -> `Api_Key_Crypto` makes the existing patterns match. This
 * only ADDS boundaries, so SCREAMING_SNAKE keys are unchanged and nothing that
 * matched before stops matching.
 */
function withCamelBoundaries(key: string): string {
  return key
    // Keep the OAuth protocol prefix atomic. Without this, `OAuth` splits to
    // `O_Auth` and the AUTH pattern fires on a public `GitHubOAuth__ClientId`
    // — over-masking a non-secret identifier. `GitHubOAuth__ClientSecret` still
    // masks (via SECRET), so this only restores ClientId visibility.
    .replace(/OAuth/g, 'Oauth')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2') // fooBar -> foo_Bar
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2'); // APIKey -> API_Key
}

export function isSensitiveKey(key: string): boolean {
  const normalized = withCamelBoundaries(key);
  return SENSITIVE_KEY_PATTERNS.some((p) => p.test(key) || p.test(normalized));
}

/**
 * Mask sensitive content in arbitrary text output.
 *
 * Operates line-by-line so that:
 *   - A single bad line doesn't poison the rest of the buffer
 *   - Multi-line `env` output (the most common leak vector) is handled cleanly
 *   - Stack traces / build logs that incidentally contain a `XXX_TOKEN=abc`
 *     line still have everything else preserved
 *
 * Returns the input unchanged when `mask` is false (admin escalation path).
 * Always returns a string even if input was empty.
 */
export function maskSecrets(input: string | null | undefined, opts: { mask?: boolean } = {}): string {
  const text = input ?? '';
  if (opts.mask === false) return text;
  if (!text) return text;

  // Multi-line blocks first (#1448): a PEM private key body spans ~27 lines and
  // only the BEGIN line carries a `KEY=` prefix, so the line-mode pass below
  // masks the header and leaks every following line of the key body. Replace
  // the whole BEGIN..END span before splitting; an unterminated block (output
  // truncated by maxBuffer / timeout) is masked through to end of text.
  const lines = text.replace(PEM_PRIVATE_KEY_BLOCK, '***[masked]***').split('\n');
  const out: string[] = [];
  for (const line of lines) {
    out.push(maskLine(line));
  }
  return out.join('\n');
}

/**
 * Mask a single line. Pulled out so the line-mode logic can be unit-tested
 * in isolation, and so streaming consumers (e.g. `docker logs -f`) that
 * receive partial lines can call this directly with each chunk.
 */
export function maskLine(line: string): string {
  let working = line;

  // Step 1: HTTP Authorization headers — always sensitive regardless of key.
  // Run BEFORE the KEY=VALUE pass so a generic `token: Bearer xxx` log line
  // doesn't get half-eaten by the env regex. Match case-insensitively.
  // Replace the value with the masked marker but keep the scheme so callers
  // debugging "what type of auth is this endpoint expecting?" still get an
  // answer.
  working = working.replace(
    /\b(Authorization\s*:\s*)(Bearer|Basic|Token|ApiKey)\s+\S+/gi,
    (_m, header: string, scheme: string) => `${header}${scheme} ***[masked]***`,
  );

  // Step 2: Bare `Bearer <token>` / `Basic <token>` patterns (when the
  // header was already split off by the logger). Don't touch the literal
  // word "Bearer" / "Basic" alone — only when followed by a non-empty token.
  // The 8+ char minimum avoids false-positives on short words like
  // "Token EOF" in source comments.
  working = working.replace(
    /\b(Bearer|Basic|ApiKey)\s+[A-Za-z0-9._\-+/=]{8,}/g,
    (_m, scheme: string) => `${scheme} ***[masked]***`,
  );

  // Step 3: KEY=VALUE patterns (env exports / printenv / build logs).
  // Capture pieces so we can reconstitute the prefix verbatim:
  //   - leading whitespace / quote / brace (preserved)
  //   - KEY name (matched against the sensitive whitelist)
  //   - = / : separator + value (replaced with ***[masked]***)
  //
  // The regex is intentionally tolerant about the value side — we accept
  // anything that's not a whitespace boundary, and stop at the first
  // un-quoted whitespace. If the value itself was quoted ("foo bar"), we
  // mask the whole thing in one shot.
  working = working.replace(
    /(^|[\s"'{,])([A-Za-z_][A-Za-z0-9_]*)(\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;]*)/g,
    (match, prefix: string, key: string, sep: string, value: string) => {
      // Mask when the KEY name is sensitive OR the VALUE is a secret by its own
      // shape (URL creds / connection-string password / vendor token prefix).
      // The value-shape arm makes line-mode masking match maskEnvRecord, so a
      // log line like `NEUTRAL_A=ghp_...` or `DATABASE_URL=postgres://u:p@h/db`
      // — sensitive value under a non-sensitive key — is masked in log snapshots
      // / resource logs / container logs too (Codex PR #1008 review). Strip
      // surrounding quotes so the ^-anchored URL detector still matches.
      const bareValue = value.replace(/^(["'])([\s\S]*)\1$/, '$2');
      if (isSensitiveKey(key) || looksLikeSecretBearingValue(bareValue)) {
        return `${prefix}${key}${sep}***[masked]***`;
      }
      return match;
    },
  );

  // Step 4: line-level secret scrub for what the KEY=VALUE pass structurally
  // cannot see. (a) The value regex truncates at the first `;` and its prefix
  // class excludes `;`, so a `;Password=` segment deeper in an ADO.NET/ODBC
  // connection string (e.g. `SQLSERVER_URL=Server=x;User Id=sa;Password=hunter2;`)
  // is never matched (Codex PR #1008 review). (b) Secrets not in KEY=VALUE form
  // at all — a bare `ghp_...` token or a `scheme://user:pass@` URL sitting in
  // free log text. These are prefix/structure-anchored so plain URLs, commit
  // SHAs, and ids are not touched.
  working = working.replace(CONN_STRING_PASSWORD_SEGMENT_GLOBAL, (_m, head: string) => `${head}***[masked]***`);
  working = working.replace(URL_CREDENTIALS_INLINE_GLOBAL, (_m, head: string) => `${head}***[masked]***@`);
  for (const re of SECRET_VALUE_PATTERNS_GLOBAL) {
    working = working.replace(re, '***[masked]***');
  }

  return working;
}

/**
 * Convenience wrapper for object payloads. Walks string properties recursively
 * and masks each one. Non-string values pass through untouched.
 *
 * Used by route handlers that wrap exec output in `{ stdout, stderr }`-shaped
 * JSON envelopes — those need each leaf string masked, not the JSON serialized
 * form (which would be unreadable after mangling).
 */
export function maskSecretsInObject<T>(obj: T, opts: { mask?: boolean } = {}): T {
  if (opts.mask === false) return obj;
  return walk(obj) as T;

  function walk(value: unknown): unknown {
    if (typeof value === 'string') return maskSecrets(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === 'object') {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        result[k] = walk(v);
      }
      return result;
    }
    return value;
  }
}

const SENSITIVE_COMMAND_FLAGS = [
  '--requirepass',
  '--masterauth',
  '--password',
  '--pass',
  '--auth-token',
  '--token',
] as const;

function maskCommandString(command: string, marker: string): string {
  let masked = command;
  for (const flag of SENSITIVE_COMMAND_FLAGS) {
    const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    masked = masked.replace(
      new RegExp(`(${escaped})(=|\\s+)("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s]+)`, 'gi'),
      (_match, name: string, separator: string) => `${name}${separator}${marker}`,
    );
  }
  return masked;
}

/**
 * 脱敏基础设施启动命令中的凭据参数，同时保持 string / string[] 形状供前端展示。
 * 环境变量由 maskEnvRecord 处理；本函数只处理不带 KEY=VALUE 外壳的 CLI flag。
 */
export function maskCommandSecrets<T extends string | string[] | undefined>(
  command: T,
  marker = '***',
): T {
  if (typeof command === 'string') return maskCommandString(command, marker) as T;
  if (!Array.isArray(command)) return command;
  const result = command.map((part) => maskCommandString(String(part), marker));
  for (let i = 0; i < result.length - 1; i += 1) {
    if (SENSITIVE_COMMAND_FLAGS.some((flag) => result[i].toLowerCase() === flag)) {
      result[i + 1] = marker;
      i += 1;
    }
  }
  return result as T;
}

/**
 * Env-record masking for response serialization (branch extraProfiles, build-profile
 * overrides, trace dumps). Distinct from the line-oriented `maskSecrets()` above: this
 * masks a `Record<string,string>` value when EITHER
 *   - the KEY name looks sensitive (secret/password/token/key/credential), OR
 *   - the VALUE is a connection string carrying inline credentials
 *     (`scheme://user:pass@host`) — covers DATABASE_URL / MONGODB_URI / REDIS_URL etc.
 *     whose key names don't match the sensitive list but whose value still leaks a
 *     password (Codex P2 "Mask URL-style secrets in extra service env").
 * Marker defaults to `***` so a GET→edit→PUT round-trip is recognized as a mask
 * sentinel and restored to the stored value (see mergeExtraEnv).
 */
const URL_WITH_CREDENTIALS = /^[a-z][a-z0-9+.\-]*:\/\/[^@/\s]*:[^@/\s]+@/i;

/**
 * Semicolon-delimited connection string carrying an inline password
 * (`Server=...;User Id=sa;Password=secret;...` — ADO.NET / SQL Server / ODBC).
 * These don't match the `scheme://user:pass@host` URL shape, and the key name
 * (`SQLSERVER_URL`, `DATABASE`, ...) is often not sensitive, so the password
 * segment leaked through the provenance endpoint. Precise `;password=`/`pwd=`
 * detection catches them without over-masking plain URLs.
 */
const CONN_STRING_WITH_PASSWORD = /(^|;)\s*(password|pwd)\s*=[^;]/i;

/**
 * Values that ARE a secret by their own shape, regardless of key name — so a
 * bare token stashed under a neutral key (`FOO=ghp_...`) is still masked
 * (defense in depth). Deliberately prefix/structure-anchored, NOT entropy-based,
 * so commit SHAs (40-hex), account ids (32-hex), and long public ids are never
 * caught — only unambiguous vendor secret shapes.
 */
// Whole PEM private-key span (BEGIN header through matching END footer, or to
// end of text when the footer never arrives). Covers RSA / EC / OPENSSH /
// ENCRYPTED / PKCS#8 headers via the optional `[A-Z ]+ ` label.
const PEM_PRIVATE_KEY_BLOCK =
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z ]+ )?PRIVATE KEY-----|$)/g;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /\bghp_[A-Za-z0-9]{20,}/, // GitHub PAT (classic)
  /\bgithub_pat_[A-Za-z0-9_]{20,}/, // GitHub fine-grained PAT
  /\bgh[ousr]_[A-Za-z0-9]{20,}/, // gho_/ghu_/ghs_/ghr_
  /\bglpat-[A-Za-z0-9_-]{18,}/, // GitLab PAT
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/, // Stripe
  /\bsk-[A-Za-z0-9]{20,}/, // OpenAI-style
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/, // Slack
  /\bASIA[0-9A-Z]{16}\b/, // AWS temp access key id
  /\bAKIA[0-9A-Z]{16}\b/, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{30,}/, // Google API key
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/, // PEM private key
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT (header.payload.sig)
];

// Global-flagged variants for line-mode scrubbing (maskLine step 4), where we
// replace every secret-shaped substring in a log line rather than test a single
// value. Kept in sync with SECRET_VALUE_PATTERNS by construction.
const SECRET_VALUE_PATTERNS_GLOBAL: RegExp[] = SECRET_VALUE_PATTERNS.map(
  (p) => new RegExp(p.source, p.flags.includes('g') ? p.flags : p.flags + 'g'),
);
// Connection-string password segment (`;Password=secret`) anywhere on a line.
const CONN_STRING_PASSWORD_SEGMENT_GLOBAL = /((?:^|[\s;{,"'])(?:password|pwd)\s*=)([^\s;,"']+)/gi;
// Inline-credential URL password part (`scheme://user:PASS@`) anywhere on a line.
const URL_CREDENTIALS_INLINE_GLOBAL = /\b([a-z][a-z0-9+.\-]*:\/\/[^@/\s]*:)[^@/\s]+@/gi;

/**
 * Does a value carry inline credentials — URL (`scheme://user:pass@`),
 * connection-string (`...;Password=...`), or a recognizable vendor secret
 * shape (`ghp_...`, JWT, PEM key, ...)? Single SSOT for value-shape secret
 * detection used by response serialization.
 */
export function looksLikeSecretBearingValue(value: string): boolean {
  if (typeof value !== 'string') return false;
  return (
    URL_WITH_CREDENTIALS.test(value) ||
    CONN_STRING_WITH_PASSWORD.test(value) ||
    SECRET_VALUE_PATTERNS.some((p) => p.test(value))
  );
}

/**
 * Does a value look like a connection string carrying inline credentials
 * (`scheme://user:pass@host`)? Exported so the container-exec literal-value
 * masking path can reuse the SAME URL detection that maskEnvRecord uses for
 * response serialization — otherwise `echo $DATABASE_URL` leaks the raw string
 * even though GET responses mask it (Codex P2).
 */
export function looksLikeUrlWithCredentials(value: string): boolean {
  return typeof value === 'string' && URL_WITH_CREDENTIALS.test(value);
}

export function maskEnvRecord(env: Record<string, string>, marker = '***'): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    // 复用 isSensitiveKey 的完整敏感 key 覆盖（含 WEBHOOK / SMTP_* / AUTH / JWT / PAT / *_KEY 等），
    // 而非早期窄正则 secret|password|token|key|credential —— 否则 WEBHOOK_URL / SLACK_WEBHOOK / SMTP_URL /
    // AUTH_URL 这类存密钥 URL 的 key 名不命中、值又非 user:pass@ 形态时会原样泄露给任何能查看分支的调用方
    // （Codex P1「Mask webhook-style env secrets in extra services」）。叠加值为含内联凭据 URL 的兜底。
    const sensitive = isSensitiveKey(k) || looksLikeSecretBearingValue(v);
    out[k] = sensitive ? marker : v;
  }
  return out;
}

/**
 * View-safe shallow copy of a branch: mask every extraProfiles[].env AND any
 * profileOverrides[<extra-profile-id>].env, leave all other fields as-is. SSOT for "redact
 * branch-local extra-service secrets in any serialization" — used by branch list/detail/SSE
 * serializers AND the full-state broadcaster (Codex P1 "Redact extraProfiles before state-stream
 * broadcasts" + "Mask extra-profile override env in branch views"). Generic so it does not pull
 * the BranchEntry/BuildProfile types into this leaf module.
 */
export function maskBranchExtraProfilesEnv<
  T extends {
    extraProfiles?: Array<{ id?: string; env?: Record<string, string> }>;
    retiredExtraCount?: number;
    retiredExtraDigest?: string;
    retirementSnapshotDigest?: string;
    profileOverrides?: Record<string, { env?: Record<string, string> }>;
  },
>(branch: T): T {
  const hasExtra = Array.isArray(branch.extraProfiles) && branch.extraProfiles.length > 0;
  const overrideEntries = branch.profileOverrides ? Object.entries(branch.profileOverrides) : [];
  const retired = new Set(retiredExtraIds(branch));
  const hasMaskableOverride = retired.size > 0 || overrideEntries.some(([, ov]) => !!ov?.env);
  if (!hasExtra && !hasMaskableOverride && !branch.retirementSnapshotDigest) return branch;

  const masked: Record<string, unknown> = { ...branch };
  if (retired.size) {
    delete masked.retiredExtraCount;
    delete masked.retiredExtraDigest;
    masked.retiredExtraProfileIds = [...retired];
  }
  if (branch.retirementSnapshotDigest) {
    delete masked.retirementSnapshotDigest;
    masked.retirementSnapshotPreserved = true;
  }
  if (hasExtra) {
    masked.extraProfiles = branch.extraProfiles!.filter(p => !p.id || !retired.has(p.id)).map((p) => (p.env ? { ...p, env: maskEnvRecord(p.env) } : p));
  }
  // 分支视图遮蔽**所有** profileOverrides env，而非只按当前 extraProfiles 的 id：清掉额外服务后，
  // branch.extraProfiles 已不含该 id，但 branch.profileOverrides 里残留的覆盖 env（含 PUT /profile-overrides
  // 存的密钥）仍会被 /branches、/branches/:id、state-stream 明文吐出（Bugbot「Stale extra overrides leak
  // secrets」）。分支列表/详情/流不需要明文覆盖 env（编辑走 profile-overrides 面板，自身脱敏），状态层仍存
  // 明文供 deploy 直读，故此处一律遮蔽，杜绝孤立覆盖泄露。
  if (hasMaskableOverride) {
    const maskedOv: Record<string, { env?: Record<string, string> }> = {};
    for (const [pid, ov] of overrideEntries) {
      if (retired.has(pid)) continue;
      maskedOv[pid] = ov?.env ? { ...ov, env: maskEnvRecord(ov.env) } : ov;
    }
    masked.profileOverrides = maskedOv;
  }
  return masked as T;
}

/**
 * Resolve the "should we mask?" decision for an Express request.
 *
 * Default: ALWAYS mask. The only way to opt out is to pass `?unmask=1` on the
 * URL — which is logged via the activity stream and audit middleware so an
 * admin retracing the call can see who unmasked what.
 *
 * Future hardening: gate `?unmask=1` behind admin role check. For now we trust
 * the caller is project-key authenticated (the route is already auth-gated by
 * the auth middleware in server.ts) but emit no extra check — any caller with
 * a project key can already see container env via separate endpoints.
 */
export function shouldMask(req: { query?: Record<string, unknown> }): boolean {
  const q = req.query?.unmask;
  if (q === '1' || q === 'true') return false;
  return true;
}
