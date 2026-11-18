import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { boardWindow, fundingBoard } from '../../test/fundingBoard';
import { CandidateTable } from './CandidateTable';

it('reads the trailing day in its own column, never merged into a ranked window', () => {
  const board = fundingBoard();
  board.rows[0].recent = boardWindow(1, '-0.02');
  render(<CandidateTable board={board} selectedId={null} onSelect={() => {}} />);
  expect(screen.getByRole('columnheader', { name: '24h APR' })).toBeInTheDocument();
  const row = screen.getAllByRole('row')[1];
  // Both figures stand: a good ranked window does not hide a bad last day.
  expect(row).toHaveTextContent('43.80%');
  expect(row).toHaveTextContent('-2.00%');
});

it('names why the trailing day has no figure, like a ranked window does', () => {
  const board = fundingBoard();
  board.rows[0].recent = boardWindow(1, null, { reasons: ['history-leg-missing'] });
  render(<CandidateTable board={board} selectedId={null} onSelect={() => {}} />);
  expect(screen.getAllByRole('row')[1].querySelector('[title="no history for this leg"]')).not.toBeNull();
});
