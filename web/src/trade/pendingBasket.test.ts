import { expect, it, vi } from 'vitest';
import { clearPendingBasket, readPendingBasket, readPendingEntryFloor, writePendingBasket } from './pendingBasket';

it('preserves legacy exact retry IDs while completing their latest floor stops automatic recovery', () => {
  const ts = Date.now();
  localStorage.setItem('crossex.pendingBasket', JSON.stringify({
    'pair|entry-floor:auto': { id: 'older', ts: ts - 1, entryFloorBp: '-0.5' },
    'pair|entry-floor:5': { id: 'latest', ts, entryFloorBp: '5' },
    ordinary: { id: 'other-ticket', ts },
    'other-pair|entry-floor:auto': { id: 'other-floor', ts, entryFloorBp: '10' },
  }));
  expect(readPendingEntryFloor('pair')).toEqual({ entryFloorBp: '5', intentKey: 'pair|entry-floor:5' });
  clearPendingBasket('pair|entry-floor:5');
  expect(readPendingEntryFloor('pair')).toBeNull();
  expect(readPendingBasket('pair|entry-floor:auto')).toBe('older');
  expect(readPendingBasket('ordinary')).toBe('other-ticket');
  expect(readPendingEntryFloor('other-pair')).toEqual({ entryFloorBp: '10', intentKey: 'other-pair|entry-floor:auto' });
});

it('recovers the latest confirmed floor even when older and newer confirmations share a timestamp', () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  try {
    writePendingBasket('pair|entry-floor:first', 'first', '-0.5');
    writePendingBasket('pair|entry-floor:second', 'second', '5');
  } finally {
    clock.mockRestore();
  }
  expect(readPendingEntryFloor('pair')).toEqual({ entryFloorBp: '5', intentKey: 'pair|entry-floor:second' });
  expect(readPendingBasket('pair|entry-floor:first')).toBe('first');
  expect(readPendingBasket('pair|entry-floor:second')).toBe('second');
});

it('keeps a legacy single-slot pending ID available for its exact unchanged intent', () => {
  localStorage.setItem('crossex.pendingBasket', JSON.stringify({ intent: 'ordinary', id: 'legacy', ts: Date.now() }));
  expect(readPendingBasket('ordinary')).toBe('legacy');
  expect(readPendingEntryFloor('ordinary')).toBeNull();
});

it('keeps the newer unresolved floor recoverable if a superseded request completes later', () => {
  writePendingBasket('pair|entry-floor:first', 'first', '-0.5');
  writePendingBasket('pair|entry-floor:second', 'second', '5');
  clearPendingBasket('pair|entry-floor:first');
  expect(readPendingEntryFloor('pair')).toEqual({ entryFloorBp: '5', intentKey: 'pair|entry-floor:second' });
  expect(readPendingBasket('pair|entry-floor:second')).toBe('second');
});
