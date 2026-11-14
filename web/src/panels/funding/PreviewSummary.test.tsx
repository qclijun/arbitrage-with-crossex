import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { fundingPreview } from '../../test/fundingPreview';
import { PreviewSummary } from './PreviewSummary';

// Fixture legs: short BINANCE is the hedge, long BYBIT the maker.
type Time = { samples: number; medianMs: number; maxMs: number } | null;
const times = (short: Time, long: Time) => fundingPreview({ executionTime: { short, long } });
const legRow = (side: string) => screen.getAllByRole('row').find((r) => r.firstChild?.textContent === side)!;

describe('PreviewSummary execution time', () => {
  it('shows each leg venue execution time with its sample count, UNKNOWN without records', () => {
    render(<PreviewSummary preview={times({ samples: 5, medianMs: 793, maxMs: 1058 }, null)} />);
    expect(legRow('short')).toHaveTextContent('793 / 1058 ms · 5 fills');
    expect(legRow('long')).toHaveTextContent('UNKNOWN');
  });

  it('hints, without blocking, when the hedge venue is at least 300 ms slower than the maker venue', () => {
    render(<PreviewSummary preview={times({ samples: 5, medianMs: 793, maxMs: 1058 }, { samples: 1, medianMs: 74, maxMs: 74 })} />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Hedge leg BINANCE fills slower than BYBIT (median 793 ms over 5 fills vs 74 ms over 1 fill); consider making BINANCE the maker leg.');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['under 300 ms slower', { samples: 5, medianMs: 373, maxMs: 400 }, { samples: 1, medianMs: 74, maxMs: 74 }],
    ['the maker venue has no records', { samples: 5, medianMs: 793, maxMs: 1058 }, null],
  ])('does not hint when %s', (_, short, long) => {
    render(<PreviewSummary preview={times(short, long)} />);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('PreviewSummary maker pricing', () => {
  it('marks the maker price and one-time costs as estimates when quoting at the best', () => {
    render(<PreviewSummary preview={fundingPreview()} />);
    expect(screen.getAllByText(/estimate; fills at the same-side best when it fills/)).toHaveLength(2);
  });

  it('shows a typed maker price as is', () => {
    render(<PreviewSummary preview={fundingPreview({}, { makerPricing: 'fixed' })} />);
    expect(screen.queryByText(/estimate/)).not.toBeInTheDocument();
  });
});

describe('PreviewSummary entry spread against the 7-day median', () => {
  const spreadOf = () => screen.getAllByText('12.5 bp')[0]!;
  it.each([
    ['above the median: green', '10', 'text-positive'],
    ['equal to the median: green', '12.5', 'text-positive'],
    ['below the median: red', '15', 'text-negative'],
  ])('colors a preview %s', (_, medianBp, tone) => {
    render(<PreviewSummary preview={fundingPreview({}, { entryMedian: { status: 'known', medianBp, minutes: 9000 } })} />);
    expect(spreadOf()).toHaveClass(tone);
    expect(screen.getAllByText(`${medianBp} bp`).length).toBeGreaterThan(0);
  });

  it('greys the spread and says there is no median with under a day of samples', () => {
    render(<PreviewSummary preview={fundingPreview()} />);
    expect(spreadOf()).toHaveClass('text-ink-400');
    expect(screen.getByText('No median')).toBeInTheDocument();
  });
});
