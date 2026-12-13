import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { ApiError, getFleetInstallJob, getFleetSshKey, startFleetInstall, startFleetInstallBatch, type FleetBatchJob, type FleetJob } from '../api';
import { useFocusTrap } from '../focusTrap';
import {
  authorizedKeysLine,
  batchCounts,
  fleetFormProblem,
  fleetInstallInput,
  FLEET_POLL_MS,
  forgetJobs,
  formatElapsed,
  hostRows,
  isFinishedState,
  MAX_MACHINES,
  outcomeLabel,
  parseMachineList,
  progressText,
  rememberJobs,
  rememberedJobs,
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
// feature `fleet-install`): asks for the machine (or machines), shows the runner's
// key to trust, starts the install and follows it. NexusFleet does all the work;
// this only shows what it reports. Errors are shown as NexusFleet words them —
// they carry a `Fix:` sentence, which is set apart so it is the first thing read.
//
// A dialog of its own (#579), kept short: what each choice means at length is on
// the guide page (/guide/nodes), linked from the header. Escape and Hide only close
// the dialog — the page keeps it mounted while a job runs, so a hidden install is
// still followed, and the jobs are kept in sessionStorage for a reload.
//
// Two ways in: trust the runner's key by pasting one line on the machine, or —
// for a freshly installed machine — give its user's password, which NexusFleet
// uses once to put its key on the machine and set up sudo (NexusFleet K24). The
// passwords live only in this form's state until they are sent, and are cleared then.

const EMPTY: FleetFormFields = { address: '', user: '', port: '22', name: '', location: '', password: '', sudoPassword: '' };

/** A machine being followed: its job, or why the runner did not take it. */
interface Followed {
  address: string;
  jobId: string | null;
  job: FleetJob | null;
  /** Never started, or no longer known to the runner: the reason, as a line to show. */
  problem?: string;
  pollError?: string | null;
}

const isOver = (f: Followed) => Boolean(f.problem) || isFinishedState(f.job?.state);
const stateOf = (f: Followed) => (f.problem ? 'refused' : f.job?.state);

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
  // First focus on the field to type in, not on a link in the header. Runs before the trap's own effect.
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

/** One machine's install: its steps, the error with its Fix, the log. */
function JobDetail({ entry, now }: { entry: Followed; now: number }) {
  const { job } = entry;
  const rows = hostRows(job?.results);
  const finished = isFinishedState(job?.state);
  const doing = progressText(job);
  const healthyHost = job?.state === 'succeeded' ? rows.find((r) => r.success)?.host : undefined;
  const progress = job?.state === 'failed' ? null : stepProgress(rows.flatMap((r) => r.steps), finished);
  const elapsed = formatElapsed(job?.startedAt, finished && job?.finishedAt ? Date.parse(job.finishedAt) : now);

  if (entry.problem) return <ErrorText text={entry.problem} />;
  return (
    <>
      <div className="fleet-status">
        <span className={`badge ${job?.state === 'succeeded' ? 'badge--success' : job?.state === 'failed' ? 'badge--danger' : job?.state === 'running' ? 'badge--info' : 'badge--neutral'}`}>
          {finished ? <span className="badge__dot" /> : <span className="spinner" style={{ width: 11, height: 11, borderWidth: 1.5 }} aria-hidden="true" />}
          <strong style={{ fontWeight: 600 }}>{job ? STATE_LABEL[job.state] ?? job.state : 'Starting'}</strong>
        </span>
        {elapsed && <span className="subtle tnum">{finished ? 'took' : 'running for'} {elapsed}</span>}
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
            'Waiting: the installer does one machine at a time.'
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
      {entry.pollError && <p role="alert" className="fleet-error">{entry.pollError}</p>}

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
                    <span className="fleet-step__outcome">{s.outcome ? `: ${outcomeLabel(s.outcome)}` : tone === 'current' ? ': running' : ''}</span>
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
    </>
  );
}

/** One line of the several-machines overview: how it is going, folded open to its detail. */
function MachineRow({ entry, now }: { entry: Followed; now: number }) {
  const state = stateOf(entry);
  const doing = progressText(entry.job);
  const failedAt = hostRows(entry.job?.results).find((r) => r.success === false)?.step;
  const text =
    state === 'refused' ? 'Not started'
    : state === 'succeeded' ? 'Installed'
    : state === 'failed' ? `Failed${failedAt ? ` at ${failedAt}` : ''}`
    : state === 'running' ? (doing ? `Installing — ${doing.split(' — ')[0]}` : 'Installing')
    : 'Waiting';
  const tone = state === 'succeeded' ? 'done' : state === 'failed' || state === 'refused' ? 'failed' : state === 'running' ? 'current' : 'skipped';
  return (
    <details className="fleet-machine" open={state === 'failed' || state === 'refused'}>
      <summary className={`fleet-step fleet-step--${tone}`}>
        <span className="fleet-step__icon" aria-hidden="true">
          {tone === 'current' ? <span className="spinner" style={{ width: 10, height: 10, borderWidth: 1.5 }} /> : STEP_ICON[tone as StepTone]}
        </span>
        <span className="fleet-step__name mono">{entry.address}</span>
        <span className="fleet-machine__state">{text}</span>
      </summary>
      <div className="fleet-machine__body">
        <JobDetail entry={entry} now={now} />
      </div>
    </details>
  );
}

export function FleetInstallForm({
  open = true,
  onCancel,
  onInstalled,
  onJobChange,
}: {
  /** False while hidden: nothing is drawn, but running jobs are still followed. */
  open?: boolean;
  onCancel: () => void;
  onInstalled: () => void;
  /** What is being followed, for the New node tile; null when nothing is. */
  onJobChange?: (summary: InstallSummary | null) => void;
}) {
  const titleId = useId();
  const [fields, setFields] = useState<FleetFormFields>(EMPTY);
  const [many, setMany] = useState(false);
  const [machinesText, setMachinesText] = useState('');
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [followed, setFollowed] = useState<Followed[]>(() => rememberedJobs().map((r) => ({ address: r.address, jobId: r.jobId, job: null })));
  const [now, setNow] = useState(() => Date.now());
  const [fresh, setFresh] = useState(false);
  const announced = useRef(new Set<string>());

  useEffect(() => {
    let active = true;
    getFleetSshKey()
      .then((k) => active && setPublicKey(k.publicKey))
      .catch((e) => active && setKeyError(e instanceof Error ? e.message : 'Could not read the runner’s key'));
    return () => {
      active = false;
    };
  }, []);

  // Follow every job that is not over, every few seconds.
  const openIds = followed.filter((f) => f.jobId && !isOver(f)).map((f) => f.jobId as string).join(',');
  useEffect(() => {
    if (!openIds) return;
    let active = true;
    const ids = openIds.split(',');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      const answers = await Promise.all(
        ids.map(async (id) => {
          try {
            return { id, job: await getFleetInstallJob(id) };
          } catch (e) {
            // A job the runner no longer knows will not come back.
            const gone = e instanceof ApiError && e.status === 404;
            return { id, error: e instanceof Error ? e.message : 'Could not read the job', gone };
          }
        }),
      );
      if (!active) return;
      setFollowed((list) =>
        list.map((f) => {
          const a = answers.find((x) => x.id === f.jobId);
          if (!a) return f;
          if ('job' in a && a.job) return { ...f, job: a.job, pollError: null };
          return 'gone' in a && a.gone ? { ...f, problem: a.error } : { ...f, pollError: a.error };
        }),
      );
      for (const a of answers) {
        if ('job' in a && a.job?.state === 'succeeded' && !announced.current.has(a.id)) {
          announced.current.add(a.id);
          onInstalled();
        }
      }
      timer = setTimeout(poll, FLEET_POLL_MS);
    };
    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [openIds, onInstalled]);

  // Keep what is still open, for a reload; forget it all once nothing is.
  useEffect(() => {
    rememberJobs(followed.filter((f) => f.jobId && !isOver(f)).map((f) => ({ jobId: f.jobId as string, address: f.address })));
  }, [followed]);

  // A clock for "running for m:ss", only while something runs and is on screen.
  const running = followed.some((f) => !isOver(f));
  useEffect(() => {
    if (!running || !open) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running, open]);

  // Tell the page how it is going, so the New node tile can say so.
  const counts = batchCounts(followed.map(stateOf));
  const summaryKey = followed.length ? `${counts.total}:${counts.open}:${counts.failed}` : '';
  useEffect(() => {
    if (!onJobChange) return;
    if (!followed.length) {
      onJobChange(null);
      return;
    }
    const what = followed.length === 1 ? followed[0].address : `${followed.length} machines`;
    onJobChange({ what, state: counts.open > 0 ? 'running' : counts.failed > 0 ? 'failed' : 'succeeded' });
    // summaryKey says everything the summary depends on.
  }, [summaryKey, onJobChange]);

  const set = (key: keyof FleetFormFields) => (e: React.ChangeEvent<HTMLInputElement>) => setFields((f) => ({ ...f, [key]: e.target.value }));
  // "ubuntu@10.0.0.5" in the address field: the user goes where it belongs.
  const splitAddress = () =>
    setFields((f) => {
      const split = splitUserAtHost(f.address);
      return split && !f.user.trim() ? { ...f, address: split.address, user: split.user } : f;
    });
  const line = publicKey ? authorizedKeysLine(publicKey) : null;
  const machineList = useMemo(() => parseMachineList(machinesText), [machinesText]);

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

  const fail = (e: unknown, fallback: string) => {
    setSubmitError(e instanceof Error ? e.message : fallback);
    const p = e instanceof ApiError ? e.body?.problems : undefined;
    setProblems(Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : []);
  };

  const submitOne = async () => {
    const split = splitUserAtHost(fields.address);
    const ready = split && !fields.user.trim() ? { ...fields, address: split.address, user: split.user } : fields;
    const problem = fleetFormProblem(ready, fresh);
    if (problem) return setSubmitError(problem);
    setFields(ready);
    const { jobId } = await startFleetInstall(fleetInstallInput(ready, fresh));
    setFollowed([{ address: ready.address.trim(), jobId, job: null }]);
  };

  const submitMany = async () => {
    const { machines, problems: lineProblems } = machineList;
    if (machines.length === 0) return setSubmitError('Enter at least one machine, one per line.');
    if (lineProblems.length) {
      setSubmitError('The list of machines has problems:');
      return setProblems(lineProblems);
    }
    if (!fields.user.trim() && machines.some((m) => !m.user)) return setSubmitError('Enter the SSH user, or write user@address on every line.');
    if (fresh && !fields.password) return setSubmitError('Enter the password: NexusFleet logs in with it once on every machine.');
    const port = Number(fields.port.trim());
    let jobs: FleetBatchJob[];
    try {
      ({ jobs } = await startFleetInstallBatch({
        machines,
        user: fields.user.trim(),
        ...(fields.port.trim() && Number.isFinite(port) ? { port } : {}),
        ...(fields.location.trim() ? { location: fields.location.trim() } : {}),
        ...(fresh && fields.password ? { password: fields.password } : {}),
        ...(fresh && fields.password && fields.sudoPassword ? { sudoPassword: fields.sudoPassword } : {}),
      }));
    } catch (e) {
      // Nothing started: the runner could not be reached for the first machine.
      const body = e instanceof ApiError ? (e.body as { jobs?: FleetBatchJob[] } | undefined) : undefined;
      if (!body?.jobs?.length) throw e;
      jobs = body.jobs;
    }
    setFollowed(
      jobs.map((j) => ({
        address: j.address,
        jobId: j.jobId ?? null,
        job: null,
        ...(j.jobId ? {} : { problem: [j.error ?? 'The installer did not take this machine.', ...(j.problems ?? [])].join('\n') }),
      })),
    );
  };

  const submit = async () => {
    setBusy(true);
    setSubmitError(null);
    setProblems([]);
    try {
      await (many ? submitMany() : submitOne());
      // The passwords have done their job: nothing keeps them.
      setFields((f) => ({ ...f, password: '', sudoPassword: '' }));
    } catch (e) {
      fail(e, 'Could not start the install');
    } finally {
      setBusy(false);
    }
  };

  /** Back to the form; with `retry`, holding the machines that did not make it. */
  const startOver = (retry = false) => {
    if (retry) {
      const again = followed.filter((f) => stateOf(f) === 'failed' || stateOf(f) === 'refused').map((f) => f.address);
      if (again.length > 1 || many) {
        setMany(true);
        setMachinesText(again.join('\n'));
      } else if (again.length === 1) setFields((f) => ({ ...f, address: again[0] }));
    } else {
      setFields(EMPTY);
      setMachinesText('');
    }
    forgetJobs();
    announced.current.clear();
    setFollowed([]);
  };

  if (!open) return null;

  if (followed.length > 0) {
    const finished = counts.open === 0;
    const single = followed.length === 1 ? followed[0] : null;
    const close = finished ? () => { startOver(); onCancel(); } : onCancel;
    const what = single ? single.address : `${followed.length} machines`;
    const verb = !finished ? 'Installing' : counts.failed === 0 ? 'Installed' : counts.installed === 0 ? 'Could not install' : 'Installed some of';
    return (
      <Dialog titleId={titleId} onClose={close}>
        <DialogHead
          titleId={titleId}
          title={`${verb} ${what}`}
          sub={
            single
              ? 'NexusFleet sets the machine up over SSH and reports each step here.'
              : finished
                ? `${counts.installed} installed · ${counts.failed} failed`
                : `${counts.installed} installed · ${counts.failed} failed · ${counts.open} to go — one machine at a time.`
          }
          onClose={close}
          closeLabel={finished ? 'Close dialog' : 'Hide dialog'}
        />
        <div className="fleet-dialog__body" aria-live="polite">
          {single ? (
            <JobDetail entry={single} now={now} />
          ) : (
            <>
              <div className={`fleet-progress${finished && counts.failed === 0 ? ' fleet-progress--done' : ''}`} aria-hidden="true">
                <div className="fleet-progress__fill" style={{ width: `${Math.round(((counts.installed + counts.failed) / counts.total) * 100)}%` }} />
              </div>
              <div className="fleet-machines">
                {followed.map((f) => <MachineRow key={f.jobId ?? f.address} entry={f} now={now} />)}
              </div>
            </>
          )}
          {!finished && <p className="subtle fleet-hint">You can hide this: the install keeps going, and the New node tile shows how it goes.</p>}
        </div>
        <footer className="fleet-dialog__foot">
          {finished && counts.installed > 0 && (
            <button className="btn btn--ghost btn--sm" data-ripple onClick={() => startOver()}>Install another</button>
          )}
          <span style={{ flex: 1 }} />
          <button className="btn btn--secondary btn--sm" data-ripple onClick={close}>
            {finished ? 'Close' : 'Hide'}
          </button>
          {finished && counts.failed > 0 && (
            <button className="btn btn--primary btn--sm" data-ripple onClick={() => startOver(true)}>
              {counts.failed > 1 ? `Try ${counts.failed} again` : 'Try again'}
            </button>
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

  const count = machineList.machines.length;
  const userHint = many ? 'Unless a line says user@address.' : undefined;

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
              NexusFleet installs Docker and the agent over SSH.{' '}
              <Link to="/guide/nodes" target="_blank" rel="noopener">How it works</Link>
            </>
          }
          onClose={onCancel}
          closeLabel="Close dialog"
        />
        <div className="fleet-dialog__body">
          <fieldset className="fleet-ways">
            <legend className="fleet-section">How does NexusFleet log in?</legend>
            {way(false, 'SSH key', 'You run one command on the machine first.')}
            {way(true, 'Password', 'For a fresh install: used once, then forgotten.')}
          </fieldset>

          {!fresh && (
            <div className="fleet-block">
              <div className="fleet-section">Run this on {many ? 'each machine' : 'the machine'}, as the SSH user:</div>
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
            <div className="fleet-section fleet-section--split">
              <span>{many ? 'Machines' : 'Machine'}</span>
              <span className="fleet-seg" role="group" aria-label="How many machines">
                <button type="button" className={!many ? 'is-on' : ''} aria-pressed={!many} onClick={() => setMany(false)}>One</button>
                <button type="button" className={many ? 'is-on' : ''} aria-pressed={many} onClick={() => setMany(true)}>Several</button>
              </span>
            </div>
            <div className="fleet-grid">
              {many ? (
                <label className="fleet-field fleet-field--wide">
                  <span className="fleet-field__label">
                    One per line <span className="subtle" style={{ fontWeight: 400 }}>— address, optionally a name after it</span>
                  </span>
                  <textarea
                    className="input mono fleet-textarea"
                    rows={5}
                    placeholder={'192.168.1.21\n192.168.1.22 node-attic\nubuntu@192.168.1.23'}
                    value={machinesText}
                    onChange={(e) => setMachinesText(e.target.value)}
                    spellCheck={false}
                    data-autofocus
                  />
                  <span className="fleet-field__hint">
                    {count === 0 ? `Up to ${MAX_MACHINES}. Lines starting with # are skipped.` : `${count} machine${count === 1 ? '' : 's'}${count > MAX_MACHINES ? ` — at most ${MAX_MACHINES}` : ''}`}
                  </span>
                </label>
              ) : (
                field('address', 'Address', '192.168.1.20 or host.example.com', { onBlur: splitAddress, className: 'fleet-field--wide', autoFocus: true })
              )}
              {field('user', 'SSH user', 'ubuntu', { className: 'fleet-field--span2', hint: userHint })}
              {field('port', 'SSH port', '22', { inputMode: 'numeric' })}
              {fresh && field('password', 'Login password', '', { secret: true, className: 'fleet-field--span2 fleet-field--phone-full' })}
              {fresh && field('sudoPassword', 'Sudo password', 'if different', { secret: true, optional: true, className: 'fleet-field--phone-full' })}
              {!many && field('name', 'Node name', 'node-<address>', { optional: true, className: 'fleet-field--half' })}
              {field('location', 'Location', 'home-server, rack 1, …', { optional: true, className: many ? 'fleet-field--wide' : 'fleet-field--rest' })}
            </div>
          </div>

          {submitError && (
            <div role="alert" className="fleet-error">
              {submitError}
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
          <button type="submit" className="btn btn--primary btn--sm" data-ripple disabled={busy} style={{ minWidth: 110 }}>
            {busy ? 'Starting…' : many && count > 1 ? `Install ${count}` : 'Install'}
          </button>
        </footer>
      </form>
    </Dialog>
  );
}
