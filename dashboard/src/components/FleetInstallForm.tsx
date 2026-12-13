import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { ApiError, getFleetInstallJob, getFleetSshKey, startFleetInstall, type FleetJob } from '../api';
import { useFocusTrap } from '../focusTrap';
import { InfoHint } from './InfoHint';
import {
  authorizedKeysLine,
  fleetFormProblem,
  fleetInstallInput,
  FLEET_POLL_MS,
  forgetJob,
  formatElapsed,
  hostRows,
  isFinishedState,
  outcomeLabel,
  progressText,
  rememberJob,
  rememberedJob,
  splitFix,
  splitUserAtHost,
  STATE_LABEL,
  stepProgress,
  stepTone,
  type FleetFormFields,
  type InstallSummary,
  type StepTone,
} from '../fleetInstall';

// The New node install when the control plane has NexusFleet's runner (#522,
// feature `fleet-install`): asks for the machine, shows the runner's key to
// trust, starts the install and follows it. NexusFleet does all the work; this
// only shows what it reports. Errors are shown as NexusFleet words them — they
// carry a `Fix:` sentence, which is set apart so it is the first thing read.
//
// A dialog of its own (#579): it used to live in one cell of the node grid, where
// the key line wrapped over nine lines and the steps were squeezed into a column.
// Escape and Hide only close the dialog — a running install keeps going, and the
// job being followed is kept in sessionStorage, so reopening (or reloading the
// page) picks it up again.
//
// Two ways in: trust the runner's key by pasting one line on the machine, or —
// for a freshly installed machine — give its user's password, which NexusFleet
// uses once to put its key on the machine and set up sudo (NexusFleet K24). The
// passwords live only in this form's state until they are sent, and are cleared then.

const EMPTY: FleetFormFields = { address: '', user: '', port: '22', name: '', location: '', password: '', sudoPassword: '' };

function ErrorText({ text }: { text: string }) {
  const { problem, fix } = splitFix(text);
  return (
    <div role="alert" className="fleet-error">
      <div>{problem}</div>
      {fix && (
        <div className="fleet-error__fix">
          <strong>Fix:</strong> {fix}
        </div>
      )}
    </div>
  );
}

const STEP_ICON: Record<StepTone, string> = { done: '✓', unchanged: '✓', failed: '✕', skipped: '', current: '' };

function Dialog({ titleId, onClose, children }: { titleId: string; onClose: () => void; children: ReactNode }) {
  const panelRef = useRef<HTMLDivElement>(null);
  // First focus on the field to type in (the address), not on the help mark in the
  // header, whose tooltip would then cover the title. Runs before the trap's own effect.
  useEffect(() => {
    panelRef.current?.querySelector<HTMLElement>('[data-autofocus]')?.focus();
  }, []);
  useFocusTrap(panelRef, true);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);
  // On the body: inside <main> (its own stacking context) the app bar stayed on top of the scrim.
  return createPortal(
    <div className="dialog-scrim fleet-scrim">
      <div ref={panelRef} className="fleet-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId}>
        {children}
      </div>
    </div>,
    document.body,
  );
}

function DialogHead({ titleId, title, sub, onClose, closeLabel }: { titleId: string; title: string; sub: ReactNode; onClose: () => void; closeLabel: string }) {
  return (
    <header className="fleet-dialog__head">
      <div className="fleet-dialog__icon" aria-hidden="true">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="7" rx="1.5" />
          <rect x="3" y="13" width="18" height="7" rx="1.5" />
          <path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6" />
        </svg>
      </div>
      <div style={{ minWidth: 0, flex: 1 }}>
        <h2 id={titleId} className="fleet-dialog__title">{title}</h2>
        <div className="fleet-dialog__sub">{sub}</div>
      </div>
      <button type="button" className="icon-btn" aria-label={closeLabel} onClick={onClose} style={{ width: 30, height: 30, flex: 'none' }}>
        ✕
      </button>
    </header>
  );
}

