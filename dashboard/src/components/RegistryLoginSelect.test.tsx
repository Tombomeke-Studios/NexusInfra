import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { RegistryLoginSelect } from './RegistryLoginSelect';

const LOGINS = [
  { id: 'a', label: 'GHCR', host: 'ghcr.io' },
  { id: 'b', label: 'GHCR bot', host: 'ghcr.io' },
];

describe('RegistryLoginSelect', () => {
  it('shows nothing without a login for the image\'s registry, or without the permission', () => {
    const { container, rerender } = render(<RegistryLoginSelect logins={LOGINS} image="nginx" value={null} onChange={() => undefined} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<RegistryLoginSelect logins={null} image="ghcr.io/me/app" value={null} onChange={() => undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('keeps a server\'s login in Settings, never picking one by itself there', async () => {
    const onChange = vi.fn();
    render(<RegistryLoginSelect logins={LOGINS} image="ghcr.io/me/app" value="b" onChange={onChange} />);
    expect(screen.getByLabelText('Registry login')).toHaveValue('b');
    await userEvent.selectOptions(screen.getByLabelText('Registry login'), '');
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it('picks the only fitting login for a new server', () => {
    const onChange = vi.fn();
    render(<RegistryLoginSelect logins={[LOGINS[0]]} image="ghcr.io/me/app" value={null} onChange={onChange} autoPick />);
    expect(onChange).toHaveBeenCalledWith('a');
  });
});
