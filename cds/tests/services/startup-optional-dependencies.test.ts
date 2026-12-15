import { expect, it, vi } from 'vitest';

const loaded = vi.hoisted(() => new Set<string>());
vi.mock('nodemailer', () => { loaded.add('mail'); throw new Error('mail unavailable'); });
vi.mock('redis', () => { loaded.add('redis'); throw new Error('redis unavailable'); });
vi.mock('@simplewebauthn/server', () => { loaded.add('webauthn'); throw new Error('webauthn unavailable'); });

it('可选驱动加载失败只影响当前功能，不能在启动时加载或跳过认证', async () => {
  const [smtp, redis, approval] = await Promise.all([
    import('../../src/services/code-review-mail.js'),
    import('../../src/services/dts-redis.js'),
    import('../../src/services/system-password-approval.js'),
    import('../../src/routes/passkeys.js'),
  ]);
  const mail = smtp.createCodeReviewMail({ CDS_REVIEW_SMTP_HOST: 'smtp.invalid', CDS_REVIEW_SMTP_FROM: 'test@example.invalid' });
  expect(mail.configured()).toBe(true);
  const check = approval.createSystemPasswordApproval(new URL('https://cds.invalid'), {} as never, {} as never, 'fixture')!;
  expect(await check.verify(null, 'example', undefined)).toBeNull();
  expect(loaded.size).toBe(0);
  await expect(check.issue('example')).rejects.toThrow();
  expect([...loaded]).toEqual(['webauthn']);
  const connection = { database: '0', collection: 'items', contract: { fields: { _id: 'string' } } };
  await expect(redis.redisDtsSnapshot(connection as never, 'redis://test.invalid')).rejects.toThrow();
  expect([...loaded]).toEqual(['webauthn', 'redis']);
  await expect(mail.send({ to: 'test@example.invalid', title: 'test', url: 'https://cds.invalid', markdown: '', taskId: 'fixture' })).rejects.toThrow();
  expect([...loaded]).toEqual(['webauthn', 'redis', 'mail']);
});
