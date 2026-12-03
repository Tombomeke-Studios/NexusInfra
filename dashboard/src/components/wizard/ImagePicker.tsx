import { useEffect, useRef, useState } from 'react';
import type { AppEntry } from '../../api';
import { filterApps, looksLikeImage, PICKER_FILTERS, type PickerFilter } from '../../wizard';
import { AppLogo } from './AppLogo';

/**
 * "Choose image": a card over the wizard's body with a search bar and filters.
 * Picks a catalogue app, or — when nothing matches and what was typed is an
 * image reference — that image as it is.
 */
export function ImagePicker({
  open,
  apps,
  onPickApp,
  onPickImage,
  onClose,
}: {
  open: boolean;
  apps: AppEntry[];
  onPickApp: (app: AppEntry) => void;
  onPickImage: (image: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<PickerFilter>('all');
  const search = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);

  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  // Whether this picker put an entry in the browser's history.
  const pushed = useRef(false);

  useEffect(() => {
    // React 18 does not know `inert`; set it by hand so a closed picker is out
    // of the tab order and the accessibility tree.
    if (root.current) root.current.inert = !open;
    if (!open) {
      // Closed some other way (Cancel, a pick): take back the entry it added,
      // or the phone's back button would first "close" a picker already shut.
      if (pushed.current) {
        pushed.current = false;
        window.history.back();
      }
      return;
    }
    search.current?.focus();
    // On a phone, back means "close this", not "leave the page". The entry
    // keeps the router's own state, so the router sees no navigation.
    window.history.pushState({ ...(window.history.state ?? {}), wizardPicker: true }, '');
    pushed.current = true;
    const onPop = () => {
      pushed.current = false;
      closeRef.current();
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [open]);

  const list = filterApps(apps, filter, query);
  const typed = query.trim();
  const canUseTyped = typed !== '' && looksLikeImage(typed);

  return (
    <div
      ref={root}
      className={`wz-picker${open ? ' is-open' : ''}`}
      role="dialog"
      aria-label="Choose image"
      aria-hidden={!open}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="wz-picker__top">
        <div className="wz-picker__search">
          <input
            ref={search}
            className="input"
            aria-label="Search apps or type an image"
            placeholder="Search apps, or type any image (ghcr.io/org/app:1.2)"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (list.length === 1) onPickApp(list[0]);
                else if (!list.length && canUseTyped) onPickImage(typed);
              }
            }}
          />
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Cancel
          </button>
        </div>
        <div className="wz-chips" role="group" aria-label="Filter">
          {PICKER_FILTERS.map((f) => (
            <button key={f.id} type="button" aria-pressed={filter === f.id} onClick={() => setFilter(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
      </div>
      <div className="wz-picker__grid">
        {list.map((a) => (
          <button key={a.id} type="button" className="wz-app" onClick={() => onPickApp(a)} title={a.description}>
            <AppLogo logo={a.logo} name={a.name} />
            <span>
              <b>{a.name}</b>
              <span className="mono">{a.defaultTag ? `${a.image}:${a.defaultTag}` : a.image}</span>
            </span>
          </button>
        ))}
        {canUseTyped && (
          <div className="wz-picker__own">
            {list.length ? 'Or ' : 'No popular app matches. '}
            <button type="button" className="link-button" onClick={() => onPickImage(typed)}>
              use “{typed}” as the image
            </button>
          </div>
        )}
        {!list.length && !canUseTyped && (
          <div className="wz-picker__own">{typed ? 'No popular app matches, and that is not an image name.' : 'Nothing in this category yet.'}</div>
        )}
      </div>
    </div>
  );
}
