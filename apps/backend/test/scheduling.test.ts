import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/db', () => ({ db: {} }));

import { shouldCreateReview } from '../src/services/scheduler';
import { buildSmbPath } from '../src/services/smb';

const months = (frequency: string, custom: number[] | null = null) =>
  Array.from({ length: 12 }, (_, i) => i + 1).filter((m) => shouldCreateReview(frequency, custom, m));

describe('review schedule', () => {
  it('creates a review every month for monthly contracts', () => {
    expect(months('monthly')).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('twice a year in January and July', () => {
    expect(months('biannual')).toEqual([1, 7]);
  });

  it('four times a year at the start of each quarter', () => {
    expect(months('quadannual')).toEqual([1, 4, 7, 10]);
  });

  it('in the chosen months for custom contracts', () => {
    expect(months('custom', [3, 9, 11])).toEqual([3, 9, 11]);
    expect(months('custom', null)).toEqual([]);
  });

  it('never for an unknown frequency', () => {
    expect(months('weekly')).toEqual([]);
  });
});

describe('SMB path', () => {
  it('uses the default template', () => {
    expect(buildSmbPath('Servis', 2026, 'P-2026-014', '2026-11', 'porocilo.pdf'))
      .toBe('Servis/2026/P-2026-014/2026-11_porocilo.pdf');
  });

  it('works without a base path', () => {
    expect(buildSmbPath('', 2026, 'P-1', '2026-01', 'a.pdf')).toBe('2026/P-1/2026-01_a.pdf');
  });

  it('fills a custom template, also with a placeholder used twice', () => {
    expect(buildSmbPath('Base', 2026, 'C7', '2026-03', 'x.pdf', '{contract_number}/{year}/{year}_{filename}'))
      .toBe('Base/C7/2026/2026_x.pdf');
  });
});
