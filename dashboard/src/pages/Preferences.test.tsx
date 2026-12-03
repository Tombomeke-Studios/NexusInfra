import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Preferences } from './Preferences';
import { ToastProvider } from '../components/Toast';
import { getDeploymentDefaults, setDeploymentDefaults } from '../prefs';

function renderPrefs() {
  return render(
    <ToastProvider>
      <Preferences />
    </ToastProvider>
  );
}

describe('Preferences', () => {
  beforeEach(() => localStorage.clear());

  it('persists an edited default on save', async () => {
    renderPrefs();
    // Pick the "Game server" default type, then save.
    await userEvent.click(screen.getByRole('button', { name: 'Game server' }));
    await userEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
    expect(getDeploymentDefaults().type).toBe('game');
  });

  it('reverts to the built-in defaults on reset', async () => {
    setDeploymentDefaults({ cpu: 95, type: 'game' });
    renderPrefs();
    await userEvent.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    const d = getDeploymentDefaults();
    expect(d.cpu).toBe(50);
    expect(d.type).toBe('app');
  });

  it('lets a size be cleared and retyped, without the minimum slipping in front', async () => {
    renderPrefs();
    const cores = screen.getByLabelText('Medium cores');
    await userEvent.clear(cores);
    expect(cores).toHaveValue(null);
    await userEvent.type(cores, '4');
    expect(cores).toHaveValue(4);
    const memory = screen.getByLabelText('Medium memory in GB');
    await userEvent.clear(memory);
    await userEvent.type(memory, '6');
    await userEvent.click(screen.getByRole('button', { name: 'Save preferences' }));
    expect(getDeploymentDefaults().sizes.medium).toEqual({ cores: 4, ramMb: 6144 });
  });

  it('puts a size left blank back when the field is left', async () => {
    renderPrefs();
    const cores = screen.getByLabelText('Small cores');
    await userEvent.clear(cores);
    await userEvent.tab();
    expect(cores).toHaveValue(1);
  });
});
