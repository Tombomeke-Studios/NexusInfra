import { useRef, useState, type ClipboardEvent } from 'react';
import { IconEye, IconEyeOff, IconLock, IconPlus } from './Icons';
import { envRowProblems, looksSecret, mergeEntries, parseDotEnv, toDotEnv, type EnvRow } from '../envFile';

/**
 * A server's environment variables: one row per variable, or the whole set as
 * `.env` text. Paste a `.env` (into a name field or the text view) or import a
 * file, and the variables land in the rows. Values marked secret are masked
 * until revealed. `locked` names variables a catalogue app keeps for itself:
 * shown, never editable or removable.
 *
 * Controlled: `rows` in, `onChange` out. Saving is the caller's — the wizard
 * sends the rows with the new server, the Startup tab with its Save buttons.
 */
export function EnvEditor({
  rows,
  onChange,
  locked = [],
  idPrefix = 'env',
}: {
  rows: EnvRow[];
  onChange: (rows: EnvRow[]) => void;
  locked?: string[];
  idPrefix?: string;
}) {
  const [mode, setMode] = useState<'rows' | 'text'>('rows');
  const [text, setText] = useState('');
  const [notes, setNotes] = useState<string[]>([]);
  const [revealed, setRevealed] = useState<Set<string>>(new Set());
  const file = useRef<HTMLInputElement>(null);
  const problems = envRowProblems(rows);
  const isLocked = (r: EnvRow) => locked.includes(r.key);

  const update = (i: number, patch: Partial<EnvRow>) => onChange(rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  const remove = (i: number) => onChange(rows.filter((_, idx) => idx !== i));
  const add = (text: string, how: 'add' | 'replace') => {
    const parsed = parseDotEnv(text);
    const merged = mergeEntries(rows, parsed.entries, locked, how);
    onChange(merged.rows);
    setNotes([...parsed.notes, ...merged.notes]);
  };

  // A whole .env pasted into a name field becomes rows instead of one long name.
  const pasteIntoName = (e: ClipboardEvent<HTMLInputElement>) => {
    const pasted = e.clipboardData.getData('text');
    if (!pasted.includes('=')) return;
    e.preventDefault();
    add(pasted, 'add');
  };

  const toggleReveal = (key: string) =>
    setRevealed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const showText = () => {
    setText(toDotEnv(rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value])));
    setNotes([]);
    setMode('text');
  };

  return (
    <div className="env-editor" role="group" aria-label="Environment variables">
      {mode === 'rows' ? (
        <>
          {rows.length === 0 && <p className="subtle env-editor__empty">No environment variables yet.</p>}
          <div className="env-editor__rows">
            {rows.map((r, i) => {
              const lockedRow = isLocked(r);
              const masked = r.secret && !revealed.has(r.key);
              const n = i + 1;
              return (
                <div key={i} className="env-editor__row">
                  <div className="env-editor__line">
                    <input
                      className="input mono"
                      aria-label={`Name ${n}`}
                      aria-invalid={problems[i] ? true : undefined}
                      aria-describedby={problems[i] ? `${idPrefix}-problem-${i}` : undefined}
                      value={r.key}
                      readOnly={lockedRow}
                      placeholder="NAME"
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(e) => update(i, { key: e.target.value })}
                      onPaste={pasteIntoName}
                      // A first guess for a new variable; the lock button undoes it.
                      onBlur={() => {
                        if (!r.secret && r.value === '' && looksSecret(r.key)) update(i, { secret: true });
                      }}
                    />
                    <input
                      className="input mono"
                      aria-label={`Value of ${r.key || `variable ${n}`}`}
                      type={masked ? 'password' : 'text'}
                      value={r.value}
                      readOnly={lockedRow}
                      placeholder="value"
                      autoComplete={masked ? 'new-password' : 'off'}
                      spellCheck={false}
                      onChange={(e) => update(i, { value: e.target.value })}
                    />
                    {/* The slot stays when there is no eye, so every row lines up. */}
                    {!r.secret && <span aria-hidden="true" />}
                    {r.secret && (
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={masked ? `Show ${r.key}` : `Hide ${r.key}`}
                        title={masked ? 'Show the value' : 'Hide the value'}
                        onClick={() => toggleReveal(r.key)}
                      >
                        {masked ? <IconEye size={16} /> : <IconEyeOff size={16} />}
                      </button>
                    )}
                    {lockedRow ? (
                      <span className="badge badge--neutral env-editor__managed" title="NexusInfra made this for the app; changing it would break the connection">
                        Managed
                      </span>
                    ) : (
                      <>
                        <button
                          type="button"
                          className={`icon-btn${r.secret ? ' is-active' : ''}`}
                          aria-pressed={r.secret}
                          aria-label={`${r.key || `Variable ${n}`} is secret`}
                          title={r.secret ? 'Secret: masked in the panel' : 'Mark as secret'}
                          onClick={() => update(i, { secret: !r.secret })}
                        >
                          <IconLock size={16} />
                        </button>
                        <button type="button" className="icon-btn" aria-label={`Remove ${r.key || `variable ${n}`}`} onClick={() => remove(i)}>
                          −
                        </button>
                      </>
                    )}
                  </div>
                  {problems[i] && (
                    <span id={`${idPrefix}-problem-${i}`} className="env-editor__problem">
                      {problems[i]}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <>
          <textarea
            className="input mono env-editor__text"
            aria-label="Environment as .env text"
            rows={Math.min(16, Math.max(6, text.split('\n').length + 1))}
            value={text}
            spellCheck={false}
            onChange={(e) => {
              setText(e.target.value);
              add(e.target.value, 'replace');
            }}
          />
          <p className="field__hint">Every value is shown in full here. One <span className="mono">NAME=value</span> per line; lines starting with # are skipped.</p>
        </>
      )}

      {notes.length > 0 && (
        <ul className="env-editor__notes" aria-live="polite">
          {notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}

      <div className="env-editor__actions">
        {mode === 'rows' && (
          <button type="button" className="btn btn--secondary btn--sm" onClick={() => onChange([...rows, { key: '', value: '', secret: false }])}>
            <IconPlus size={15} />
            Add variable
          </button>
        )}
        <button type="button" className="btn btn--secondary btn--sm" onClick={() => (mode === 'rows' ? showText() : setMode('rows'))}>
          {mode === 'rows' ? 'Edit as .env' : 'Edit as rows'}
        </button>
        <button type="button" className="btn btn--ghost btn--sm" onClick={() => file.current?.click()}>
          Import .env file
        </button>
        <input
          ref={file}
          type="file"
          accept=".env,text/plain"
          hidden
          aria-label="Import .env file"
          onChange={async (e) => {
            const chosen = e.target.files?.[0];
            e.target.value = '';
            if (!chosen) return;
            const content = await chosen.text();
            add(content, 'add');
            if (mode === 'text') setMode('rows');
          }}
        />
      </div>
    </div>
  );
}
