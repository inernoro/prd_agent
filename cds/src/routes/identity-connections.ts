/** 原账号/原项目的批准式设备交接；无身份时只收申请，不猜归属、不增Grant。 */
import { collaborationTarget } from '../services/device-collaboration.js';
import { deviceMetadata } from '../services/device-label.js';
import { Router, type Request, type Response } from 'express';
import { createHash, createHmac, randomBytes, timingSafeEqual, createCipheriv, createDecipheriv } from 'node:crypto';
import type { StateService } from '../services/state.js';
import type { AuthService } from '../services/auth-service.js';
import type { IdentityConnection, UserCredential, AgentKey } from '../types.js';
import { bootstrapRepository } from '../services/bootstrap-target.js';
import { isHumanSystemOwner, isSystemAdministrator, verifiedHumanAccountId } from '../services/human-auth.js';
import { beginHumanProjectGrantUpdate, boundedHumanAccessFlush, humanPrincipalId, isHumanProjectGrantUpdatePending, reconcileHumanAccessRestore, supportsHumanProjectGrant } from '../services/human-project-access.js';
import { hasActiveGrant, credentialUsability, daysFromNow, USER_CREDENTIAL_TTL_DAYS, PROJECT_CREDENTIAL_TTL_DAYS } from '../services/identity.js';
import { principalRecoveryBlock, recoveryMessage } from '../services/access-recovery.js';
import { mintUserCredentialPlaintext, mintProjectCredentialPlaintext } from './identity.js';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const proofPattern = /^[A-Za-z0-9_-]{43}$/;
function matchesSecret(actual: string, expected: string): boolean {
  return actual.length === expected.length && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}
function hasLoopbackProof(req: Request, r: IdentityConnection): boolean {
  const local = r.loopback;
  if (!local) return true;
  const code = req.get('x-cds-device-code') ?? '';
  const verifier = req.get('x-cds-device-verifier') ?? '';
  return Boolean(local.codeHash && proofPattern.test(code) && proofPattern.test(verifier)
    && matchesSecret(hash(code), local.codeHash)
    && matchesSecret(createHash('sha256').update(verifier).digest('base64url'), local.challenge));
}
const id = (prefix: string) => prefix + randomBytes(12).toString('hex');
const live = (r: IdentityConnection) => Date.parse(r.expiresAt) > Date.now();
function encrypt(payload: object, token: string, requestId: string): NonNullable<IdentityConnection['envelope']> {
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', createHash('sha256').update('cds-identity-envelope-v1\0').update(token).digest(), iv);
  cipher.setAAD(Buffer.from(requestId));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  return { iv: iv.toString('hex'), tag: cipher.getAuthTag().toString('hex'), ciphertext: ciphertext.toString('hex') };
}
function decrypt(r: IdentityConnection, token: string): object {
  const e = r.envelope!; const cipher = createDecipheriv('aes-256-gcm', createHash('sha256').update('cds-identity-envelope-v1\0').update(token).digest(), Buffer.from(e.iv, 'hex'));
  cipher.setAAD(Buffer.from(r.id)); cipher.setAuthTag(Buffer.from(e.tag, 'hex'));
  return JSON.parse(Buffer.concat([cipher.update(Buffer.from(e.ciphertext, 'hex')), cipher.final()]).toString());
}

