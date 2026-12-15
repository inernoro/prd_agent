/** 把相对地址换成压缩包里的路径；外站地址、锚点和内联数据返回 null */
export function resolveZipPath(owner: string, reference: string): string | null {
  const value = reference.trim();
  if (!value || value.startsWith('#') || /^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//')) return null;
  try {
    const url = new URL(value, `https://zip.local/${owner.split('/').map(encodeURIComponent).join('/')}`);
    return decodeURIComponent(url.pathname.slice(1));
  } catch {
    return null;
  }
}
