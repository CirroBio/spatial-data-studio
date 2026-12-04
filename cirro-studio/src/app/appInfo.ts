// APP_ID is written to Cirro as a tag on everything the app creates, and never changes
// once used.
export const APP_ID = 'spatial-data-studio';
export const APP_NAME = 'Spatial Data Studio';
export const APP_VERSION: string = __APP_VERSION__;
export const REPO_URL = 'https://github.com/CirroBio/spatial-data-studio';
// The build that runs inside the Cirro App Gallery (`npm run build:gallery`, Vite's mode
// `gallery`): the gallery holds the sign-in, so this build has no tenants, login or analytics.
export const GALLERY_BUILD = import.meta.env.MODE === 'gallery';
// The deployed site (docs.yml), whose About section holds the docs.
export const SITE_URL = 'https://spatial-studio.apps.cirro.bio/';
// The docs are the About section of the site this app is the root of. Every page of the
// app keeps the root's path and routes by query, so a relative link reaches them from
// whatever domain serves the site. The gallery serves the app without them, so that
// build links to the deployed site's.
export const DOCS_URL = GALLERY_BUILD ? `${SITE_URL}about/` : 'about/';
// What a store opened by its address needs: how to prepare, host and link it.
export const OPEN_DOCS_URL = `${DOCS_URL}docs/guide/link-a-dataset`;
export const CIRRO_URL = 'https://cirro.bio';
// A tag is a plain text label: Cirro deprecated its key, and its web app shows only the value.
export const APP_TAG = { value: APP_ID };
// Sheets live in a namespace named after the app, `-` replaced by `_`.
export const SHEET_NAMESPACE = APP_ID.replace(/-/g, '_');
// App-specific URL parameters and browser keys carry the app's ID, so other Cirro apps
// can hand context over in the shared ones (tenant, project, dataset).
export const appKey = (name: string) => `${APP_ID}.${name}`;
