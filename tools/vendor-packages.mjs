// Copies packages from the cirro-gallery-packages repository into an app repository's vendor/
// folder, with a lock of the commit and every file's sha256, and checks the copies against it.
// Plain Node and git, no dependencies: an app copies this one file into its own repository.
//
// Run from the app repository's root:
//   node vendor-packages.mjs pull <ref> <package>...
//       copy the packages at <ref> (main, or a full commit hash or tag on main) into
//       vendor/<package>/, replacing what was there, and record them in the lock; other locked
//       packages are kept
//   node vendor-packages.mjs check
//       fail when vendor/ differs from the lock; works offline. Run it on a clean checkout before
//       installing: node_modules, .DS_Store or any other extra file inside vendor/ is an error
//   node vendor-packages.mjs verify
//       fail when the lock differs from the packages repository at each locked commit. CI runs
//       both: check alone accepts a lock that was re-hashed after an edit
//
// Each command takes --source <git url or path> to use another packages repository than
// DEFAULT_SOURCE. The lock's source must match it: the lock never chooses where code comes from.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_SOURCE = "https://github.com/CirroBio/cirro-gallery-packages.git";
export const VENDOR_DIR = "vendor";
export const LOCK_NAME = "packages.lock.json";
// Commits are taken only from this branch. GitHub serves any commit of a fork by its hash from the
// original repository's address, and tags aren't protected, so neither vouches for a commit.
const MAIN_BRANCH = "main";
const PACKAGE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const COMMIT = /^[0-9a-f]{40}$/;
// A package with built files (spatial-viewer's dist/) has blobs of several megabytes.
const MAX_BLOB_BYTES = 512 * 1024 * 1024;

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Files under a folder as paths relative to it with forward slashes, sorted, leaving out folders
// whose name is in skip. Symbolic links are listed as files and never followed.
export function filesUnder(folder, skip = new Set()) {
  const found = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (skip.has(name)) continue;
      const path = join(dir, name);
      if (lstatSync(path).isDirectory()) walk(path);
      else found.push(relative(folder, path).split(sep).join("/"));
    }
  };
  walk(folder);
  return found;
}

// A relative path with forward slashes that stays inside its folder and writes no git metadata.
const isSafePath = (path) =>
  typeof path === "string" && !path.includes("\\") && path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");

function isSymlink(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}
const own = (record, key) => (Object.hasOwn(record, key) ? record[key] : undefined);

function assertSource(source) {
  if (typeof source !== "string" || source === "" || source.startsWith("-")) throw new Error(`not a packages repository: ${source}`);
}

// Inherited GIT_* variables (GIT_DIR, GIT_CONFIG_PARAMETERS and the like) would point git at
// another repository or configuration.
const gitEnv = () => Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
const git = (args) => execFileSync("git", args, { maxBuffer: MAX_BLOB_BYTES, stdio: ["ignore", "pipe", "pipe"], env: gitEnv() });

