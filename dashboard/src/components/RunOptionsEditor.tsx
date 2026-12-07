import { useState } from 'react';
import { updateDeployment, type DeploymentDetail } from '../api';
import { runFormOf, runOptionsOf, type RunForm } from '../groupView';
import { InfoHint } from './InfoHint';
import { useToast } from './Toast';

// A server's run options on its Settings tab: command, entrypoint, user,
// working directory and healthcheck. Folded away — most servers run what their
// image says. Saved whole, and used from the next start.

const FIELDS: Array<{ key: keyof RunForm; label: string; placeholder: string; hint?: string }> = [
  { key: 'command', label: 'Command', placeholder: "the image's", hint: 'Arguments after the entrypoint, separated by spaces; quote one that has spaces.' },
  { key: 'entrypoint', label: 'Entrypoint', placeholder: "the image's" },
  { key: 'user', label: 'User', placeholder: "the image's", hint: 'A name or uid, optionally with a group: 1000 or 1000:1000.' },
  { key: 'workingDir', label: 'Working directory', placeholder: "the image's" },
  { key: 'health', label: 'Healthcheck', placeholder: 'none', hint: 'A command run in the container; it is healthy while the command succeeds. A group member can wait for another to be healthy.' },
];
const TIMINGS: Array<{ key: keyof RunForm; label: string }> = [
  { key: 'intervalSec', label: 'Every (s)' },
  { key: 'timeoutSec', label: 'Timeout (s)' },
  { key: 'retries', label: 'Retries' },
  { key: 'startPeriodSec', label: 'Grace (s)' },
];

export function RunOptionsEditor({ deployment, onSaved }: { deployment: DeploymentDetail; onSaved: () => Promise<void> | void }) {
  const { toast } = useToast();
  const [form, setForm] = useState<RunForm>(() => runFormOf(deployment.run));
  const [busy, setBusy] = useState(false);
  const result = runOptionsOf(form, deployment.run);
  const problem = 'error' in result ? result.error : null;
  const set = (key: keyof RunForm, value: string) => setForm((prev) => ({ ...prev, [key]: value }));

  const save = async () => {
    if ('error' in result) return;
    setBusy(true);
    try {
      await updateDeployment(deployment.id, { run: result });
      toast('Run options saved — they apply from the next start', 'success');
      await onSaved();
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Could not save the run options', 'error');
    } finally {
      setBusy(false);
    }
  };

  const customised = Object.values(runFormOf(deployment.run)).filter(Boolean).length;
  return (
    <details className="card" style={{ padding: '14px 22px', marginBottom: 18 }}>
      <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: '.92rem' }}>
        Run options and healthcheck
        <span className="subtle" style={{ fontWeight: 400, fontSize: '.82rem', marginLeft: 8 }}>
          {customised ? (deployment.run?.healthcheck ? 'healthcheck set' : 'set') : "the image's defaults"}
        </span>
      </summary>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(120px, max-content) 1fr', gap: '8px 12px', alignItems: 'center', marginTop: 14 }}>
        {FIELDS.map((f) => (
          <label key={f.key} style={{ display: 'contents' }}>
            <span style={{ fontSize: '.86rem' }}>
              {f.label}
              {f.hint && <InfoHint text={f.hint} />}
            </span>
            <input className="input mono" aria-label={f.label} value={form[f.key]} placeholder={f.placeholder} onChange={(e) => set(f.key, e.target.value)} />
          </label>
        ))}
      </div>
      {form.health.trim() && (
        <div className="inline-form" style={{ marginTop: 10 }}>
          {TIMINGS.map((t) => (
            <label key={t.key} style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: '.84rem' }}>
              {t.label}
              <input className="input mono" aria-label={`Healthcheck ${t.label}`} inputMode="numeric" style={{ width: '6ch', flex: 'none' }} value={form[t.key]} onChange={(e) => set(t.key, e.target.value)} />
            </label>
          ))}
        </div>
      )}
      {problem && (
        <p role="alert" className="alert alert--error" style={{ margin: '12px 0 0', fontSize: '.84rem' }}>
          {problem}
        </p>
      )}
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', marginTop: 14 }}>
        <button className="btn btn--primary btn--sm" data-ripple disabled={busy || Boolean(problem)} onClick={() => void save()}>
          Save
        </button>
        <span className="subtle" style={{ fontSize: '.82rem' }}>Used from the next start.</span>
      </div>
    </details>
  );
}
