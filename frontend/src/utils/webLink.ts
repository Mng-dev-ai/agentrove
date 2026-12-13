// The host of an http(s) URL; null for any other scheme or an unparsable URL.
export function webLinkHost(url: string | undefined): string | null {
  if (!url || !/^https?:/i.test(url)) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

export function faviconUrl(hostname: string): string {
  return `https://www.google.com/s2/favicons?sz=32&domain=${hostname}`;
}
