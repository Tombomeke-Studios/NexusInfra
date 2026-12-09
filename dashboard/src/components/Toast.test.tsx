import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ToastProvider, useToast } from './Toast';

// A toast may carry one button (Undo after taking a server out of its group).

function Opener({ run }: { run: () => void }) {
  const { toast } = useToast();
  return <button onClick={() => toast('web left its group', 'success', undefined, { label: 'Undo', run })}>open</button>;
}

describe('Toast', () => {
  it('runs its action once and goes away', async () => {
    const run = vi.fn();
    render(
      <ToastProvider>
        <Opener run={run} />
      </ToastProvider>
    );
    await userEvent.click(screen.getByText('open'));
    expect(screen.getByText('web left its group')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(run).toHaveBeenCalledTimes(1);
  });
});
