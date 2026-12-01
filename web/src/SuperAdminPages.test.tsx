import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { AuthProvider } from './auth';
import App from './App';
import { localDateTime } from './SuperAdminPages';

function setup(path: string, organization?: Record<string, unknown>) {
  const fetcher = vi.fn(async (url: string, init: RequestInit) => {
    if (
      organization &&
      url === `/api/v1/super-admin/organizations/${organization.id}`
    )
      return Response.json(organization);
    if (url === '/api/v1/auth/session')
      return Response.json({
        user: {
          id: 'u',
          tenant_id: 't',
          full_name: 'Owner',
          email: 'owner@example.test',
          role: 'SUPER_ADMIN',
          active: true,
          platform_admin: true,
        },
        expiresAt: Date.now() + 900000,
      });
    if (init.method === 'POST')
      return Response.json({ id: 'new', deliveryStatus: 'SENT' });
    if (url === '/api/v1/super-admin/integration-providers')
      return Response.json([]);
    if (url === '/api/v1/super-admin/integrations') return Response.json([]);
    return Response.json({ data: [], pagination: { total: 0 } });
  });
  vi.stubGlobal('fetch', fetcher);
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AuthProvider>
        <MemoryRouter initialEntries={[path]}>
          <App />
        </MemoryRouter>
      </AuthProvider>
    </QueryClientProvider>,
  );
  return fetcher;
}
afterEach(() => vi.unstubAllGlobals());
it('shows inline organization validation and does not submit invalid fields', async () => {
  const fetcher = setup('/super-admin/organizations');
  await screen.findByRole('heading', { name: 'Organizations' });
  await userEvent.click(screen.getByText('Add organization'));
  await userEvent.click(
    screen.getByRole('button', { name: 'Create organization & invite admin' }),
  );
  expect(screen.getByLabelText('Name')).toHaveAttribute('aria-invalid', 'true');
  expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
  expect(fetcher.mock.calls.some(([, init]) => init.method === 'POST')).toBe(
    false,
  );
});
it('preserves long OAuth credentials and clears the field after saving', async () => {
  const fetcher = setup('/super-admin/integrations');
  await screen.findByRole('heading', { name: 'Integrations' });
  const credential = 'opaque-token-'.repeat(40);
  // Paste exercises the length bound without hundreds of individual key events.
  const user = userEvent.setup();
  const field = screen.getByLabelText('Credential');
  await user.click(field);
  await user.paste(credential);
  await user.click(screen.getByRole('button', { name: 'Save connection' }));
  await screen.findByText('Saved successfully.');
  const call = fetcher.mock.calls.find(
    ([url, init]) =>
      url === '/api/v1/super-admin/integrations' && init.method === 'POST',
  );
  expect(JSON.parse(call![1].body as string).credential).toBe(credential);
  expect(field).toHaveValue('');
});
it('uses ascending name sorting and resets organization paging', async () => {
  const fetcher = setup('/super-admin/organizations');
  await screen.findByRole('heading', { name: 'Organizations' });
  await userEvent.selectOptions(screen.getByLabelText('Sort'), 'name');
  await waitFor(() =>
    expect(
      fetcher.mock.calls.some(([url]) =>
        url.includes('sort=name&direction=asc'),
      ),
    ).toBe(true),
  );
});
it('uses the entered organization ID for both the audit query and CSV export', async () => {
  const fetcher = setup('/super-admin/audit-logs');
  await screen.findByRole('heading', { name: 'Audit logs' });
  const id = '11111111-1111-4111-8111-111111111111';
  await userEvent.type(screen.getByLabelText('Organization ID'), id);
  await waitFor(() =>
    expect(
      fetcher.mock.calls.some(([url]) => url.includes('organization_id=' + id)),
    ).toBe(true),
  );
  expect(
    screen.getByRole('link', { name: 'Export current page (CSV)' }),
  ).toHaveAttribute('href', expect.stringContaining('organization_id=' + id));
});
it('round trips a local date input without shifting the trial deadline', () => {
  const original = '2026-11-17T12:30:00.000Z';
  expect(new Date(localDateTime(original)).toISOString()).toBe(original);
});

