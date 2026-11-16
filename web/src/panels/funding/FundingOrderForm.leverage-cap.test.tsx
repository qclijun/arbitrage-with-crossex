import { screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderForm } from '../../test/fundingOrderForm';

describe('FundingOrderForm leverage caps', () => {
  it('says which leg has no leverage cap, and keeps Preview disabled', async () => {
    renderForm({}, { leverageMax: { BINANCE_FUTURE_BTC_USDT: 0, BYBIT_FUTURE_BTC_USDT: 20 } });
    expect(await screen.findByRole('alert')).toHaveTextContent('CrossEx sent no leverage cap for the short leg.');
    const preview = screen.getByRole('button', { name: 'Preview' });
    expect(preview).toHaveAttribute('aria-disabled', 'true');
    expect(preview).toHaveAttribute('title', expect.stringContaining('CrossEx sent no leverage cap for the short leg'));
  });
});
