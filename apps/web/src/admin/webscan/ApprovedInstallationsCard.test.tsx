import { afterEach, describe, expect, it } from 'vitest';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../admin-test-utils.js';
import { ApprovedInstallationsCard } from './ApprovedInstallationsCard.js';
import { installFetch, jsonResponse, settingsFixture } from './webscan-test-utils.js';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
});

describe('the approved installations card', () => {
  it('approves a valid installation ID and revokes an existing approval', async () => {
    const calls = installFetch((call) => {
      if (call.method === 'POST') {
        return jsonResponse({
          approvedInstallation: { adminUserId: 'u-admin', installationId: 202, githubAccountId: 88 },
        });
      }
      if (call.method === 'DELETE') {
        return { ok: true, status: 204, json: async () => undefined } as unknown as Response;
      }
      return jsonResponse(settingsFixture);
    });
    const user = userEvent.setup();
    renderWithProviders(
      <ApprovedInstallationsCard
        currentUserId="u-admin"
        installations={[
          ...settingsFixture.approvedInstallations,
          { adminUserId: 'u-other', installationId: 101, githubAccountId: 55 },
          { adminUserId: 'u-other', installationId: 404, githubAccountId: 99 },
        ]}
      />,
    );

    expect(screen.getAllByRole('button', { name: 'Revoke: #101' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Revoke: #404' })).toBeNull();

    await user.type(screen.getByLabelText('Installation ID'), '202');
    await user.click(screen.getByRole('button', { name: 'Approve installation' }));

    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
    const post = calls.find((call) => call.method === 'POST');
    expect(post?.body).toEqual({ installationId: 202 });

    await user.click(screen.getByRole('button', { name: 'Revoke: #101' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'DELETE')).toBe(true));
    const del = calls.find((call) => call.method === 'DELETE');
    expect(del?.url).toBe('/api/admin/web-scan/settings/approved-installations/101');
  });

  it('refuses invalid installation IDs client-side and surfaces server errors', async () => {
    const calls = installFetch(() =>
      jsonResponse({ error: { code: 'target_refused', message: 'Installation lacks issues permission' } }, 422),
    );
    const user = userEvent.setup();
    renderWithProviders(<ApprovedInstallationsCard installations={[]} />);

    await user.type(screen.getByLabelText('Installation ID'), 'abc');
    await user.click(screen.getByRole('button', { name: 'Approve installation' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(calls).toHaveLength(0);

    await user.clear(screen.getByLabelText('Installation ID'));
    await user.type(screen.getByLabelText('Installation ID'), '303');
    await user.click(screen.getByRole('button', { name: 'Approve installation' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Installation lacks issues permission');
  });
});
