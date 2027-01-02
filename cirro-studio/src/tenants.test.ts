import { beforeEach, describe, expect, it, vi } from 'vitest';
import published from '../deploy/tenants.json';
import type { Tenant } from './tenants';

// Just enough of a browser for startOf: an address and the two storages.
function storage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() { return items.size; },
    clear: () => items.clear(),
    getItem: (k) => items.get(k) ?? null,
    key: (i) => [...items.keys()][i] ?? null,
    removeItem: (k) => void items.delete(k),
    setItem: (k, v) => void items.set(k, String(v)),
  };
}

const location = new URL('http://localhost:5171/');
const localStorage = storage();
const sessionStorage = storage();
vi.stubGlobal('localStorage', localStorage);
vi.stubGlobal('window', { location, localStorage, sessionStorage });

const { chooseTenant, lastTenant, loadTenants, startOf, suggestTenants, tenantNamed } = await import('./tenants');
const { askedToOpen, forgetStoredUsers, hasSignedInUser, signInError } = await import('./signInState');

const tenant = (id: string): Tenant => ({ id, name: id, url: `https://${id}.cirro.bio` });
const tenants = [tenant('a'), tenant('b')];
const ACME: Tenant = { id: 'acme', name: 'acme.cirro.bio', url: 'https://acme.cirro.bio' };
// Where oidc-client-ts keeps a signed-in user: sessionStorage, under the tenant and the
// client ID the tenant gave.
const signedIn = (t: Tenant) => sessionStorage.setItem(`oidc.user:${t.url}:client-${t.id}`, '{}');

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('spatial-data-studio.tenant', 'b');
  sessionStorage.setItem('spatial-data-studio.sign-in-tenant', 'a');
  location.search = '';
});

describe('startOf', () => {
  it('returns from sign-in to the tenant this tab signed in to, not the one saved since', () => {
    location.search = '?code=x&state=y';
    expect(startOf(tenants)).toEqual({ tenant: tenants[0] });
  });

  it('does the same for a failed return', () => {
    location.search = '?error=access_denied&state=y';
    expect(startOf(tenants)).toEqual({ tenant: tenants[0] });
  });

  it('opens the saved tenant on other page loads only while logged in to it', () => {
    expect(startOf(tenants)).toEqual({ tenant: 'public' });
    signedIn(tenants[1]);
    expect(startOf(tenants)).toEqual({ tenant: tenants[1] });
  });

  it('finishes a sign-in to a tenant that is no longer listed, or goes to the saved one when it is not known', () => {
    sessionStorage.setItem('spatial-data-studio.sign-in-tenant', 'gone');
    location.search = '?code=x&state=y';
    expect(startOf(tenants)).toEqual({ tenant: { id: 'gone', name: 'gone.cirro.bio', url: 'https://gone.cirro.bio' } });
    sessionStorage.removeItem('spatial-data-studio.sign-in-tenant');
    expect(startOf(tenants)).toEqual({ tenant: tenants[1] });
  });

  it('opens the public projects and the log-in box by their URLs', () => {
    location.search = '?tenant=public';
    expect(startOf(tenants)).toEqual({ tenant: 'public' });
    location.search = '?sign-in';
    expect(startOf(tenants)).toEqual({ signIn: true });
  });
});

describe('signInError', () => {
  it('shows a failed return only to a sign-in this browser started', () => {
    location.search = '?error=access_denied&error_description=Not+registered&state=s1';
    expect(signInError()).toBeNull();
    // oidc-client-ts keeps its pending state in localStorage, whatever store holds the user.
    localStorage.setItem('oidc.s1', '{}');
    expect(signInError()).toBe('Not registered');
  });
});

describe('forgetStoredUsers', () => {
  it('forgets every login stored for a tenant, under any registration, and no other tenant\'s', () => {
    signedIn(tenants[0]);
    sessionStorage.setItem('oidc.user:https://a.cirro.bio:an-older-client', '{}');
    signedIn(tenants[1]);
    forgetStoredUsers(tenants[0].url);
    expect(hasSignedInUser(tenants[0].url)).toBe(false);
    expect(hasSignedInUser(tenants[1].url)).toBe(true);
  });
});

