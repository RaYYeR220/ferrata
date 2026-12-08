import { describe, expect, it } from 'vitest';
import { VERSION } from '@ferrata/core';

describe('core', () => {
  it('exports a version string', () => {
    expect(typeof VERSION).toBe('string');
  });
});
