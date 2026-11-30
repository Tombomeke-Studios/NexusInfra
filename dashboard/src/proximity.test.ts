import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { proximity, trackProximity, zoneReach } from './proximity';

const BUTTON = { left: 100, top: 100, right: 200, bottom: 140 };

describe('proximity', () => {
  it('is 1 anywhere on the target, not only at its centre', () => {
    expect(proximity({ x: 150, y: 120 }, BUTTON, 300)).toBe(1);
    expect(proximity({ x: 101, y: 139 }, BUTTON, 300)).toBe(1);
  });

  it('is 0 at the edge of its reach and beyond', () => {
    expect(proximity({ x: 500, y: 120 }, BUTTON, 300)).toBe(0);
    expect(proximity({ x: 900, y: 900 }, BUTTON, 300)).toBe(0);
  });

  it('measures to the nearest edge, in any direction', () => {
    // 150 px left of the button and 150 px right of it are the same distance.
    expect(proximity({ x: -50, y: 120 }, BUTTON, 300)).toBeCloseTo(proximity({ x: 350, y: 120 }, BUTTON, 300));
    expect(proximity({ x: -50, y: 120 }, BUTTON, 300)).toBeCloseTo(0.5);
  });

  it('rises faster near the target than far from it', () => {
    const far = proximity({ x: 450, y: 120 }, BUTTON, 300) - proximity({ x: 480, y: 120 }, BUTTON, 300);
    const near = proximity({ x: 350, y: 120 }, BUTTON, 300) - proximity({ x: 380, y: 120 }, BUTTON, 300);
    expect(near).toBeGreaterThan(far);
  });
});

describe('zoneReach', () => {
  it('reaches from the target to the farthest corner of the zone', () => {
    const zone = { left: 0, top: 80, right: 220, bottom: 160 };
    // Farthest corner is the top-left: 100 px left of the button, 20 px above it.
    expect(zoneReach(zone, BUTTON)).toBeCloseTo(Math.hypot(100, 20));
  });
});

describe('trackProximity', () => {
  let zone: HTMLElement;
  let detach: () => void;

  const move = (x: number, y: number, pointerType = 'mouse') =>
    zone.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: x, clientY: y, pointerType }));

  beforeEach(() => {
    // Run the frame callback at once, so a move is visible straight away.
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    zone = document.createElement('section');
    const button = document.createElement('button');
    button.className = 'target';
    button.getBoundingClientRect = () => ({ ...BUTTON, x: 100, y: 100, width: 100, height: 40, toJSON: () => ({}) });
    zone.appendChild(button);
    detach = trackProximity(zone, '.target', '--danger-proximity', 300);
  });
  afterEach(() => {
    detach();
    vi.unstubAllGlobals();
  });

  it('sets the variable as the pointer moves', () => {
    move(150, 120);
    expect(zone.style.getPropertyValue('--danger-proximity')).toBe('1.000');
    move(-50, 120);
    expect(zone.style.getPropertyValue('--danger-proximity')).toBe('0.500');
  });

  it('clears it when the pointer leaves, so the stylesheet decides again', () => {
    move(150, 120);
    zone.dispatchEvent(new Event('pointerleave'));
    expect(zone.style.getPropertyValue('--danger-proximity')).toBe('');
  });

  it('ignores touch, which has no hover to react to', () => {
    move(150, 120, 'touch');
    expect(zone.style.getPropertyValue('--danger-proximity')).toBe('');
  });

  it('stops listening once detached', () => {
    detach();
    move(150, 120);
    expect(zone.style.getPropertyValue('--danger-proximity')).toBe('');
  });
});

describe('trackProximity without a reach', () => {
  it('spans the zone: 0 at its far side, 1 on the target', () => {
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => undefined);
    const zone = document.createElement('section');
    zone.getBoundingClientRect = () => ({ left: -200, top: 100, right: 200, bottom: 140, x: -200, y: 100, width: 400, height: 40, toJSON: () => ({}) });
    const button = document.createElement('button');
    button.className = 'target';
    button.getBoundingClientRect = () => ({ ...BUTTON, x: 100, y: 100, width: 100, height: 40, toJSON: () => ({}) });
    zone.appendChild(button);
    const detach = trackProximity(zone, '.target', '--p');
    const at = (x: number) => {
      zone.dispatchEvent(Object.assign(new Event('pointermove'), { clientX: x, clientY: 120, pointerType: 'mouse' }));
      return Number(zone.style.getPropertyValue('--p'));
    };
    expect(at(-200)).toBe(0);
    expect(at(-50)).toBeCloseTo(0.5);
    expect(at(150)).toBe(1);
    detach();
    vi.unstubAllGlobals();
  });
});