describe('loadTenants', () => {
  const listing = (entry: Record<string, string>) => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ tenants: [{ id: 'a', name: 'A', ...entry }] })));
    return loadTenants();
  };

  it('accepts https addresses and a tenant on this machine, without the trailing slash, and no client ID', async () => {
    expect((await listing({ url: 'https://a.cirro.bio/' }))[0].url).toBe('https://a.cirro.bio');
    expect((await listing({ url: 'http://localhost:8080', clientId: 'c' }))[0].url).toBe('http://localhost:8080');
  });

  it('rejects plain http, other schemes and paths', async () => {
    for (const url of ['http://a.cirro.bio', 'http://localhost.evil.com', 'javascript:alert(1)', 'https://a.cirro.bio/api']) {
      await expect(listing({ url })).rejects.toThrow('must be an https address');
    }
  });

  it('takes a client ID from the local settings for a tenant whose entry has none', async () => {
    vi.stubEnv('VITE_TENANT_CLIENT_IDS', 'b:other,a:local-id');
    expect((await listing({ url: 'https://a.cirro.bio' }))[0].clientId).toBe('local-id');
    expect((await listing({ url: 'https://a.cirro.bio', clientId: 'listed' }))[0].clientId).toBe('listed');
    vi.unstubAllEnvs();
    expect((await listing({ url: 'https://a.cirro.bio' }))[0].clientId).toBeUndefined();
  });

  it('keeps the id "public" for the public projects', async () => {
    await expect(listing({ id: 'public', url: 'https://a.cirro.bio' })).rejects.toThrow('keeps it for public projects');
  });
});

describe('the log-in box', () => {
  const listed: Tenant[] = [
    { id: 'example', name: 'Example Research Center', url: 'https://example.cirro.bio' },
    { id: 'acme', name: 'Acme Institute', url: 'https://acme.cirro.bio' },
  ];

  it('suggests listed tenants by name, id or address only from the third character', () => {
    expect(suggestTenants('ac', listed)).toEqual([]);
    expect(suggestTenants('acm', listed)).toEqual([listed[1]]);
    expect(suggestTenants('RESEARCH', listed)).toEqual([listed[0]]);
    expect(suggestTenants('cirro.bio', listed)).toEqual(listed);
  });

  it('names a listed tenant exactly, or any other Cirro by its address', () => {
    expect(tenantNamed('Acme Institute', listed)).toBe(listed[1]);
    expect(tenantNamed('https://example.cirro.bio/', listed)).toBe(listed[0]);
    expect(tenantNamed('Cirro.Example.org', listed)).toEqual({ id: 'cirro.example.org', name: 'cirro.example.org', url: 'https://cirro.example.org' });
    expect(tenantNamed('Acme Inst', listed)).toBeNull();
  });

  it('takes the first part of a cirro.bio address, or all of it', () => {
    for (const text of ['acme', ' Acme ', 'acme.cirro.bio', 'https://acme.cirro.bio/', 'ACME.CIRRO.BIO', 'https://acme.cirro.bio/projects', 'acme.cirro.bio/projects?tab=all#top']) expect(tenantNamed(text, [])).toEqual(ACME);
    for (const text of ['', '  ', 'acme labs', '-acme', 'acme-', 'acme@evil.example', 'https://acme.cirro.bio@evil.example/projects', '/projects', 'x'.repeat(64), 'public']) expect(tenantNamed(text, [])).toBeNull();
  });

  it('remembers the choice for next time, a typed address included', () => {
    Object.assign(location, { assign: () => {} });
    chooseTenant(listed[1]);
    expect(lastTenant(listed)).toBe(listed[1]);
    chooseTenant(tenantNamed('cirro.example.org', listed)!);
    expect(lastTenant(listed)?.url).toBe('https://cirro.example.org');
  });

  it('keeps what a link asked to open when a log-in is tried again', () => {
    let opened = '';
    Object.assign(location, { assign: (url: string) => { opened = new URL(url).search; } });
    const link = '?tenant=acme&project=p1&section=home';
    location.search = link;
    chooseTenant(listed[1], askedToOpen());
    expect(opened).toBe(link);
    sessionStorage.setItem('spatial-data-studio.sign-in-from', link);
    location.search = '?error=access_denied&state=y';
    chooseTenant(listed[1], askedToOpen());
    expect(opened).toBe(link);
    chooseTenant(listed[0]);
    expect(opened).toBe('?tenant=example');
  });

  it('opens an address on another domain from the URL only when it is the user\'s own choice', () => {
    location.search = '?tenant=cirro.example.org';
    localStorage.setItem('spatial-data-studio.tenant', 'cirro.example.org');
    expect(startOf(listed)).toEqual({ tenant: { id: 'cirro.example.org', name: 'cirro.example.org', url: 'https://cirro.example.org' } });
    localStorage.clear();
    for (const other of ['cirro.example.org', 'acme.cirro.bio.example.org', 'acmecirro.bio', 'other.apps.cirro.bio', '-acme.cirro.bio', 'acme.cirro.bio@example.org']) {
      location.search = `?${new URLSearchParams({ tenant: other })}`;
      expect(startOf([])).toEqual({ signIn: true, unknownFromUrl: other });
    }
  });
});

