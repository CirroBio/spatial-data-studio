// Finding folders of spatial data in an input tree.
//
// Nothing here knows about any particular data type: every pattern, every
// disambiguation rule and every reader name comes from data_types.json (see
// data_types.schema.json). Adding support for a format is an edit to that file.
//
// Listing goes through Nextflow's `file()` API rather than a shell or an SDK, so a
// root may equally be a local path, `s3://`, `gs://` or `az://` — whatever the
// executor is already configured to read.

// Glob -> regex over a single path segment. Only `*` and `?` are meaningful; every
// other character is matched literally, so a pattern like `cells.h5ad` cannot have
// its dot read as "any character".
def globToRegex(String glob) {
    return glob.collect { ch ->
        ch == '*' ? '.*' : (ch == '?' ? '.' : java.util.regex.Pattern.quote(ch))
    }.join('')
}

// Immediate child names of `dir`, or an empty list when it is absent or unreadable.
// Absence is the normal case while walking — most directories are not data folders —
// so it is not an error.
def childNames(dir) {
    try {
        if( !dir.exists() || !dir.isDirectory() ) return []
        return dir.list().collect { name -> name.toString() }
    }
    catch( Exception _e ) {
        return []
    }
}

// Whether `pattern` matches something in `dir`. A pattern containing '/' is resolved
// against that subfolder, so nesting stays explicit and testing one folder never walks
// a whole tree. `listings` memoises directory listings, which on object storage is the
// difference between one LIST per folder and one per pattern.
def patternPresent(dir, String pattern, Map listings) {
    def slash = pattern.lastIndexOf('/')
    def target = slash < 0 ? dir : dir.resolve(pattern.substring(0, slash))
    def leaf = slash < 0 ? pattern : pattern.substring(slash + 1)
    def key = target.toUriString()
    if( !listings.containsKey(key) ) listings[key] = childNames(target)
    def regex = globToRegex(leaf)
    return listings[key].any { name -> name ==~ regex }
}

// Whether `name` is one a data type's `detect.name` globs allow. A type that declares
// none accepts any name, which is every type that is recognised by what its folder holds.
def nameMatches(String name, Map detect) {
    def globs = (detect.name ?: []) as List
    return !globs || globs.any { glob -> name ==~ globToRegex(glob) }
}

// Whether a type is recognised by name alone: a file has no listing, so it can only be
// a dataset of a type whose `detect` asks for nothing inside it.
def detectsByNameOnly(Map detect) {
    return detect.name && !detect.all_of && !detect.any_of && !detect.none_of
}

// Whether `dir` satisfies a data type's `detect` block: every all_of present, every
// any_of group represented, no none_of present.
def detectMatches(dir, Map detect, Map listings) {
    def allOf = (detect.all_of ?: []) as List
    def anyOf = (detect.any_of ?: []) as List
    def noneOf = (detect.none_of ?: []) as List

    if( !allOf.every { pattern -> patternPresent(dir, pattern, listings) } ) return false
    if( !anyOf.every { group -> group.any { pattern -> patternPresent(dir, pattern, listings) } } ) return false
    if( noneOf.any { pattern -> patternPresent(dir, pattern, listings) } ) return false
    return true
}

// How much a `detect` block asserts. Used only to rank competing matches, so a format
// that is a superset of another (Visium HD over Visium) wins without a special case.
def detectScore(Map detect) {
    return ((detect.all_of ?: []).size() + (detect.any_of ?: []).size() + (detect.name ? 1 : 0)) as int
}

