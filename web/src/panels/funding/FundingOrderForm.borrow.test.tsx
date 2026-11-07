import { fireEvent, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { fill, renderForm, servePreviews } from '../../test/fundingOrderForm';
import { fundingPreview } from '../../test/fundingPreview';

describe('FundingOrderForm borrowing costs', () => {
  it('unknown borrowing cost is advisory and the opening button stays enabled', async () => {
    servePreviews(fundingPreview({}, { borrow: 'unknown', warnings: ['borrow-cost-unknown'],
      amounts: { normalOneTime: '1', conversionOneTime: '2', daily: null, normalHold: null, conversionHold: null } }));
    renderForm();
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText(/Borrowing cost is UNKNOWN.*Opening is still allowed/)).toBeInTheDocument();
    expect(screen.queryByText('Cannot be accepted:')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeEnabled();
  });

  it('a loss from borrowing is highlighted without disabling opening', async () => {
    servePreviews(fundingPreview({}, { warnings: ['scenario-borrow-not-positive'] }));
    renderForm();
    fill();
    fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
    expect(await screen.findByText('Borrowing costs make this scenario zero or negative.')).toBeInTheDocument();
    expect(screen.getByText(/You may still confirm, at your own risk/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hold to open' })).toBeEnabled();
  });
});