describe('a link to a Cirro the list doesn\'t name', () => {
  it('asks before opening it, then keeps the link\'s page', () => {
    let opened = '';
    Object.assign(location, { assign: (url: string) => { opened = new URL(url).search; } });
    for (const named of ['acme', 'acme.cirro.bio']) {
      localStorage.clear();
      location.search = `?tenant=${named}&project=p1&section=item`;
      expect(startOf(tenants)).toEqual({ linked: ACME });
      expect(localStorage.length).toBe(0);
      chooseTenant(ACME, askedToOpen());
      expect(opened).toBe('?tenant=acme&project=p1&section=item');
      location.search = opened;
      expect(startOf(tenants)).toEqual({ tenant: ACME });
    }
  });

  it('opens at once when this browser chose it, under either name, or this tab is logged in to it', () => {
    for (const id of ['acme', 'acme.cirro.bio']) {
      localStorage.setItem('spatial-data-studio.tenant', id);
      localStorage.setItem('spatial-data-studio.last-tenant', id);
      location.search = '?tenant=acme';
      expect(startOf(tenants)).toEqual({ tenant: ACME });
      expect(lastTenant(tenants)).toEqual(ACME);
    }
    localStorage.setItem('spatial-data-studio.tenant', 'b');
    signedIn(ACME);
    expect(startOf(tenants)).toEqual({ tenant: ACME });
  });
});

it('names only Cirro\'s own tenants in the published list', () => {
  expect(published.tenants.map((t) => t.url).filter((url) => !/^https:\/\/(demo|dev)\.cirro\.bio$/.test(url))).toEqual([]);
});

it('gets the client ID of a typed tenant from that tenant, asked as for a listed one', async () => {
  const asked: { url: string; body?: unknown }[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    asked.push({ url, body: init?.body && JSON.parse(String(init.body)) });
    const { origin } = new URL(url);
    return Response.json(init?.method === 'POST' ? { client_id: `client-of-${origin}` } : { registration_endpoint: `${origin}/api/auth/register` });
  });
  const { createSignIn } = await import('./auth');
  for (const t of [tenantNamed('acme', [])!, { ...ACME, name: 'Acme' }]) {
    expect((await createSignIn(t.url, t.clientId)).settings.client_id).toBe('client-of-https://acme.cirro.bio');
  }
  expect(asked.slice(0, asked.length / 2)).toEqual(asked.slice(asked.length / 2));
});
