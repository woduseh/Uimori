const FLAG_RUN_VAR = 1;
const FLAG_RM_VAR = 2;
const FLAG_DETERMINISTIC = 4;
const FLAG_VISUALIZE = 8;
const FLAG_COMPAT = 16;
const FLAG_DEPTH = 32;
const FLAG_ALLOC = 64;

const STATUS_BORROWED = 0;
const STATUS_OWN_UTF8 = 1;
const STATUS_OWN_WTF8 = 2;
const STATUS_ERR = 3;

const TEXT_KEYS = [
	/*  0 */ "userName",
	/*  1 */ "persona",
	/*  2 */ "charName",
	/*  3 */ "charId",
	/*  4 */ "personality",
	/*  5 */ "description",
	/*  6 */ "scenario",
	/*  7 */ "exampleMsg",
	/*  8 */ "chatId",
	/*  9 */ "authorNote",
	/* 10 */ "currentRole",
	/* 11 */ "defaultRole",
	/* 12 */ "greeting",
	/* 13 */ "greetingIndex",
	/* 14 */ "mainPrompt",
	/* 15 */ "jailbreak",
	/* 16 */ "globalNote",
	/* 17 */ "triggerId",
	/* 18 */ "version",
	/* 19 */ "platform",
	/* 20 */ "hostLanguage",
	/* 21 */ "browserLanguage",
	/* 22 */ "screenWidth",
	/* 23 */ "screenHeight",
	/* 24 */ "maxContext",
	/* 25 */ "modelFullName",
	/* 26 */ "modelShortName",
	/* 27 */ "modelInternalId",
	/* 28 */ "mainModel",
	/* 29 */ "auxModel",
	/* 30 */ "modelFormat",
	/* 31 */ "modelProvider",
	/* 32 */ "modelTokenizer",
] as const;
const BOOL_KEYS = [
	/* 0 */ "isGroup",
	/* 1 */ "isGreeting",
	/* 2 */ "jailbreakOn",
	/* 3 */ "canPrefill",
	/* 4 */ "isCharGroup",
	/* 5 */ "isMobile",
] as const;
const LIST_KEYS = [
	/* 0 */ "messages",
	/* 1 */ "messageTexts",
	/* 2 */ "messageRoles",
	/* 3 */ "emotions",
	/* 4 */ "displays",
	/* 5 */ "assets",
	/* 6 */ "charLorebooks",
	/* 7 */ "chatLorebooks",
	/* 8 */ "moduleLorebooks",
] as const;

const MSG_TIME_NONE = 0;
const MSG_TIME_EMPTY = 1;
const MSG_TIME_SOME = 2;

const g_enc: TextEncoder = new TextEncoder();
const g_dec: TextDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

