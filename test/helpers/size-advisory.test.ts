import { afterEach, describe, expect, it, vi } from 'vitest';

import { adviseFindings, adviseSize } from './size-advisory';

describe('tool size advisory', () => {
  afterEach(() => vi.restoreAllMocks());

  it('stays silent at the threshold and warns without failing just above it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(adviseSize('probe', 99, 100)).toBe(false);
    expect(adviseSize('probe', 100, 100)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(adviseSize('probe', 101, 100)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[tool-size] advisory', { surface: 'probe', tokens: 101, limit_tokens: 100 });
  });

  it('still fails a vacuous zero-size measurement', () => {
    expect(() => adviseSize('probe', 0, 100)).toThrow();
  });

  it('reports detector findings once and stays silent when there are none', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(adviseFindings('descriptions', [])).toBe(false);
    expect(warn).not.toHaveBeenCalled();
    expect(adviseFindings('descriptions', ['a:description', 'b:description'])).toBe(true);
    expect(warn).toHaveBeenCalledWith('[tool-size] advisory', {
      check: 'descriptions', findings: ['a:description', 'b:description'],
    });
  });
});
