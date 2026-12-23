#!/usr/bin/env nextflow

nextflow.enable.dsl = 2

// The repo's single workflow entrypoint. Point it at a folder (or several), and it
// finds the spatial datasets inside, loads each with the right reader, runs that data
// type's preprocessing recipes, and publishes the results in a tree mirroring where
// they were found — plus a MultiQC report over the whole run and a browsable viewer.
//
// No part of this file knows about any particular data type. Recognition patterns,
// reader names, recipes and which parameters apply to which type all come from
// data_types.json (schema: data_types.schema.json); parameters are described in
// nextflow_schema.json. Adding a format is an edit to those files.
//
// Dependencies are installed at runtime with uv, so there is no image to build.

include { discoverCandidates ; missingCompanions } from './modules/discovery.nf'

/** `value` as the body of a single-quoted shell word.
 *
 * Most of what the task scripts interpolate is data, not shell: a candidate's prefix
 * and out_dir are discovered folder names (or keys of a --input mapping), and a staged
 * input carries the folder's own name. A dataset called  a'$(curl attacker)'b  would
 * otherwise close the quote and run in the task container. Closing and reopening the
 * quote around each embedded quote leaves the value byte-identical to the command.
 */
def shellQuote(value) {
    return value.toString().replace("'", "'\\''")
}

/** `prefix` as a published path: accents dropped, any other non-ASCII run replaced by '-'.
 *
 * Prefixes come from folder names and --input keys, which may be any Unicode, but the
 * head job's JVM can run without a UTF-8 locale, and then Nextflow cannot encode such a
 * path when it collects a task's outputs ("Malformed input or input contains unmappable
 * characters") — the task's work is lost after it succeeded. The unchanged prefix is
 * still each dataset's name everywhere a name is shown.
 */
def asciiPath(String prefix) {
    return java.text.Normalizer.normalize(prefix, java.text.Normalizer.Form.NFKD)
        .replaceAll('\\p{M}+', '')
        .replaceAll('[^\\x20-\\x7E]+', '-')
}

/** Whether ANALYSE's last attempt wrote `checkpoint`, by its `[ok] saved` line in the
 * results.log beside it. Any other file is not a checkpoint and is kept.
 *
 * AWS Batch can run a task's job a second time in the same S3 work directory (a spot
 * instance reclaimed mid-upload). Each attempt stages out what it wrote without
 * removing what an earlier attempt left there, and a checkpoint is named by a hash of
 * its content, which differs between attempts, so the output glob would pick up both.
 * results.log has a fixed name and is rewritten from empty by every attempt.
 */
def savedByLastAttempt(Path checkpoint) {
    if( !checkpoint.name.endsWith('.zarr.zip') ) return true
    def results_log = checkpoint.resolveSibling('results.log')
    return results_log.exists() && results_log.readLines().any { line ->
        line.startsWith('[ok] saved ') && line.contains("/${checkpoint.name} (")
    }
}

