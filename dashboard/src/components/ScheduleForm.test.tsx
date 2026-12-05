import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ScheduleForm } from './ScheduleForm';
import { localTimeZone } from '../schedulePicker';

// The form asked for a raw cron line in UTC. It now builds one from plain
// choices, in the user's own time zone, and says what it will do.
describe('ScheduleForm', () => {
  it('makes a daily schedule at the chosen time, in the browser’s time zone', async () => {
    const onCreate = vi.fn().mockResolvedValue(true);
    render(<ScheduleForm busy={false} onCreate={onCreate} />);

    await userEvent.type(screen.getByLabelText('Name'), 'Nightly');
    expect(screen.getByText(/^Every day at 04:00/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'New schedule' }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledWith({ name: 'Nightly', cron: '0 4 * * *', timezone: localTimeZone(), action: 'backup' }));
    expect(screen.getByLabelText('Name')).toHaveValue('');
  });

  it('makes a weekly restart on the days picked', async () => {
    const onCreate = vi.fn().mockResolvedValue(true);
    render(<ScheduleForm busy={false} onCreate={onCreate} />);

    await userEvent.type(screen.getByLabelText('Name'), 'Weekend restart');
    await userEvent.click(screen.getByRole('button', { name: 'Restart' }));
    await userEvent.click(screen.getByRole('button', { name: 'Weekly' }));
    await userEvent.click(screen.getByRole('button', { name: 'Monday' })); // on by default: off
    await userEvent.click(screen.getByRole('button', { name: 'Saturday' }));
    await userEvent.click(screen.getByRole('button', { name: 'Sunday' }));
    expect(screen.getByText(/^Every weekend day at 04:00/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'New schedule' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ cron: '0 4 * * 0,6', action: 'restart' })));
  });

  it('will not create a weekly schedule with no day', async () => {
    render(<ScheduleForm busy={false} onCreate={vi.fn()} />);
    await userEvent.type(screen.getByLabelText('Name'), 'x');
    await userEvent.click(screen.getByRole('button', { name: 'Weekly' }));
    await userEvent.click(screen.getByRole('button', { name: 'Monday' }));
    expect(screen.getByText('Pick at least one day.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New schedule' })).toBeDisabled();
  });

  it('still takes a raw cron line under Custom', async () => {
    const onCreate = vi.fn().mockResolvedValue(true);
    render(<ScheduleForm busy={false} onCreate={onCreate} />);
    await userEvent.type(screen.getByLabelText('Name'), 'Monthly');
    await userEvent.click(screen.getByRole('button', { name: 'Custom (cron)' }));
    const cron = screen.getByLabelText(/^Cron/);
    await userEvent.clear(cron);
    await userEvent.type(cron, '0 3 1 * *');
    expect(screen.getByText(/On cron “0 3 1 \* \*”/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'New schedule' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ cron: '0 3 1 * *' })));
  });
});
