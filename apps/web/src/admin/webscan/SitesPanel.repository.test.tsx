import { afterEach, describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWithProviders } from '../admin-test-utils.js';
import { SitesPanel } from './SitesPanel.js';
import {
  installFetch,
  jsonResponse,
  settingsFixture,
  siteFixture,
  sitesPageFixture,
} from './webscan-test-utils.js';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
});

describe('site private alert repository bindings and unknown alert indicators', () => {
  it('binds a private repository on site creation and shows unknown alert badge when issueState is unknown', async () => {
    const unknownSite = {
      ...siteFixture,
      repository: {
        owner: 'acme',
        name: 'sec-alerts',
        repositoryId: 7,
        installationId: 101,
        githubAccountId: 55,
      },
      alertEpisodes: [
        {
          episodeKey: 'ep-1',
          issueKey: 'issue-1',
          state: 'open' as const,
          occurrenceKeys: ['occ-1'],
          lastChangedAt: '2026-12-08T00:00:00.000Z',
          issueState: 'unknown' as const,
          issueRequested: true,
        },
      ],
    };
    const calls = installFetch((call) => {
      if (call.url.startsWith('/api/admin/web-scan/settings')) return jsonResponse(settingsFixture);
      if (call.method === 'POST') return jsonResponse(unknownSite, 201);
      if (call.method === 'PATCH') return jsonResponse({ ...unknownSite, repository: null });
      return jsonResponse({ ...sitesPageFixture, sites: [unknownSite], total: 1 });
    });

    const user = userEvent.setup();
    renderWithProviders(<SitesPanel />);

    expect(await screen.findByText('acme/sec-alerts')).toBeTruthy();
    expect(screen.getByText('Alert status unknown')).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'Add site' }));
    const createForm = screen.getByRole('form', { name: 'Add a site' });
    await user.type(within(createForm).getByLabelText('Hostname'), 'new.example.com');
    await user.type(within(createForm).getByLabelText('Base URL'), 'https://new.example.com');
    await user.type(within(createForm).getByLabelText('Linked repository'), 'acme');
    await user.type(within(createForm).getByLabelText('Repository'), 'sec-alerts');
    await user.click(
      within(createForm).getByLabelText('I own this site or have explicit permission to test it'),
    );
    await user.click(within(createForm).getByRole('button', { name: 'Save the site' }));

    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
    const post = calls.find((call) => call.method === 'POST');
    expect(post?.body).toMatchObject({
      hostname: 'new.example.com',
      repository: { owner: 'acme', name: 'sec-alerts' },
    });

    // Clear repository binding on edit sends `repository: null` without requiring authorize: true.
    await user.click(await screen.findByRole('button', { name: 'Edit: example.com' }));
    const editForm = screen.getByRole('form', { name: 'Edit the site' });
    await user.clear(within(editForm).getByLabelText('Linked repository'));
    await user.clear(within(editForm).getByLabelText('Repository'));
    await user.click(within(editForm).getByRole('button', { name: 'Save the site' }));

    await waitFor(() => expect(calls.some((call) => call.method === 'PATCH')).toBe(true));
    const patch = calls.find((call) => call.method === 'PATCH');
    expect(patch?.body).toEqual({ repository: null });
  });

  it('rejects partial repository input without submitting', async () => {
    const calls = installFetch((call) => {
      if (call.url.startsWith('/api/admin/web-scan/settings')) return jsonResponse(settingsFixture);
      return jsonResponse(sitesPageFixture);
    });
    const user = userEvent.setup();
    renderWithProviders(<SitesPanel />);

    await user.click(await screen.findByRole('button', { name: 'Add site' }));
    await user.type(screen.getByLabelText('Hostname'), 'partial.example.com');
    await user.type(screen.getByLabelText('Base URL'), 'https://partial.example.com');
    await user.type(screen.getByLabelText('Linked repository'), 'acme');
    await user.click(screen.getByLabelText('I own this site or have explicit permission to test it'));
    await user.click(screen.getByRole('button', { name: 'Save the site' }));

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
  });
});
