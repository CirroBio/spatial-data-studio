import React, { type ErrorInfo, type ReactNode } from 'react';
import ReactDOM from 'react-dom/client';
import type { SystemInfoResponse } from '@cirrobio/api-client';
import { reportPageView } from '@cirrobio/studio-ui';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import { REDIRECT_URI, askedToOpen, forgetStoredUsers, isSignInReturn, signInError } from './signInState';
import { PUBLIC_TENANT, chooseTenant, forgetTenant, homeUrl, loadTenants, showSignIn, startOf, takeSignInNow, type Tenant } from './tenants';
import { FatalError, SignInPage, SignInStart } from './start/Start';
import { App, OpenedStore } from './app/App';
import { navigate, openedStore } from './app/route';
import { APP_NAME, GALLERY_BUILD, SITE_URL } from './app/appInfo';
import { accessOfRole, describeError, type CirroSession } from './cirro/session';
import type { ProjectAccess } from './data/collection';
import { forgetCirroDrafts } from './workbench/workbench';
import './styles/tokens.css';
import './styles/app.css';
import './styles/studio-ui.css';

// The gallery build sends nothing to analytics, whatever the environment it was built in.
if (!GALLERY_BUILD) reportPageView(import.meta.env.VITE_GA_MEASUREMENT_ID);

const root = ReactDOM.createRoot(document.getElementById('root')!);

// A rendering error anywhere shows a message and a way back, not a blank page.
class ErrorBoundary extends React.Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(error, info.componentStack);
  }
  render() {
    return this.state.failed
      ? <FatalError title="Something went wrong" message={`${APP_NAME} hit an unexpected error on this page. Reloading usually fixes it.`} action={<button type="button" className="button button-primary" onClick={() => window.location.reload()}>Reload</button>} />
      : this.props.children;
  }
}

const render = (node: ReactNode) => root.render(<React.StrictMode><ErrorBoundary>{node}</ErrorBoundary></React.StrictMode>);
const tryAgain = <button type="button" className="button button-primary" onClick={() => window.location.assign(REDIRECT_URI)}>Try again</button>;

// A Cirro tenant: its public system info, then sign-in through its authorize page, then
// the app with an API client whose token comes from the sign-in library on every call.
async function startTenant(tenant: Tenant) {
  const signInNow = takeSignInNow();
  // Leaving a tenant forgets it and its stored logins, either of which would reopen it.
  const leaveTenant = () => {
    forgetTenant();
    forgetStoredUsers(tenant.url);
  };
  // A tenant that fails can be retried, or left for another.
  const tenantActions = (
    <div className="button-row">
      <button type="button" className="button button-primary" onClick={() => chooseTenant(tenant, askedToOpen())}>Try again</button>
      <button type="button" className="button" onClick={() => { leaveTenant(); showSignIn(); }}>Log in to another Cirro</button>
    </div>
  );
  // Opened only because a login was stored here, not by a link, a choice or a sign-in return.
  const params = new URLSearchParams(window.location.search);
  const fromStoredLogin = !signInNow && !params.has('tenant') && !isSignInReturn(params);
  root.render(<main className="centered-page"><p className="muted">Connecting to {tenant.name}…</p></main>);
  const res = await fetch(`${tenant.url}/api/info/system`).catch(() => null);
  if (!res?.ok) {
    render(<FatalError title={`Can't reach ${tenant.name}`} message="Cirro didn't answer. Check the address and your connection, then try again." action={tenantActions} />);
    return;
  }
  const system = (await res.json()) as SystemInfoResponse;
  const tenantName = system.tenantInfo.name || tenant.name;
  if (system.maintenanceModeEnabled) {
    render(<FatalError title={`${tenantName} is in maintenance`} message="Cirro is being updated. Try again in a few minutes." action={tenantActions} />);
    return;
  }
  const failed = signInError();
  if (failed) {
    render(<FatalError title={`Logging in to ${tenantName} didn't finish`} message={`Cirro answered: ${failed}`} action={tenantActions} />);
    return;
  }
  const { activeUser, createSignIn, currentUser, signOut, startSignIn, usernameOf } = await import('./auth');
  // A step caught with this resolves to undefined, meaning "failed, already shown" — not
  // currentUser's null, which means nobody is signed in.
  const didntFinish = (e: unknown): undefined => {
    render(<FatalError title={`Logging in to ${tenantName} didn't finish`} message={describeError(e)} action={tenantActions} />);
  };
  // A sign-in that can't start (no registration the tenant will name) is an error for someone
  // who asked for this tenant; anyone else just starts on the public projects.
  const signIn = await createSignIn(tenant.url, tenant.clientId).catch((e: unknown) => {
    if (!fromStoredLogin) return didntFinish(e);
    console.warn(e);
    leaveTenant();
    window.location.replace(homeUrl());
  });
  if (!signIn) return;
  const user = await currentUser(signIn).catch(didntFinish);
  if (user === undefined) return;
  if (!user && fromStoredLogin) {
    // The stored login no longer works, or was made under a registration since replaced:
    // forget it, and the visitor starts on the public projects like anyone not logged in.
    leaveTenant();
    window.location.replace(homeUrl());
    return;
  }
  if (!user) {
    const redirect = () => startSignIn(signIn, tenant.id).catch(didntFinish);
    if (signInNow) await redirect();
    else render(<SignInPage tenantName={tenantName} reason="Your session has ended, or this tab hasn't signed in yet." onSignIn={redirect} />);
    return;
  }
  const tokenGetter = async () => {
    const current = await activeUser(signIn);
    if (!current) throw new Error('Your Cirro session has ended. Reload the page to log in again.');
    return current.access_token;
  };
  // The Cirro client and the code that reads projects load only for a signed-in visit.
  const [{ createCirroDataSource }, { CirroCollection }, { forgetBrowserCatalog }] = await Promise.all([
    import('./cirro/cirro-publication'), import('./cirro/cirroCollection'), import('./cirro/catalogSheet'),
  ]);
  const { dataService: data, fileService: files } = createCirroDataSource({ basePath: `${tenant.url}/api`, tokenGetter });
  const username = usernameOf(user);
  let access: Promise<Map<string, ProjectAccess>> | null = null;
  const session: CirroSession = {
    signedIn: true,
    tenant,
    data,
    files,
    username,
    displayName: typeof user.profile.email === 'string' ? user.profile.email : username,
    tenantName,
    tenantId: system.tenantInfo.id,
    sheetsEnabled: Boolean(system.tenantInfo.features?.sheetsEnabled),
    signOut: async () => {
      try {
        await signOut(signIn);
      } finally {
        // The project data this browser kept goes with the login: the next person to sign
        // in here may be someone else.
        await Promise.all([forgetCirroDrafts(), forgetBrowserCatalog()]);
      }
    },
    projectAccess: () => {
      access ??= data.users.getUser({ username }).then(
        (u) => new Map(u.projectAssignments.map((a) => [a.projectId, accessOfRole(a.role)])),
        // Refused the user's own record, roles stay unknown and a refused save says it.
        () => new Map(),
      );
      return access;
    },
    openProject: (project) => new CirroCollection(session, project.id, project.name, project.access),
    gallery: null,
  };
  render(<App session={session} />);
}

