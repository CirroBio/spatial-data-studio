// Cirro App Gallery client library (@cirrobio/gallery-client 0.1.0), built.
// Canonical source: the Cirro App Gallery repository, client/ (built to client/dist/cirro-gallery.js
// by `npm run build:client`). Copy the built file in unchanged, with its types in cirro-gallery-types/
// (client/dist/types/); to change it, change the canonical client and copy it again.

// client/src/client.ts
var PROTOCOL_VERSIONS = [1];
var GalleryError = class extends Error {
	code;
	constructor(code, message) {
		super(message);
		this.name = "GalleryError";
		this.code = code;
	}
};
var HELLO_TIMEOUT_MS = 15e3;
var MAX_ITEMS = 1e5;
var GalleryClient = class {
	endpoint;
	waiting = /* @__PURE__ */ new Map();
	prefix = Math.random().toString(36).slice(2, 10);
	nextId = 1;
	ready;
	contextP;
	constructor(endpoint) {
		this.endpoint = endpoint;
		endpoint.self.addEventListener("message", (event) => {
			const { data, source } = event;
			if (source !== endpoint.target || !data || data.cirro !== "response" || typeof data.id !== "string") return;
			const waiting = this.waiting.get(data.id);
			if (!waiting) return;
			this.waiting.delete(data.id);
			if (data.error) waiting.reject(new GalleryError(data.error.code ?? "failed", String(data.error.message ?? "The request failed.")));
			else waiting.resolve(data.result);
		});
	}
	async call(method, params = {}) {
		await this.hello();
		return this.send(method, params);
	}
	send(method, params) {
		const target = this.endpoint.target;
		if (!target) return Promise.reject(new GalleryError("not-in-gallery", "This app runs inside the Cirro App Gallery. Open it from the gallery."));
		const id = `${this.prefix}-${this.nextId++}`;
		return new Promise((resolve, reject) => {
			this.waiting.set(id, {
				resolve,
				reject
			});
			const from = typeof location !== "undefined" ? location.pathname : void 0;
			target.postMessage({
				cirro: "request",
				id,
				method,
				params,
				from
			}, "*");
		});
	}
	hello() {
		if (!this.ready) {
			this.ready = new Promise((resolve, reject) => {
				const timer = setTimeout(() => reject(new GalleryError("not-in-gallery", "The Cirro App Gallery did not answer. Open this app from the gallery.")), HELLO_TIMEOUT_MS);
				this.send("hello", { versions: PROTOCOL_VERSIONS }).then((v) => {
					clearTimeout(timer);
					resolve(v);
				}, (e) => {
					clearTimeout(timer);
					reject(e);
				});
			});
			this.ready.catch(() => {
				this.ready = void 0;
			});
		}
		return this.ready;
	}
	context() {
		if (!this.contextP) {
			this.contextP = this.call("context");
			this.contextP.catch(() => {
				this.contextP = void 0;
			});
		}
		return this.contextP;
	}
	async supports(method) {
		return (await this.context()).functions.includes(method);
	}
	listDatasets(params = {}) {
		return this.call("listDatasets", clean(params));
	}
	async listAllDatasets(params = {}) {
		const { max = MAX_ITEMS, ...rest } = params;
		return collect((cursor) => this.listDatasets({
			...rest,
			limit: 1e3,
			cursor
		}), max);
	}
	getDataset(ref) {
		return this.call("getDataset", clean({ ...ref }));
	}
	listFiles(params) {
		return this.call("listFiles", clean({ ...params }));
	}
	async listAllFiles(params) {
		const { max = MAX_ITEMS, ...rest } = params;
		return collect((cursor) => this.listFiles({
			...rest,
			limit: 1e3,
			cursor
		}), max);
	}
	async fileUrl(ref) {
		return (await this.call("fileUrl", clean({ ...ref }))).url;
	}
	async readText(ref, options) {
		return (await this.fetchFile(ref, options)).text();
	}
	async readJson(ref, options) {
		const text = await this.readText(ref, options);
		try {
			return JSON.parse(text);
		} catch {
			throw new GalleryError("failed", `${ref.path} is not JSON.`);
		}
	}
	async readBytes(ref, options) {
		return new Uint8Array(await (await this.fetchFile(ref, options)).arrayBuffer());
	}
	async readBlob(ref, options) {
		return (await this.fetchFile(ref, options)).blob();
	}
	async fetchFile(ref, options = {}) {
		const url = await this.fileUrl(ref);
		const headers = {};
		if (options.range) {
			const [start, end] = options.range;
			if (!Number.isInteger(start) || start < 0 || end !== void 0 && (!Number.isInteger(end) || end < start)) throw new GalleryError("failed", `Not a byte range: ${JSON.stringify(options.range)}`);
			headers.range = `bytes=${start}-${end ?? ""}`;
		}
		let res;
		try {
			res = await this.endpoint.fetch(url, {
				headers,
				signal: options.signal
			});
		} catch (e) {
			if (e?.name === "AbortError") throw e;
			throw new GalleryError("failed", `Could not read ${ref.path}.`);
		}
		if (res.status === 404) throw new GalleryError("not-found", `${ref.path} is not in the dataset.`);
		if (res.status === 403) throw new GalleryError("no-permission", `Not allowed to read ${ref.path}.`);
		if (!res.ok) throw new GalleryError("failed", `Reading ${ref.path} failed (HTTP ${res.status}).`);
		return res;
	}
	createDataset(dataset) {
		return this.call("createDataset", clean({ ...dataset }));
	}
	updateDataset(params) {
		return this.call("updateDataset", clean({ ...params }));
	}
	deleteDataset(ref) {
		return this.call("deleteDataset", clean({ ...ref }));
	}
	listProcesses(params = {}) {
		return this.call("listProcesses", clean({ ...params }));
	}
	getProcessParameters(processId) {
		return this.call("getProcessParameters", { processId });
	}
	runAnalysis(run) {
		return this.call("runAnalysis", clean({ ...run }));
	}
	getAnalysisStatus(ref) {
		return this.call("getAnalysisStatus", clean({ ...ref }));
	}
	getAnalysisLogs(ref) {
		return this.call("getAnalysisLogs", clean({ ...ref }));
	}
	stopAnalysis(ref) {
		return this.call("stopAnalysis", clean({ ...ref }));
	}
	pickDataset(options = {}) {
		return this.call("pickDataset", clean({ ...options }));
	}
	pickProject(options = {}) {
		return this.call("pickProject", clean({ ...options }));
	}
	embed(ref) {
		return this.call("embed", clean({ ...ref }));
	}
	openApp(ref) {
		return this.call("openApp", clean({ ...ref }));
	}
	openUrl(url) {
		return this.call("openUrl", { url });
	}
	openWorkspace(params) {
		return this.call("openWorkspace", clean({ ...params }));
	}
	listProjects() {
		return this.call("listProjects");
	}
	listShares(params = {}) {
		return this.call("listShares", clean({ ...params }));
	}
	sheets = {
		list: (params = {}) => this.call("sheets.list", clean({ ...params })),
		query: (sql, params = {}) => this.call("sheets.query", clean({
			sql,
			...params
		}))
	};
	storage = {
		get: (key) => this.call("storage.get", { key }),
		set: (key, value) => this.call("storage.set", {
			key,
			value
		}),
		remove: (key) => this.call("storage.remove", { key }),
		keys: () => this.call("storage.keys")
	};
};
function clean(params) {
	return Object.fromEntries(Object.entries(params).filter(([, v]) => v !== void 0 && v !== null));
}
async function collect(page, max) {
	const items = [];
	let cursor = null;
	do {
		const next = await page(cursor);
		items.push(...next.items);
		cursor = next.cursor;
	} while (cursor && items.length < max);
	return items.slice(0, max);
}
var shared;
function galleryWindow() {
	if (typeof window === "undefined") return null;
	let w = window;
	while (w.parent !== w) {
		w = w.parent;
		try {
			w.location.href;
		} catch {
			return w;
		}
	}
	return null;
}
function openLinksInGallery(client = getGallery(), doc = document) {
	const onClick = (event) => {
		if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey) return;
		const link = event.target?.closest?.("a[href]");
		if (!link || link.hasAttribute("download")) return;
		const url = new URL(link.href, doc.baseURI);
		if (url.protocol !== "https:" || url.origin === doc.location.origin) return;
		event.preventDefault();
		client.openUrl(url.href).catch((e) => {
			if (e.code !== "denied") throw e;
		});
	};
	doc.addEventListener("click", onClick);
	return () => doc.removeEventListener("click", onClick);
}
function getGallery() {
	if (!shared) shared = new GalleryClient({
		target: galleryWindow(),
		self: window,
		fetch: (input, init) => fetch(input, init)
	});
	return shared;
}
// client/src/text.ts
var ADVICE = {
	denied: {
		title: "Not allowed",
		advice: "You didn't allow this app to do this. To change your answer, use \"Allowed\" in the gallery's top bar, then try again."
	},
	"needs-login": {
		title: "Signed out",
		advice: "Your Cirro sign-in has ended. Sign in again in the gallery, then try again."
	},
	"no-permission": {
		title: "No access",
		advice: "Your Cirro account can't see this. A project admin can give you access."
	},
	"not-found": {
		title: "Not found",
		advice: "It may have been deleted or moved."
	},
	unsupported: {
		title: "Not available here",
		advice: "This gallery doesn't offer what the app asked for. It may be an older version of the gallery."
	},
	"not-in-gallery": {
		title: "Open this app from the Cirro App Gallery",
		advice: "The app reaches Cirro through the gallery, so it only works there."
	},
	failed: {
		title: "Something went wrong",
		advice: "Try again. If it keeps happening, tell the app's publisher what you were doing."
	}
};
function adviceFor(error) {
	const code = typeof error?.code === "string" ? error.code : "failed";
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	return {
		...ADVICE[code] ?? ADVICE.failed,
		code,
		message
	};
}
function list(attribute) {
	return (attribute ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}
function typeMatches(type, patterns) {
	return !patterns.length || patterns.some((p) => p.endsWith("*") ? type.startsWith(p.slice(0, -1)) : type === p);
}
function shortType(type) {
	const m = type.replace(/^process-/, "").match(/^(.*?)-(\d+(?:_\d+)*)$/);
	return m ? `${m[1]} ${m[2].replace(/_/g, ".")}` : type.replace(/^process-/, "");
}
function acceptMatches(path, accept) {
	const patterns = list(accept);
	if (!patterns.length) return true;
	const lower = path.toLowerCase();
	return patterns.some((p) => {
		const pattern = p.toLowerCase();
		if (pattern.startsWith(".")) return lower.endsWith(pattern);
		const regex = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
		return regex.test(lower) || regex.test(lower.split("/").pop());
	});
}
function formatBytes(bytes) {
	if (bytes === null || bytes === void 0 || !Number.isFinite(bytes)) return "";
	const units = [
		"B",
		"KB",
		"MB",
		"GB",
		"TB"
	];
	let value = bytes;
	let unit = 0;
	while (value >= 1024 && unit < units.length - 1) {
		value /= 1024;
		unit++;
	}
	return `${unit === 0 ? value : value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
function formatDate(iso) {
	if (!iso) return "";
	const date = new Date(iso);
	return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(void 0, {
		year: "numeric",
		month: "short",
		day: "numeric"
	});
}
// client/src/elements/shared.ts
var BASE_STYLE = `
:host {
  display: block;
  font-family: var(--cirro-font, inherit);
  color: var(--cirro-text, #050b26);
  --_accent: var(--cirro-accent, #0e7ca0);
  --_muted: var(--cirro-muted, #5c5d73);
  --_border: var(--cirro-border, #e0e0e0);
  --_surface: var(--cirro-surface, #ffffff);
  --_hover: var(--cirro-hover, rgba(14, 124, 160, 0.08));
  --_selected: var(--cirro-selected, rgba(14, 124, 160, 0.14));
  --_error: var(--cirro-error, #d64545);
  --_radius: var(--cirro-radius, 4px);
}
:host([hidden]) { display: none; }
* { box-sizing: border-box; }
button {
  font: inherit; color: var(--_accent); background: none; border: 1px solid currentColor;
  border-radius: var(--_radius); padding: 0.25em 0.75em; cursor: pointer;
}
button:hover { background: var(--_hover); }
button:focus-visible, input:focus-visible, [role="option"]:focus-visible { outline: 2px solid var(--_accent); outline-offset: 1px; }
.muted { color: var(--_muted); }
`;
var LIST_STYLE = `
.box { border: 1px solid var(--_border); border-radius: var(--_radius); background: var(--_surface); }
.top { display: flex; gap: 0.5em; align-items: center; padding: 0.5em; border-bottom: 1px solid var(--_border); }
.top label { font-weight: 600; white-space: nowrap; }
input[type="search"] {
  flex: 1; min-width: 0; font: inherit; color: inherit; padding: 0.3em 0.5em;
  border: 1px solid var(--_border); border-radius: var(--_radius); background: var(--_surface);
}
[role="listbox"] { list-style: none; margin: 0; padding: 0.25em 0; max-height: var(--cirro-list-height, 18em); overflow: auto; }
[role="option"] {
  display: flex; gap: 0.75em; align-items: baseline; justify-content: space-between;
  padding: 0.35em 0.75em; cursor: pointer;
}
[role="option"]:hover { background: var(--_hover); }
[role="option"][aria-selected="true"] { background: var(--_selected); box-shadow: inset 3px 0 0 var(--_accent); }
[role="option"][aria-disabled="true"] { cursor: default; opacity: 0.55; }
.name { overflow-wrap: anywhere; }
.meta { color: var(--_muted); font-size: 0.9em; white-space: nowrap; }
.foot { display: flex; gap: 0.75em; align-items: center; padding: 0.4em 0.75em; border-top: 1px solid var(--_border); color: var(--_muted); font-size: 0.9em; }
.foot:empty { display: none; }
.empty { padding: 0.75em; color: var(--_muted); }
`;
function el(tag, attrs = {}, ...children) {
	const node = document.createElement(tag);
	for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
	node.append(...children);
	return node;
}
var GalleryElement = class extends HTMLElement {
	own;
	get client() {
		return this.own ?? getGallery();
	}
	set client(client) {
		this.own = client;
	}
};
function listKeys(list, event, choose) {
	const options = [...list.querySelectorAll("[role=\"option\"]")];
	const at = options.indexOf(event.target);
	const go = (i) => options[Math.max(0, Math.min(options.length - 1, i))]?.focus();
	if (event.key === "ArrowDown") go(at + 1);
	else if (event.key === "ArrowUp") go(at - 1);
	else if (event.key === "Home") go(0);
	else if (event.key === "End") go(options.length - 1);
	else if ((event.key === "Enter" || event.key === " ") && at >= 0) choose(options[at]);
	else return;
	event.preventDefault();
}
// client/src/elements/notice.ts
var PICKER_NOTICE = "cirro-picker-notice";
var CirroNotice = class extends HTMLElement {
	value = null;
	root;
	constructor() {
		super();
		this.root = this.attachShadow({ mode: "open" });
		this.render();
	}
	static get observedAttributes() {
		return ["retry"];
	}
	attributeChangedCallback() {
		this.render();
	}
	get error() {
		return this.value;
	}
	set error(error) {
		this.value = error ?? null;
		this.render();
	}
	render() {
		const style = el("style", {}, `${BASE_STYLE}
      .notice { border: 1px solid var(--_error); border-left-width: 4px; border-radius: var(--_radius); padding: 0.6em 0.9em; background: var(--_surface); }
      .title { font-weight: 600; color: var(--_error); margin: 0 0 0.2em; }
      p { margin: 0.2em 0; }
      .detail { color: var(--_muted); font-size: 0.9em; overflow-wrap: anywhere; }
      button { margin-top: 0.4em; }`);
		if (this.value === null) {
			this.root.replaceChildren(style, el("style", {}, ":host { display: none; }"));
			return;
		}
		const { title, advice, code, message } = adviceFor(this.value);
		const box = el("div", {
			class: "notice",
			part: "notice",
			role: "alert",
			"data-code": code
		}, el("p", {
			class: "title",
			part: "title"
		}, title), el("p", { part: "advice" }, advice));
		if (message) box.append(el("p", {
			class: "detail",
			part: "detail"
		}, message));
		if (this.hasAttribute("retry")) {
			const retry = el("button", {
				type: "button",
				part: "retry"
			}, "Try again");
			retry.addEventListener("click", () => this.dispatchEvent(new CustomEvent("retry", {
				bubbles: true,
				composed: true
			})));
			box.append(retry);
		}
		this.root.replaceChildren(style, box);
	}
};
// client/src/elements/picker.ts
var AUTO_LOAD = 5e3;
var ListPicker = class extends GalleryElement {
	items = [];
	cursor = null;
	loading = false;
	generation = 0;
	selected = [];
	root;
	heading = el("label", {
		part: "label",
		for: "search"
	});
	search = el("input", {
		type: "search",
		id: "search",
		part: "search",
		autocomplete: "off"
	});
	notice = document.createElement(PICKER_NOTICE);
	list = el("ul", {
		role: "listbox",
		part: "list"
	});
	foot = el("div", {
		class: "foot",
		part: "footer",
		"aria-live": "polite"
	});
	connected = false;
	stale = false;
	ready() {
		return true;
	}
	unavailable(_item) {
		return null;
	}
	notReadyText() {
		return "";
	}
	constructor() {
		super();
		this.root = this.attachShadow({
			mode: "open",
			delegatesFocus: true
		});
		this.notice.setAttribute("retry", "");
		this.notice.addEventListener("retry", () => this.reload());
		this.search.addEventListener("input", () => this.renderList());
		this.list.addEventListener("click", (event) => {
			const option = event.target.closest("[role=\"option\"]");
			if (option) this.choose(option);
		});
		this.list.addEventListener("keydown", (event) => listKeys(this.list, event, (option) => this.choose(option)));
		this.foot.addEventListener("click", (event) => {
			if (event.target.closest("button")) this.loadMore();
		});
		this.root.append(el("style", {}, BASE_STYLE + LIST_STYLE), el("div", {
			class: "box",
			part: "box"
		}, el("div", {
			class: "top",
			part: "top"
		}, this.heading, this.search), this.notice, this.list, this.foot));
	}
	static get observedAttributes() {
		return [
			"label",
			"multiple",
			"placeholder"
		];
	}
	connectedCallback() {
		this.connected = true;
		this.renderChrome();
		if (this.stale || !this.items.length && !this.loading) this.reload();
	}
	disconnectedCallback() {
		this.connected = false;
	}
	attributeChangedCallback(name, before, after) {
		if (before === after) return;
		this.renderChrome();
		if (name === "multiple") {
			if (!this.multiple && this.selected.length > 1) this.selected = this.selected.slice(0, 1);
			this.renderList();
		} else if (this.loadsOn().includes(name)) {
			if (this.selected.length && this.items.length) {
				this.selected = [];
				this.dispatchEvent(new CustomEvent("change", {
					bubbles: true,
					composed: true,
					detail: { value: this.value }
				}));
			}
			if (this.connected) this.reload();
			else this.stale = true;
		} else if (this.filtersOn().includes(name)) this.renderList();
	}
	loadsOn() {
		return [];
	}
	filtersOn() {
		return [];
	}
	get multiple() {
		return this.hasAttribute("multiple");
	}
	get value() {
		const chosen = this.selected.map((k) => this.items.find((item) => this.key(item) === k)).filter((x) => x !== void 0);
		return this.multiple ? chosen : chosen[0] ?? null;
	}
	set value(value) {
		const keys = (value === null || value === void 0 ? [] : Array.isArray(value) ? value : [value]).map((v) => typeof v === "string" ? v : this.key(v));
		this.selected = this.multiple ? keys : keys.slice(0, 1);
		this.renderList();
	}
	reload() {
		this.stale = false;
		const generation = ++this.generation;
		this.items = [];
		this.cursor = null;
		this.notice.error = null;
		if (!this.ready()) {
			this.loading = false;
			this.renderList();
			return;
		}
		this.load(generation, AUTO_LOAD);
	}
	async loadMore() {
		if (this.loading || !this.cursor) return;
		await this.load(this.generation, this.items.length + AUTO_LOAD);
	}
	async load(generation, until) {
		this.loading = true;
		this.renderFoot();
		try {
			do {
				const page = await this.fetchPage(this.cursor);
				if (generation !== this.generation) return;
				this.items.push(...page.items);
				this.cursor = page.cursor;
				this.renderList();
			} while (this.cursor && this.items.length < until);
		} catch (e) {
			if (generation !== this.generation) return;
			this.notice.error = e;
		} finally {
			if (generation === this.generation) {
				this.loading = false;
				this.renderList();
				this.dispatchEvent(new CustomEvent("loaded", { detail: { count: this.items.length } }));
			}
		}
	}
	choose(option) {
		if (option.getAttribute("aria-disabled") === "true") return;
		const key = option.dataset.key;
		if (this.multiple) this.selected = this.selected.includes(key) ? this.selected.filter((k) => k !== key) : [...this.selected, key];
		else {
			if (this.selected[0] === key) return;
			this.selected = [key];
		}
		for (const o of this.list.querySelectorAll("[role=\"option\"]")) o.setAttribute("aria-selected", String(this.selected.includes(o.dataset.key)));
		this.dispatchEvent(new CustomEvent("change", {
			bubbles: true,
			composed: true,
			detail: { value: this.value }
		}));
	}
	renderChrome() {
		const label = this.getAttribute("label") ?? this.noun[1][0].toUpperCase() + this.noun[1].slice(1);
		this.heading.textContent = label;
		this.search.placeholder = this.getAttribute("placeholder") ?? `Search ${this.noun[1]}`;
		this.list.setAttribute("aria-label", label);
		this.list.setAttribute("aria-multiselectable", String(this.multiple));
	}
	renderList() {
		const query = this.search.value.trim().toLowerCase();
		const shown = this.items.filter((item) => this.shown(item));
		const matching = query ? shown.filter((item) => this.searchText(item).toLowerCase().includes(query)) : shown;
		const options = matching.map((item, i) => {
			const key = this.key(item);
			const reason = this.unavailable(item);
			const option = el("li", {
				role: "option",
				part: "option",
				tabindex: i === 0 ? "0" : "-1",
				"aria-selected": String(this.selected.includes(key)),
				"data-key": key
			});
			if (reason) {
				option.setAttribute("aria-disabled", "true");
				option.title = reason;
			}
			this.renderOption(item, option);
			return option;
		});
		const first = options.find((o) => o.getAttribute("aria-selected") === "true");
		if (first) {
			options.forEach((o) => o.setAttribute("tabindex", "-1"));
			first.setAttribute("tabindex", "0");
		}
		if (!options.length && !this.loading && !this.notice.error) {
			const text = !this.ready() ? this.notReadyText() : query ? `No ${this.noun[1]} match "${this.search.value.trim()}".` : `No ${this.noun[1]} here.`;
			this.list.replaceChildren(el("li", {
				class: "empty",
				part: "empty"
			}, text));
		} else this.list.replaceChildren(...options);
		this.renderFoot(shown.length, matching.length);
	}
	renderFoot(shown, matching) {
		if (this.loading) {
			this.foot.replaceChildren(`Loading ${this.noun[1]}…`);
			return;
		}
		if (!this.ready() || shown === void 0 || this.notice.error) {
			this.foot.replaceChildren();
			return;
		}
		const count = (n) => `${n.toLocaleString()} ${n === 1 ? this.noun[0] : this.noun[1]}`;
		const parts = [matching === shown ? count(shown) : `${matching.toLocaleString()} of ${count(shown)}`];
		if (this.cursor) {
			parts.push(" · more not loaded yet ");
			parts.push(el("button", {
				type: "button",
				part: "more"
			}, "Load more"));
		}
		this.foot.replaceChildren(...parts);
	}
};
// client/src/elements/dataset-picker.ts
var CirroDatasetPicker = class extends ListPicker {
	noun = ["dataset", "datasets"];
	static get observedAttributes() {
		return [
			...super.observedAttributes,
			"project-id",
			"type",
			"exclude-type",
			"tag",
			"any-status",
			"include-apps"
		];
	}
	loadsOn() {
		return ["project-id"];
	}
	filtersOn() {
		return [
			"type",
			"exclude-type",
			"tag",
			"any-status",
			"include-apps"
		];
	}
	key(d) {
		return d.id;
	}
	fetchPage(cursor) {
		return this.client.listDatasets({
			projectId: this.getAttribute("project-id") ?? void 0,
			limit: 1e3,
			cursor
		});
	}
	shown(d) {
		if (!this.hasAttribute("include-apps") && d.tags.includes("cirro-app")) return false;
		const tags = list(this.getAttribute("tag"));
		if (tags.length && !d.tags.some((t) => tags.includes(t))) return false;
		const excluded = list(this.getAttribute("exclude-type"));
		if (excluded.length && typeMatches(d.type, excluded)) return false;
		return typeMatches(d.type, list(this.getAttribute("type")));
	}
	unavailable(d) {
		if (this.hasAttribute("any-status") || d.status === "COMPLETED") return null;
		return `This dataset is ${d.status.toLowerCase()}, so its files may not be ready.`;
	}
	searchText(d) {
		return [
			d.name,
			d.type,
			d.id,
			d.description,
			...d.tags
		].join(" ");
	}
	renderOption(d, option) {
		const status = d.status === "COMPLETED" ? "" : ` · ${d.status.toLowerCase()}`;
		option.append(el("span", {
			class: "name",
			part: "name"
		}, d.name), el("span", {
			class: "meta",
			part: "meta",
			title: d.type
		}, `${shortType(d.type)} · ${formatDate(d.createdAt)}${status}`));
	}
};
// client/src/elements/file-picker.ts
var CirroFilePicker = class extends ListPicker {
	noun = ["file", "files"];
	static get observedAttributes() {
		return [
			...super.observedAttributes,
			"dataset-id",
			"project-id",
			"accept"
		];
	}
	get datasetId() {
		return this.getAttribute("dataset-id");
	}
	set datasetId(id) {
		if (id) this.setAttribute("dataset-id", id);
		else this.removeAttribute("dataset-id");
	}
	loadsOn() {
		return ["dataset-id", "project-id"];
	}
	filtersOn() {
		return ["accept"];
	}
	ready() {
		return !!this.datasetId;
	}
	notReadyText() {
		return "Choose a dataset first.";
	}
	key(f) {
		return f.path;
	}
	fetchPage(cursor) {
		return this.client.listFiles({
			datasetId: this.datasetId,
			projectId: this.getAttribute("project-id") ?? void 0,
			limit: 1e3,
			cursor
		});
	}
	shown(f) {
		return acceptMatches(f.path, this.getAttribute("accept"));
	}
	searchText(f) {
		return f.path;
	}
	renderOption(f, option) {
		const slash = f.path.lastIndexOf("/");
		const name = el("span", {
			class: "name",
			part: "name"
		});
		if (slash >= 0) name.append(el("span", {
			class: "muted",
			part: "folder"
		}, f.path.slice(0, slash + 1)));
		name.append(f.path.slice(slash + 1));
		option.append(name, el("span", {
			class: "meta",
			part: "meta"
		}, formatBytes(f.size)));
	}
};
// client/src/index.ts
var VERSION = "0.1.0";
var gallery = typeof window !== "undefined" ? getGallery() : void 0;
var call = (method, params) => gallery.call(method, params);
var ELEMENTS = [
	["cirro-notice", CirroNotice],
	[PICKER_NOTICE, class extends CirroNotice {}],
	["cirro-dataset-picker", CirroDatasetPicker],
	["cirro-file-picker", CirroFilePicker]
];
if (typeof customElements !== "undefined") {
	for (const [name, element] of ELEMENTS) if (!customElements.get(name)) customElements.define(name, element);
}
export { CirroDatasetPicker, CirroFilePicker, CirroNotice, GalleryClient, GalleryError, PROTOCOL_VERSIONS, VERSION, acceptMatches, adviceFor, call, formatBytes, formatDate, gallery, getGallery, openLinksInGallery, shortType, typeMatches };
