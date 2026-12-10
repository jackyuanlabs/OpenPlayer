import { useState, type FormEvent } from 'react';
import { api, errorText } from '../api.ts';
import { useAuth } from '../auth.tsx';

/** Change your own password. The server signs out every other session of this user. */
export function PasswordDialog({ onClose }: { onClose(): void }) {
  const { applySession } = useAuth();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (next !== repeat) {
      setError('The new passwords do not match.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      applySession(await api.changePassword(current, next));
      onClose();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form className="dialog card narrow" onSubmit={submit} role="dialog" aria-label="Change password">
        <header className="dialog-head">
          <h2>Change password</h2>
          <button type="button" className="btn ghost icon" onClick={onClose} aria-label="Close">
            ×
          </button>
        </header>
        <label className="field">
          <span>Current password</span>
          <input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} autoFocus />
        </label>
        <label className="field">
          <span>New password</span>
          <input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} placeholder="at least 10 characters" />
        </label>
        <label className="field">
          <span>Repeat new password</span>
          <input type="password" autoComplete="new-password" value={repeat} onChange={(e) => setRepeat(e.target.value)} />
        </label>
        <p className="muted small">You stay signed in here; other browsers signed in as you are signed out.</p>
        {error && <div className="alert error">{error}</div>}
        <footer className="dialog-foot">
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !current || !next || !repeat}>
            {busy ? 'Saving…' : 'Change password'}
          </button>
        </footer>
      </form>
    </div>
  );
}