// Inside the Cirro App Gallery, which holds the sign-in and answers every request: the app
// opens straight on what its launch link names, or on the project it was launched in.
async function startInGallery() {
  const [{ getGallery, openLinksInGallery }, { gallerySession }] = await Promise.all([
    import('./cirro/cirro-gallery.js'), import('./cirro/gallerySession'),
  ]);
  const gallery = getGallery();
  // The sandbox opens no tabs: a link to another site goes through the gallery, which asks.
  openLinksInGallery(gallery);
  const { session, launch } = await gallerySession(gallery);
  if (!new URLSearchParams(window.location.search).has('project')) navigate({ ...launch, tenant: session.tenant.id }, { replace: true });
  render(<App session={session} />);
}

// A store opened by its address alone never starts a Cirro session nor reads a stored
// login, so it may run in another site's frame: all a framing page could make a visitor
// click through is a read-only view of the data it named itself. Logging in opens a tab
// of its own.
const opened = openedStore();
// GitHub Pages can't send a frame-ancestors header, so the app refuses to run inside
// another site's frame (clickjacking) and offers its own tab instead. The gallery build is
// made to run in a frame: the gallery's sandbox site, under prompts the gallery draws.
if (GALLERY_BUILD) {
  // The gallery is light only, so the app inside it doesn't follow the system's dark theme
  // (tokens.css, and the canvases' theme in item/LensCanvas.tsx, read data-theme first).
  document.documentElement.dataset.theme = 'light';
  document.documentElement.style.colorScheme = 'light';
  root.render(<main className="centered-page"><p className="muted">Connecting to Cirro…</p></main>);
  startInGallery().catch((e: unknown) => {
    console.error(e);
    // Opened outside the gallery, a retry can't help: the app's own site is the way in.
    const action = window.top === window.self
      ? <a className="button button-primary" style={{ textDecoration: 'none' }} href={SITE_URL}>Open {APP_NAME} on its own site</a>
      : <button type="button" className="button button-primary" onClick={() => window.location.reload()}>Try again</button>;
    render(<FatalError title={`${APP_NAME} couldn't start`} message={describeError(e)} action={action} />);
  });
} else if (opened !== null) {
  render(<OpenedStore address={opened} />);
} else if (window.top !== window.self) {
  root.render(
    <main className="centered-page">
      <div className="card start-card">
        <p>{APP_NAME} doesn't run inside another page.</p>
        <a href={window.location.href} target="_blank" rel="noreferrer">Open {APP_NAME} in its own tab</a>
      </div>
    </main>,
  );
} else {
  loadTenants()
    .then((tenants) => {
      const start = startOf(tenants);
      if ('signIn' in start) render(<SignInStart tenants={tenants} unknownFromUrl={start.unknownFromUrl} />);
      else if ('linked' in start) render(<SignInPage tenantName={start.linked.name} reason="The link you followed opens this Cirro, which hasn't been opened in this browser before." onSignIn={() => chooseTenant(start.linked, askedToOpen())} />);
      else if (start.tenant === PUBLIC_TENANT) render(<App session={null} />);
      else return startTenant(start.tenant);
    })
    .catch((e: unknown) => {
      console.error(e);
      render(<FatalError title={`${APP_NAME} couldn't start`} message="Reload the page to try again. If it keeps happening, contact the site's maintainer." action={tryAgain} />);
    });
}