process ANALYSE {
    tag "${prefix} (${spec.label})"
    container params.analysis_container

    // Everything this candidate produces is already laid out under out/ exactly as it
    // should be published, so publishing is a straight copy with the wrapper stripped.
    publishDir "${params.outdir}/results", mode: 'copy', pattern: 'out/**',
               saveAs: { f ->
                   savedByLastAttempt(task.workDir.resolve(f))
                       ? f.toString().tokenize('/').drop(1).join('/') : null
               }

    input:
    tuple val(prefix), val(spec), path(data_dir)
    // The whole backend/ tree (cli.py + app/, which carries the recipes) is needed at
    // runtime; stage it so cli.py and its `app` package resolve on any executor.
    path backend
    path metrics_script

    output:
    // The log is always written, so this never comes back empty — a candidate that
    // failed to load publishes its log and nothing else.
    path 'out/**', emit: published
    tuple val(prefix), path("${spec.out_dir}/results-*.sdata.zarr.zip"), optional: true, emit: checkpoint
    path '*_mqc.json', emit: metrics

    script:
    def recipe_args = spec.recipes
        .collect { recipe -> "--recipe '${shellQuote(backend)}/app/recipes/${shellQuote(recipe)}'" }
        .join(' \\\n        ')
    def reader_params_arg = spec.reader_params_json
        ? "--reader-params '${shellQuote(spec.reader_params_json)}'" : ''
    // How the published checkpoint opens in the viewer. The display the app builds when
    // the object is first read predates every recipe, so it cannot colour by a column
    // the analysis is about to write.
    def color_by_arg = spec.display_color_by
        ? "--display-color-by '${shellQuote(spec.display_color_by)}'" : ''
    def render_mode_arg = spec.display_render_mode
        ? "--display-render-mode '${shellQuote(spec.display_render_mode)}'" : ''
    // A companion the reader wanted and did not find goes at the TOP of this dataset's own
    // log, above the load that is about to do without it — the load itself says nothing,
    // so a reader who scrolls to the end of a clean log would conclude all was well. The
    // same count reaches the report below, since a run of hundreds of datasets is read by
    // its table, not by opening every log.
    def unplaced_lines = spec.unplaced.collect { pair ->
        "WARN: ${pair.file} has no ${pair.companion} beside it; without it ${pair.means}."
    }
    def unplaced_log = unplaced_lines
        ? "printf '%s\\n' " + (unplaced_lines + ['Add the missing file(s) to the data folder and re-run to place these images.', ''])
            .collect { line -> "'${shellQuote(line)}'" }.join(' ') +
          " > '${shellQuote(spec.out_dir)}/results.log'"
        : ": > '${shellQuote(spec.out_dir)}/results.log'"
    // Two statements rather than an `&&` chain: `set -e` does not abort on the left
    // operand of `&&`, so a chain would let a failed install fall through to a
    // confusing ImportError several minutes later instead of stopping here.
    // `os_packages` is the one value deliberately left unquoted: it is a list of package
    // names for apt-get and needs the shell's word splitting.
    // Error-Mode: apt-get update otherwise reports an index it could not fetch as success.
    def os_setup = params.os_packages
        ? "retry apt-get -o APT::Update::Error-Mode=any update\n" +
          "    retry apt-get install -y --no-install-recommends ${params.os_packages}"
        : 'true'
    """
    # Every task installs over the network, and a failed install stops the run. apt-get
    # and uv give up within seconds of a mirror or index going down.
    retry() {
        for wait_s in 30 60 120; do
            "\$@" && return
            echo "WARN: '\$*' failed; trying again in \$wait_s s" >&2
            sleep "\$wait_s"
        done
        "\$@"
    }
    ${os_setup}

    mkdir -p '${shellQuote(spec.out_dir)}'
    ${unplaced_log}

    # Keep the session's working set (unpacked stores, raster tiles) on the work
    # filesystem rather than the container's /tmp, and let admission control see the
    # memory this task was actually given.
    mkdir -p .sds-work
    export SDS_WORK_DIR="\$PWD/.sds-work"
    export SDS_CONTAINER_MEM_MB=${task.memory.toMega()}
    # Docker and AWS Batch pass a task's cpus as a scheduling weight, not a limit, so the
    # app and the libraries would otherwise start a thread for every core of the host.
    export SDS_CONTAINER_CPUS=${task.cpus}
    export OMP_NUM_THREADS=${task.cpus} NUMBA_NUM_THREADS=${task.cpus} DASK_NUM_WORKERS=${task.cpus}
    export MPLBACKEND=Agg

    # Isolated venv with pinned deps (squidpy requires Python 3.11; not 3.13+).
    # uv discovers ./.venv automatically for the subsequent pip install.
    uv venv --python 3.11
    retry uv pip install -r '${shellQuote(backend)}/requirements.txt'

    # Reading is the part allowed to fail: a folder can look like a data type and still be
    # truncated, mis-exported or unreadable. Its log is published and the run carries on
    # with the other candidates, rather than one bad folder in a thousand aborting the
    # sweep. A broken venv above is not caught — that is the environment failing, not the
    # data — and neither is rc 137, which cli.py returns when the OS killed its compute
    # worker (in practice the OOM killer): the task fails so nextflow.config can retry it
    # with more memory. An individual recipe step that fails otherwise does not reach
    # here at all: cli.py keeps it in the checkpoint's history as `failed` with its log
    # and runs the rest, so rc is 0 and the metrics below report the dataset as `partial`.
    set +e
    .venv/bin/python '${shellQuote(backend)}/cli.py' \\
        --parser '${shellQuote(spec.reader)}' \\
        --input '${shellQuote(data_dir)}' \\
        ${recipe_args} \\
        --recipe-params '${shellQuote(spec.recipe_params_json)}' \\
        --lowres-max-image-mb '${shellQuote(params.lowres_max_image_mb)}' \\
        --output '${shellQuote(spec.out_dir)}' \\
        --name results \\
        --lowres-name lowres \\
        --session-name '${shellQuote(prefix)}' \\
        ${reader_params_arg} \\
        ${color_by_arg} \\
        ${render_mode_arg} 2>&1 | tee -a '${shellQuote(spec.out_dir)}/results.log'
    rc=\${PIPESTATUS[0]}
    set -e
    if [ "\$rc" -eq 137 ]; then
        exit 137
    fi

    # cli.py names each checkpoint `<base>-<content hash>.sdata.zarr.zip`, so the hash
    # asserts the bytes on the next load; only the base is ours to choose.
    if [ "\$rc" -eq 0 ]; then
        .venv/bin/python '${shellQuote(metrics_script)}' \\
            --sample '${shellQuote(prefix)}' \\
            --data-type '${shellQuote(spec.id)}' \\
            --status ok \\
            --checkpoint '${shellQuote(spec.out_dir)}'/results-*.sdata.zarr.zip \\
            --source-dir '${shellQuote(data_dir)}' \\
            --run-metrics '${shellQuote(spec.run_metrics_json)}' \\
            --images-unplaced ${spec.unplaced.size()} \\
            --cluster-key '${shellQuote(params.cluster_key)}' \\
            --neighborhood-key '${shellQuote(params.neighborhood_key)}'
    else
        echo 'WARN: ${shellQuote(prefix)} (${shellQuote(spec.id)}) failed; see ${shellQuote(spec.out_dir.substring('out/'.length()))}/results.log' >&2
        .venv/bin/python '${shellQuote(metrics_script)}' \\
            --sample '${shellQuote(prefix)}' \\
            --data-type '${shellQuote(spec.id)}' \\
            --images-unplaced ${spec.unplaced.size()} \\
            --status failed
    fi
    """
}