export function FleetInstallForm({
  open = true,
  onCancel,
  onInstalled,
  onJobChange,
}: {
  /** False while hidden: nothing is drawn, but a running job is still followed. */
  open?: boolean;
  onCancel: () => void;
  onInstalled: () => void;
  /** The job being followed, for the New node tile; null when there is none. */
  onJobChange?: (job: InstallSummary | null) => void;
}) {
  const titleId = useId();
  const resumed = useRef(rememberedJob());
  const [fields, setFields] = useState<FleetFormFields>(() => (resumed.current ? { ...EMPTY, address: resumed.current.address } : EMPTY));
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [jobId, setJobId] = useState<string | null>(resumed.current?.jobId ?? null);
  const [job, setJob] = useState<FleetJob | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [fresh, setFresh] = useState(false);
  const installed = useRef(false);

  useEffect(() => {
    let active = true;
    getFleetSshKey()
      .then((k) => active && setPublicKey(k.publicKey))
      .catch((e) => active && setKeyError(e instanceof Error ? e.message : 'Could not read the runner’s key'));
    return () => {
      active = false;
    };
  }, []);

  // Follow the job every few seconds until it is over.
  useEffect(() => {
    if (!jobId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const next = await getFleetInstallJob(jobId);
        if (!active) return;
        setJob(next);
        setPollError(null);
        if (isFinishedState(next.state)) {
          forgetJob();
          if (next.state === 'succeeded' && !installed.current) {
            installed.current = true;
            onInstalled();
          }
          return;
        }
      } catch (e) {
        if (!active) return;
        setPollError(e instanceof Error ? e.message : 'Could not read the job');
        // A job the runner no longer knows will not come back.
        if (e instanceof ApiError && e.status === 404) {
          forgetJob();
          return;
        }
      }
      timer = setTimeout(poll, FLEET_POLL_MS);
    };
    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [jobId, onInstalled]);

  // A clock for "running for m:ss", only while a job runs and is on screen.
  const running = Boolean(jobId) && !isFinishedState(job?.state);
  useEffect(() => {
    if (!running || !open) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running, open]);

  // Tell the page what is being followed, so the New node tile can say so.
  const followedAddress = fields.address.trim() || job?.address || '';
  const followedState = job?.state;
  useEffect(() => {
    onJobChange?.(jobId ? { address: followedAddress, state: followedState ?? 'running' } : null);
    // followedAddress is left out on purpose: it only matters with a job, and the
    // address field is not followed as it is typed.
  }, [jobId, followedState, onJobChange]);

  const set = (key: keyof FleetFormFields) => (e: React.ChangeEvent<HTMLInputElement>) => setFields((f) => ({ ...f, [key]: e.target.value }));
  // "ubuntu@10.0.0.5" in the address field: the user goes where it belongs.
  const splitAddress = () =>
    setFields((f) => {
      const split = splitUserAtHost(f.address);
      return split && !f.user.trim() ? { ...f, address: split.address, user: split.user } : f;
    });
  const formProblem = fleetFormProblem(fields, fresh);
  const line = publicKey ? authorizedKeysLine(publicKey) : null;

  const copy = async () => {
    if (!line) return;
    try {
      await navigator.clipboard.writeText(line);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // No clipboard (insecure context): the line is selectable text.
    }
  };

  const submit = async () => {
    const split = splitUserAtHost(fields.address);
    const ready = split && !fields.user.trim() ? { ...fields, address: split.address, user: split.user } : fields;
    const problem = fleetFormProblem(ready, fresh);
    if (problem) {
      setSubmitError(problem);
      return;
    }
    setFields(ready);
    setBusy(true);
    setSubmitError(null);
    setProblems([]);
    try {
      const { jobId: id } = await startFleetInstall(fleetInstallInput(ready, fresh));
      // The passwords have done their job: nothing keeps them.
      setFields((f) => ({ ...f, password: '', sudoPassword: '' }));
      rememberJob({ jobId: id, address: ready.address.trim() });
      installed.current = false;
      setJob(null);
      setJobId(id);
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : 'Could not start the install');
      const p = e instanceof ApiError ? e.body?.problems : undefined;
      setProblems(Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : []);
    } finally {
      setBusy(false);
    }
  };

  const startOver = () => {
    forgetJob();
    setJobId(null);
    setJob(null);
    setPollError(null);
  };

  if (!open) return null;

  if (jobId) {
    const rows = hostRows(job?.results);
    const finished = isFinishedState(job?.state);
    const doing = progressText(job);
    const elapsed = formatElapsed(job?.startedAt, finished && job?.finishedAt ? Date.parse(job.finishedAt) : now);
    const healthyHost = job?.state === 'succeeded' ? rows.find((r) => r.success)?.host : undefined;
    const allSteps = rows.flatMap((r) => r.steps);
    const progress = job?.state === 'failed' ? null : stepProgress(allSteps, finished);
    const badge =
      job?.state === 'succeeded' ? 'badge--success' : job?.state === 'failed' ? 'badge--danger' : job?.state === 'running' ? 'badge--info' : 'badge--neutral';
    const close = finished ? () => { startOver(); onCancel(); } : onCancel;
    return (
      <Dialog titleId={titleId} onClose={close}>
        <DialogHead
          titleId={titleId}
          title={`${job?.state === 'succeeded' ? 'Installed' : job?.state === 'failed' ? 'Could not install' : 'Installing'} ${fields.address.trim() || job?.address || ''}`.trim()}
          sub="NexusFleet sets the machine up over SSH and reports each step here."
          onClose={close}
          closeLabel={finished ? 'Close dialog' : 'Hide dialog'}
        />
        <div className="fleet-dialog__body" aria-live="polite">
          <div className="fleet-status">
            <span className={`badge ${badge}`}>
              {finished ? <span className="badge__dot" /> : <span className="spinner" style={{ width: 11, height: 11, borderWidth: 1.5 }} aria-hidden="true" />}
              <strong style={{ fontWeight: 600 }}>{job ? STATE_LABEL[job.state] ?? job.state : 'Starting'}</strong>
            </span>
            {elapsed && <span className="subtle tnum">{finished ? 'took' : 'running for'} {elapsed}</span>}
            {!finished && !elapsed && <span className="subtle">— this takes a few minutes</span>}
          </div>

          {job?.state !== 'failed' && (
            <div className={`fleet-progress${progress === null ? ' fleet-progress--unknown' : ''}${job?.state === 'succeeded' ? ' fleet-progress--done' : ''}`} aria-hidden="true">
              <div className="fleet-progress__fill" style={progress === null ? undefined : { width: `${Math.round(progress * 100)}%` }} />
            </div>
          )}

          {!finished && (
            <p className="fleet-now">
              {doing ? (
                <>
                  Now: <span className="mono">{doing}</span>
                </>
              ) : job?.state === 'queued' ? (
                'Another install is running first; this one starts right after it.'
              ) : (
                'Connecting to the machine…'
              )}
            </p>
          )}

          {job?.state === 'succeeded' && (
            <div className="fleet-success">
              <span className="fleet-success__mark" aria-hidden="true">✓</span>
              <span>
                The node is healthy and takes servers now.{' '}
                {healthyHost && <Link to={`/nodes/${encodeURIComponent(healthyHost)}`}>Open {healthyHost}</Link>}
              </span>
            </div>
          )}
          {job?.state === 'failed' && job.error && <ErrorText text={job.error} />}
          {pollError && <p role="alert" className="fleet-error">{pollError}</p>}

          {rows.map((r) => (
            <section key={r.host} className="fleet-host">
              <div className="fleet-host__head">
                <span className="mono">{r.host}</span>
                <span className="subtle">
                  {r.success === true ? (r.changed === false ? 'already a node, nothing changed' : 'done') : r.success === false ? `failed${r.step ? ` at ${r.step}` : ''}` : 'in progress'}
                </span>
              </div>
              {r.error && r.error !== job?.error && <ErrorText text={r.error} />}
              {r.steps.length > 0 && (
                <ol className="fleet-steps">
                  {r.steps.map((s, i) => {
                    const tone = stepTone(s.outcome, finished);
                    return (
                      <li key={`${s.name}-${i}`} className={`fleet-step fleet-step--${tone}`}>
                        <span className="fleet-step__icon" aria-hidden="true">
                          {tone === 'current' ? <span className="spinner" style={{ width: 10, height: 10, borderWidth: 1.5 }} /> : STEP_ICON[tone]}
                        </span>
                        <span className="fleet-step__name">{s.name}</span>
                        <span className="fleet-step__outcome">
                          {s.outcome ? `: ${outcomeLabel(s.outcome)}` : tone === 'current' ? ': running' : ''}
                        </span>
                        {s.detail && <span className="fleet-step__detail">— {s.detail}</span>}
                      </li>
                    );
                  })}
                </ol>
              )}
            </section>
          ))}

          {job?.log && job.log.length > 0 && (
            <details className="fleet-log" open={job.state === 'failed'}>
              <summary>Log ({job.log.length} lines)</summary>
              <pre className="mono">{job.log.join('\n')}</pre>
            </details>
          )}
          {!finished && <p className="subtle fleet-hint">You can hide this: the install keeps going, and New node shows it again.</p>}
        </div>
        <footer className="fleet-dialog__foot">
          {job?.state === 'succeeded' && (
            <button className="btn btn--ghost btn--sm" data-ripple onClick={() => { startOver(); setFields(EMPTY); }}>Install another</button>
          )}
          <span style={{ flex: 1 }} />
          <button className="btn btn--secondary btn--sm" data-ripple onClick={close}>
            {finished ? 'Close' : 'Hide'}
          </button>
          {job?.state === 'failed' && (
            <button className="btn btn--primary btn--sm" data-ripple onClick={startOver}>Try again</button>
          )}
        </footer>
      </Dialog>
    );
  }

  const field = (key: keyof FleetFormFields, label: string, placeholder: string, extra?: { optional?: boolean; inputMode?: 'numeric'; onBlur?: () => void; secret?: boolean; className?: string; hint?: string; autoFocus?: boolean }) => (
    <label className={`fleet-field ${extra?.className ?? ''}`}>
      <span className="fleet-field__label">
        {label} {extra?.optional && <span className="subtle" style={{ fontWeight: 400 }}>(optional)</span>}
      </span>
      <input
        className="input"
        type={extra?.secret ? 'password' : 'text'}
        placeholder={placeholder}
        value={fields[key]}
        onChange={set(key)}
        onBlur={extra?.onBlur}
        inputMode={extra?.inputMode}
        autoComplete={extra?.secret ? 'new-password' : 'off'}
        spellCheck={false}
        data-autofocus={extra?.autoFocus ? true : undefined}
      />
      {extra?.hint && <span className="fleet-field__hint">{extra.hint}</span>}
    </label>
  );

  const way = (value: boolean, title: string, text: string) => (
    <label className={`fleet-way${fresh === value ? ' fleet-way--on' : ''}`}>
      <input type="radio" name="fleet-way-in" checked={fresh === value} onChange={() => setFresh(value)} />
      <span>
        <span className="fleet-way__title">{title}</span>
        <span className="fleet-way__text">{text}</span>
      </span>
    </label>
  );

  return (
    <Dialog titleId={titleId} onClose={onCancel}>
      <form
        style={{ display: 'contents' }}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <DialogHead
          titleId={titleId}
          title="Install node"
          sub={
            <>
              NexusFleet installs Docker and the node agent over SSH, then waits until the node is healthy.
              <InfoHint text="The machine needs Ubuntu with SSH on and a user that may use sudo. NexusFleet uses this panel's own secrets for the agent, so there is nothing to copy by hand." label="What does install need?" />
            </>
          }
          onClose={onCancel}
          closeLabel="Close dialog"
        />
        <div className="fleet-dialog__body">
          <fieldset className="fleet-ways">
            <legend className="fleet-section">How does the installer get in?</legend>
            {way(false, 'I add its key on the machine (one line to paste)', 'Works for any machine you can already log in to.')}
            {way(true, 'It is a freshly installed machine: use its user’s password once', 'NexusFleet adds its key itself, then forgets the password.')}
          </fieldset>

          {fresh ? (
            <p className="fleet-note">
              NexusFleet logs in once with this password, adds its key and lets the user use sudo without a password. After that
              it only uses the key. The password is not stored or logged. The machine must allow password logins (Ubuntu Server
              does by default).
            </p>
          ) : (
            <div className="fleet-block">
              <div className="fleet-section">
                <span className="fleet-num">1</span> On the new machine, as the SSH user below, run this once — it lets the installer log in:
              </div>
              {keyError ? (
                <p role="alert" className="fleet-error">{keyError}</p>
              ) : line ? (
                <div className="fleet-code">
                  <pre className="mono" aria-label="Command to trust the installer's key" tabIndex={0}>{line}</pre>
                  <button type="button" className="btn btn--secondary btn--sm fleet-code__copy" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
                </div>
              ) : (
                <p className="loading" style={{ fontSize: '.8rem', margin: 0 }}>Loading the installer’s key…</p>
              )}
            </div>
          )}

          <div className="fleet-block">
            <div className="fleet-section">
              {!fresh && <span className="fleet-num">2</span>} Tell NexusFleet where the machine is:
            </div>
            <div className="fleet-grid">
              {field('address', 'Address', '192.168.1.20 or host.example.com', { onBlur: splitAddress, className: 'fleet-field--wide', hint: 'ubuntu@192.168.1.20 works too.', autoFocus: true })}
              {field('user', 'SSH user', 'ubuntu', { className: 'fleet-field--span2' })}
              {field('port', 'SSH port', '22', { inputMode: 'numeric' })}
              {fresh && field('password', 'Password of the SSH user', '', { secret: true })}
              {fresh && field('sudoPassword', 'Sudo password', 'only if it differs', { secret: true, optional: true, className: 'fleet-field--rest' })}
              {field('name', 'Node name', 'node-<address>', { optional: true })}
              {field('location', 'Location', 'home-server, hetzner-fsn1, …', { optional: true })}
            </div>
          </div>

          {(submitError || (formProblem && fields.address.trim() && fields.user.trim())) && (
            <div role="alert" className="fleet-error">
              {submitError ?? formProblem}
              {problems.length > 0 && (
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {problems.map((p) => <li key={p}>{p}</li>)}
                </ul>
              )}
            </div>
          )}
        </div>
        <footer className="fleet-dialog__foot">
          <span style={{ flex: 1 }} />
          <button type="button" className="btn btn--secondary btn--sm" data-ripple onClick={onCancel}>Cancel</button>
          <button type="submit" className="btn btn--primary btn--sm" data-ripple disabled={busy} style={{ minWidth: 110 }}>{busy ? 'Starting…' : 'Install'}</button>
        </footer>
      </form>
    </Dialog>
  );
}
