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
  it('shows no estimate small print when quoting at the best', () => {
    render(<PreviewSummary preview={fundingPreview()} />);
    expect(screen.queryByText(/estimate/)).not.toBeInTheDocument();
  });
});

describe('PreviewSummary entry spread sign', () => {
  const spreadSpan = () => screen.getByText('Entry spread').querySelector('.num')!;
  it.each([
    ['positive: green', '12.5', 'text-grass'],
    ['negative: red', '-2.06', 'text-guava'],
    ['zero: plain', '0', 'text-ink-50'],
  ])('colors a %s entry spread', (_, spreadBp, tone) => {
    render(<PreviewSummary preview={fundingPreview({}, { entrySpreadBp: spreadBp })} />);
    expect(spreadSpan()).toHaveTextContent(`${spreadBp} bp`);
    expect(spreadSpan()).toHaveClass(tone);
  });

  it('colors the value it shows, so a spread below two decimals is plain rather than green or red', () => {
    for (const tiny of ['0.004', '-0.004']) {
      const { unmount } = render(<PreviewSummary preview={fundingPreview({}, { entrySpreadBp: tiny })} />);
      expect(spreadSpan()).toHaveTextContent('0 bp');
      expect(spreadSpan()).toHaveClass('text-ink-50');
      unmount();
    }
  });

  it('greys an unknown spread and says there is no median with under a day of samples', () => {
    render(<PreviewSummary preview={fundingPreview({}, { entrySpreadBp: null })} />);
    expect(spreadSpan()).toHaveClass('text-ink-400');
    expect(screen.getByText('No median')).toBeInTheDocument();
  });
});

describe('PreviewSummary headline rows', () => {
  const rows = () => Array.from(screen.getByRole('region', { name: 'Preview' }).querySelectorAll('p'))
    .map((p) => p.textContent!.trim());

  it('puts daily net funding on the first row after maker price, and the three spread facts on the second', () => {
    render(<PreviewSummary preview={fundingPreview()} />);
    const [first, second] = rows();
    expect(first!.indexOf('Maker price')).toBeLessThan(first!.indexOf('Daily net funding'));
    expect(first).not.toMatch(/Entry spread|7-day median/);
    expect(second).toMatch(/^Entry spread 12\.5 bp7-day median .*Entry spread floor \(bp\) 2\.5 bp$/);
    expect(second).not.toMatch(/Daily net funding/);
  });

  it('shows the margin APR after daily net funding: 0.07 × 365 ÷ (166.67 + 100)', () => {
    render(<PreviewSummary preview={fundingPreview()} />);
    const [first] = rows();
    expect(first).toMatch(/Daily net funding 0\.07 USDTMargin APR 9\.58%$/);
  });
});
