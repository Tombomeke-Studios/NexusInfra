import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { HardwarePreview } from './HardwarePreview';

// Stopped servers are drawn but not counted: only active servers decide whether
// a new one fits.
const base = { nodeName: 'node-local', cpuTotal: 4, cpuCommitted: 1, cores: 1, ramTotalMb: 8192, ramCommittedMb: 2048, ramMb: 2048 };

describe('HardwarePreview', () => {
  it('says nothing about stopped servers when there are none', () => {
    render(<HardwarePreview {...base} cpuReserved={1} ramReservedMb={2048} />);
    expect(screen.queryByText('Stopped (not counted)')).toBeNull();
    expect(screen.queryByText(/stopped servers start too/)).toBeNull();
  });

  it('shows stopped servers in the key, and a neutral line when only they would overflow', () => {
    render(<HardwarePreview {...base} cpuReserved={3} ramReservedMb={2048 + 6144} />);
    expect(screen.getByText('Stopped (not counted)')).toBeInTheDocument();
    expect(screen.getByText('Fits, unless its stopped servers start too.')).toBeInTheDocument();
    expect(screen.getByText('4 GB of 8 GB left')).toBeInTheDocument();
    expect(screen.queryByText(/more than node-local has left/)).toBeNull();
  });

  it('turns red only when active servers and this one do not fit', () => {
    render(<HardwarePreview {...base} ramMb={7168} cpuReserved={1} ramReservedMb={4096} />);
    expect(screen.getByText('1 GB more than node-local has left')).toBeInTheDocument();
    expect(screen.queryByText(/stopped servers start too/)).toBeNull();
  });
});
