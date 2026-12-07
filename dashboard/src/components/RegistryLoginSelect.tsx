import { useEffect, useState } from 'react';
import { listRegistries, type RegistryLogin } from '../api';
import { loginsFor } from '../registryLogins';

// The "Login" dropdown for an image on a private registry: in the wizard's
// "Add another image" and in a server's Settings. Shown only to someone who
// may attach logins (`registries.use` — the list answers 403 to anyone else)
// and only when a login for the image's registry exists. The API checks both
// again on save; hiding the control is never the guard.

/** The logins this account may attach, or null when it may not (or the panel offers none). */
export function useRegistryLogins(): RegistryLogin[] | null {
  const [logins, setLogins] = useState<RegistryLogin[] | null>(null);
  useEffect(() => {
    let live = true;
    listRegistries()
      .then((list) => live && setLogins(list.available ? list.items : null))
      .catch(() => live && setLogins(null));
    return () => {
      live = false;
    };
  }, []);
  return logins;
}

export function RegistryLoginSelect({
  logins,
  image,
  value,
  onChange,
  autoPick = false,
  id = 'registry-login',
}: {
  logins: RegistryLogin[] | null;
  image: string;
  value: string | null;
  onChange: (id: string | null) => void;
  /** Pre-select the login when exactly one fits (a new server). */
  autoPick?: boolean;
  id?: string;
}) {
  const fitting = logins ? loginsFor(logins, image) : [];
  const onlyId = fitting.length === 1 ? fitting[0].id : null;
  const valueFits = value === null || fitting.some((l) => l.id === value);

  useEffect(() => {
    if (!autoPick || !logins) return;
    if (!valueFits) onChange(onlyId);
    else if (value === null && onlyId) onChange(onlyId);
    // Only when the image or the list changes; a person's own "None" stays.
  }, [autoPick, logins, onlyId]);

  if (!fitting.length) return null;
  return (
    <label className="field" htmlFor={id}>
      <span className="field__label">Login</span>
      <select id={id} className="select" aria-label="Registry login" value={valueFits ? (value ?? '') : ''} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">None (a public image)</option>
        {fitting.map((l) => (
          <option key={l.id} value={l.id}>
            {l.label}
            {l.username ? ` (${l.username})` : ''}
          </option>
        ))}
      </select>
    </label>
  );
}