// The data type `dir` holds, or null. When several match, the most specific wins. A
// genuine tie is a catalog bug rather than a data problem, so it stops the run. A file
// is tested by name only, against the types that are recognised that way, which keeps
// the walk to one listing per folder however many files the tree holds.
def classify(dir, List types, Map listings, boolean isFile) {
    def name = dir.name.toString()
    def matched = types.findAll { type ->
        nameMatches(name, type.detect) &&
            (isFile ? detectsByNameOnly(type.detect) : detectMatches(dir, type.detect, listings))
    }
    if( !matched ) return null
    def best = matched.max { type -> detectScore(type.detect) }
    def tied = matched.findAll { type -> detectScore(type.detect) == detectScore(best.detect) }
    if( tied.size() > 1 )
        error "folder ${dir} matches ${tied.collect { type -> type.id }.join(' and ')} equally; " +
              "make one of their `detect` blocks more specific in data_types.json"
    return best
}

// The name a dataset is published under: its own name, less the suffix of the
// `detect.name` glob that recognised it, so `run1.zarr.zip` publishes as `run1`. Only a
// glob of the form `*<literal>` names a suffix; anything else leaves the name whole.
def datasetName(String name, Map detect) {
    def suffix = ((detect.name ?: []) as List)
        .findAll { glob -> glob.startsWith('*') && !glob.substring(1).contains('*') && !glob.contains('?') }
        .collect { glob -> glob.substring(1) }
        .findAll { s -> name.endsWith(s) && name.length() > s.length() }
        .max { s -> s.length() }
    return suffix ? name.substring(0, name.length() - suffix.length()) : name
}

// Depth-first walk. Greedy: a folder that classifies is a candidate and is not
// descended into, so a format that nests its own sub-outputs yields one result rather
// than several. A file is a candidate only for a type recognised by name (a store
// archive), and is never descended into. Written as recursion because the workflow
// language has no loops.
def collectFrom(dir, String at, List types, boolean recurse, Map listings) {
    def isFile = !dir.isDirectory()
    def type = classify(dir, types, listings, isFile)
    if( type ) {
        def parent = at.contains('/') ? at.substring(0, at.lastIndexOf('/') + 1) : ''
        def leaf = at.contains('/') ? at.substring(at.lastIndexOf('/') + 1) : at
        return [[leaf ? parent + datasetName(leaf, type.detect) : at, type.id, dir]]
    }
    if( isFile || !recurse ) return []
    return childNames(dir).sort().collectMany { name ->
        collectFrom(dir.resolve(name), at ? "${at}/${name}".toString() : name, types, recurse, listings)
    }
}

/** Datasets under `root` (data folders, or store files such as a `.zarr.zip`), each as
 * `[prefix, data_type_id, path]`.
 *
 * `prefix` is where the result is published: the caller's prefix for the root itself,
 * extended by the candidate's path relative to the root.
 *
 * With `recurse` false only `root` itself is tested, which is the "this is my data
 * folder" case rather than the "go and find them" one.
 */
def discoverCandidates(root, String prefix, List types, boolean recurse) {
    return collectFrom(root, prefix, types, recurse, [:])
}

/** The `companion_files` pairs `dir` leaves unsatisfied, as `[file, companion, means]`
 * maps — a file whose declared companion is not beside it.
 *
 * A reader that meets one of these reads the file anyway and quietly drops what the
 * companion carried (see the rule's `missing_means`), so nothing downstream can tell the
 * result from a complete one. Checking here is the only place that still can: the folder
 * is in hand, and the answer is a name comparison rather than a guess about the store the
 * reader went on to build.
 *
 * Suffix matching, not globbing, because that is what the reader does — spatialdata-io
 * derives a Xenium aligned image's alignment file by substituting one suffix for the
 * other on the same name — so the catalog cannot disagree with it about which two files
 * are a pair. One directory listing per candidate, uncached: this runs once per dataset,
 * not once per pattern.
 */
def missingCompanions(dir, List companions) {
    def names = childNames(dir)
    return companions.collectMany { rule ->
        return names.findAll { name -> name.endsWith(rule.suffix) }.sort().collect { name ->
            def stem = name.substring(0, name.length() - rule.suffix.length())
            return [file: name, companion: stem + rule.companion_suffix, means: rule.missing_means]
        }.findAll { pair -> !names.contains(pair.companion) }
    }
}
