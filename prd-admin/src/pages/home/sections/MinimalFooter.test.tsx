// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, expect, it } from 'vitest';
import { LanguageProvider } from '../contexts/LanguageContext';
import { MinimalFooter } from './MinimalFooter';

afterEach(() => sessionStorage.removeItem('map:landing:lang'));

it.each(['zh', 'en'])('首页 %s 版直达同一份无需脚本和登录的隐私政策', (language) => {
  sessionStorage.setItem('map:landing:lang', language);
  const html = renderToStaticMarkup(<LanguageProvider><MinimalFooter /></LanguageProvider>);
  const parse = (source: string) => new DOMParser().parseFromString(source, 'text/html');
  const link = parse(html).querySelector('footer a[href="/privacy.html"]');
  expect(link?.textContent).toBe(language === 'en' ? 'Privacy Policy' : '隐私政策');
  const policy = parse(readFileSync(resolve('public/privacy.html'), 'utf8'));
  expect(policy.querySelector('script, iframe, form, [src]')).toBeNull();
  expect(policy.querySelector('main')?.textContent).toContain('解除绑定');
  expect(policy.querySelector('article[lang="en"]')?.textContent).toContain('Google');
  for (const anchor of policy.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')) {
    expect(policy.getElementById(anchor.hash.slice(1))).not.toBeNull();
  }
});
