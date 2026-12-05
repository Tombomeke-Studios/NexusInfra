import { useId, type ReactNode } from 'react';
import { usePointerProximity } from '../proximity';

// Destructive actions, kept apart from the everyday controls at the end of a
// page or tab (Teams, a node's Settings, a server's Settings). The zone reddens
// as the pointer nears its button — the styles are `.danger-zone` in
// components.css, which key on the `.btn--danger` class this renders.

export function DangerZone({ children }: { children: ReactNode }) {
  const ref = usePointerProximity('.btn--danger', 'danger-proximity');
  const headingId = useId();
  return (
    <section ref={ref} className="danger-zone" aria-labelledby={headingId}>
      <h3 id={headingId} className="danger-zone__title">Danger zone</h3>
      {children}
    </section>
  );
}

/** One destructive action: what it is, what it costs, and the button. */
export function DangerAction({
  title,
  description,
  label,
  onClick,
}: {
  title: string;
  description: ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <div className="danger-zone__row">
      <div>
        <strong>{title}</strong>
        <p className="subtle">{description}</p>
      </div>
      <button className="btn btn--danger btn--sm" data-ripple onClick={onClick}>
        {label}
      </button>
    </div>
  );
}
