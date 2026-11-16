import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { renderForm, servePreviews, type } from '../../test/fundingOrderForm';
import { fundingPreview } from '../../test/fundingPreview';

it('shows the preview floor and invalidates confirmation when the user edits it', async () => {
  const bodies = servePreviews(fundingPreview({}, { entrySpreadBp: '12.5', entryFloorBp: '2.5' }));
  renderForm();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Preview' })).not.toHaveAttribute('aria-disabled'));
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  const summary = await screen.findByRole('region', { name: 'Preview' });
  expect(within(summary).getByText('12.5 bp')).toBeInTheDocument();
  expect(screen.getByLabelText('Entry spread floor (bp)')).toHaveValue('2.5');
  type('Entry spread floor (bp)', '-3.25');
  expect(screen.getByRole('button', { name: 'Hold to open' })).toBeDisabled();
  await waitFor(() => expect(bodies).toHaveLength(2));
  expect(bodies[1].entryFloorBp).toBe('-3.25');
});

it('warns about a below-floor preview while leaving confirmation available', async () => {
  servePreviews(fundingPreview({}, { entrySpreadBp: '-2', entryFloorBp: '0' }));
  renderForm();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Preview' })).not.toHaveAttribute('aria-disabled'));
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  expect(await screen.findByText(/current entry spread is below the floor/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Hold to open' })).toBeEnabled();
});

it('refreshes an untouched default floor with a new preview', async () => {
  const bodies = servePreviews(fundingPreview(), fundingPreview({}, { entrySpreadBp: '20', entryFloorBp: '10' }));
  renderForm();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Preview' })).not.toHaveAttribute('aria-disabled'));
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await screen.findByRole('region', { name: 'Preview' });
  expect(screen.getByLabelText('Entry spread floor (bp)')).toHaveValue('2.5');
  type('Capital (USDT)', '15000');
  fireEvent.click(screen.getByRole('button', { name: 'Preview' }));
  await waitFor(() => expect(screen.getByLabelText('Entry spread floor (bp)')).toHaveValue('10'));
  expect(bodies[1]).not.toHaveProperty('entryFloorBp');
});
