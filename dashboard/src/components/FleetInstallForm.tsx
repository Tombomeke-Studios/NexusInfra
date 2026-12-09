import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, getFleetInstallJob, getFleetSshKey, startFleetInstall, type FleetJob } from '../api';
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
  type FleetFormFields,
} from '../fleetInstall';

// The New node form when the control plane has NexusFleet's runner (#522,
// feature `fleet-install`): asks for the machine, shows the runner's key to
// trust, starts the install and follows it. NexusFleet does all the work; this
// only shows what it reports. Errors are shown as NexusFleet words them — they
// carry a `Fix:` sentence, which is set apart so it is the first thing read.
//
// The job being followed is kept in sessionStorage: hiding the form or reloading
// the page picks it up again instead of losing a install that is still running.
//
// Two ways in: trust the runner's key by pasting one line on the machine, or —
// for a freshly installed machine — give its user's password, which NexusFleet
// uses once to put its key on the machine and set up sudo (NexusFleet K24). The
// passwords live only in this form's state until they are sent, and are cleared then.

const EMPTY: FleetFormFields = { address: '', user: '', port: '22', name: '', location: '', password: '', sudoPassword: '' };

function ErrorText({ text }: { text: string }) {
  const { problem, fix } = splitFix(text);
  return (
    <div role="alert" style={{ margin: '0 0 10px', fontSize: '.84rem', color: 'var(--color-danger)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
      {problem}
      {fix && (
        <div style={{ marginTop: 4, color: 'var(--color-text)' }}>
          <strong>Fix:</strong> {fix}
        </div>
      )}
    </div>
  );
}

export function FleetInstallForm({ onCancel, onInstalled }: { onCancel: () => void; onInstalled: () => void }) {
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

  // A clock for "running for m:ss", only while a job runs.
  const running = Boolean(jobId) && !isFinishedState(job?.state);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running]);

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

  const shell = { border: '1px solid var(--color-primary)', borderRadius: 'var(--radius-lg)', background: 'var(--color-surface)', boxShadow: 'var(--shadow)', padding: 16, animation: 'pop 220ms var(--ease-out)', minWidth: 0 } as const;

  if (jobId) {
    const rows = hostRows(job?.results);
    const finished = isFinishedState(job?.state);
    const doing = progressText(job);
    const elapsed = formatElapsed(job?.startedAt, finished && job?.finishedAt ? Date.parse(job.finishedAt) : now);
    const healthyHost = job?.state === 'succeeded' ? rows.find((r) => r.success)?.host : undefined;
    return (
      <div style={shell} aria-live="polite">
        <div style={{ fontWeight: 600, marginBottom: 6 }}>Installing {fields.address.trim() || job?.address}</div>
        <p style={{ margin: '0 0 6px', fontSize: '.86rem' }}>
          <strong>{job ? STATE_LABEL[job.state] ?? job.state : 'Starting'}</strong>
          {elapsed && <span className="subtle"> · {finished ? 'took' : 'running for'} {elapsed}</span>}
          {!finished && !elapsed && <span className="subtle"> — this takes a few minutes</span>}
        </p>
        {!finished && (
          <p className="subtle" style={{ margin: '0 0 10px', fontSize: '.8rem', overflowWrap: 'anywhere' }}>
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
          <p style={{ margin: '0 0 10px', fontSize: '.84rem' }}>
            The node is healthy and takes servers now.{' '}
            {healthyHost && <Link to={`/nodes/${encodeURIComponent(healthyHost)}`}>Open {healthyHost}</Link>}
          </p>
        )}
        {job?.state === 'failed' && job.error && <ErrorText text={job.error} />}
        {pollError && <p role="alert" style={{ margin: '0 0 10px', fontSize: '.84rem', color: 'var(--color-danger)' }}>{pollError}</p>}
        {rows.map((r) => (
          <div key={r.host} style={{ marginBottom: 10, fontSize: '.82rem' }}>
            <div style={{ fontWeight: 600 }}>
              {r.host} — {r.success === true ? (r.changed === false ? 'already a node, nothing changed' : 'done') : r.success === false ? `failed${r.step ? ` at ${r.step}` : ''}` : 'in progress'}
            </div>
            {r.error && r.error !== job?.error && <ErrorText text={r.error} />}
            {r.steps.length > 0 && (
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {r.steps.map((s, i) => (
                  <li key={`${s.name}-${i}`}>
                    <span className="mono">{s.name}</span>
                    {s.outcome ? `: ${outcomeLabel(s.outcome)}` : ''}
                    {s.detail ? <span className="subtle"> — {s.detail}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
        {job?.log && job.log.length > 0 && (
          <details open={job.state === 'failed'}>
            <summary style={{ cursor: 'pointer', fontSize: '.8rem' }}>Log ({job.log.length} lines)</summary>
            <pre className="mono" style={{ maxHeight: 220, overflow: 'auto', fontSize: '.72rem', margin: '6px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{job.log.join('\n')}</pre>
          </details>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <button className="btn btn--secondary btn--sm" data-ripple onClick={finished ? () => { startOver(); onCancel(); } : onCancel}>
            {finished ? 'Close' : 'Hide'}
          </button>
          {job?.state === 'failed' && (
            <button className="btn btn--primary btn--sm" data-ripple onClick={startOver}>Try again</button>
          )}
          {job?.state === 'succeeded' && (
            <button className="btn btn--ghost btn--sm" data-ripple onClick={() => { startOver(); setFields(EMPTY); }}>Install another</button>
          )}
        </div>
        {!finished && <p className="subtle" style={{ fontSize: '.74rem', margin: '8px 0 0' }}>You can hide this: the install keeps going, and New node shows it again.</p>}
      </div>
    );
  }

  const field = (key: keyof FleetFormFields, label: string, placeholder: string, extra?: { optional?: boolean; inputMode?: 'numeric'; onBlur?: () => void; secret?: boolean }) => (
    <label style={{ display: 'block', marginBottom: 10 }}>
      <span className="field__label" style={{ fontSize: '.76rem', color: 'var(--color-text-muted)' }}>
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
      />
    </label>
  );

  const way = (value: boolean, label: string) => (
    <label style={{ display: 'flex', gap: 6, alignItems: 'baseline', fontSize: '.8rem', marginBottom: 4, cursor: 'pointer' }}>
      <input type="radio" name="fleet-way-in" checked={fresh === value} onChange={() => setFresh(value)} />
      {label}
    </label>
  );

  return (
    <form
      style={shell}
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div style={{ fontWeight: 600, marginBottom: 6 }}>
        Install node
        <InfoHint text="NexusFleet connects to the machine over SSH, installs Docker and the node agent with this panel's secrets, and waits until the node is healthy. The machine needs Ubuntu with SSH on and a user that may use sudo; a freshly installed one is prepared with that user's password." label="What does install do?" />
      </div>
      <fieldset style={{ border: 0, padding: 0, margin: '0 0 10px' }}>
        <legend className="subtle" style={{ fontSize: '.78rem', padding: 0, marginBottom: 4 }}>How does the installer get in?</legend>
        {way(false, 'I add its key on the machine (one line to paste)')}
        {way(true, 'It is a freshly installed machine: use its user’s password once')}
      </fieldset>
      {fresh ? (
        <p className="subtle" style={{ fontSize: '.78rem', margin: '0 0 10px' }}>
          NexusFleet logs in once with this password, adds its key and lets the user use sudo without a password. After that
          it only uses the key. The password is not stored or logged. The machine must allow password logins (Ubuntu Server
          does by default).
        </p>
      ) : (
        <>
          <p className="subtle" style={{ fontSize: '.78rem', margin: '0 0 10px' }}>
            <strong>1.</strong> On the new machine, as the SSH user below, run this once — it lets the installer log in:
          </p>
          {keyError ? (
            <p role="alert" style={{ fontSize: '.8rem', color: 'var(--color-danger)', margin: '0 0 12px' }}>{keyError}</p>
          ) : line ? (
            <div style={{ marginBottom: 12 }}>
              <pre className="mono" aria-label="Command to trust the installer's key" style={{ fontSize: '.7rem', margin: '0 0 6px', padding: 8, border: '1px solid var(--color-border)', borderRadius: 'var(--radius)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{line}</pre>
              <button type="button" className="btn btn--ghost btn--sm" onClick={copy}>{copied ? 'Copied' : 'Copy'}</button>
            </div>
          ) : (
            <p className="loading" style={{ fontSize: '.8rem', margin: '0 0 12px' }}>Loading the installer’s key…</p>
          )}
        </>
      )}
      <p className="subtle" style={{ fontSize: '.78rem', margin: '0 0 10px' }}>
        {!fresh && <strong>2. </strong>}Tell NexusFleet where the machine is:
      </p>
      {field('address', 'Address', '192.168.1.20 or host.example.com', { onBlur: splitAddress })}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px', gap: 8 }}>
        {field('user', 'SSH user', 'ubuntu')}
        {field('port', 'SSH port', '22', { inputMode: 'numeric' })}
      </div>
      {fresh && (
        <>
          {field('password', 'Password of the SSH user', '', { secret: true })}
          {field('sudoPassword', 'Sudo password', 'only if it differs', { secret: true, optional: true })}
        </>
      )}
      {field('name', 'Node name', 'node-<address>', { optional: true })}
      {field('location', 'Location', 'home-server, hetzner-fsn1, …', { optional: true })}
      {(submitError || (formProblem && fields.address.trim() && fields.user.trim())) && (
        <div role="alert" style={{ fontSize: '.8rem', color: 'var(--color-danger)', margin: '0 0 10px' }}>
          {submitError ?? formProblem}
          {problems.length > 0 && (
            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
              {problems.map((p) => <li key={p}>{p}</li>)}
            </ul>
          )}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="submit" className="btn btn--primary btn--sm" data-ripple style={{ flex: 1 }} disabled={busy}>{busy ? 'Starting…' : 'Install'}</button>
        <button type="button" className="btn btn--secondary btn--sm" data-ripple onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