const g_imports: WebAssembly.Imports = {
	env: {
		get_text(key: number): number {
			const k = TEXT_KEYS[key];
			return k === undefined ? -1 : pushOpt(host().getText(k, g_args));
		},

		get_bool(key: number): number {
			const k = BOOL_KEYS[key];
			return k !== undefined && host().getBool(k, g_args) ? 1 : 0;
		},

		get_list_item(key: number, at: number): number {
			const k = LIST_KEYS[key];
			return k === undefined ? -1 : pushOpt(host().getListItem(k, at, g_args));
		},

		get_list_len(key: number): number {
			const k = LIST_KEYS[key];
			return k === undefined ? -1 : (host().getListLen(k, g_args) ?? -1);
		},

		set_chat_var(kp: number, kl: number, vp: number, vl: number, wf: number): void {
			host().setChatVar(
				pull(kp, kl, (wf & 1) === 0),
				pullOpt(vp, vl, (wf & 2) === 0),
				g_args,
			);
		},

		get_chat_var(kp: number, kl: number, wf: number): number {
			return pushOpt(host().getChatVar(pull(kp, kl, wf === 0), g_args));
		},

		get_global_var(kp: number, kl: number, wf: number): number {
			return pushOpt(host().getGlobalVar(pull(kp, kl, wf === 0), g_args));
		},

		get_curr_index(): number {
			return host().getCurrIndex(g_args) ?? -1;
		},

		get_last_msg(rp: number, rl: number, end: number, wf: number): number {
			return host().getLastMsg(pull(rp, rl, wf === 0), end, g_args) ?? -1;
		},

		get_msg_time(at: number, out: number): number {
			const time = host().getMsgTime(at, g_args);
			if (time === undefined) {
				return MSG_TIME_NONE;
			}
			if (time === null) {
				return MSG_TIME_EMPTY;
			}
			new DataView(instance().memory.buffer).setFloat64(out, time, true);
			return MSG_TIME_SOME;
		},

		is_module_enabled(np: number, nl: number, wf: number): number {
			return host().isModuleEnabled(pullOpt(np, nl, wf === 0), g_args) ? 1 : 0;
		},

		get_module_asset(np: number, nl: number, at: number, wf: number): number {
			return pushOpt(host().getModuleAsset(pullOpt(np, nl, wf === 0), at, g_args));
		},

		get_module_asset_len(np: number, nl: number, wf: number): number {
			return host().getModuleAssetLen(pullOpt(np, nl, wf === 0), g_args) ?? -1;
		},

		to_locale_time(time: number): number {
			const h = host();
			return push(
				h.toLocaleTime
					? h.toLocaleTime(time, g_args)
					: new Date(time).toLocaleTimeString(),
				true,
			);
		},

		to_locale_date(time: number): number {
			const h = host();
			return push(
				h.toLocaleDate
					? h.toLocaleDate(time, g_args)
					: new Date(time).toLocaleDateString(),
				true,
			);
		},

		utc_offset(time: number): number {
			const h = host();
			return h.utcOffset
				? h.utcOffset(time, g_args)
				: -new Date(time).getTimezoneOffset() * 60_000;
		},

		now(): number {
			const h = host();
			return h.now ? h.now(g_args) : Date.now();
		},

		random(): number {
			const h = host();
			return h.random ? h.random(g_args) : Math.random();
		},
	},
};

let g_wasm: undefined | WebAssembly.Module;
let g_init: undefined | Promise<void>;

let g_inst: undefined | RCBSInstance;
let g_heap: undefined | Uint8Array;
let g_host: undefined | RCBSHost<unknown>;
let g_args: unknown;
let g_busy: boolean = false;

interface RCBSInstance {
	memory: WebAssembly.Memory;
	render(len: number, flags: number, depth: number, alloc: number): number;
	ctx_buf(cap: number): number;
	src_buf(cap: number): number;
	out_ptr(): number;
	out_len(): number;
}

/** Render options passed to {@link rcbsChatParser}. */
export interface RCBSArgs {
	/**
	 * When `true`, runs variable write tags and removes them from the output.
	 * {@link rmVar} takes priority.
	 */
	runVar?: boolean;

	/**
	 * When `true`, removes variable write tags from the output without running them.
	 * Takes priority over {@link runVar}.
	 */
	rmVar?: boolean;

	/**
	 * When `true`, evaluates non-deterministic built-ins (such as time and random)
	 * deterministically.
	 */
	tokenizeAccurate?: boolean;

	/** When `true`, renders for UI display (affects `comment` and `file` tags). */
	visualize?: boolean;

	/**
	 * Compatibility mode. `"compat"` reproduces original CBS quirks as-is.
	 * Defaults to `"panpka"`.
	 */
	compat?: "panpka" | "compat";

	/**
	 * Nesting depth (`depth`) and memory allocation (`alloc`, in bytes) limits.
	 * Omitted fields use the engine defaults.
	 * Values are clamped to `0..=0xffffffff`. Decimals are cut off to integers, and
	 * `NaN` or negative values become `0`, which causes an immediate budget error.
	 * {@link rcbsChatParser} throws if a limit is exceeded.
	 */
	budget?: { depth?: number; alloc?: number };
}

