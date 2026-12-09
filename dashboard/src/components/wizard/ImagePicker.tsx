import { useEffect, useRef, useState } from 'react';
import { registryTags, searchImages, type AppEntry, type HubImage } from '../../api';
import { LOGOS } from '../../logos';
import { filterApps, imageReference, looksLikeImage, PICKER_FILTERS, REGISTRIES, shortImageName, SOURCE_LABELS, splitImageReference, type PickerFilter } from '../../wizard';
import { AppLogo } from './AppLogo';
import { RegistryLoginSelect, useRegistryLogins } from '../RegistryLoginSelect';
import { imageWithoutTag } from '../../registryLogins';

/** Docker's own and vouched-for images read as safe; anybody's as a caution. */
const SOURCE_TONE: Record<HubImage['source'], string> = { official: 'info', verified: 'success', 'open-source': 'success', community: 'warning' };

/** How long typing has to pause before Docker Hub is asked. */
const SEARCH_DELAY_MS = 400;

type HubState =
  | { status: 'idle' }
  | { status: 'searching'; query: string }
  | { status: 'done'; query: string; reachable: boolean; results: HubImage[] };

/**
 * "Choose image": a card over the wizard's body with a search bar and filters.
 * Picks a catalogue app; when the catalogue has nothing, an image found on
 * Docker Hub (asked by the orchestrator); or any image — typed as it is, or
 * put together from a registry, a name and a tag (`mode="other"`, opened by
 * "Or add another image" under the Source step's Choose image).
 */
