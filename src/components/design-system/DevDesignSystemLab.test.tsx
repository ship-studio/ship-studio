import { describe, expect, it } from 'vitest';
import { isDevDesignSystemLabRequested } from './DevDesignSystemLab';

describe('development design-system lab gate', () => {
  it('requires the explicit lab query parameter', () => {
    expect(isDevDesignSystemLabRequested('?designSystemLab=1')).toBe(true);
    expect(isDevDesignSystemLabRequested('?designSystemLab=0')).toBe(false);
    expect(isDevDesignSystemLabRequested('')).toBe(false);
  });
});
