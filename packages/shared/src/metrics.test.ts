import { describe, expect, it } from 'vitest';

import { PRODUCT_EVENT_NAME } from './metrics';

describe('metric contract constants', () => {
  it('keeps event values unique', () => {
    const events = Object.values(PRODUCT_EVENT_NAME);
    expect(new Set(events).size).toBe(events.length);
  });
});