// Fetches main and the tags of <source> into a scratch repository, resolves <ref> to a commit
// reachable from main, and hands it to use(dir, commit).
function withCommit(source, ref, use) {
  assertSource(source);
  const dir = mkdtempSync(join(tmpdir(), "vendor-packages-"));
  try {
    git(["init", "-q", dir]);
    try {
      git(["-C", dir, "fetch", "-q", "--no-tags", "--", source, `+refs/heads/${MAIN_BRANCH}:refs/remotes/source/${MAIN_BRANCH}`, "+refs/tags/*:refs/tags/*"]);
    } catch (e) {
      throw new Error(`couldn't fetch ${source}: ${e.stderr?.toString().trim()}`);
    }
    const candidate = COMMIT.test(ref) ? ref : ref === MAIN_BRANCH ? `refs/remotes/source/${MAIN_BRANCH}` : `refs/tags/${ref}`;
    let commit;
    try {
      commit = git(["-C", dir, "rev-parse", "--verify", "--end-of-options", `${candidate}^{commit}`]).toString().trim();
    } catch {
      throw new Error(`${ref} is not ${MAIN_BRANCH}, or a full commit hash or tag on ${MAIN_BRANCH} of ${source}`);
    }
    try {
      git(["-C", dir, "merge-base", "--is-ancestor", commit, `refs/remotes/source/${MAIN_BRANCH}`]);
    } catch {
      throw new Error(`${ref} (${commit}) is not on ${MAIN_BRANCH} of ${source}`);
    }
    return use(dir, commit);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// The files of packages/<name> at a commit, as { path: Buffer } with no prototype (a file may be
// named __proto__), with paths relative to the package.
function packageAt(dir, commit, name, source) {
  if (!PACKAGE_NAME.test(name)) throw new Error(`not a package name: ${name}`);
  const prefix = `packages/${name}/`;
  const entries = git(["-C", dir, "ls-tree", "-r", "-z", commit, "--", prefix]).toString().split("\0").filter(Boolean);
  if (entries.length === 0) throw new Error(`${prefix} is not in ${source} at ${commit}`);
  const files = Object.create(null);
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    const [mode, type, object] = entry.slice(0, tab).split(" ");
    const path = entry.slice(tab + 1);
    if (type !== "blob" || mode === "120000") throw new Error(`${path} at ${commit} is not a plain file`);
    const inPackage = path.slice(prefix.length);
    if (!path.startsWith(prefix) || !isSafePath(inPackage)) throw new Error(`${JSON.stringify(path)} at ${commit} is not a safe path`);
    files[inPackage] = git(["-C", dir, "cat-file", "blob", object]);
  }
  return files;
}

const hashes = (files) => Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, sha256(bytes)]));

const lockPath = (appRoot) => join(appRoot, VENDOR_DIR, LOCK_NAME);

// The lock, checked for shape and for coming from <source>.
export function readLock(appRoot, source = DEFAULT_SOURCE) {
  const path = relative(appRoot, lockPath(appRoot));
  if (!existsSync(lockPath(appRoot))) throw new Error(`${path} is missing: nothing has been vendored`);
  const lock = JSON.parse(readFileSync(lockPath(appRoot), "utf8"));
  if (lock?.format !== 1 || typeof lock.packages !== "object" || lock.packages === null) throw new Error(`${path}: not a format 1 lock`);
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (!PACKAGE_NAME.test(name)) throw new Error(`${path}: ${JSON.stringify(name)} is not a package name`);
    if (entry?.source !== source) throw new Error(`${path}: ${name} comes from ${entry?.source}, not ${source}`);
    if (typeof entry.commit !== "string" || !COMMIT.test(entry.commit)) throw new Error(`${path}: ${name}'s commit ${JSON.stringify(entry.commit)} is not a full commit hash`);
    if (typeof entry.files !== "object" || entry.files === null) throw new Error(`${path}: ${name} has no files`);
    for (const file of Object.keys(entry.files)) {
      if (!isSafePath(file)) throw new Error(`${path}: ${name}'s file ${JSON.stringify(file)} is not a safe path`);
    }
  }
  return lock;
}

function writeLock(appRoot, packages) {
  const sorted = Object.fromEntries(Object.keys(packages).sort().map((name) => [name, packages[name]]));
  writeFileSync(lockPath(appRoot), JSON.stringify({ format: 1, packages: sorted }, null, 2) + "\n");
}

// Copies the packages at <ref> into vendor/ and records them in the lock. Returns the commit.
export function pull(appRoot, ref, names, source = DEFAULT_SOURCE) {
  if (names.length === 0) throw new Error("name at least one package to pull");
  return withCommit(source, ref, (dir, commit) => {
    const copies = names.map((name) => [name, packageAt(dir, commit, name, source)]);
    const packages = existsSync(lockPath(appRoot)) ? readLock(appRoot, source).packages : {};
    const vendor = resolve(appRoot, VENDOR_DIR);
    if (isSymlink(vendor)) throw new Error(`${VENDOR_DIR}/ is a symbolic link`);
    for (const [name, files] of copies) {
      const target = join(vendor, name);
      if (isSymlink(target)) throw new Error(`${VENDOR_DIR}/${name} is a symbolic link`);
      rmSync(target, { recursive: true, force: true });
      for (const [path, bytes] of Object.entries(files)) {
        const file = resolve(target, path);
        if (!file.startsWith(target + sep)) throw new Error(`${path} would be written outside ${VENDOR_DIR}/${name}`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, bytes);
      }
      packages[name] = { source, commit, files: hashes(files) };
    }
    mkdirSync(vendor, { recursive: true });
    if (isSymlink(lockPath(appRoot))) throw new Error(`${VENDOR_DIR}/${LOCK_NAME} is a symbolic link`);
    writeLock(appRoot, packages);
    return commit;
  });
}

