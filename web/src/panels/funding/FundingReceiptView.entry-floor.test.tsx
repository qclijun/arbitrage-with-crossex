import { screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { fundingReceipt } from '../../test/fundingPreview';
import { renderWithClient } from '../../test/utils';
import { dealSummary, FundingReceiptView } from './FundingReceiptView';

it('includes the engine entry floor pause in the deal row and its receipt', () => {
  const receipt = fundingReceipt('entry-floor');
  receipt.deal.entryFloorBp = '0';
  receipt.deal.entrySpread = { observedAt: 1, quantity: '1', spreadBp: '-5', pauseReason: '入场价差超出下限，暂停挂单', quoteFailure: null, floor: '0', mode: 'OPENING' };
  expect(dealSummary(receipt)).toContain('Entry spread below floor; quoting paused');
  renderWithClient(<FundingReceiptView receipt={receipt} />);
  expect(screen.getByText('Entry spread below floor; quoting paused')).toBeInTheDocument();
});
