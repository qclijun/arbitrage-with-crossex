import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderForm, type } from '../../test/fundingOrderForm';

describe('FundingOrderForm leverage caps', () => {
  it('says why a leverage field is blank when CrossEx sends no cap, and keeps Preview disabled', async () => {
    renderForm({}, { leverageMax: { BINANCE_FUTURE_BTC_USDT: 0, BYBIT_FUTURE_BTC_USDT: 0 } });
    await waitFor(() => expect(screen.getByLabelText('Quantity (BTC)')).toHaveValue('0.2'));
    const short = screen.getByLabelText('Short leverage');
    expect(short).toHaveValue('');
    expect(short).toHaveAccessibleDescription('CrossEx sent no leverage cap, type one');
    expect(screen.getByLabelText('Long leverage')).toHaveAccessibleDescription('CrossEx sent no leverage cap, type one');
    // Typed by hand, the field no longer needs the explanation.
    type('Short leverage', '5');
    expect(short).not.toHaveAccessibleDescription();
    const preview = screen.getByRole('button', { name: 'Preview' });
    expect(preview).toHaveAttribute('aria-disabled', 'true');
    expect(preview).toHaveAttribute('title', expect.stringContaining('Long leverage — a whole number from 1'));
  });
});