// Problems with vendor/ against the lock, as sentences; empty when they match.
export function check(appRoot, source = DEFAULT_SOURCE) {
  const vendor = join(appRoot, VENDOR_DIR);
  if (isSymlink(vendor)) return [`${VENDOR_DIR}/ is a symbolic link`];
  const { packages } = readLock(appRoot, source);
  const problems = [];
  if (isSymlink(lockPath(appRoot))) problems.push(`${VENDOR_DIR}/${LOCK_NAME} is a symbolic link`);
  for (const entry of readdirSync(vendor).sort()) {
    if (entry !== LOCK_NAME && !Object.hasOwn(packages, entry)) problems.push(`${VENDOR_DIR}/${entry} is not in the lock`);
  }
  for (const [name, { files }] of Object.entries(packages)) {
    const folder = join(vendor, name);
    if (isSymlink(folder)) {
      problems.push(`${VENDOR_DIR}/${name} is a symbolic link`);
      continue;
    }
    if (!existsSync(folder)) {
      problems.push(`${VENDOR_DIR}/${name} is in the lock but missing`);
      continue;
    }
    const present = new Set(filesUnder(folder));
    for (const [path, hash] of Object.entries(files)) {
      if (!present.has(path)) problems.push(`${VENDOR_DIR}/${name}/${path} is in the lock but missing`);
      else if (isSymlink(join(folder, path))) problems.push(`${VENDOR_DIR}/${name}/${path} is a symbolic link`);
      else if (sha256(readFileSync(join(folder, path))) !== hash) problems.push(`${VENDOR_DIR}/${name}/${path} differs from the lock`);
    }
    const nodeModules = new Set();
    for (const path of present) {
      const at = path.split("/").indexOf("node_modules");
      if (at !== -1) nodeModules.add(path.split("/").slice(0, at + 1).join("/"));
      else if (!Object.hasOwn(files, path)) problems.push(`${VENDOR_DIR}/${name}/${path} ${isSymlink(join(folder, path)) ? "is a symbolic link" : "is not in the lock"}`);
    }
    for (const path of nodeModules) problems.push(`${VENDOR_DIR}/${name}/${path} is not allowed: a vendored package can't carry its own node_modules`);
  }
  return problems;
}

// Problems with the lock against the packages repository, as sentences; empty when they match.
export function verify(appRoot, source = DEFAULT_SOURCE) {
  const { packages } = readLock(appRoot, source);
  const problems = [];
  for (const [name, { commit, files }] of Object.entries(packages)) {
    const expected = withCommit(source, commit, (dir, fetched) => hashes(packageAt(dir, fetched, name, source)));
    for (const path of new Set([...Object.keys(files), ...Object.keys(expected)])) {
      if (own(files, path) !== own(expected, path)) problems.push(`${name}/${path}: the lock doesn't match ${source} at ${commit}`);
    }
  }
  return problems;
}

function main(args) {
  const appRoot = process.cwd();
  const at = args.indexOf("--source");
  const source = at === -1 ? DEFAULT_SOURCE : args.splice(at, 2)[1];
  const [command, ...rest] = args;
  if (command === "pull") {
    const [ref, ...names] = rest;
    if (!ref) throw new Error("usage: node vendor-packages.mjs pull <ref> <package>... [--source <git url or path>]");
    const commit = pull(appRoot, ref, names, source);
    console.log(`${names.join(", ")}: copied from ${source} at ${commit} into ${VENDOR_DIR}/`);
  } else if (command === "check" || command === "verify") {
    const problems = command === "check" ? check(appRoot, source) : verify(appRoot, source);
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exitCode = 1;
    else console.log(command === "check" ? `${VENDOR_DIR}/ matches ${VENDOR_DIR}/${LOCK_NAME}` : `${VENDOR_DIR}/${LOCK_NAME} matches the packages repository`);
  } else {
    throw new Error("usage: node vendor-packages.mjs pull|check|verify (see the top of this file)");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2));
