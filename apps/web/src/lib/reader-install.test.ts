import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearReaderInstall, getReaderInstallHref, rememberReaderInstall, safeReaderReturnUrl,
  READER_PENDING_INSTALL_KEY, READER_STORE_URL,
} from './reader-install';

describe('Reader install return links', () => {
  it('keeps an HTTP(S) article URL available after installation', () => {
    const source = 'https://example.com/article?deep-research-source=radar&deep-research-summary=one';
    expect(getReaderInstallHref(source)).toBe(READER_STORE_URL);
    expect(safeReaderReturnUrl(source)).toBe(source);
  });

  it('does not create return links for non-web or credentialed URLs', () => {
    expect(getReaderInstallHref('javascript:alert(1)')).toBe(READER_STORE_URL);
    expect(safeReaderReturnUrl('https://user:pass@example.com/article')).toBeNull();
    expect(safeReaderReturnUrl('/radar')).toBeNull();
  });
});

describe('Reader install handoff', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('stores the pending article with the trusted platform origin until cleared', () => {
    const sessionStorage = { setItem: vi.fn(), removeItem: vi.fn() };
    vi.stubGlobal('window', { location: { origin: 'https://reader.example' }, sessionStorage });
    expect(rememberReaderInstall('https://example.com/story?deep-research-platform=other#p2')).toBe(true);
    const [key, raw] = sessionStorage.setItem.mock.calls[0]!;
    expect(key).toBe('dr:reader-pending-install');
    expect(JSON.parse(raw)).toEqual({
      id: expect.any(String), createdAt: expect.any(Number), status: 'pending',
      url: 'https://example.com/story?deep-research-platform=https%3A%2F%2Freader.example#p2',
    });
    clearReaderInstall();
    expect(sessionStorage.removeItem).toHaveBeenCalledWith(READER_PENDING_INSTALL_KEY);
  });

  it('never saves unsafe URLs', () => {
    const sessionStorage = { setItem: vi.fn() };
    vi.stubGlobal('window', { location: { origin: 'https://reader.example' }, sessionStorage });
    expect(rememberReaderInstall('javascript:alert(1)')).toBe(false);
    expect(rememberReaderInstall('https://user:pass@example.com/')).toBe(false);
    expect(sessionStorage.setItem).not.toHaveBeenCalled();
  });

  it('tolerates blocked browser storage', () => {
    vi.stubGlobal('window', {
      location: { origin: 'https://reader.example' },
      get sessionStorage() { throw new Error('blocked'); },
    });
    expect(rememberReaderInstall('https://example.com/story')).toBe(false);
    expect(() => clearReaderInstall()).not.toThrow();
  });
});
