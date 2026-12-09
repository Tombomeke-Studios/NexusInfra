import { useEffect, useState } from 'react';
import { getDeploymentDefaults, setDeploymentDefaults, resetDeploymentDefaults, DEFAULT_DEPLOYMENT, type DeploymentDefaults } from '../prefs';
import { InfoHint } from '../components/InfoHint';
import { useToast } from '../components/Toast';
import { SIZE_IDS, SIZE_LABELS, type SizeId } from '../wizard';

// Preferences — customise the panel (#124). Currently the New Deployment defaults,
// persisted client-side so the form starts pre-filled the way you usually deploy.
export function Preferences() {
  const { toast } = useToast();
  const [d, setD] = useState<DeploymentDefaults>(() => getDeploymentDefaults());
  const set = <K extends keyof DeploymentDefaults>(k: K, v: DeploymentDefaults[K]) => setD((p) => ({ ...p, [k]: v }));

  const save = () => {
    setDeploymentDefaults(d);
    toast('Preferences saved', 'success', 'Preferences');
  };
  const reset = () => {
    resetDeploymentDefaults();
    setD({ ...DEFAULT_DEPLOYMENT, sizes: { ...DEFAULT_DEPLOYMENT.sizes } });
    toast('Reverted to built-in defaults', 'info', 'Preferences');
  };

  return (
    <div className="page page--narrow">
      <h1 style={{ fontSize: '1.4rem', marginBottom: 6 }}>Preferences</h1>
      <p className="subtle" style={{ marginBottom: 24, fontSize: '.88rem' }}>
        Tailor the panel to how you work. These defaults pre-fill the New Deployment form.
      </p>

      <div className="card" style={{ padding: 24 }}>
        <strong style={{ display: 'block', fontSize: '.95rem', marginBottom: 16 }}>
          New Deployment defaults
          <InfoHint text="Every new deployment form starts with these values; you can still change them per deployment." label="Defaults help" />
        </strong>

        <Field label="Default type">
          <Seg options={[{ value: 'app', label: 'Application' }, { value: 'website', label: 'Website' }, { value: 'game', label: 'Game server' }]} value={d.type} onChange={(v) => set('type', v as DeploymentDefaults['type'])} />
        </Field>

        <Field label="Default size">
          <Seg options={[...SIZE_IDS.map((id) => ({ value: id, label: SIZE_LABELS[id] })), { value: 'custom', label: 'Custom' }]} value={d.size} onChange={(v) => set('size', v as DeploymentDefaults['size'])} />
        </Field>

        {/* What each size means here: a panel for small websites and one for
            game servers want different numbers behind the same three buttons. */}
        <div style={{ marginBottom: 18 }}>
          <span className="field__label" style={{ fontSize: '.86rem' }}>
            Sizes
            <InfoHint text="The cores and memory behind Small, Medium and Large in the New Deployment wizard." label="Sizes help" />
          </span>
          <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr 1fr', gap: '8px 12px', alignItems: 'center', maxWidth: 420 }}>
            {SIZE_IDS.map((id) => (
              <SizeRow key={id} id={id} cores={d.sizes[id].cores} ramMb={d.sizes[id].ramMb} onChange={(cores, ramMb) => set('sizes', { ...d.sizes, [id]: { cores, ramMb } })} />
            ))}
          </div>
        </div>

        <span className="field__label" style={{ fontSize: '.86rem' }}>Custom size</span>
        <PrefSlider label="CPU limit" value={d.cpu} onChange={(v) => set('cpu', v)} min={5} max={100} step={5} />
        <PrefSlider label="RAM limit" value={d.ram} onChange={(v) => set('ram', v)} min={5} max={100} step={5} />
        {/* No Disk limit here: it was never enforced, so a saved default for it
            would only pre-fill a control that does nothing (#276). */}
        <PrefSlider label="Swap (of RAM limit)" value={d.swap} onChange={(v) => set('swap', v)} min={0} max={100} step={25} />

        <Field label="Block I/O priority">
          <Seg options={['low', 'normal', 'high'].map((v) => ({ value: v, label: v }))} value={d.io} onChange={(v) => set('io', v as DeploymentDefaults['io'])} />
        </Field>
        <Field label="Restart policy">
          <Seg options={[{ value: 'no', label: 'Never' }, { value: 'on-failure', label: 'On failure' }, { value: 'always', label: 'Always' }]} value={d.restart} onChange={(v) => set('restart', v as DeploymentDefaults['restart'])} />
        </Field>

        <label style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '12px 14px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius)', cursor: 'pointer', marginTop: 4 }}>
          <span style={{ fontSize: '.86rem', fontWeight: 550 }}>OOM killer by default</span>
          <button type="button" role="switch" aria-checked={d.oom} aria-label="OOM killer by default" onClick={() => set('oom', !d.oom)} style={{ flex: 'none', width: 44, height: 26, borderRadius: 'var(--radius-full)', border: 'none', cursor: 'pointer', padding: 3, transition: 'background 200ms', background: d.oom ? 'var(--color-primary)' : 'var(--color-border-strong)' }}>
            <span style={{ display: 'block', width: 20, height: 20, borderRadius: '50%', background: '#fff', transition: 'transform 200ms var(--ease-out)', transform: d.oom ? 'translateX(18px)' : 'translateX(0)' }} />
          </button>
        </label>

        <div style={{ display: 'flex', gap: 8, marginTop: 24 }}>
          <button className="btn btn--primary" data-ripple data-burst="success" onClick={save} style={{ minHeight: 42, padding: '0 20px' }}>Save preferences</button>
          <button className="btn btn--secondary" data-ripple onClick={reset} style={{ minHeight: 42 }}>Reset to defaults</button>
        </div>
      </div>
    </div>
  );
}

