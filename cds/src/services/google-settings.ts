import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Collection } from 'mongodb';
import type { OidcArtifact } from '../infra/auth-store/oidc-store.js';
import { nodeKey, privateDirectory, syncDirectory } from '../infra/private-storage.js';
import { isSealingEnabled, isSealedSecret, sealToken, unsealToken } from '../infra/secret-seal.js';
import type { GoogleClient } from './google-identity.js';

export type GoogleEnvironment = GoogleClient['environment'];
type Credentials = { clientId: string; secret: string; enabled: boolean; version: string };
type Settings = Credentials & { source: 'dashboard' | 'environment' | 'none' };

export class GoogleSettingsError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function publicSettings({ clientId, secret, enabled, version, source }: Settings) {
  return { clientId, hasSecret: !!secret, enabled, version, source };
}

function conflict(): never {
  throw new GoogleSettingsError(409, '其他管理员已修改此配置，请重新读取后再保存。');
}

/** One non-expiring, sealed record per authority, immutable project ID and tier. No deployment snapshot contains it. */
export class GoogleSettings {
  constructor(private readonly store: Collection<OidcArtifact>, private readonly authority: string,
    private readonly repoRoot?: string) {}

  private key(project: string, environment: GoogleEnvironment) {
    return 'GoogleSettings:' + JSON.stringify([this.authority, project, environment]);
  }

  private nodeKey(create: boolean) {
    if (!this.repoRoot) throw new Error('google_settings_key_unavailable');
    const directory = path.resolve(this.repoRoot, '.cds', 'identity-google');
    if (!privateDirectory(directory, create)) throw new Error('google_settings_key_unavailable');
    const key = nodeKey(directory, create);
    if (create) syncDirectory(directory);
    return key;
  }

  private async load(project: string, environment: GoogleEnvironment): Promise<Settings> {
    const id = this.key(project, environment);
    const record = await this.store.findOne({ _id: id });
    if (!record) {
      // Legacy installations remain readable until the first explicit dashboard save.
      const prefix = 'CDS_IDENTITY_GOOGLE_' + environment.toUpperCase();
      const allowed = project === process.env.CDS_IDENTITY_GOOGLE_PROJECT_ID?.trim();
      const clientId = allowed ? process.env[prefix + '_CLIENT_ID']?.trim() ?? '' : '';
      const secret = allowed ? process.env[prefix + '_CLIENT_SECRET']?.trim() ?? '' : '';
      return { clientId, secret, enabled: !!clientId && !!secret, version: '', source: clientId || secret ? 'environment' : 'none' };
    }

    const config = record.googleSettings;
    if (!config || !isSealedSecret(config.sealed) || !['system', 'node'].includes(config.keyScope)) throw new Error('google_settings_invalid');
    const key = config.keyScope === 'node' ? this.nodeKey(false) : undefined;
    const value = JSON.parse(unsealToken(config.sealed, key));
    if (value.id !== id || value.version !== config.version || !value.version || typeof value.enabled !== 'boolean'
      || typeof value.clientId !== 'string' || !value.clientId || typeof value.secret !== 'string' || !value.secret) {
      throw new Error('google_settings_invalid');
    }
    return { clientId: value.clientId, secret: value.secret, version: value.version, enabled: value.enabled, source: 'dashboard' };
  }

  async describe(project: string, environment: GoogleEnvironment) {
    return publicSettings(await this.load(project, environment));
  }

  async provider(project: string, environment: GoogleEnvironment) {
    const { enabled, clientId, secret, version } = await this.load(project, environment);
    if (!enabled) return;
    return { clientId, secret, environment, project, version };
  }

  async save(project: string, environment: GoogleEnvironment, input: unknown) {
    if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(k => !['clientId', 'clientSecret', 'enabled', 'version'].includes(k))) {
      throw new GoogleSettingsError(400, '请核对 Google 登录配置。');
    }
    const body = input as Record<string, unknown>;
    if (typeof body.enabled !== 'boolean' || typeof body.version !== 'string' || typeof body.clientId !== 'string'
      || (body.clientSecret !== undefined && typeof body.clientSecret !== 'string')) {
      throw new GoogleSettingsError(400, '请核对 Google 登录配置。');
    }
    const clientId = body.clientId.trim();
    const incoming = body.clientSecret?.trim();
    if (!/^[a-zA-Z0-9_-]{1,220}\.apps\.googleusercontent\.com$/.test(clientId)) {
      throw new GoogleSettingsError(400, '请填写 Google Web 应用的完整 Client ID。');
    }
    const previous = await this.load(project, environment);
    if (previous.version !== body.version) conflict();
    const secret = incoming || (previous.clientId === clientId ? previous.secret : '');
    if (!/^[!-~]{8,512}$/.test(secret)) {
      throw new GoogleSettingsError(400, '首次配置或更换 Client ID 时，请同时填写对应的 Client Secret。');
    }
    const id = this.key(project, environment);
    const keyScope = isSealingEnabled() ? 'system' : 'node';
    const version = randomUUID();
    const enabled = body.enabled;
    const sealed = sealToken(JSON.stringify({ id, version, clientId, secret, enabled }),
      keyScope === 'node' ? this.nodeKey(true) : undefined);
    if (!isSealedSecret(sealed)) throw new Error('google_settings_not_sealed');
    const googleSettings = { version, keyScope, sealed } satisfies NonNullable<OidcArtifact['googleSettings']>;
    if (previous.version) {
      const result = await this.store.updateOne({ _id: id, 'googleSettings.version': previous.version }, { $set: { googleSettings } });
      if (result.matchedCount !== 1) conflict();
    } else {
      try { await this.store.insertOne({ _id: id, model: 'GoogleSettings', googleSettings }); }
      catch (error) {
        if ((error as { code?: number }).code === 11000) conflict();
        throw error;
      }
    }
    return publicSettings({ clientId, secret, enabled, version, source: 'dashboard' });
  }
}