/**
 * Host callback interface.
 *
 * Every method receives the same `args` object passed to {@link rcbsChatParser}.
 *
 * Chat variables are cached inside WASM, and this cache cannot be turned off:
 * - `getChatVar` usually calls the host once per key and reuses the cached value.
 * - `setChatVar` writes are delayed and merged. They may be flushed during a render,
 *   not only at the end.
 *
 * Because of this, the host must follow these rules:
 * - `getChatVar` must return the last string written by `setChatVar`.
 * - Other callbacks must not change chat variables during a render.
 * - Do not rely on side effects that depend on how many times `setChatVar` is called.
 *
 * A callback may throw on purpose to abort the render, for example to fall back to
 * another parser. The error is rethrown as-is from {@link rcbsChatParser}.
 *
 * Delayed writes can be flushed mid-render, so some `setChatVar` calls may already
 * have reached the host before the error. A host that needs all-or-nothing writes
 * must buffer them itself and save them only after {@link rcbsChatParser} returns:
 * - Use a new buffer for each render.
 * - `getChatVar` must read from the buffer first.
 * - If the buffered value is `undefined`, `getChatVar` must return the variable's
 *   default value, as if it were not set.
 */
export interface RCBSHost<A> {
	/** Returns the text context value for `key`, or `undefined` if missing. */
	getText(key: (typeof TEXT_KEYS)[number], args: A): undefined | string;

	/** Returns the boolean context value for `key`. */
	getBool(key: (typeof BOOL_KEYS)[number], args: A): boolean;

	/**
	 * Returns the item at `at` from the list `key`, or `undefined` if out of range
	 * or missing.
	 */
	getListItem(
		key: (typeof LIST_KEYS)[number],
		at: number,
		args: A,
	): undefined | string;

	/** Returns the length of the list `key`, or `undefined` if missing. */
	getListLen(key: (typeof LIST_KEYS)[number], args: A): undefined | number;

	/**
	 * Sets a chat variable. If `value` is `undefined`, the template wrote no value
	 * (e.g. `{{setvar::k}}`); the host decides how to handle it.
	 */
	setChatVar(key: string, value: undefined | string, args: A): void;

	/**
	 * Returns a chat variable value. If it returns `undefined`, the engine outputs
	 * `"null"`.
	 */
	getChatVar(key: string, args: A): undefined | string;

	/**
	 * Returns a global variable value. If it returns `undefined`, the engine outputs
	 * `"null"`.
	 */
	getGlobalVar(key: string, args: A): undefined | string;

	/** Returns the current message index, or `undefined` if missing. */
	getCurrIndex(args: A): undefined | number;

	/**
	 * Returns the index of the last message before `end` matching `role`, or
	 * `undefined` if none exists.
	 */
	getLastMsg(role: string, end: number, args: A): undefined | number;

	/**
	 * Returns the Unix timestamp (ms) of the message at `at`.
	 * Returns `undefined` if the message does not exist, or `null` if it has no
	 * timestamp.
	 */
	getMsgTime(at: number, args: A): undefined | null | number;

	/**
	 * Returns whether the module is enabled. When `name` is `undefined`, it refers
	 * to a module without a namespace.
	 */
	isModuleEnabled(name: undefined | string, args: A): boolean;

	/** Returns the module asset at `at`, or `undefined` if missing. */
	getModuleAsset(name: undefined | string, at: number, args: A): undefined | string;

	/** Returns the number of module assets, or `undefined` if missing. */
	getModuleAssetLen(name: undefined | string, args: A): undefined | number;

	/**
	 * Formats a timestamp (ms) as a locale time string.
	 * Defaults to `Date.prototype.toLocaleTimeString`.
	 */
	toLocaleTime?(time: number, args: A): string;

	/**
	 * Formats a timestamp (ms) as a locale date string.
	 * Defaults to `Date.prototype.toLocaleDateString`.
	 */
	toLocaleDate?(time: number, args: A): string;

	/**
	 * Returns the UTC offset (ms) at `time` (ms).
	 * Defaults to the local timezone offset at that time.
	 */
	utcOffset?(time: number, args: A): number;

	/** Returns the current Unix timestamp (ms). Defaults to `Date.now()`. */
	now?(args: A): number;

	/** Returns a random number in `[0, 1)`. Defaults to `Math.random()`. */
	random?(args: A): number;
}

function instance(): RCBSInstance {
	if (g_inst === undefined) {
		throw new Error("RCBS: WASM is not initialized");
	}
	return g_inst;
}

function heap(): Uint8Array {
	if (g_heap === undefined || g_heap.byteLength === 0) {
		g_heap = new Uint8Array(instance().memory.buffer);
	}
	return g_heap;
}

