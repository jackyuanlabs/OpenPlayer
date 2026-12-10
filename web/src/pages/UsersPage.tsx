import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { ROLES, type Role, type UserView } from '@openplayer/shared';
import { api, errorText } from '../api.ts';
import { useUser } from '../auth.tsx';

export const ROLE_LABEL: Record<Role, string> = {
  admin: 'Administrator',
  operator: 'Operator',
  viewer: 'Viewer',
};

const ROLE_HELP = 'Viewers watch. Operators also play and stop sources. Administrators also configure sources, settings and users.';

export function UsersPage() {
  const me = useUser();
  const qc = useQueryClient();
  const users = useQuery({ queryKey: ['users'], queryFn: api.users });
  const [error, setError] = useState<string | null>(null);

  const update = useMutation({
    mutationFn: ({ id, change }: { id: string; change: Parameters<typeof api.updateUser>[1] }) => api.updateUser(id, change),
    onMutate: () => setError(null),
    onSuccess: (u) => qc.setQueryData<UserView[]>(['users'], (list) => list?.map((x) => (x.id === u.id ? u : x))),
    onError: (e) => setError(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.deleteUser(id),
    onMutate: () => setError(null),
    onSuccess: (_r, id) => qc.setQueryData<UserView[]>(['users'], (list) => list?.filter((x) => x.id !== id)),
    onError: (e) => setError(errorText(e)),
  });

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Users</h1>
          <p className="muted">Everyone signed in sees the same playback windows. {ROLE_HELP}</p>
        </div>
      </div>
      <NewUserForm />
      {error && <div className="alert error page-alert">{error}</div>}
      <div className="card table-card">
        <table className="table">
          <thead>
            <tr>
              <th>Username</th>
              <th>Role</th>
              <th>Status</th>
              <th>Created</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {users.data?.map((u) => (
              <tr key={u.id} className={u.disabled ? 'disabled' : ''}>
                <td>
                  {u.username}
                  {u.id === me.id && <span className="muted"> (you)</span>}
                </td>
                <td>
                  {u.id === me.id ? (
                    ROLE_LABEL[u.role]
                  ) : (
                    <select
                      className="compact"
                      value={u.role}
                      onChange={(e) => update.mutate({ id: u.id, change: { role: e.target.value as Role } })}
                      aria-label={`Role of ${u.username}`}
                    >
                      {ROLES.map((r) => (
                        <option key={r} value={r}>
                          {ROLE_LABEL[r]}
                        </option>
                      ))}
                    </select>
                  )}
                </td>
                <td>{u.disabled ? 'Disabled' : 'Active'}</td>
                <td>{new Date(u.createdAt).toLocaleDateString()}</td>
                <td className="row-actions">
                  <button
                    className="btn small"
                    onClick={() => {
                      const pw = prompt(`New password for ${u.username} (at least 10 characters):`);
                      if (pw) update.mutate({ id: u.id, change: { password: pw } });
                    }}
                  >
                    Reset password
                  </button>
                  {u.id !== me.id && (
                    <>
                      <button className="btn small" onClick={() => update.mutate({ id: u.id, change: { disabled: !u.disabled } })}>
                        {u.disabled ? 'Enable' : 'Disable'}
                      </button>
                      <button
                        className="btn small"
                        onClick={() => confirm(`Delete user "${u.username}"?`) && remove.mutate(u.id)}
                      >
                        Delete
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}

function NewUserForm() {
  const qc = useQueryClient();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [error, setError] = useState<string | null>(null);

  const create = useMutation({
    mutationFn: () => api.createUser({ username, password, role }),
    onSuccess: (u) => {
      qc.setQueryData<UserView[]>(['users'], (list) => [...(list ?? []), u]);
      setUsername('');
      setPassword('');
      setError(null);
    },
    onError: (e) => setError(errorText(e)),
  });

  function submit(e: FormEvent) {
    e.preventDefault();
    create.mutate();
  }

  return (
    <form className="card inline-form" onSubmit={submit}>
      <label className="field">
        <span>Username</span>
        <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
      </label>
      <label className="field">
        <span>Password</span>
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" placeholder="at least 10 characters" />
      </label>
      <label className="field">
        <span>Role</span>
        <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABEL[r]}
            </option>
          ))}
        </select>
      </label>
      <button className="btn primary" disabled={create.isPending || !username || !password}>
        Create user
      </button>
      {error && <div className="alert error full">{error}</div>}
    </form>
  );
}
