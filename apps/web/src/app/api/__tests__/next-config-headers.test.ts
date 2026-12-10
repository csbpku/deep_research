import { describe, expect, it } from 'vitest';
import config from '../../../../next.config';

describe('next.config headers()', () => {
  it('forbids cross-origin framing on every route', async () => {
    const rules = await config.headers!();
    const globalRule = rules.find((rule) => rule.source === '/:path*');
    expect(globalRule).toBeDefined();
    const headers = Object.fromEntries(globalRule!.headers.map((h) => [h.key, h.value]));
    expect(headers['Content-Security-Policy']).toBe("frame-ancestors 'self'");
    expect(headers['X-Frame-Options']).toBe('SAMEORIGIN');
    for (const privateRoute of ['/radar', '/researches/:path*']) {
      const rule = rules.find((item) => item.source === privateRoute);
      expect(rule).toBeDefined();
      const routeHeaders = Object.fromEntries(rule!.headers.map((h) => [h.key, h.value]));
      expect(routeHeaders['Cache-Control']).toBe('private, no-store');
      expect(routeHeaders.Vary).toBe('Cookie');
    }
  });
});
