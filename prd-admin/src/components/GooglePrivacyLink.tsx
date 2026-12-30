// Keep the OAuth policy URL public and independent of the active login or binding flow.
export function GooglePrivacyLink({ children = '隐私政策' }: { children?: string }) {
  return (
    <a
      href="/privacy.html"
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex min-h-11 items-center text-token-secondary underline underline-offset-4 hover:text-token-primary"
    >
      {children}
    </a>
  );
}