process MULTIQC {
    container params.multiqc_container

    publishDir "${params.outdir}/multiqc", mode: 'copy'

    input:
    path 'sections/*'
    path multiqc_config

    output:
    path 'multiqc_report.html'
    path 'multiqc_report_data'   // MultiQC names the data dir after --filename

    script:
    def title = shellQuote(params.title)
    """
    multiqc --config ${multiqc_config} \\
        --title '${title}' \\
        --filename multiqc_report.html \\
        --outdir . \\
        sections
    """
}

process PUBLISH_VIEWER {
    container params.analysis_container

    // Published file by file rather than as one directory: the checkpoints and the
    // MultiQC report land in this same tree, and publishing a directory replaces the
    // target instead of merging into it.
    publishDir params.outdir, mode: 'copy',
               saveAs: { f -> f.toString().tokenize('/').drop(1).join('/') }

    input:
    path viewer_dist
    val  manifest

    output:
    path 'site/**'

    script:
    // index.json is what turns a folder of checkpoints into a browsable serverless
    // deployment (DESIGN §14.3). The SPA sits at the publish root so that `results/…`
    // paths resolve from it; serving the whole outdir therefore renders the run.
    // Sorted so the listing order does not depend on which task finished first.
    def entries = manifest
        .collect { prefix, path -> [prefix: prefix, path: "results/${path}".toString(),
                                    lowres: path.tokenize('/').last().startsWith('lowres-')] }
        .sort { a, b -> (a.prefix <=> b.prefix) ?: ((a.lowres ? 1 : 0) <=> (b.lowres ? 1 : 0)) }
        .collect { e -> e.lowres
            ? [path: e.path, label: "${e.prefix} (low-res image)".toString(),
               description: 'The same analysis with the image pyramid capped: a much ' +
                            'smaller file that renders everything but the deepest zoom.']
            : [path: e.path, label: e.prefix] }
    def index_json = groovy.json.JsonOutput.prettyPrint(
        groovy.json.JsonOutput.toJson([title: params.title, checkpoints: entries]))
    """
    mkdir site
    if [ -d ${viewer_dist} ]; then
        cp -RL ${viewer_dist}/. site/
    else
        tar -xzf ${viewer_dist} -C site
    fi
    cat > site/index.json <<'INDEX_JSON'
${index_json}
INDEX_JSON
    """
}

// ---------------------------------------------------------------------------
// Catalog and input plumbing. Generic: the only thing these read out of the
// catalog is structure the schema guarantees.
// ---------------------------------------------------------------------------

/** Parse a .json/.yaml/.yml file into a Map/List. */
def parseStructured(path) {
    def text = path.text
    return path.name.toLowerCase().endsWith('.json')
        ? new groovy.json.JsonSlurper().parseText(text)
        : new org.yaml.snakeyaml.Yaml().load(text)
}