function host(): RCBSHost<unknown> {
	if (g_host === undefined) {
		throw new Error("RCBS: host is not initialized");
	}
	return g_host;
}

function push(text: string, ctx = false): number {
	if (text.length === 0) {
		return 0;
	}
	const inst = instance();
	const cap = text.length * 3;
	const ptr = ctx ? inst.ctx_buf(cap) : inst.src_buf(cap);
	const dst = heap().subarray(ptr, ptr + cap);
	// `encodeInto` is slower for short strings.
	if (text.length > 48 && text.isWellFormed()) {
		return g_enc.encodeInto(text, dst).written;
	} else {
		let at = 0;
		for (let i = 0; i < text.length; i++) {
			let cp = text.charCodeAt(i);
			if (cp < 0x80) {
				dst[at++] = cp;
				continue;
			}
			if (cp < 0x800) {
				dst[at++] = 0xc0 | (cp >> 6);
				dst[at++] = 0x80 | (cp & 0x3f);
				continue;
			}
			if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
				const low = text.charCodeAt(i + 1);
				if (low >= 0xdc00 && low <= 0xdfff) {
					cp = 0x10000 + ((cp - 0xd800) << 10) + (low - 0xdc00);
					i++;
					dst[at++] = 0xf0 | (cp >> 18);
					dst[at++] = 0x80 | ((cp >> 12) & 0x3f);
					dst[at++] = 0x80 | ((cp >> 6) & 0x3f);
					dst[at++] = 0x80 | (cp & 0x3f);
					continue;
				}
			}
			dst[at++] = 0xe0 | (cp >> 12);
			dst[at++] = 0x80 | ((cp >> 6) & 0x3f);
			dst[at++] = 0x80 | (cp & 0x3f);
		}
		return at;
	}
}

function pushOpt(text: undefined | string): number {
	return typeof text === "string" ? push(text, true) : -1;
}

function pull(ptr: number, len: number, wtf8 = true): string {
	if (len === 0) {
		return "";
	}
	const src = heap().subarray(ptr, ptr + len);
	if (!wtf8) {
		return g_dec.decode(src);
	}
	let out = "";
	let start = 0;
	for (let i = 0; i < src.length; ) {
		const b0 = src[i];
		if (b0 < 0x80) {
			i++;
		} else if (b0 < 0xe0) {
			i += 2;
		} else if (b0 < 0xf0) {
			if (b0 === 0xed && src[i + 1] >= 0xa0) {
				if (start < i) {
					out += g_dec.decode(src.subarray(start, i));
				}
				out += String.fromCharCode(
					((b0 & 0x0f) << 12) | ((src[i + 1] & 0x3f) << 6) | (src[i + 2] & 0x3f),
				);
				i += 3;
				start = i;
			} else {
				i += 3;
			}
		} else {
			i += 4;
		}
	}
	if (start === 0) {
		return g_dec.decode(src);
	}
	if (start < src.length) {
		out += g_dec.decode(src.subarray(start));
	}
	return out;
}

function pullOpt(ptr: number, len: number, wtf8 = true): undefined | string {
	return len < 0 ? undefined : pull(ptr, len, wtf8);
}

/**
 * Loads the RCBS WASM module and registers the host.
 *
 * Call this once before using {@link rcbsChatParser}.
 * Calling it again while loading or after success returns the same `Promise` and
 * ignores the new `host` argument.
 * It only retries on the next call if initialization failed.
 *
 * @param src - Fetch URL for `rcbs.wasm`, its bytes, or a compiled module.
 *   Node.js cannot fetch `file:` URLs, so pass the file bytes there instead.
 * @param host - Host callbacks called during rendering.
 */
export function initPanpkaRcbs<A>(
	src: string | URL | BufferSource | WebAssembly.Module,
	host: RCBSHost<A>,
): Promise<void> {
	g_init ??= (async () => {
		let wasm: WebAssembly.Module;
		if (src instanceof WebAssembly.Module) {
			wasm = src;
		} else if (typeof src === "string" || src instanceof URL) {
			const resp = await fetch(src);
			if (!resp.ok) {
				throw new Error(`RCBS: failed to fetch ${src} (HTTP ${resp.status})`);
			}
			wasm = resp.headers.get("Content-Type")?.includes("application/wasm")
				? await WebAssembly.compileStreaming(resp)
				: await WebAssembly.compile(await resp.arrayBuffer());
		} else {
			wasm = await WebAssembly.compile(src);
		}
		const inst = await WebAssembly.instantiate(wasm, g_imports);
		g_inst = inst.exports as unknown as RCBSInstance;
		g_host = host;
		g_wasm = wasm;
	})().catch((e) => {
		g_init = undefined;
		throw e;
	});
	return g_init;
}

