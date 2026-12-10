import { useEffect, useState } from 'react';
import { canConfigure } from '@openplayer/shared';
import { useAuth, useUser } from './auth.tsx';
import { PasswordDialog } from './components/PasswordDialog.tsx';
import { useEventStream } from './events.ts';
import { LoginPage } from './pages/LoginPage.tsx';
import { PlaybackPage } from './pages/PlaybackPage.tsx';
import { SettingsPage } from './pages/SettingsPage.tsx';
import { SourcesPage } from './pages/SourcesPage.tsx';
import { ROLE_LABEL, UsersPage } from './pages/UsersPage.tsx';

type Page = 'playback' | 'sources' | 'settings' | 'users';
const PAGES: Page[] = ['playback', 'sources', 'settings', 'users'];

export function App() {
  const { user, loading } = useAuth();
  if (loading) return <div className="splash">Loading…</div>;
  if (!user) return <LoginPage />;
  return <Shell key={user.id} />;
}

function pageFromHash(): Page {
  const p = location.hash.replace('#/', '') as Page;
  return PAGES.includes(p) ? p : 'playback';
}

function Shell() {
  const user = useUser();
  const { logout } = useAuth();
  const connection = useEventStream();
  const [page, setPageState] = useState<Page>(pageFromHash);
  const [adding, setAdding] = useState(false);
  const [changingPassword, setChangingPassword] = useState(false);
  const admin = canConfigure(user.role);

  // The page lives in the URL hash so that reload and back/forward keep it.
  useEffect(() => {
    const onHash = () => setPageState(pageFromHash());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  const setPage = (p: Page) => {
    location.hash = `#/${p}`;
    setPageState(p);
  };

  const tabs: [Page, string][] = [
    ['playback', 'Playback'],
    ['sources', 'Live sources'],
    ['settings', 'Settings'],
  ];
  if (admin) tabs.push(['users', 'Users']);
  const current = page === 'users' && !admin ? 'playback' : page;

  return (
    <div className={current === 'playback' ? 'shell full' : 'shell'}>
      <header className="topbar">
        <div className="brand">
          <img src="/favicon.svg" alt="" width={22} height={22} />
          OpenPlayer
        </div>
        <nav>
          {tabs.map(([p, label]) => (
            <button key={p} className={current === p ? 'tab active' : 'tab'} onClick={() => setPage(p)}>
              {label}
            </button>
          ))}
        </nav>
        <div className="topbar-right">
          <span className={`conn conn-${connection}`} title="Live updates">
            {connection === 'live' ? 'Live' : connection === 'connecting' ? 'Connecting…' : 'Reconnecting…'}
          </span>
          <button className="whoami" onClick={() => setChangingPassword(true)} title="Change password">
            {user.username}
            <span className="pill">{ROLE_LABEL[user.role]}</span>
          </button>
          <button className="btn ghost" onClick={() => void logout()}>
            Sign out
          </button>
        </div>
      </header>
      <main className={current === 'playback' ? 'content wide' : 'content'}>
        {current === 'playback' && (
          <PlaybackPage
            onAddSource={() => {
              setAdding(true);
              setPage('sources');
            }}
          />
        )}
        {current === 'sources' && <SourcesPage adding={adding} onAddingChange={setAdding} />}
        {current === 'settings' && <SettingsPage />}
        {current === 'users' && <UsersPage />}
      </main>
      {changingPassword && <PasswordDialog onClose={() => setChangingPassword(false)} />}
    </div>
  );
}