/** `--input` as a list of `[output_prefix, root]`.
 *
 * A directory is one unnamed root: prefixes are then relative to it, so the layout
 * does not change when the same tree is passed by a different path. A .json/.yaml file
 * is an object of `output prefix -> root`, which is how several unrelated locations
 * (possibly on different storage) are processed into one organised output tree.
 */
def inputRoots(String spec) {
    def entry = file(spec)
    if( entry.isDirectory() ) return [['', entry]]
    if( !entry.exists() ) error "--input does not exist: ${spec}"
    def mapping = parseStructured(entry)
    if( !(mapping instanceof Map) || !mapping )
        error "--input file ${spec} must hold an object of \"output prefix\": \"folder\" pairs"
    return mapping.collect { prefix, root ->
        def dir = file(root.toString())
        if( !dir.exists() ) error "--input entry '${prefix}' points at a missing folder: ${root}"
        [prefix.toString().replaceAll('^/+', '').replaceAll('/+$', ''), dir]
    }
}

/** The recipe-parameter values that apply to one data type: every common parameter
 *  whose `applies_to` names it, under each recipe-parameter name it fills. */
def recipeParamsFor(Map catalog, String typeId) {
    def values = [:]
    catalog.common_params.each { name, param ->
        if( !param.applies_to.contains(typeId) ) return
        param.recipe_params.each { target -> values[target] = params[name] }
    }
    return values
}

/** The reader kwargs for one data type: its fixed `reader_params`, with each
 *  `reader_params_from` entry filled from its workflow parameter when that is set. */
def readerParamsFor(Map type) {
    def values = [:] + (type.reader_params ?: [:])
    (type.reader_params_from ?: [:]).each { kwarg, name ->
        if( params[name] ) values[kwarg] = params[name]
    }
    return values
}

/** Stop the run when it published too little to call a success.
 *
 * ANALYSE turns a dataset that cannot be read into a published log and a `failed` row in
 * the report, and exits 0 so one bad folder does not abort a sweep. Left there, a run in
 * which every dataset failed would still succeed and publish a viewer listing nothing.
 * Every dataset failing always stops the run; some failing does with
 * --fail_on_dataset_error, and is otherwise a warning. Runs before PUBLISH_VIEWER, so a
 * stopped run publishes no viewer.
 */
def requireCheckpoints(List manifest, List datasets) {
    def produced = manifest.collect { entry -> entry[0] } as Set
    def missing = datasets.findAll { name -> !produced.contains(name) }.sort()
    if( !missing ) return
    def summary = "${missing.size()} of ${datasets.size()} dataset(s) produced no checkpoint; " +
                  "each one's log says why: " +
                  missing.collect { name -> "results/${asciiPath(name)}/results.log" }.join(', ')
    if( missing.size() < datasets.size() && !params.fail_on_dataset_error ) {
        log.warn summary
        return
    }
    error summary
}