export function createIdentityConnectionsRouter({ stateService: state, authService: auth, publicOrigin }: {
  stateService: StateService; authService: AuthService; publicOrigin?: URL | null;
}): Router {
  const router = Router(); const issuing = new Set<string>(); const deciding = new Set<string>();
  // Derive the same callback during a retry in this process. Only its hash is persisted.
  const callbackKey = randomBytes(32);
  const owner = (req: Request, res: Response): boolean => {
    if (isHumanSystemOwner(req)) return true;
    res.status(403).json({ error: 'human_owner_required', message: '请系统管理员登录后核对原账号与原项目。' }); return false;
  };
  const actor = (req: Request) => (req as Request & { cdsUser?: { username?: string; githubLogin?: string } }).cdsUser?.username
    || (req as Request & { cdsUser?: { githubLogin?: string } }).cdsUser?.githubLogin || 'owner';
  function ticket(req: Request, res: Response): { r: IdentityConnection; token: string } | undefined {
    const r = state.getIdentityConnections().find(x => x.id === req.params.id);
    const token = typeof req.headers['x-poll-token'] === 'string' ? req.headers['x-poll-token'] : '';
    if (!r || !token || !timingSafeEqual(Buffer.from(hash(token), 'hex'), Buffer.from(r.pollTokenHash, 'hex'))) {
      res.status(403).json({ error: 'invalid_poll_ticket', message: '接入票据无效，请让原Agent重新发起。' }); return;
    }
    if (!live(r)) { res.status(410).json({ error: 'request_expired', message: '接入申请已过期，未扩大任何权限，请重新发起。' }); return; }
    return { r, token };
  }
  const candidates = (r: IdentityConnection) => {
    const projects = state.getProjects();
    const exact = r.requireProjectId || r.projectHint && projects.some(p => p.id === r.projectHint);
    return projects.filter(p => bootstrapRepository(p.gitRepoUrl) === r.repository
      && (!r.projectHint || p.id === r.projectHint || (!exact && p.slug === r.projectHint)));
  };
  async function block(r: IdentityConnection): Promise<string | undefined> {
    const user = r.userId && await auth.findUserById(r.userId);
    if (!user || user.status !== 'active') return 'account-disabled';
    if (!r.projectId || !candidates(r).some(p => p.id === r.projectId)) return 'project-changed';
    const principalId = humanPrincipalId(user.id);
    return principalRecoveryBlock(state, principalId, r.projectId)
      || (!hasActiveGrant(state.getProjectGrants(), principalId, r.projectId) ? 'project-access-revoked' : undefined);
  }

  async function approve(r: IdentityConnection, req: Request, userId: string, projectId: string,
    updates: Pick<IdentityConnection, 'accountProposals' | 'loopback' | 'memberScoped' | 'projectCollaboration'> = {}): Promise<void> {
    const priorLoopback = r.loopback;
    try {
      state.updateIdentityConnection(r.id, { status: 'approved', userId, principalId: humanPrincipalId(userId),
        projectId, decidedAt: new Date().toISOString(), decidedBy: actor(req),
        approvedByAccountId: verifiedHumanAccountId(req), ...updates });
      await state.flush();
    } catch (error) {
      Object.assign(r, { status: 'pending', userId: undefined, principalId: undefined, projectId: undefined,
        decidedAt: undefined, decidedBy: undefined, approvedByAccountId: undefined, accountProposals: undefined, memberScoped: undefined, projectCollaboration: undefined, loopback: priorLoopback });
      try { state.save(); } catch { /* 原存储错误仍由统一处理器返回。 */ }
      throw error;
    }
  }

  router.post('/identity/connections/:id/self-confirm', async (req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    const accountId = verifiedHumanAccountId(req);
    if (!accountId) {
      res.status(401).json({ error: 'personal_account_required' }); return;
    }
    if (accountId.startsWith('basic:')) {
      res.status(403).json({ error: 'personal_device_login_required' }); return;
    }
    if (!publicOrigin || req.get('origin') !== publicOrigin.origin || req.get('host')?.toLowerCase() !== publicOrigin.host
      || req.get('x-cds-internal') === '1' || req.get('x-cds-source-host')) {
      res.status(403).json({ error: 'control_origin_required' }); return;
    }
    const r = state.getIdentityConnections().find(row => row.id === req.params.id);
    const code = typeof req.body?.code === 'string' ? req.body.code : '';
    if (!r || (!r.loopback && (!r.confirmationCodeHash || !/^[a-f0-9]{16}$/.test(code)
      || !matchesSecret(hash(code), r.confirmationCodeHash)))) {
      res.status(403).json({ error: 'invalid_device_confirmation' }); return;
    }
    const approving = req.body?.approve === true;
    const canConfirm = () => live(r) && (r.status === 'pending' || (
      approving && r.status === 'approved' && Boolean(r.loopback?.codeHash)
      && r.approvedByAccountId === accountId && !r.userCredentialId && !issuing.has(r.id)
    ));
    if (!canConfirm() || (approving && deciding.has(r.id))) {
      res.status(409).json({ error: 'request_unavailable' }); return;
    }
    if (r.expectedAccountId && r.expectedAccountId !== accountId) {
      res.status(403).json({ error: 'device_account_mismatch' }); return;
    }
    if (approving) deciding.add(r.id);
    try {
      const account = await auth.findUserById(accountId);
      const principalId = humanPrincipalId(accountId);
      const isAdmin = isHumanSystemOwner(req) && isSystemAdministrator(account);
      const grants = state.getProjectGrants();
      const matches = candidates(r).filter(project => hasActiveGrant(grants, principalId, project.id)
        || (isAdmin && supportsHumanProjectGrant(project) && !project.mirror));
      // Only a signed-in person with the original ticket may disambiguate.
      // Re-evaluate repository and live grants on both selection and confirmation.
      const selected = typeof req.body?.projectId === 'string' ? req.body.projectId : undefined;
      if (r.status === 'approved' && r.projectId !== selected) {
        res.status(409).json({ error: 'device_confirmation_changed' }); return;
      }
      if (matches.length > 1 && !selected && !approving && !r.extendDevice && account?.status === 'active') {
        const choices = matches.filter(p => !principalRecoveryBlock(state, principalId, p.id));
        if (!choices.length) {
          res.status(403).json({ error: 'device_project_access_required' }); return;
        }
        res.json({ repository: r.repository, choices: choices.map(p => ({
          id: p.id, name: p.aliasName || p.name, slug: p.slug,
        })) });
        return;
      }
      const project = selected ? matches.find(p => p.id === selected) : matches.length === 1 ? matches[0] : undefined;
      const firstGrant = project && !hasActiveGrant(grants, principalId, project.id);
      const canDelegate = isAdmin && firstGrant && project && !project.mirror && supportsHumanProjectGrant(project)
        && !grants.some(g => g.principalId === principalId && g.projectId === project.id)
        && !isHumanProjectGrantUpdatePending(state, principalId) && state.getPrincipal(principalId)?.status !== 'disabled';
      if (!account || account.status !== 'active' || !project ||
          (!canDelegate && await block({ ...r, userId: accountId, projectId: project.id }))) {
        res.status(403).json({ error: 'device_project_access_required' }); return;
      }
      if (!canConfirm()) {
        res.status(409).json({ error: 'request_unavailable' }); return;
      }
      const collaboration = project.agentKeyCollaboration === true && !project.mirror;
      if (r.extendDevice && (canDelegate || !collaboration ||
          collaborationTarget(state, project.id, r.extendDevice.keyId, principalId)?.id !== r.extendDevice.credentialId ||
          (approving && (req.body.extendCollaboration !== true || req.body.projectCollaboration !== true)))) {
        res.status(409).json({ error: 'device_confirmation_changed' }); return;
      }
      if (approving) {
        const includeCollaboration = req.body.projectCollaboration === true;
        if (req.body.accountId !== accountId || req.body.projectId !== project.id ||
            (includeCollaboration && !collaboration) ||
            (r.status === 'approved' && includeCollaboration !== Boolean(r.projectCollaboration))) {
          res.status(409).json({ error: 'device_confirmation_changed' }); return;
        }
        // Only a fresh, explicit decision by this signed-in administrator can delegate
        // preview access. Never infer it from the repository, account name or a prior revocation.
        if (canDelegate) {
          if (req.body?.createProjectGrant !== true) {
            res.status(409).json({ error: 'device_confirmation_changed' }); return;
          }
          const release = beginHumanProjectGrantUpdate(state, principalId, 'grants');
          if (!release) { res.status(409).json({ error: 'access_update_pending' }); return; }
          const createdAt = new Date().toISOString();
          const grantId = id('pg_');
          const created = !state.getPrincipal(principalId);
          try {
            if (created) state.addPrincipal({ id: principalId, name: account.username || account.githubLogin || accountId,
              kind: 'human', status: 'active', createdAt, createdBy: actor(req) });
            state.addProjectGrant({ id: grantId, projectId: project.id, principalId, origin: 'approved',
              grantedAt: createdAt, grantedBy: actor(req) });
            await boundedHumanAccessFlush(state.flush());
          } catch (error) {
            const records = state.getProjectGrants();
            const index = records.findIndex(g => g.id === grantId);
            if (index >= 0) records.splice(index, 1);
            if (created) {
              const principals = state.getPrincipals();
              const pos = principals.findIndex(p => p.id === principalId);
              if (pos >= 0) principals.splice(pos, 1);
            }
            try { state.save(); reconcileHumanAccessRestore(state, state.flush(), release); }
            catch { reconcileHumanAccessRestore(state, Promise.reject(error), release); }
            throw error;
          }
          if (!await release() || !canConfirm() || await block({ ...r, userId: accountId, projectId: project.id })) {
            res.status(409).json({ error: 'device_confirmation_changed' }); return;
          }
        }
        const scope = { memberScoped: true as const,
          ...(includeCollaboration ? { projectCollaboration: true as const } : {}) };
        const local = r.loopback;
        if (local) {
          const authorizationCode = createHmac('sha256', callbackKey).update(r.id).digest('base64url');
          const codeHash = hash(authorizationCode);
          if (r.status === 'pending') {
            await approve(r, req, accountId, project.id, { ...scope, loopback: { ...local, codeHash } });
          } else if (r.projectId !== project.id || !local.codeHash || !matchesSecret(codeHash, local.codeHash)) {
            res.status(409).json({ error: 'request_unavailable' }); return;
          }
          // The client can only request this fixed loopback path, never an arbitrary redirect.
          const callback = new URL(`http://127.0.0.1:${local.port}/cds-device/callback`);
          callback.searchParams.set('code', authorizationCode);
          callback.searchParams.set('state', local.state);
          res.json({ approved: true, callback: callback.href });
        } else {
          await approve(r, req, accountId, project.id, scope);
          res.json({ approved: true });
        }
        return;
      }
      res.json({ accountId, accountName: account.username || account.githubLogin || account.name,
        projectId: project.id, projectName: project.aliasName || project.name, repository: r.repository,
        ...(r.extendDevice ? { extendCollaboration: true } : {}),
        ...(canDelegate ? { createProjectGrant: true } : {}), ...(collaboration ? { projectCollaboration: true } : {}),
        ...deviceMetadata(r.deviceLabel) });
    } catch (error) { next(error); }
    finally { if (approving) deciding.delete(r.id); }
  });

  router.post('/identity-connections', (req, res) => {
    const repository = bootstrapRepository(req.body?.repository);
    if (!repository) { res.status(400).json({ error: 'repository_required', message: '请让Agent自动读取原仓库origin，不需要你填写编号。' }); return; }
    const local = req.body?.loopback;
    let expectedAccountId = req.body?.expectedAccountId;
    let extendDevice: IdentityConnection['extendDevice'];
    let label = req.body?.deviceLabel;
    if (req.body?.extendCollaboration === true) {
      const match = state.findAgentKeyForAuth(req.get('x-ai-access-key') || '');
      const principalId = match?.memberPrincipalId;
      const target = match && principalId && collaborationTarget(state, match.projectId, match.keyId, principalId);
      if (!target || !match || !principalId || target.projectCollaboration || req.body.projectId !== match.projectId
          || bootstrapRepository(state.getProject(match.projectId)?.gitRepoUrl) !== repository
          || (expectedAccountId !== undefined && principalId !== humanPrincipalId(expectedAccountId))) {
        res.status(409).json({ error: 'device_confirmation_changed' }); return;
      }
      expectedAccountId = principalId.slice('human:'.length);
      extendDevice = { credentialId: target.id, keyId: match.keyId };
      label = target.label;
    }
    const selfService = req.body?.selfService === true || Boolean(local || expectedAccountId);
    if ((selfService && !publicOrigin) || (expectedAccountId !== undefined && (typeof expectedAccountId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(expectedAccountId)))
      || (local !== undefined && (!publicOrigin || !local || !Number.isInteger(local.port) || local.port < 1024 || local.port > 65535
        || typeof local.state !== 'string' || !proofPattern.test(local.state)
        || typeof local.challenge !== 'string' || !proofPattern.test(local.challenge)))) {
      res.status(400).json({ error: 'invalid_device_request', message: '设备接入参数无效，请重新运行接入命令。' }); return;
    }
    if (req.body?.requireProjectId === true && (typeof req.body.projectId !== 'string'
        || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(req.body.projectId))) {
      res.status(400).json({ error: 'invalid_device_request' }); return;
    }
    const active = state.getIdentityConnections().filter(live);
    if (active.length >= 100 || active.filter(r => r.status === 'pending').length >= 32
      || active.filter(r => r.repository === repository && r.status === 'pending').length >= 3) {
      res.status(429).json({ error: 'too_many_pending', message: '接入申请过多，请管理员先处理已有申请。' }); return;
    }
    const token = randomBytes(32).toString('base64url');
    const confirmationCode = publicOrigin && !local ? randomBytes(8).toString('hex') : undefined;
    const confirmationUrl = publicOrigin && new URL('/connect-device', publicOrigin);
    const now = Date.now();
    const r: IdentityConnection = { id: id('ic_'), repository, ...deviceMetadata(label), ...(extendDevice ? { extendDevice } : {}), agentName: String(req.body?.agentName || 'Agent').slice(0, 100),
      ...(req.body?.requireProjectId === true ? { projectHint: req.body.projectId, requireProjectId: true as const }
        : typeof req.body?.projectId === 'string' ? { projectHint: req.body.projectId.slice(0, 100) } : {}),
      ...(local ? { loopback: { port: local.port, state: local.state, challenge: local.challenge } } : {}),
      ...(expectedAccountId ? { expectedAccountId } : {}),
      ...(selfService ? { selfService } : {}),
      pollTokenHash: hash(token), ...(confirmationCode ? { confirmationCodeHash: hash(confirmationCode) } : {}), status: 'pending', createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 15 * 60_000).toISOString() };
    state.addIdentityConnection(r);
    if (confirmationUrl) {
      confirmationUrl.searchParams.set('request', r.id);
      if (local) confirmationUrl.searchParams.set('mode', 'local');
    }
    res.status(201).set('Cache-Control', 'private, no-store').json({ requestId: r.id, pollToken: token,
      confirmationCode, confirmationUrl: confirmationUrl?.href, ...(local ? { mode: 'local' } : {}),
      ...(extendDevice ? { extendCollaboration: true } : {}),
      ...(r.expectedAccountId ? { accountBound: true } : {}), status: 'pending' });
  });

  router.get('/identity-connections/:id', async (req, res, next) => {
    const found = ticket(req, res); if (!found) return;
    const { r, token } = found;
    try {
      if (deciding.has(r.id) || issuing.has(r.id)) { res.json({ status: 'pending' }); return; }
      const currentExtension = () => {
        if (!r.extendDevice || !r.projectHint || !r.expectedAccountId) return;
        if (!candidates(r).some(p => p.id === r.projectHint)) return;
        const source = collaborationTarget(state, r.projectHint, r.extendDevice.keyId, humanPrincipalId(r.expectedAccountId));
        return source?.id === r.extendDevice.credentialId ? source : undefined;
      };
      if (r.extendDevice && r.status === 'pending' && !currentExtension()) {
        res.status(409).json({ error: 'device_confirmation_changed' }); return;
      }
      if (r.status === 'delivered' && r.extendDevice) {
        if (!hasLoopbackProof(req, r)) { res.status(403).json({ error: 'device_proof_required' }); return; }
        if (await block(r) || !currentExtension()?.projectCollaboration) {
          res.status(409).json({ error: 'device_confirmation_changed' }); return;
        }
        res.json({ status: 'scope-confirmed', projectId: r.projectId }); return;
      }
      if (r.status !== 'approved') { res.json({ status: r.status }); return; }
      if (!hasLoopbackProof(req, r)) { res.status(403).json({ error: 'device_proof_required' }); return; }
      const blocked = await block(r);
      if (blocked && r.extendDevice) { res.status(409).json({ error: 'device_confirmation_changed' }); return; }
      if (blocked) { res.json({ status: 'blocked', message: recoveryMessage(blocked as Parameters<typeof recoveryMessage>[0]) }); return; }
      if (issuing.has(r.id)) { res.json({ status: 'pending' }); return; }
      issuing.add(r.id);
      try {
        if (r.status !== 'approved' || !live(r)) { res.json({ status: r.status }); return; }
        if (r.extendDevice) {
          const parent = collaborationTarget(state, r.projectId!, r.extendDevice.keyId, r.principalId!);
          if (!r.projectCollaboration || !parent || parent.id !== r.extendDevice.credentialId) {
            res.status(409).json({ error: 'device_confirmation_changed' }); return;
          }
          const previous = parent.projectCollaboration;
          try {
            parent.projectCollaboration = true;
            state.updateIdentityConnection(r.id, { status: 'delivered', userCredentialId: parent.id,
              projectCredentialId: r.extendDevice.keyId });
            await state.flush();
          } catch (error) {
            parent.projectCollaboration = previous;
            Object.assign(r, { status: 'approved', userCredentialId: undefined, projectCredentialId: undefined });
            try { state.save(); } catch { /* Preserve the original error. */ }
            throw error;
          }
          if (!live(r) || await block(r) || !currentExtension()?.projectCollaboration) {
            res.status(409).json({ error: 'device_confirmation_changed' }); return;
          }
          res.json({ status: 'scope-confirmed', projectId: r.projectId }); return;
        }
        if (!r.envelope && r.userCredentialId) { res.status(409).json({ error: 'delivery_closed' }); return; }
        if (!r.envelope) {
          const principalId = r.principalId!; const project = state.getProject(r.projectId!)!;
          const userPlain = mintUserCredentialPlaintext(); const projectPlain = mintProjectCredentialPlaintext(project.slug);
          const user: UserCredential = { id: id('uc_'), principalId, label: r.deviceLabel || `设备接入 ${r.id.slice(-6)}`, projectIds: [project.id], hash: hash(userPlain),
            createdAt: new Date().toISOString(), createdBy: r.decidedBy, issuedByAccountId: r.approvedByAccountId ?? null,
            ...(r.accountProposals ? { accountProposals: true } : {}),
            ...(r.memberScoped ? { memberScoped: true } : {}),
            ...(r.projectCollaboration && project.agentKeyCollaboration && !project.mirror ? { projectCollaboration: true } : {}),
            expiresAt: daysFromNow(USER_CREDENTIAL_TTL_DAYS), issuedCount: 1 };
          const key: AgentKey = { id: id(''), principalId, hash: hash(projectPlain), scope: 'rw', label: [r.deviceLabel || '设备接入', r.agentName].join(' · ').slice(0, 100),
            createdAt: new Date().toISOString(), issuer: 'agent', createdBy: r.decidedBy, issuedByAccountId: r.approvedByAccountId ?? null,
            expiresAt: daysFromNow(PROJECT_CREDENTIAL_TTL_DAYS), issuedByCredentialId: user.id,
            issuedVia: 'device-recovery', requesterAgentName: r.agentName };
          const envelope = encrypt({ userCredential: userPlain, authorizationKey: projectPlain, principalId, deviceLabel: user.label,
            projectId: project.id, projectName: project.aliasName || project.name, projectSlug: project.slug }, token, r.id);
          try {
            state.addUserCredential(user); state.addAgentKey(project.id, key);
            state.updateIdentityConnection(r.id, { userCredentialId: user.id, projectCredentialId: key.id, envelope });
            await state.flush();
          } catch (error) {
            // 交接失败不是所有者拒绝；先撤销本次未交付凭据，再保留同票据重试。
            user.revokedAt = key.revokedAt = new Date().toISOString(); user.revokedBy = 'connection-storage-failed';
            Object.assign(r, { userCredentialId: undefined, projectCredentialId: undefined, envelope: undefined });
            try { state.save(); await state.flush(); } catch { /* 原存储错误仍向上传递，内存凭据已撤销。 */ }
            throw error;
          }
        }
        const paused = await block(r);
        if (!live(r)) { res.status(410).json({ error: 'request_expired' }); return; }
        const user = state.getUserCredentials().find(c => c.id === r.userCredentialId);
        const key = state.getAgentKeys(r.projectId!).find(k => k.id === r.projectCredentialId);
        if (paused) { res.json({ status: 'blocked', message: '原访问权限已暂停，请管理员恢复后原命令会继续。' }); return; }
        if (!user || !key || !credentialUsability(user, state.getPrincipal(r.principalId!), Date.now(), true).usable
          || !credentialUsability(key, state.getPrincipal(r.principalId!), Date.now(), true).usable) {
          res.status(409).json({ error: 'issued_credential_revoked', message: '这次交接凭据已被撤销，请重新核对申请。' }); return;
        }
        res.json({ status: 'approved', ...decrypt(r, token) });
      } finally { issuing.delete(r.id); }
    } catch (error) { next(error); }
  });
  router.post('/identity-connections/:id/cancel', async (req, res, next) => {
    const found = ticket(req, res);
    if (!found) return;
    const { r } = found;
    if (!r.loopback || r.userCredentialId || deciding.has(r.id) || issuing.has(r.id)
      || (r.status !== 'pending' && r.status !== 'approved')) {
      res.status(409).json({ error: 'request_unavailable' }); return;
    }
    try {
      state.updateIdentityConnection(r.id, { status: 'cancelled', decidedAt: new Date().toISOString() });
      await state.flush();
      res.json({ cancelled: true });
    } catch (error) { next(error); }
  });

  router.post('/identity-connections/:id/ack', async (req, res, next) => {
    const found = ticket(req, res); if (!found) return;
    if (!hasLoopbackProof(req, found.r)) { res.status(403).json({ error: 'device_proof_required' }); return; }
    if (issuing.has(found.r.id)) { res.status(409).json({ error: 'delivery_in_progress' }); return; }
    if (!['approved', 'delivered'].includes(found.r.status) || !found.r.userCredentialId) {
      res.status(409).json({ error: 'not_issued' }); return;
    }
    try {
      state.updateIdentityConnection(found.r.id, { status: 'delivered', envelope: undefined }); await state.flush();
      res.json({ delivered: true });
    } catch (error) { next(error); }
  });

  router.get('/identity/connections', async (req, res, next) => {
    if (!owner(req, res)) return;
    try {
      const users = (await auth.listUsers()).filter(u => !u.isSystemOwner || u.id === verifiedHumanAccountId(req)).map(u => ({ id: u.id, name: u.name || u.username || u.githubLogin,
        status: u.status, isAdministrator: u.isAdministrator === true,
        projectIds: state.getProjectGrants().filter(g => g.principalId === humanPrincipalId(u.id) && !g.revokedAt).map(g => g.projectId) }));
      res.json({ users, requests: state.getIdentityConnections().slice().reverse().map(r => ({ id: r.id, agentName: r.agentName, ...deviceMetadata(r.deviceLabel),
        repository: r.repository, status: !live(r) && (r.status === 'pending' || r.status === 'approved') ? 'expired' : r.status,
        createdAt: r.createdAt, expiresAt: r.expiresAt,
        projectId: r.projectId, userId: r.userId, decidedBy: r.decidedBy,
        selfService: Boolean(r.selfService || r.loopback || r.expectedAccountId),
        candidates: candidates(r).map(p => ({ id: p.id, name: p.aliasName || p.name, repository: p.gitRepoUrl })) })),
        unclaimed: state.getAllAgentKeysWithProject().filter(k => !k.principalId && !k.revokedAt && credentialUsability(k, undefined).usable)
          .map(k => ({ id: k.id, projectId: k.projectId, projectName: k.projectName, label: k.label, scope: k.scope, createdAt: k.createdAt })) });
    } catch (error) { next(error); }
  });
  router.post('/identity/connections/:id/approve', async (req, res, next) => {
    if (!owner(req, res)) return;
    const r = state.getIdentityConnections().find(r => r.id === req.params.id);
    if (!r || !live(r) || r.status !== 'pending' || deciding.has(r.id)) { res.status(409).json({ error: 'request_unavailable', message: '申请已处理或过期，请刷新。' }); return; }
    if (r.selfService || r.loopback || r.expectedAccountId) {
      res.status(409).json({ error: 'self_confirmation_required', message: '请由成员本人确认设备接入。' }); return;
    }
    const project = candidates(r).find(p => p.id === req.body?.projectId);
    if (!project) { res.status(409).json({ error: 'repository_mismatch', message: '所选项目不属于申请仓库，未签发任何凭据。' }); return; }
    deciding.add(r.id);
    try {
      const selected = { ...r, userId: String(req.body?.userId || ''), projectId: project.id };
      const blocked = await block(selected);
      if (r.status !== 'pending' || !live(r)) { res.status(409).json({ error: 'request_unavailable' }); return; }
      if (blocked) { res.status(409).json({ error: blocked, message: '请先在用户管理恢复该账号对原项目的授权，再批准接入。' }); return; }
      const proposals = req.body?.allowAccountProposals === true;
      if (proposals && !(await auth.findUserById(selected.userId))?.isAdministrator) {
        res.status(400).json({ error: 'account_proposal_scope_denied', message: '只有在用管理员的设备可以单独授权提交账号提案' }); return;
      }
      if (r.status !== 'pending' || !live(r)) { res.status(409).json({ error: 'request_unavailable' }); return; }
      await approve(r, req, selected.userId, project.id, proposals ? { accountProposals: true } : {});
      res.json({ approved: true });
    } catch (error) { next(error);
    } finally { deciding.delete(r.id); }
  });
  router.post('/identity/connections/:id/reject', async (req, res, next) => {
    if (!owner(req, res)) return;
    const r = state.getIdentityConnections().find(r => r.id === req.params.id);
    if (!r || r.status !== 'pending' || deciding.has(r.id)) { res.status(409).json({ error: 'request_unavailable' }); return; }
    try { state.updateIdentityConnection(r.id, { status: 'rejected', decidedAt: new Date().toISOString(), decidedBy: actor(req) });
      await state.flush(); res.json({ rejected: true }); } catch (error) { next(error); }
  });
  router.post('/identity/legacy-credentials/:projectId/:keyId/claim', async (req, res, next) => {
    if (!owner(req, res)) return;
    try {
      const userId = String(req.body?.userId || ''); const user = await auth.findUserById(userId); const principalId = humanPrincipalId(userId);
      const key = state.getAgentKeys(req.params.projectId).find(k => k.id === req.params.keyId);
      if (!user || user.status !== 'active' || !key || key.principalId || key.revokedAt || !credentialUsability(key, undefined).usable
        || isHumanProjectGrantUpdatePending(state, principalId) || state.getPrincipal(principalId)?.status !== 'active'
        || !hasActiveGrant(state.getProjectGrants(), principalId, req.params.projectId)) {
        res.status(409).json({ error: 'claim_not_allowed', message: '仅可把有效未归属凭据绑定给已获此项目授权的正常账号；已撤销或已有归属不能认领。' }); return;
      }
      const before = { ...key };
      key.principalId = principalId; key.claimedAt = new Date().toISOString(); key.claimedBy = actor(req);
      try { state.save(); await state.flush(); } catch (error) {
        for (const field of ['principalId', 'claimedAt', 'claimedBy'] as const) {
          if (before[field] === undefined) delete key[field]; else key[field] = before[field];
        }
        try { state.save(); } catch { /* 保留原存储错误。 */ }
        throw error;
      }
      res.json({ claimed: true, projectId: req.params.projectId, keyId: key.id, userId, claimedBy: key.claimedBy, claimedAt: key.claimedAt });
    } catch (error) { next(error); }
  });
  return router;
}
