// Catch noncanonical host variants for policy checks. Only CNB_IMAGE can authorize credentials.
export const CNB_HOST = /^\s*(?:https?:\/\/)?docker\.cnb\.cool(?:[/:]|$)/i;

// Shared with the native pull helper. Never parse a URL, trim or case-fold an image into scope.
export const CNB_IMAGE = /^(docker\.cnb\.cool\/[a-z0-9._\/-]+)(?::[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/;
export const CNB_REPOSITORY_SEGMENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
export const CNB_USERNAME = /^[!-9;-~]{1,256}$/; // Printable ASCII, excluding the Basic auth separator.
export const CNB_TOKEN = /^[!-~]{1,16384}$/;
export const CNB_VERSION = /^[0-9a-f]{32}$/;

export function normalizeCnbRepository(image: string): string | undefined {
  const repository = typeof image === 'string' && CNB_IMAGE.exec(image)?.[1];
  if (!repository || repository.length > 255) return undefined;
  const segments = repository.split('/').slice(1);
  return segments.length >= 2 && segments.every(part => CNB_REPOSITORY_SEGMENT.test(part)) ? repository : undefined;
}

export function isCnbRepository(value: unknown): value is string {
  return typeof value === 'string' && normalizeCnbRepository(value) === value;
}