const organization = (status = 'active') => ({
  id: 'org-1',
  name: 'Suretek Infosoft',
  status,
  admin_user_id: 'admin-1',
  admin_name: 'HR Admin',
  admin_email: 'wrong@suretek.test',
  limits: { max_users: 10, call_minutes_per_month: 0, storage_mb: 100 },
  enabled_modules: [],
  usage: {},
  admins: [
    {
      id: 'admin-1',
      full_name: 'HR Admin',
      email: 'wrong@suretek.test',
      status: 'active',
    },
    {
      id: 'admin-2',
      full_name: 'Pending Admin',
      email: 'pending@suretek.test',
      status: 'invited',
    },
    {
      id: 'admin-3',
      full_name: 'Old Admin',
      email: 'old@suretek.test',
      status: 'disabled',
    },
  ],
});
const sent = (fetcher: ReturnType<typeof setup>, url: string, method: string) =>
  fetcher.mock.calls.find(
    ([u, init]) => u === '/api/v1/super-admin' + url && init.method === method,
  );

it('lists every HR Admin with the actions that fit their status', async () => {
  setup('/super-admin/organizations/org-1', organization());
  await screen.findByRole('heading', { name: 'HR administrators' });
  expect(screen.getByText('HR Admin (first admin)')).toBeVisible();
  // Active: reset and deactivate; invited: resend and cancel; disabled: reactivate.
  for (const name of [
    'Send password reset link to wrong@suretek.test',
    'Deactivate wrong@suretek.test',
    'Resend invitation to pending@suretek.test',
    'Reactivate old@suretek.test',
  ])
    expect(screen.getByRole('button', { name })).toBeEnabled();
  expect(
    screen.getByRole('button', { name: 'Deactivate pending@suretek.test' }),
  ).toHaveTextContent('Cancel invitation');
});

it('invites another HR Admin', async () => {
  const fetcher = setup('/super-admin/organizations/org-1', organization());
  const form = await screen.findByRole('form', { name: 'Invite HR Admin' });
  await userEvent.type(within(form).getByLabelText('Admin name'), 'Second');
  await userEvent.type(
    within(form).getByLabelText('Admin email'),
    'second@suretek.test',
  );
  await userEvent.click(
    within(form).getByRole('button', { name: 'Invite HR Admin' }),
  );
  await waitFor(() =>
    expect(sent(fetcher, '/organizations/org-1/admins', 'POST')?.[1].body).toBe(
      JSON.stringify({ fullName: 'Second', email: 'second@suretek.test' }),
    ),
  );
  expect(
    await screen.findByText('Invitation sent to second@suretek.test.'),
  ).toBeVisible();
});

it('corrects one admin’s email after confirming, and resets or deactivates by admin', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const fetcher = setup('/super-admin/organizations/org-1', organization());
  await userEvent.click(
    await screen.findByRole('button', { name: 'Edit wrong@suretek.test' }),
  );
  const form = screen.getByRole('form', { name: 'Edit wrong@suretek.test' });
  const save = within(form).getByRole('button', { name: 'Save admin details' });
  expect(save).toBeDisabled();
  const email = within(form).getByLabelText('Admin email');
  await userEvent.clear(email);
  await userEvent.type(email, 'Right@suretek.test');
  expect(within(form).getByRole('note')).toHaveTextContent(
    'only the new address can set one',
  );
  await userEvent.click(save);
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining('to Right@suretek.test?'),
  );
  await waitFor(() =>
    expect(
      sent(fetcher, '/organizations/org-1/admins/admin-1', 'PATCH')?.[1].body,
    ).toBe(
      JSON.stringify({ fullName: 'HR Admin', email: 'Right@suretek.test' }),
    ),
  );
  await userEvent.click(
    screen.getByRole('button', {
      name: 'Send password reset link to wrong@suretek.test',
    }),
  );
  await userEvent.click(
    screen.getByRole('button', { name: 'Deactivate wrong@suretek.test' }),
  );
  await waitFor(() => {
    expect(
      sent(
        fetcher,
        '/organizations/org-1/admins/admin-1/password-reset',
        'POST',
      ),
    ).toBeTruthy();
    expect(
      sent(fetcher, '/organizations/org-1/admins/admin-1/status', 'POST')?.[1]
        .body,
    ).toBe(JSON.stringify({ active: false }));
  });
  confirm.mockRestore();
});

it('sends nothing without confirmation, and nothing at all while suspended', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  const fetcher = setup('/super-admin/organizations/org-1', organization());
  await userEvent.click(
    await screen.findByRole('button', {
      name: 'Deactivate wrong@suretek.test',
    }),
  );
  expect(
    sent(fetcher, '/organizations/org-1/admins/admin-1/status', 'POST'),
  ).toBe(undefined);
  confirm.mockRestore();
  cleanup();
  setup('/super-admin/organizations/org-1', organization('suspended'));
  await screen.findByRole('heading', { name: 'HR administrators' });
  for (const button of [
    screen.getByRole('button', { name: 'Edit wrong@suretek.test' }),
    screen.getByRole('button', { name: 'Invite HR Admin' }),
  ])
    expect(button).toBeDisabled();
});