workflow {
    if( !params.input ) error "Missing --input (a data folder, or a .json/.yaml file of prefix -> folder)"

    def catalog = parseStructured(file(params.catalog))
    def wanted = params.data_types
        ? params.data_types.toString().tokenize(',').collect { t -> t.trim() }.findAll { t -> t }
        : null
    def known = catalog.data_types.collect { type -> type.id }
    def unknown = wanted ? wanted.findAll { t -> !known.contains(t) } : []
    if( unknown ) error "--data_types names unknown type(s) ${unknown.join(', ')}; known: ${known.join(', ')}"
    def types = wanted ? catalog.data_types.findAll { type -> wanted.contains(type.id) } : catalog.data_types

    // Discovery runs here rather than in a task: Nextflow's own file() reaches s3://,
    // gs:// and az:// with the credentials the executor already has, so a root can live
    // anywhere without this workflow shipping a storage client of its own.
    def candidates = inputRoots(params.input.toString())
        .collectMany { prefix, root -> discoverCandidates(root, prefix, types, params.recurse as boolean) }
    if( !candidates )
        error "no data folders found under --input ${params.input}. Looked for: " +
              "${types.collect { type -> type.id }.join(', ')}" +
              (params.recurse ? '' : ' (--recurse is off, so only the root folders themselves were tested)')

    def byType = candidates.countBy { candidate -> candidate[1] }
    log.info "Found ${candidates.size()} dataset(s): " +
             byType.collect { id, n -> "${n} ${id}" }.sort().join(', ')

    def work = candidates.collect { prefix, typeId, dir ->
        def type = catalog.data_types.find { t -> t.id == typeId }
        def at = prefix ?: dir.name       // a bare root that is itself the dataset
        def reader_params = readerParamsFor(type)
        tuple(at, [
            id              : typeId,
            label           : type.label,
            reader          : type.reader,
            // Each dataset owns a folder named for where it was found, holding
            // results-<hash>.sdata.zarr.zip, its lowres-<hash> copy, plots/ and results.log.
            out_dir         : "out/${asciiPath(at)}".toString(),
            recipes         : params.preprocess ? type.recipes : [],
            // The colour column is one the recipes write, so it only exists when they ran.
            display_color_by   : params.preprocess && type.display?.color_by_param
                ? "obs:${params[type.display.color_by_param]}".toString() : null,
            display_render_mode: type.display?.render_mode,
            recipe_params_json : groovy.json.JsonOutput.toJson(recipeParamsFor(catalog, typeId)),
            reader_params_json : reader_params ? groovy.json.JsonOutput.toJson(reader_params) : null,
            // Files the reader will read without what it needs to interpret them (an
            // aligned image with no alignment matrix). Resolved here, where the folder
            // is still in hand — the store the reader goes on to build carries no trace
            // of the difference.
            unplaced           : type.companion_files
                ? missingCompanions(dir, type.companion_files) : [],
            run_metrics_json   : groovy.json.JsonOutput.toJson(type.run_metrics ?: [:]),
        ], dir)
    }

    // The viewer lists each dataset under its own name, not its ASCII folder, so two
    // names that fold to one folder would overwrite each other's results.
    def names_by_folder = work.groupBy { entry -> entry[1].out_dir.substring('out/'.length()) }
        .collectEntries { folder, entries -> [folder, entries.collect { entry -> entry[0] }] }
    def clashes = names_by_folder.findAll { _folder, names -> names.size() > 1 }
    if( clashes )
        error "datasets would publish to the same folder once their names are made ASCII: " +
              clashes.collect { folder, names -> "${names.join(' and ')} -> ${folder}" }.join('; ') +
              ". Rename one of each, or give them distinct --input keys."

    // Said once, up front, on the run's own console: each dataset's log carries the detail
    // but nobody opens hundreds of them, and this is the one defect here that leaves a
    // published result looking entirely healthy.
    def unplaced = work.findAll { entry -> entry[1].unplaced }
    if( unplaced )
        log.warn "${unplaced.sum { entry -> entry[1].unplaced.size() }} image(s) in " +
                 "${unplaced.size()} dataset(s) have no alignment file beside them and will " +
                 "be placed at identity, so cells will not line up with them: " +
                 "${unplaced.collect { entry -> entry[0] }.sort().join(', ')}. Each dataset's " +
                 "results.log names the file that is missing."

    // A built SPA is the one input this workflow does not produce: the repo builds it
    // once (`npm ci && npm run build`) for the docs site and the Docker image alike, and
    // CI attaches that build to each release as viewer-dist.tar.gz, which is the default.
    // Either form works here; only a local one can be checked before the run, since a
    // remote archive is fetched when PUBLISH_VIEWER stages it.
    def viewer_dist = file(params.viewer_dist)
    def viewer_is_remote = params.viewer_dist.toString().contains('://')
    if( !viewer_is_remote && !(viewer_dist.isDirectory()
                                   ? viewer_dist.resolve('index.html').exists()
                                   : viewer_dist.exists()) )
        error "no built viewer at ${viewer_dist}. Build one with `npm ci && npm run build` " +
              "at the repo root (writes frontend/dist), or point --viewer_dist at a " +
              "viewer-dist.tar.gz from a release."

    ANALYSE(
        channel.fromList(work),
        file(params.backend),
        file("${projectDir}/bin/dataset_metrics.py"),
    )

    MULTIQC(
        ANALYSE.out.metrics.collect(),
        file("${projectDir}/multiqc_config.yml"),
    )

    PUBLISH_VIEWER(
        viewer_dist,
        // The full checkpoint and its low-res copy are separate entries in the listing.
        ANALYSE.out.published
            .flatten()
            .filter { f -> f.name.endsWith('.zarr.zip') && savedByLastAttempt(f) }
            .map { f -> f.toString() }
            .map { f ->
                def rel = f.substring(f.indexOf('/out/') + '/out/'.length())
                // Both checkpoints of a dataset sit in its own folder, so the folder
                // names the dataset and the file name says which of the two it is.
                [names_by_folder[rel.substring(0, rel.lastIndexOf('/'))][0], rel]
            }
            .toList()
            .map { entries -> requireCheckpoints(entries, work.collect { entry -> entry[0] }); entries },
    )
}
