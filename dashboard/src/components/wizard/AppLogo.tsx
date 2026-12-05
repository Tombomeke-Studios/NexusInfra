import { LOGOS } from '../../logos';

/** WCAG relative luminance of a `rrggbb` colour. */
export function luminance(hex: string): number {
  const channel = (i: number) => {
    const v = parseInt(hex.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

/**
 * An image's official logo on its brand colour, like an app icon: the mark is
 * white, or near-black on a light brand. An unknown logo draws the name's
 * first letters, never a broken image.
 */
export function AppLogo({ logo, name, small }: { logo: string; name: string; small?: boolean }) {
  const mark = LOGOS[logo];
  const className = `app-logo${small ? ' app-logo--sm' : ''}`;
  if (!mark) {
    const initials = name.replace(/[^A-Za-z0-9 ]/g, '').split(/\s+/).map((w) => w[0]).join('').slice(0, 2).toUpperCase() || '?';
    return (
      <span className={className} style={{ background: 'var(--color-surface-2)', color: 'var(--color-text-muted)' }} aria-hidden="true">
        {initials}
      </span>
    );
  }
  const fg = luminance(mark.hex) > 0.45 ? '#111111' : '#ffffff';
  return (
    <span className={className} style={{ background: `#${mark.hex}` }} aria-hidden="true">
      <svg viewBox="0 0 24 24" fill={fg}>
        <path d={mark.path} />
      </svg>
    </span>
  );
}
