#!/usr/bin/env node
// Publishes a gallery app's build as a release on a static site, such as the gh-pages branch of
// the app's repository served by GitHub Pages, for the Cirro App Gallery to open through a
// pointer dataset. See docs/publishing-gallery-apps.md in the Cirro App Kit.
//
// The App Kit's tools/publish_release.mjs, copied unchanged apart from this header, for
// .github/workflows/gallery.yml. The gallery reads the layout below, so keep the two the same.
//
//   node scripts/publish_gallery_release.mjs publish --build dist --site site --tag v1.4 \
//        [--commit <sha>] [--repository owner/repo] [--published <ISO date>]
//   node scripts/publish_gallery_release.mjs verify --site site
//
// The site layout (format 1), which the gallery reads:
//
//   .nojekyll                      so GitHub Pages serves every file as it is
//   versions.json                  { "format": 1, "releases": [ { "tag", "path", "published",
//                                    "commit", "repository" }, … ] }, newest first
//   releases/<tag>/cirro-app.json  the build's own cirro-app.json, plus "files": { "<path>":
//                                  "<sha256>" } for every other file, and "release": { … }
//   releases/<tag>/…               the build, as it was
//
// A release is never changed or replaced: publishing a tag that is already on the site fails.
// The release's fingerprint, which a pointer can pin, is the SHA-256 of its cirro-app.json.
//
// Needs Node 18 or later, and nothing else.

import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync, copyFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const FORMAT = 1;
export const TAG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MANIFEST = "cirro-app.json";
const VERSIONS = "versions.json";
const MAX_FILES = 5000;

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

class Refusal extends Error {}

// Every file under a folder, as forward-slash paths relative to it, sorted.
function filesUnder(root) {
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) throw new Refusal(`${relative(root, full)} is a symbolic link; publish the files themselves.`);
      if (stat.isDirectory()) walk(full);
      else found.push(relative(root, full).split(sep).join("/"));
    }
  };
  walk(root);
  return found.sort();
}

function readVersions(site) {
  const file = join(site, VERSIONS);
  if (!existsSync(file)) return { format: FORMAT, releases: [] };
  const versions = JSON.parse(readFileSync(file, "utf8"));
  if (versions.format !== FORMAT || !Array.isArray(versions.releases)) {
    throw new Refusal(`${file} is not a format ${FORMAT} list of releases.`);
  }
  return versions;
}

export function publish({ build, site, tag, commit, repository, published = new Date().toISOString() }) {
  if (!TAG.test(tag ?? "")) throw new Refusal(`"${tag}" cannot be a release tag: use letters, digits, ".", "_" and "-", starting with a letter or digit.`);
  if (!existsSync(build) || !lstatSync(build).isDirectory()) throw new Refusal(`No build folder at ${build}. Build the app first.`);
  const versions = readVersions(site);
  const target = join(site, "releases", tag);
  if (existsSync(target) || versions.releases.some((r) => r.tag === tag)) {
    throw new Refusal(`Release ${tag} is already published. A published release is never changed; publish a new tag.`);
  }

  const files = filesUnder(build);
  if (files.length > MAX_FILES) throw new Refusal(`The build has ${files.length} files; the gallery opens at most ${MAX_FILES}.`);
  let own = {};
  if (files.includes(MANIFEST)) {
    own = JSON.parse(readFileSync(join(build, MANIFEST), "utf8"));
    if (!own || typeof own !== "object" || Array.isArray(own)) throw new Refusal(`${MANIFEST} in the build is not a JSON object.`);
    if (own.source) throw new Refusal(`${MANIFEST} in the build is a pointer ("source"), not an app.`);
  }
  const entry = typeof own.entry === "string" ? own.entry : "index.html";
  if (!files.includes(entry)) throw new Refusal(`The build has no ${entry}, the page the gallery opens.`);

  const listed = {};
  mkdirSync(target, { recursive: true });
  for (const path of files) {
    if (path === MANIFEST) continue;
    const from = join(build, ...path.split("/"));
    listed[path] = sha256(readFileSync(from));
    mkdirSync(join(target, ...path.split("/").slice(0, -1)), { recursive: true });
    copyFileSync(from, join(target, ...path.split("/")));
  }
  const release = { tag, published };
  if (commit) release.commit = commit;
  if (repository) release.repository = repository;
  const manifest = Buffer.from(`${JSON.stringify({ ...own, files: listed, release }, null, 2)}\n`);
  writeFileSync(join(target, MANIFEST), manifest);

  versions.releases = [{ tag, path: `releases/${tag}/`, ...release }, ...versions.releases];
  writeFileSync(join(site, VERSIONS), `${JSON.stringify(versions, null, 2)}\n`);
  writeFileSync(join(site, ".nojekyll"), "");
  return { tag, fingerprint: sha256(manifest), files: Object.keys(listed).length };
}

// Checks every release on a site against its own list of files. Returns the problems found.
export function verify({ site }) {
  const problems = [];
  const versions = readVersions(site);
  if (!versions.releases.length) problems.push(`${VERSIONS} lists no releases.`);
  for (const r of versions.releases) {
    const folder = join(site, ...String(r.path).split("/").filter(Boolean));
    if (!TAG.test(r.tag) || r.path !== `releases/${r.tag}/`) {
      problems.push(`Release ${JSON.stringify(r.tag)} is listed at ${JSON.stringify(r.path)}, not releases/<tag>/.`);
      continue;
    }
    const manifestFile = join(folder, MANIFEST);
    if (!existsSync(manifestFile)) {
      problems.push(`Release ${r.tag} has no ${MANIFEST}.`);
      continue;
    }
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    const listed = manifest.files ?? {};
    for (const [path, hash] of Object.entries(listed)) {
      const file = join(folder, ...path.split("/"));
      if (!existsSync(file)) problems.push(`Release ${r.tag}: ${path} is listed but missing.`);
      else if (sha256(readFileSync(file)) !== hash) problems.push(`Release ${r.tag}: ${path} does not match its hash.`);
    }
    for (const path of filesUnder(folder)) {
      if (path !== MANIFEST && !(path in listed)) problems.push(`Release ${r.tag}: ${path} is not in its list of files, so the gallery will not serve it.`);
    }
  }
  return problems;
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const args = { command };
  for (let i = 0; i < rest.length; i += 2) {
    if (!rest[i].startsWith("--") || rest[i + 1] === undefined) throw new Refusal(`Expected --name value pairs, got ${rest[i]}`);
    args[rest[i].slice(2)] = rest[i + 1];
  }
  return args;
}

function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    if (args.command === "publish") {
      const result = publish(args);
      const pointer = { source: { url: "<the site's address>/", release: result.tag, sha256: result.fingerprint } };
      console.log(`Published release ${result.tag}: ${result.files} files.`);
      console.log(`Fingerprint: ${result.fingerprint}`);
      console.log(`A pointer pinned to this release:\n${JSON.stringify(pointer, null, 2)}`);
    } else if (args.command === "verify") {
      const problems = verify(args);
      for (const p of problems) console.log(p);
      if (problems.length) process.exit(1);
      console.log("Every release matches its list of files.");
    } else {
      console.log("Usage:\n  publish_release.mjs publish --build <dir> --site <dir> --tag <tag> [--commit <sha>] [--repository <owner/repo>] [--published <ISO date>]\n  publish_release.mjs verify --site <dir>");
      process.exit(2);
    }
  } catch (e) {
    console.error(e instanceof Refusal ? e.message : e);
    process.exit(1);
  }
}

// Run as a command, also when reached through a symbolic link; not when imported by the tests.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) main();