export function ImagePicker({
  open,
  apps,
  onPickApp,
  onPickImage,
  onPickHub,
  onClose,
  mode = 'browse',
}: {
  open: boolean;
  /** `browse`: the search. `other`: the form for an image from any registry. */
  mode?: 'browse' | 'other';
  apps: AppEntry[];
  onPickApp: (app: AppEntry) => void;
  /** An image typed or put together; `loginId` is the private registry login chosen for it, if any. */
  onPickImage: (image: string, loginId?: string | null) => void;
  /** A Docker Hub image by its name (`nginx`, `grafana/grafana`); the tag is chosen after. */
  onPickHub: (name: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<PickerFilter>('all');
  const [community, setCommunity] = useState(false);
  const [hub, setHub] = useState<HubState>({ status: 'idle' });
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
    if (mode === 'browse') search.current?.focus();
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
  // Docker Hub is asked only when the catalogue has nothing, and only for what
  // could be a search: a full reference with a registry or tag is used as it is.
  const hubQuery = open && mode === 'browse' && !list.length && /^[a-z0-9][a-z0-9._/ -]{1,99}$/i.test(typed) ? typed.toLowerCase() : '';

  useEffect(() => {
    if (!hubQuery) {
      setHub({ status: 'idle' });
      return;
    }
    let live = true;
    setHub({ status: 'searching', query: hubQuery });
    const timer = setTimeout(() => {
      searchImages(hubQuery, community)
        .then((answer) => {
          if (!live) return;
          const results = Array.isArray(answer?.results) ? answer.results : [];
          setHub({ status: 'done', query: hubQuery, reachable: answer?.reachable === true, results });
        })
        .catch(() => live && setHub({ status: 'done', query: hubQuery, reachable: false, results: [] }));
    }, SEARCH_DELAY_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [hubQuery, community]);

  const showHub = hubQuery !== '';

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
      {mode === 'other' ? (
        // Keyed on open, so each time it opens it starts empty.
        <OtherImageForm key={String(open)} onUse={onPickImage} onCancel={onClose} />
      ) : (
        <>
          <div className="wz-picker__top">
            <div className="wz-picker__search">
              <input
                ref={search}
                className="input"
                aria-label="Search apps or type an image"
                placeholder="Search apps and Docker Hub, or type any image (ghcr.io/org/app:1.2)"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    if (list.length === 1) onPickApp(list[0]);
                    else if (!list.length && canUseTyped && !showHub) onPickImage(typed);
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
            {showHub && (
              <HubResults
                hub={hub}
                community={community}
                onCommunity={setCommunity}
                onPick={onPickHub}
              />
            )}
            {canUseTyped && (
              <div className="wz-picker__own">
                {list.length || showHub ? 'Or ' : 'No popular app matches. '}
                <button type="button" className="link-button" onClick={() => onPickImage(typed)}>
                  use “{typed}” as the image
                </button>
              </div>
            )}
            {!list.length && !canUseTyped && !showHub && (
              <div className="wz-picker__own">{typed ? 'No popular app matches, and that is not an image name.' : 'Nothing in this category yet.'}</div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function HubResults({
  hub,
  community,
  onCommunity,
  onPick,
}: {
  hub: HubState;
  community: boolean;
  onCommunity: (on: boolean) => void;
  onPick: (name: string) => void;
}) {
  return (
    <section className="wz-hub" aria-label="Docker Hub" aria-busy={hub.status === 'searching'}>
      <div className="wz-hub__head">
        <span className="wz-sec">On Docker Hub</span>
        <label className="wz-hub__toggle">
          <input type="checkbox" checked={community} onChange={(e) => onCommunity(e.target.checked)} /> Show community images
        </label>
      </div>
      {hub.status === 'searching' && <p className="wz-hub__note" role="status">Searching Docker Hub…</p>}
      {hub.status === 'done' && !hub.reachable && (
        <p className="wz-hub__note" role="status">Docker Hub cannot be reached from this panel. You can still type an image name.</p>
      )}
      {hub.status === 'done' && hub.reachable && !hub.results.length && (
        <p className="wz-hub__note" role="status">
          Nothing on Docker Hub matches{community ? '.' : ' from Docker, verified publishers or sponsored open-source projects. Tick “Show community images” to see everyone’s.'}
        </p>
      )}
      {hub.status === 'done' && hub.results.length > 0 && (
        <div className="wz-hub__list">
          {hub.results.map((r) => {
            const short = shortImageName(r.name);
            // A logo only for Docker's own images: anyone can call theirs "nginx".
            const logo = r.source === 'official' && LOGOS[short] ? short : '';
            return (
              <button key={r.name} type="button" className="wz-app" onClick={() => onPick(r.name)} title={r.description || r.name}>
                <AppLogo logo={logo} name={short} />
                <span>
                  <b>
                    {r.name} <span className={`badge badge--${SOURCE_TONE[r.source]} wz-src`}>{SOURCE_LABELS[r.source]}</span>
                  </b>
                  <span className="wz-hub__desc">{r.description || 'No description'}</span>
                  <span className="wz-hub__meta">
                    {[r.pulls && `${r.pulls} pulls`, r.stars !== null && `${r.stars.toLocaleString()} ★`].filter(Boolean).join(' · ')}
                  </span>
                </span>
              </button>
            );
          })}
        </div>
      )}
      {community && hub.status === 'done' && hub.results.some((r) => r.source === 'community') && (
        <p className="wz-hub__note">Community images are published by anyone. Check who made one before you run it.</p>
      )}
    </section>
  );
}

function OtherImageForm({ onUse, onCancel }: { onUse: (image: string, loginId: string | null) => void; onCancel: () => void }) {
  const [registry, setRegistry] = useState('ghcr');
  const [host, setHost] = useState('');
  const [name, setName] = useState('');
  const [tag, setTag] = useState('');
  const [tried, setTried] = useState(false);
  const [loginId, setLoginId] = useState<string | null>(null);
  const [tags, setTags] = useState<string[]>([]);
  const logins = useRegistryLogins();
  const first = useRef<HTMLSelectElement>(null);
  useEffect(() => first.current?.focus(), []);

  const chosen = REGISTRIES.find((r) => r.id === registry)!;
  const { ref, problem } = imageReference({ registry, host, name, tag });
  // The image as far as it is typed, without a tag: which logins fit, and whose tags to list.
  const untagged = imageReference({ registry, host, name, tag: '' }).ref;
  const repo = untagged ? imageWithoutTag(untagged) : '';
  const use = () => {
    setTried(true);
    if (ref) onUse(ref, loginId);
  };

  // With a login, the private image's tags are offered for the Tag field (R4).
  useEffect(() => {
    setTags([]);
    if (!loginId || !repo) return;
    let live = true;
    const timer = setTimeout(() => {
      registryTags(loginId, repo)
        .then((answer) => live && setTags(answer.tags))
        .catch(() => undefined);
    }, 400);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [loginId, repo]);
  // A whole reference pasted (or typed, then left) into Image fills every field.
  const fill = (text: string): boolean => {
    const split = splitImageReference(text);
    if (!split) return false;
    if (split.registry) {
      setRegistry(split.registry);
      setHost(split.host);
    }
    setName(split.name);
    if (split.tag) setTag(split.tag);
    return true;
  };

  // Not a <form>: this sits inside the wizard's own form, and a submit from a
  // nested form never bubbles past it, so React's onSubmit (and its
  // preventDefault) never ran — the browser submitted for real and reloaded
  // the page, which started the wizard over. Enter in a field does what the
  // button does, and must not reach the wizard (it would move to the next step).
  return (
    <div
      className="wz-other"
      role="form"
      aria-label="Add another image"
      onKeyDown={(e) => {
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement) {
          e.preventDefault();
          e.stopPropagation();
          use();
        }
      }}
    >
      <div className="wz-picker__top">
        <div className="wz-picker__search" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <b>Add another image</b>
          <button type="button" className="btn btn--ghost" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
      <div className="wz-other__body">
        <label className="field">
          <span className="field__label">Registry</span>
          <select ref={first} className="select" aria-label="Registry" value={registry} onChange={(e) => setRegistry(e.target.value)}>
            {REGISTRIES.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        {chosen.host === null && (
          <label className="field">
            <span className="field__label">Registry address</span>
            <input className="input mono" aria-label="Registry address" value={host} onChange={(e) => setHost(e.target.value)} placeholder="registry.example.com:5000" autoComplete="off" spellCheck={false} />
          </label>
        )}
        <div className="wz-other__row">
          <label className="field" style={{ flex: 2 }}>
            <span className="field__label">Image</span>
            <input
              className="input mono"
              aria-label="Image"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onPaste={(e) => {
                if (fill(e.clipboardData.getData('text'))) e.preventDefault();
              }}
              onBlur={() => fill(name)}
              placeholder={`${chosen.example}, or paste a whole reference`}
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          <label className="field" style={{ flex: 1 }}>
            <span className="field__label">Tag</span>
            <input className="input mono" aria-label="Tag" value={tag} onChange={(e) => setTag(e.target.value)} placeholder="latest" autoComplete="off" spellCheck={false} list={tags.length ? 'wz-other-tags' : undefined} />
            {tags.length > 0 && (
              <datalist id="wz-other-tags" data-testid="registry-tags">
                {tags.map((t) => (
                  <option key={t} value={t} />
                ))}
              </datalist>
            )}
          </label>
        </div>
        <RegistryLoginSelect logins={logins} image={repo} value={loginId} onChange={setLoginId} autoPick id="wz-other-login" />
        <p className="field__hint" aria-live="polite">
          {ref ? (
            <>
              Your nodes will pull <span className="mono">{ref}</span>
            </>
          ) : tried || name || host ? (
            <span className="wz-other__error">{problem}</span>
          ) : (
            'A registry that needs a login: an administrator adds the login on the System page.'
          )}
        </p>
        <div className="wz-other__actions">
          <button type="button" className="btn btn--primary" disabled={tried && !ref} onClick={use}>
            Use this image
          </button>
        </div>
      </div>
    </div>
  );
}