function SizeRow({ id, cores, ramMb, onChange }: { id: SizeId; cores: number; ramMb: number; onChange: (cores: number, ramMb: number) => void }) {
  const label = SIZE_LABELS[id];
  return (
    <>
      <span style={{ fontSize: '.86rem', fontWeight: 550 }}>{label}</span>
      <label className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
        <NumberField value={cores} min={0.25} label={`${label} cores`} onChange={(v) => onChange(v, ramMb)} />
        <span className="subtle" style={{ fontSize: '.8rem' }}>cores</span>
      </label>
      <label className="row" style={{ gap: 6, flexWrap: 'nowrap' }}>
        <NumberField value={ramMb / 1024} min={0.25} label={`${label} memory in GB`} onChange={(v) => onChange(cores, Math.round(v * 1024))} />
        <span className="subtle" style={{ fontSize: '.8rem' }}>GB</span>
      </label>
    </>
  );
}

/**
 * A number field that keeps what is typed. Clearing it to type a new value
 * used to snap it to the minimum at once, so the new digits landed after it
 * ("0.25" then "4" read "0.254"). The value is passed on only once it is a
 * number at or above the minimum, and a field left blank or too small goes
 * back to the last good value when it loses focus.
 */
function NumberField({ value, min, label, onChange }: { value: number; min: number; label: string; onChange: (v: number) => void }) {
  const [text, setText] = useState(String(value));
  // Follow the value when it changes from outside (Reset to defaults).
  useEffect(() => {
    setText((t) => (Number(t) === value ? t : String(value)));
  }, [value]);
  return (
    <input
      className="input mono"
      type="number"
      inputMode="decimal"
      min={min}
      step={0.25}
      value={text}
      aria-label={label}
      onChange={(e) => {
        setText(e.target.value);
        const n = Number(e.target.value);
        if (e.target.value.trim() !== '' && Number.isFinite(n) && n >= min) onChange(n);
      }}
      onBlur={() => {
        const n = Number(text);
        if (text.trim() === '' || !Number.isFinite(n) || n < min) setText(String(value));
      }}
    />
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div style={{ marginBottom: 18 }}>
      <span className="field__label" style={{ fontSize: '.86rem' }}>{label}</span>
      {children}
    </div>
  );
}

function Seg({ options, value, onChange }: { options: { value: string; label: string }[]; value: string; onChange: (v: string) => void }) {
  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {options.map((o) => (
        <button key={o.value} type="button" data-ripple onClick={() => onChange(o.value)} className={`opt${o.value === value ? ' is-active' : ''}`} style={{ textTransform: 'capitalize' }}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

function PrefSlider({ label, value, onChange, min, max, step }: { label: string; value: number; onChange: (v: number) => void; min: number; max: number; step: number }) {
  return (
    <div style={{ marginBottom: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 9 }}>
        <span style={{ fontSize: '.86rem', fontWeight: 550 }}>{label}</span>
        <span className="mono" style={{ fontSize: '.9rem', fontWeight: 600, color: 'var(--color-primary)' }}>{value}%</span>
      </div>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label={label} />
    </div>
  );
}
