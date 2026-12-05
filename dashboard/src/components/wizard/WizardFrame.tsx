import { useEffect, useRef, type ReactNode } from 'react';
import { WIZARD_STEPS } from '../../wizard';

/**
 * The wizard's frame: a card of a fixed size whose steps slide inside it, with
 * Back, the step dots and Next along the bottom. The frame never moves; only
 * the track does.
 *
 * Every step stays rendered, so a step keeps its scroll position and what was
 * typed into it. The ones not shown are `inert` — out of the tab order and the
 * accessibility tree — so Tab never lands on a field off to the side.
 */
export function WizardFrame({
  step,
  title,
  panels,
  overlay,
  onBack,
  onNext,
  nextLabel,
  busy,
  onSubmit,
}: {
  step: number;
  title: string;
  panels: ReactNode[];
  overlay?: ReactNode;
  onBack: () => void;
  onNext: () => void;
  nextLabel: string;
  busy?: boolean;
  onSubmit?: () => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const first = useRef(true);

  useEffect(() => {
    const children = Array.from(track.current?.children ?? []) as HTMLElement[];
    children.forEach((el, i) => {
      // React 18 does not know `inert`; it is set by hand.
      el.inert = i !== step;
    });
    // Moving focus to the new step's title tells a screen reader where it is;
    // not on the first render, which would steal focus on page load.
    if (first.current) first.current = false;
    else heading.current?.focus({ preventScroll: true });
  }, [step]);

  const last = step === WIZARD_STEPS.length - 1;

  return (
    <form
      className="card wz"
      aria-label="New deployment"
      onSubmit={(e) => {
        e.preventDefault();
        if (last) onSubmit?.();
        else onNext();
      }}
    >
      <div className="wz__head">
        <div className="wz__eyebrow">
          Step {step + 1} of {WIZARD_STEPS.length} · {WIZARD_STEPS[step]}
        </div>
        <h1 className="wz__title" ref={heading} tabIndex={-1} style={{ outline: 'none' }}>
          {title}
        </h1>
      </div>
      <div className="wz__view">
        <div className="wz__track" ref={track} style={{ transform: `translateX(${-100 * step}%)` }}>
          {panels.map((panel, i) => (
            <section key={i} className="wz__panel" aria-hidden={i !== step} aria-label={WIZARD_STEPS[i]}>
              {panel}
            </section>
          ))}
        </div>
        {overlay}
      </div>
      <div className="wz__foot">
        <button type="button" className="btn btn--ghost" onClick={onBack} style={{ visibility: step === 0 ? 'hidden' : 'visible' }} aria-hidden={step === 0} tabIndex={step === 0 ? -1 : undefined}>
          Back
        </button>
        {/* . - . . . — the current step is the dash. Re-classed, never rebuilt, so each dot's width animates. */}
        <div className="wz-dots" aria-hidden="true">
          {WIZARD_STEPS.map((s, i) => (
            <i key={s} className={i === step ? 'on' : i < step ? 'done' : ''} />
          ))}
        </div>
        <button type="submit" className="btn btn--primary" data-ripple data-burst={last ? 'success' : undefined} disabled={busy} style={{ minWidth: 96 }}>
          {busy && <span className="spinner" />}
          {nextLabel}
        </button>
      </div>
    </form>
  );
}
