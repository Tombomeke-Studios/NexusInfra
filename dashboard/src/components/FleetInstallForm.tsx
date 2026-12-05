import { useEffect, useRef, useState } from 'react';
import { ApiError, getFleetInstallJob, getFleetSshKey, startFleetInstall, type FleetJob } from '../api';
import { InfoHint } from './InfoHint';
import { authorizedKeysLine, fleetFormProblem, fleetInstallInput, FLEET_POLL_MS, hostRows, isFinishedState, STATE_LABEL, type FleetFormFields } from '../fleetInstall';

// The New node form when the control plane has NexusFleet's runner (#522,
// feature `fleet-install`): asks for the machine, shows the runner's key to
// trust, starts the install and follows it. NexusFleet does all the work; this
// only shows what it reports. Errors are shown as NexusFleet words them — they
// carry a `Fix:` sentence.

const EMPTY: FleetFormFields = { address: '', user: '', port: '22', name: '', location: '' };

export function FleetInstallForm({ onCancel, onInstalled }: { onCancel: () => void; onInstalled: () => void }) {
  const [fields, setFields] = useState<FleetFormFields>(EMPTY);
  const [publicKey, setPublicKey] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [jobId, setJobId] = useState<string | null>(null);
  const [job, setJob] = useState<FleetJob | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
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
        if (e instanceof ApiError && e.status === 404) return;
      }
      timer = setTimeout(poll, FLEET_POLL_MS);
    };
    void poll();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [jobId, onInstalled]);

  const set = (key: keyof FleetFormFields) => (e: React.ChangeEvent<HTMLInputElement>) => setFields((f) => ({ ...f, [key]: e.target.value }));
  const formProblem = fleetFormProblem(fields);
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
    if (formProblem) {
      setSubmitError(formProblem);
      return;
    }
    setBusy(true);
    setSubmitError(null);
    setProblems([]);
    try {
      const { jobId: id } = await startFleetInstall(fleetInstallInput(fields));
      setJobId(id);
    } catch (e) {
      setSubmitError(e instanceof Error ? e.message : 'Could not start the install');
      const p = e instanceof ApiError ? e.body?.problems : undefined;
      setProblems(Array.isArray(p) ? p.filter((x): x is string => typeof x === 'string') : []);
    } finally {
      setBusy(false);
    }
  };

  const shell = { border: '1px solid var(--color-primary)', borderRadius: 'var(--radius-lg)', background: 'var(--color-surface)', boxShadow: 'var(--shadow)', padding: 16, animation: 'pop 220ms var(--ease-out)', minWidth: 0 } as const;

  if (jobId) {
    const rows = hostRows(job?.results);
    const finished = isFinishedState(job?.state);
    return (
      <div style={shell} aria-live="polite">
        <div style={{ fontWeight: 600, marginBottom: 6 }}>Installing {fields.address.trim()}</div>
        <p style={{ margin: '0 0 10px', fontSize: '.86rem' }}>
          <strong>{job ? STATE_LABEL[job.state] ?? job.state : 'Starting'}</strong>
          {!finished && <span className="subtle"> — this takes a few minutes</span>}
        </p>
        {job?.state === 'failed' && job.error && (
          <p role="alert" style={{ margin: '0 0 10px', fontSize: '.84rem', color: 'var(--color-danger)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{job.error}</p>
        )}
        {pollError && <p role="alert" style={{ margin: '0 0 10px', fontSize: '.84rem', color: 'var(--color-danger)' }}>{pollError}</p>}
        {rows.map((r) => (
          <div key={r.host} style={{ marginBottom: 10, fontSize: '.82rem' }}>
            <div style={{ fontWeight: 600 }}>
              {r.host} — {r.success === true ? (r.changed === false ? 'already a node, nothing changed' : 'done') : r.success === false ? `failed${r.step ? ` at ${r.step}` : ''}` : 'in progress'}
            </div>
            {r.error && <div style={{ color: 'var(--color-danger)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{r.error}</div>}
            {r.steps.length > 0 && (
              <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                {r.steps.map((s, i) => (
                  <li key={`${s.name}-${i}`}>
                    <span className="mono">{s.name}</span>{s.outcome ? `: ${s.outcome}` : ''}{s.detail ? <span className="subtle"> — {s.detail}</span> : null}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
        {job?.log && job.log.length > 0 && (
          <details open={!finished}>
            <summary style={{ cursor: 'pointer', fontSize: '.8rem' }}>Log ({job.log.length} lines)</summary>
            <pre className="mono" style={{ maxHeight: 220, overflow: 'auto', fontSize: '.72rem', margin: '6px 0 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{job.log.join('\n')}</pre>
          </details>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <button className="btn btn--secondary btn--sm" data-ripple onClick={onCancel}>{finished ? 'Close' : 'Hide'}</button>
          {job?.state === 'failed' && (
            <button className="btn btn--primary btn--sm" data-ripple onClick={() => { setJobId(null); setJob(null); setPollError(null); }}>Try again</button>
          )}
        </div>
      </div>
    );
  }

  const field = (key: keyof FleetFormFields, label: string, placeholder: string, extra?: { optional?: boolean; inputMode?: 'numeric' }) => (
    <label style={{ display: 'block', marginBottom: 10 }}>
      <span className="field__label" style={{ fontSize: '.76rem', color: 'var(--color-text-muted)' }}>
        {label} {extra?.optional && <span className="subtle" style={{ fontWeight: 400 }}>(optional)</span>}
      </span>
      <input className="input" placeholder={placeholder} value={fields[key]} onChange={set(key)} inputMode={extra?.inputMode} autoComplete="off" spellCheck={false} />
    </label>
  );

  return (
    <div style={shell}>
      <div style={{ fontWeight: 600, marginBottom: 6 }}>
        Install node
        <InfoHint text="NexusFleet connects to the machine over SSH, installs Docker and the node agent with this panel's secrets, and waits until the node is healthy. The machine needs a user that may use sudo." label="What does install do?" />
      </div>
      <p className="subtle" style={{ fontSize: '.78rem', margin: '0 0 10px' }}>First trust the installer’s key: run this on the new machine, as the SSH user below.</p>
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
      {field('address', 'Address', '192.168.1.20 or host.example.com')}
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 90px', gap: 8 }}>
        {field('user', 'SSH user', 'ubuntu')}
        {field('port', 'SSH port', '22', { inputMode: 'numeric' })}
      </div>
      {field('name', 'Node name', 'node-<address>', { optional: true })}
      {field('location', 'Location', 'home-server, hetzner-fsn1, …', { optional: true })}
      {submitError && (
        <div role="alert" style={{ fontSize: '.8rem', color: 'var(--color-danger)', margin: '0 0 10px' }}>
          {submitError}
          {problems.length > 0 && (
            <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
              {problems.map((p) => <li key={p}>{p}</li>)}
            </ul>
          )}
        </div>
      )}
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="btn btn--primary btn--sm" data-ripple style={{ flex: 1 }} disabled={busy} onClick={() => void submit()}>{busy ? 'Starting…' : 'Install'}</button>
        <button className="btn btn--secondary btn--sm" data-ripple onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
