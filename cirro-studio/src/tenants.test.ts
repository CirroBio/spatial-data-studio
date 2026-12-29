import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  // As for a tenant that used to be listed under this id.
  it('takes the first part of an address under cirro.bio for all of it, typed, linked or remembered', () => {
    const acme = { id: 'acme', name: 'acme.cirro.bio', url: 'https://acme.cirro.bio' };
    for (const text of ['acme', ' ACME ', 'acme.cirro.bio', 'https://acme.cirro.bio/']) expect(tenantNamed(text, [])).toEqual(acme);
    for (const tenantParam of ['acme', 'acme.cirro.bio']) {
      localStorage.clear();
      location.search = `?tenant=${tenantParam}`;
      expect(startOf([])).toEqual({ tenant: acme });
    }
    location.search = '';
    signedIn(acme);
    expect(startOf([])).toEqual({ tenant: acme });
    localStorage.setItem('spatial-data-studio.last-tenant', 'acme');
    expect(lastTenant([])).toEqual(acme);
    // The app keeps this id for the public projects.
    expect(tenantNamed('public', [])).toBeNull();
    expect(tenantNamed('public.cirro.bio', [])?.id).toBe('public.cirro.bio');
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

  it('opens a typed tenant from the URL only when it is the user\'s own choice', () => {
    location.search = '?tenant=cirro.example.org';
    localStorage.setItem('spatial-data-studio.tenant', 'cirro.example.org');
    expect(startOf(listed)).toEqual({ tenant: { id: 'cirro.example.org', name: 'cirro.example.org', url: 'https://cirro.example.org' } });
    for (const other of ['evil.example.com', 'acme.cirro.bio.example.com', 'acme-cirro.bio', 'other.apps.cirro.bio', 'acme.cirro.bio@example.com']) {
      location.search = `?${new URLSearchParams({ tenant: other })}`;
      expect(startOf(listed)).toEqual({ signIn: true, unknownFromUrl: other });
    }
  });
});