/**
 * Unloads the RCBS WASM module, instance, and registered host.
 *
 * After this, you can call {@link initPanpkaRcbs} again with a new module or host.
 * If a render or initialization is currently running, nothing changes and it returns
 * `false`.
 *
 * @returns `true` if unloaded (also `true` when already uninitialized), or `false`
 *   if busy.
 */
export function dropPanpkaRcbs(): boolean {
	if (g_busy || (g_init !== undefined && g_inst === undefined)) {
		return false;
	}
	g_init = undefined;
	g_wasm = undefined;
	g_inst = undefined;
	g_heap = undefined;
	g_host = undefined;
	return true;
}

/**
 * CBS template renderer that replaces RisuAI's `risuChatParser`.
 *
 * {@link initPanpkaRcbs} must finish before calling this, and re-entrant calls are
 * not allowed.
 * If `text` is not a string, it returns `""`.
 *
 * @param text - CBS template string to render.
 * @param args - Render options. Passed as-is to host callbacks as `args`.
 * @returns The rendered string.
 * @throws If WASM is not initialized (except for strings without `{` or `<`), on
 *   re-entrant calls, budget or render errors, host callback errors, or
 *   `WebAssembly.RuntimeError`.
 *   If a host callback throws, any unflushed `setChatVar` writes are lost.
 *   For budget and render errors, writes made before the error are still passed to
 *   `setChatVar`.
 *   A new WASM instance is created for the next call after any failed render (host
 *   callback errors, budget errors, render errors, or `WebAssembly.RuntimeError`),
 *   but not on re-entrant calls or when WASM is not initialized.
 */
export function rcbsChatParser<A extends RCBSArgs>(
	text: string,
	args: A = {} as A,
): string {
	if (typeof text !== "string") {
		return "";
	}
	if (text.indexOf("{") === -1 && text.indexOf("<") === -1) {
		return text;
	}
	if (g_busy) {
		throw new Error("RCBS: re-entrant render call");
	}
	g_busy = true;
	g_args = args;
	let discard = false;
	try {
		let flags = 0;
		flags |= args.runVar ? FLAG_RUN_VAR : 0;
		flags |= args.rmVar ? FLAG_RM_VAR : 0;
		flags |= args.tokenizeAccurate ? FLAG_DETERMINISTIC : 0;
		flags |= args.visualize ? FLAG_VISUALIZE : 0;
		flags |= args.compat === "compat" ? FLAG_COMPAT : 0;
		flags |= args.budget?.depth !== undefined ? FLAG_DEPTH : 0;
		flags |= args.budget?.alloc !== undefined ? FLAG_ALLOC : 0;
		const depth = Math.min(Math.max(args.budget?.depth ?? 0, 0), 0xffffffff);
		const alloc = Math.min(Math.max(args.budget?.alloc ?? 0, 0), 0xffffffff);
		const inst = instance();
		discard = true;
		const status = inst.render(push(text), flags, depth, alloc);
		switch (status) {
			case STATUS_BORROWED:
				return text;
			case STATUS_OWN_UTF8:
				return pull(inst.out_ptr(), inst.out_len(), false);
			case STATUS_OWN_WTF8:
				return pull(inst.out_ptr(), inst.out_len(), true);
			case STATUS_ERR:
				throw new Error(`RCBS: ${pull(inst.out_ptr(), inst.out_len(), false)}`);
			default:
				throw new Error(`RCBS: illegal status (got ${status})`);
		}
	} catch (e) {
		if (discard && g_wasm !== undefined) {
			const inst = new WebAssembly.Instance(g_wasm, g_imports);
			g_heap = undefined;
			g_inst = inst.exports as unknown as RCBSInstance;
		}
		throw e;
	} finally {
		g_args = undefined;
		g_busy = false;
	}
}
