import type {
  ApiError,
  CreateUserInput,
  LiveSourceInput,
  LogEntry,
  MeResponse,
  SettingsView,
  SourceView,
  UpdateSettingsInput,
  UpdateUserInput,
  UserView,
} from '@openplayer/shared';

export class ApiRequestError extends Error {
  readonly status: number;
  readonly issues: ApiError['issues'];

  constructor(status: number, body: ApiError | null) {
    super(body?.error ?? `request failed (${status})`);
    this.status = status;
    this.issues = body?.issues;
  }
}

let csrfToken = '';
let onUnauthorized: () => void = () => undefined;

export function setCsrfToken(token: string): void {
  csrfToken = token;
}

export function getCsrfToken(): string {
  return csrfToken;
}

export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorized = fn;
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET' && csrfToken) headers['x-csrf-token'] = csrfToken;
  const res = await fetch(url, {
    method,
    headers,
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  if (!res.ok) {
    if (res.status === 401 && url !== '/api/auth/login') onUnauthorized();
    throw new ApiRequestError(res.status, json);
  }
  return json as T;
}

/** Turns an API error into one line for the UI (field issues included). */
export function errorText(e: unknown): string {
  if (e instanceof ApiRequestError) {
    return e.issues?.length ? e.issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)).join('; ') : e.message;
  }
  return e instanceof Error ? e.message : 'request failed';
}

export const api = {
  me: () => request<MeResponse>('GET', '/api/auth/me'),
  login: (username: string, password: string) => request<MeResponse>('POST', '/api/auth/login', { username, password }),
  logout: () => request<{ ok: boolean }>('POST', '/api/auth/logout'),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<MeResponse>('POST', '/api/auth/password', { currentPassword, newPassword }),

  sources: () => request<SourceView[]>('GET', '/api/sources'),
  createSource: (input: LiveSourceInput) => request<SourceView>('POST', '/api/sources', input),
  updateSource: (id: string, input: LiveSourceInput) => request<SourceView>('PUT', `/api/sources/${id}`, input),
  deleteSource: (id: string) => request<void>('DELETE', `/api/sources/${id}`),
  play: (id: string) => request<SourceView>('POST', `/api/sources/${id}/play`),
  stop: (id: string) => request<SourceView>('POST', `/api/sources/${id}/stop`),
  sourceLogs: (id: string) => request<LogEntry[]>('GET', `/api/sources/${id}/logs`),

  settings: () => request<SettingsView>('GET', '/api/settings'),
  updateSettings: (input: UpdateSettingsInput) => request<SettingsView>('PUT', '/api/settings', input),
  uploadCertificate: (cert: string, key: string) => request<SettingsView>('POST', '/api/settings/certificate', { cert, key }),
  removeCertificate: () => request<SettingsView>('DELETE', '/api/settings/certificate'),
  regenerateCertificate: () => request<SettingsView>('POST', '/api/settings/certificate/regenerate'),
  restartService: () => request<{ restarting: boolean }>('POST', '/api/settings/restart'),

  users: () => request<UserView[]>('GET', '/api/admin/users'),
  createUser: (input: CreateUserInput) => request<UserView>('POST', '/api/admin/users', input),
  updateUser: (id: string, input: UpdateUserInput) => request<UserView>('PATCH', `/api/admin/users/${id}`, input),
  deleteUser: (id: string) => request<void>('DELETE', `/api/admin/users/${id}`),
};
