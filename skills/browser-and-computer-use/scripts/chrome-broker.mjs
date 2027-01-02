#!/usr/bin/env bun
// One long-lived DevTools connection to the user's Windows Chrome, shared by every agent command, so Chrome asks
// "Allow remote debugging?" once per start and no client of its own leaves that prompt behind. Run with --help for
// the commands.
//
// Commands reach only the pages and contexts the broker opened. Every reply and error hides every held value, raw
// and JSON-escaped, input values (as their length), hex runs of 32 characters or more, base64 runs of 24 or more
// that mix upper case, lower case and digits, 1Password Secret Key groups (A3-...) and every line that holds a "•".
// Clients talk to the broker over HTTP on a Unix socket with mode 0600, never TCP, because under WSL's mirrored
// networking a localhost port is open to every Windows program and to every page in Chrome. When Chrome drops the
// connection, the broker answers "disconnected" and never reconnects by itself, since each connection raises a new
// prompt on the user's screen; `start` reconnects.
//
// The Windows desktop is shared between agent tasks, which take the `windows-desktop` claim with the dotfiles'
// claims.py before driving it. `start` and `open` raise windows over whatever another task shows, so they refuse
// while a claim runs that the caller does not hold. The caller names itself with --who or CHROME_BROKER_WHO, as it
// named itself to claims.py.
//
// It finds Windows Chrome's DevToolsActivePort file under Windows' LOCALAPPDATA. CHROME_BROKER_PORT_FILE names
// another one, CHROME_BROKER_SOCKET another socket, CHROME_BROKER_UNIT another unit name and CHROME_BROKER_CLAIMS
// another claims folder, as the tests do.

import { execFileSync, spawnSync } from 'node:child_process';
import {
	chmodSync,
	closeSync,
	existsSync,
	fchmodSync,
	fstatSync,
	openSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { devNull, homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sentence, switchOffOver } from './remote_debugging.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const parsePositiveMs = (raw, fallback) => {
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};
const CALL_MS = 30_000;
const LOAD_MS = 30_000;
const ELEMENT_MS = 10_000;
const START_MS = parsePositiveMs(process.env.CHROME_BROKER_START_MS, 120_000);
const PROBE_MS = parsePositiveMs(process.env.CHROME_BROKER_PROBE_MS, 2_000);
const BROWSER_UNAVAILABLE = 'Browser unavailable: Chrome is closed or remote debugging is off. Switch both on as references/work-pc.md says, and retry.';
const HAND_OVER_S = 300;
const HAND_OVER_MAX_S = 900;
const USAGE = `usage: bun --no-env-file --config=/dev/null chrome-broker.mjs start | stop | status [PAGE] | COMMAND ... [--who TASK]
  --who TASK                     the task, as named in its windows-desktop claim (or CHROME_BROKER_WHO); start
                                 and open exit 3 while a claim runs that another task, or a nameless caller, lacks
  start                          start the broker as a systemd user unit, or report the running one
  stop                           close the broker's pages and contexts, switch off "Allow remote debugging" in Chrome,
                                 read it back, and close the connection. The setting stays on while another program
                                 holds a connection, which the report names. Exits 5 when it is or may be still on
                                 otherwise; remote_debugging.mjs --windows off then switches it off
  status [PAGE]                  the connection and the broker's pages, or one page's URL and visibility
  open URL [--new-context | --context CONTEXT] [--init-script FILE]
                                 a page in a window of its own, in the user's profile, a new cookie-less context
                                 or one the broker opened; prints its page ID, context ID and visibility. The page
                                 acts as focused and keeps drawing while other windows cover Chrome or it is
                                 minimised, so it takes typing without being brought to the front. --init-script
                                 runs FILE in every document of the page before the page's own scripts, and in
                                 every page opened later in that context; the user's profile is refused
  nav PAGE URL | activate PAGE | close PAGE | dispose CONTEXT
                                 dispose closes a cookie-less context and every page in it
  download-dir CONTEXT FOLDER    save the downloads of a cookie-less context the broker opened in FOLDER, under the
                                 name the site gives, for as long as the context lasts. FOLDER must exist, and for
                                 Windows Chrome is a Windows path such as C:\\Users\\NAME\\AppData\\Local\\FOLDER
                                 (wslpath -w gives it); keep it empty, since a file of the same name stops the
                                 download. The user's profile is refused: Chrome would set it for every tab there
  read PAGE [--frame URL-PART]
                                 the text, and each input with its value's length only
  eval PAGE EXPRESSION [--frame URL-PART | --hold NAME]
                                 the expression's value, awaited; --frame runs it in each frame whose URL holds
                                 URL-PART; --hold keeps the value as NAME and prints its length
  click PAGE SELECTOR | type PAGE SELECTOR TEXT [--enter] | key PAGE KEY
                                 a real mouse click at the element's centre, plain text typed, or one key
                                 (Enter, Tab, Escape, Backspace, Space or an arrow)
  hand-over SOURCE TARGET URL-PREFIX [--wait SECONDS]
                                 stop the first request on SOURCE whose URL starts with URL-PREFIX, such as an
                                 OAuth redirect that carries a one-time code, and load it in TARGET instead, which
                                 may be in another context; prints only the host and whether TARGET loaded, and
                                 hides that URL and each query value of 8 or more characters in every later reply;
                                 fails after SECONDS (default ${HAND_OVER_S}, at most ${HAND_OVER_MAX_S}), or when Chrome doesn't confirm a
                                 stop. Run it in the background, and press the button that sends the redirect once
                                 status SOURCE shows "watching"
  catch SOURCE URL-PREFIX FILE [--wait SECONDS]
                                 stop that request as hand-over does, write its URL to FILE, a new file with mode
                                 0600 at an absolute path that catch makes before it watches, and load it in no
                                 page; prints only the host, and refuses a folder that can't keep mode 0600
Held values carry a secret from one page to another without showing it:
  store NAME < value             hold a value given on standard input, never as an argument
  read-field PAGE SELECTOR NAME  hold a field's value; prints its length
  type-held PAGE SELECTOR NAME [--enter]
  eq-held PAGE SELECTOR NAME     "yes" when the field holds the value, otherwise "no"
  held | drop NAME               list names and lengths, or forget one
store, read-field and eval --hold refuse a mask, a value made only of •, ●, * or ·, as a password manager shows in
place of a password. SELECTOR is a CSS selector, or text=Words for a visible button, link, label or option whose
text is or holds Words; commands wait up to ${ELEMENT_MS / 1000} s for it to appear.`;
const MASK = /^[•●*·]+$/u;
const MASK_REFUSAL = 'this is a mask; read the item with `op read` or press Reveal first';

const socketPath = () =>
	process.env.CHROME_BROKER_SOCKET ||
	join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, 'chrome-broker.sock');
const unitName = () => process.env.CHROME_BROKER_UNIT || 'chrome-broker';
const claimFile = () =>
	join(process.env.CHROME_BROKER_CLAIMS || join(homedir(), '.local/state/dotfiles/claims'), 'windows-desktop.json');

// Why WHO may not raise windows now, or null. A claim file that is unreadable or past its `until` holds nothing, as
// in claims.py.
function claimRefusal(who) {
	let claim;
	try {
		claim = JSON.parse(readFileSync(claimFile(), 'utf8'));
		if (!(new Date(claim.until) > new Date()) || typeof claim.who !== 'string') return null;
	} catch {
		return null;
	}
	if (claim.who === who) return null;
	const until = new Date(claim.until).toTimeString().slice(0, 5);
	const holder = `windows-desktop is claimed by ${claim.who} until ${until}${claim.note ? `: ${claim.note}` : ''}`;
	return who
		? `${holder}. Wait until it is released, or agree with that task`
		: `${holder}. Pass --who with the name your own claim uses, or wait until it is released`;
}

function windowsPortFile() {
	const local = execFileSync('cmd.exe', ['/d', '/c', 'echo %LOCALAPPDATA%'], {
		encoding: 'utf8',
		cwd: '/mnt/c',
		stdio: ['ignore', 'pipe', 'ignore'],
	}).trim();
	const folder = execFileSync('wslpath', ['-u', local], { encoding: 'utf8' }).trim();
	return join(folder, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort');
}

// ---- Hiding -------------------------------------------------------------------------------------------------------

const HIDING_RULES = [
	['hex', /[0-9A-Fa-f]{32,}/g, () => '[hidden hex]'],
	[
		'base64',
		/[A-Za-z0-9+/_-]{24,}={0,2}/g,
		(run) => (/[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run) ? '[hidden base64]' : run),
	],
	['secret-key', /\bA3-[A-Z0-9]+(?:-[A-Z0-9]+)*/g, () => '[hidden key]'],
];

// A held value's raw form and its JSON-escaped form, longest first, so no shorter form splits a longer one.
function heldForms(held) {
	const forms = [];
	for (const [name, value] of held) {
		const escaped = JSON.stringify(value).slice(1, -1);
		forms.push([value, name], [escaped, name], [JSON.stringify(escaped).slice(1, -1), name]);
	}
	return forms.sort((a, b) => b[0].length - a[0].length);
}

function hideHeld(text, held) {
	let out = text;
	for (const [form, name] of heldForms(held)) out = out.split(form).join(`[hidden held ${name}]`);
	return out;
}

function hideText(text, held = new Map()) {
	let out = hideHeld(text, held)
		.split(/(\r?\n)/)
		.map((line) => (line.includes('•') ? '[hidden line]' : line))
		.join('');
	for (const [, pattern, replace] of HIDING_RULES) out = out.replace(pattern, replace);
	return out;
}

function hide(value, held) {
	if (typeof value === 'string') return hideText(value, held);
	if (Array.isArray(value)) return value.map((item) => hide(item, held));
	if (value && typeof value === 'object')
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [hideText(k, held), hide(v, held)]));
	return value;
}

function refuseMask(value) {
	if (typeof value !== 'string' || value.trim() === '') throw new Failure('the value is empty; nothing was held');
	if (MASK.test(value.trim())) throw new Failure(MASK_REFUSAL);
	return value;
}

// ---- The DevTools connection --------------------------------------------------------------------------------------

class Failure extends Error {}

function readPortFile(portFile) {
	let raw;
	try {
		raw = readFileSync(portFile, 'utf8');
	} catch (error) {
		if (error?.code === 'ENOENT') {
			throw new Failure(`no DevToolsActivePort at ${portFile}; switch remote debugging on as references/work-pc.md says`);
		}
		throw error;
	}
	const [portStr, wsPath] = raw.trim().split(/\r?\n/);
	const port = Number(portStr);
	if (!/^\d+$/.test(portStr ?? '') || !Number.isInteger(port) || port < 1 || port > 65535 || !wsPath?.startsWith('/devtools/browser/')) {
		throw new Failure(`${portFile} holds no DevTools address`);
	}
	return { port, wsPath };
}

async function probeDevToolsPort(portFile) {
	const { port, wsPath } = readPortFile(portFile);
	return new Promise((resolveProbe, rejectProbe) => {
		const tcp = net.createConnection({ host: '127.0.0.1', port });
		let settled = false;
		const finish = (err) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			tcp.destroy();
			if (err) rejectProbe(err);
			else resolveProbe({ port, wsPath });
		};
		const timer = setTimeout(() => finish(new Failure(BROWSER_UNAVAILABLE)), PROBE_MS);
		tcp.once('connect', () => finish(null));
		tcp.once('error', () => finish(new Failure(BROWSER_UNAVAILABLE)));
	});
}

function connectDevToolsAddress(port, wsPath, onClose) {
	const socket = new WebSocket(`ws://127.0.0.1:${port}${wsPath}`);
	let nextId = 0;
	const pending = new Map();
	const listeners = new Set();
	const opened = new Promise((resolve, reject) => {
		socket.addEventListener('open', resolve, { once: true });
		socket.addEventListener('error', () => reject(new Failure('Chrome refused the DevTools connection')), { once: true });
	});
	socket.addEventListener('message', (event) => {
		const message = JSON.parse(event.data);
		if (message.id === undefined) {
			for (const listener of listeners) listener(message);
			return;
		}
		const waiter = pending.get(message.id);
		if (!waiter) return;
		pending.delete(message.id);
		clearTimeout(waiter.timer);
		if (message.error) waiter.reject(new Failure(`${waiter.method}: ${message.error.message}`));
		else waiter.resolve(message.result);
	});
	socket.addEventListener('close', () => {
		for (const waiter of pending.values()) waiter.reject(new Failure('disconnected: Chrome closed the DevTools connection'));
		pending.clear();
		onClose();
	});
	const call = (method, params = {}, sessionId) =>
		new Promise((resolve, reject) => {
			const id = ++nextId;
			const timer = setTimeout(() => {
				pending.delete(id);
				reject(new Failure(`${method}: Chrome did not answer within ${CALL_MS / 1000} s`));
			}, CALL_MS);
			pending.set(id, { resolve, reject, method, timer });
			socket.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
		});
	const once = (sessionId, method, ms) => {
		let listener;
		const done = new Promise((resolve) => {
			const timer = setTimeout(() => (listeners.delete(listener), resolve(false)), ms);
			listener = (message) => {
				if (message.sessionId !== sessionId || message.method !== method) return;
				clearTimeout(timer);
				listeners.delete(listener);
				resolve(true);
			};
			listeners.add(listener);
		});
		return done;
	};
	const listen = (listener) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	};
	return { opened, call, once, listen, close: () => socket.close() };
}

// ---- The broker ---------------------------------------------------------------------------------------------------

const PAGE_FACTS = `(() => {
	const label = (e) => (e.labels?.[0]?.innerText || e.getAttribute('aria-label') || e.placeholder || '').trim().slice(0, 80);
	const inputs = [...document.querySelectorAll('input, textarea, select')]
		.filter((e) => e.type !== 'hidden')
		.map((e) => ({ tag: e.tagName.toLowerCase(), type: e.type || '', name: e.name || '', id: e.id || '', label: label(e), length: String(e.value ?? '').length }));
	return { url: location.href, title: document.title, visibility: document.visibilityState, text: document.body ? document.body.innerText : '', inputs };
})()`;

class Broker {
	constructor(portFile) {
		this.portFile = portFile;
		this.state = 'disconnected';
		this.error = null;
		this.devtools = null;
		this.pages = new Map();
		this.contexts = new Map();
		// The scripts open --init-script gave each context, added to every page opened in it from then on.
		this.initScripts = new Map();
		this.held = new Map();
		// The URLs hand-over moved and their query values, hidden in every reply like held values but never typed.
		this.caught = new Map();
		this.counter = 0;
		this.connectAttempt = 0;
	}

	connect() {
		if (this.state !== 'disconnected') return;
		this.state = 'connecting';
		this.error = null;
		const attempt = ++this.connectAttempt;
		probeDevToolsPort(this.portFile).then(
			({ port, wsPath }) => {
				if (this.connectAttempt !== attempt || this.state !== 'connecting') return;
				const devtools = connectDevToolsAddress(port, wsPath, () => {
					if (this.devtools !== devtools) return;
					this.devtools = null;
					this.state = 'disconnected';
					this.error ??= 'Chrome closed the DevTools connection; run start to connect again';
					this.pages.clear();
					this.contexts.clear();
					this.initScripts.clear();
				});
				this.devtools = devtools;
				devtools.listen((message) => this.trackFrames(message));
				devtools.opened.then(
					() => {
						if (this.devtools === devtools) this.state = 'connected';
					},
					(error) => {
						if (this.devtools !== devtools) return;
						this.devtools = null;
						this.state = 'disconnected';
						this.error = error.message;
					},
				);
			},
			(error) => {
				if (this.connectAttempt !== attempt) return;
				this.devtools = null;
				this.state = 'disconnected';
				this.error = error.message;
			},
		);
	}

	// Chrome attaches each out-of-process iframe of a broker page to that page's session, as setAutoAttach asks.
	trackFrames({ method, params, sessionId }) {
		if (method === 'Target.attachedToTarget' && params.targetInfo.type === 'iframe') {
			for (const page of this.pages.values()) if (page.sessionId === sessionId) page.frames.add(params.sessionId);
		}
		if (method === 'Target.detachedFromTarget') for (const page of this.pages.values()) page.frames.delete(params.sessionId);
	}

	summary() {
		return {
			state: this.state,
			...(this.error && this.state !== 'connected' && { error: this.error }),
			pid: process.pid,
			pages: [...this.pages].map(([page, { context }]) => ({ page, context })),
			contexts: [...this.contexts.keys()],
		};
	}

	call(method, params, sessionId) {
		if (this.state !== 'connected') throw new Failure(`disconnected: ${this.error ?? 'no DevTools connection'}; run start`);
		return this.devtools.call(method, params, sessionId);
	}

	page(id) {
		const page = this.pages.get(id);
		if (!page) throw new Failure(`${id ?? '(none)'} is not a page this broker opened`);
		return page;
	}

	async evaluate(page, expression, { sessionId = page.sessionId, contextId } = {}) {
		const { result, exceptionDetails } = await this.call(
			'Runtime.evaluate',
			{ expression, returnByValue: true, awaitPromise: true, ...(contextId && { contextId }) },
			sessionId,
		);
		if (exceptionDetails) throw new Failure(`page error: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
		return result.value;
	}

	// The page's frames whose URL contains MATCH: same-process frames in an isolated world, and out-of-process
	// iframes through their own sessions.
	async frames(id, match) {
		const page = this.page(id);
		const found = [];
		const { frameTree } = await this.call('Page.getFrameTree', {}, page.sessionId);
		const visit = async (node) => {
			if (node.frame.url.includes(match)) {
				const world = await this.call('Page.createIsolatedWorld', { frameId: node.frame.id, worldName: 'chrome-broker' }, page.sessionId).catch(() => null);
				if (world) found.push({ url: node.frame.url, sessionId: page.sessionId, contextId: world.executionContextId });
			}
			for (const child of node.childFrames ?? []) await visit(child);
		};
		await visit(frameTree);
		for (const sessionId of page.frames) {
			const url = await this.evaluate(page, 'location.href', { sessionId }).catch(() => null);
			if (url?.includes(match) && !found.some((frame) => frame.url === url)) found.push({ url, sessionId });
		}
		if (!found.length) throw new Failure(`no frame of ${id} has a URL containing ${match}`);
		return found;
	}

	async inFrames(id, match, expression) {
		const page = this.page(id);
		const results = [];
		for (const { url, ...where } of await this.frames(id, match)) {
			const value = await this.evaluate(page, expression, where).then(
				(found) => ({ value: found }),
				(error) => ({ error: error.message }),
			);
			results.push({ frame: url, ...value });
		}
		return results;
	}

	// Runs fn(element, ...args) on the element SELECTOR finds, waiting up to ELEMENT_MS for it to appear, and returns
	// fn's result by value. "text=Words" finds a visible button, link, label or option whose text is Words, or holds it.
	async onElement(page, selector, fn, ...args) {
		if (!selector) throw new Failure('a selector is needed');
		const expression = `(() => {
			const selector = ${JSON.stringify(selector)};
			const find = () => {
				if (!selector.startsWith('text=')) return document.querySelector(selector);
				const want = selector.slice(5).trim().toLowerCase();
				const shown = [...document.querySelectorAll('button, a, label, summary, [role=button], [role=link], [role=option], [role=menuitem], [role=tab], input[type=submit], input[type=button]')]
					.filter((e) => e.getClientRects().length)
					.map((e) => [e, (e.innerText || e.value || e.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' ').toLowerCase()]);
				return (shown.find(([, text]) => text === want) ?? shown.find(([, text]) => text.includes(want)))?.[0];
			};
			const element = find();
			if (!element) return { missing: true };
			return { value: (${fn})(element, ...${JSON.stringify(args)}) };
		})()`;
		const deadline = Date.now() + ELEMENT_MS;
		for (;;) {
			const reply = await this.evaluate(page, expression).catch((error) => {
				if (/context|navigat|Cannot find/i.test(error.message) && Date.now() < deadline) return { missing: true };
				throw error;
			});
			if (!reply.missing) return reply.value;
			if (Date.now() > deadline) throw new Failure(`nothing on the page matches ${selector}`);
			await new Promise((resolve) => setTimeout(resolve, 200));
		}
	}

	async click(id, selector) {
		const page = this.page(id);
		const [x, y] = await this.onElement(page, selector, (element) => {
			element.scrollIntoView({ block: 'center', inline: 'center' });
			const box = element.getBoundingClientRect();
			return [box.x + box.width / 2, box.y + box.height / 2];
		});
		for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased'])
			await this.call('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: type === 'mouseMoved' ? 0 : 1 }, page.sessionId);
		return { clicked: selector };
	}

	async type(id, selector, text, enter) {
		if (text === undefined) throw new Failure('type needs PAGE SELECTOR TEXT');
		const page = this.page(id);
		await this.onElement(page, selector, (element) => {
			element.focus();
			element.select?.();
		});
		await this.call('Input.insertText', { text }, page.sessionId);
		if (enter) await this.press(page, 'Enter');
		return { typed: text.length };
	}

	heldValue(name) {
		if (!this.held.has(name)) throw new Failure(`nothing is held as ${name ?? '(none)'}`);
		return this.held.get(name);
	}

	store(name, value) {
		if (!name) throw new Failure('store needs a NAME');
		this.held.set(name, refuseMask(value));
		return { held: name, length: value.length };
	}

	async readField(id, selector, name) {
		if (!name) throw new Failure('read-field needs PAGE SELECTOR NAME');
		const value = await this.onElement(this.page(id), selector, (element) => String(element.value ?? ''));
		return this.store(name, value);
	}

	async typeHeld(id, selector, name, enter) {
		const value = this.heldValue(name);
		const page = this.page(id);
		await this.onElement(page, selector, (element) => {
			element.focus();
			element.select?.();
		});
		await this.call('Input.insertText', { text: value }, page.sessionId);
		if (enter) await this.press(page, 'Enter');
		return { typed: name, length: value.length };
	}

	async eqHeld(id, selector, name) {
		const value = this.heldValue(name);
		const field = await this.onElement(this.page(id), selector, (element) => String(element.value ?? ''));
		return { held: name, same: field === value ? 'yes' : 'no' };
	}

	async press(page, key) {
		const keys = { Enter: [13, '\r'], Tab: [9], Escape: [27], Backspace: [8], ArrowDown: [40], ArrowUp: [38], ArrowLeft: [37], ArrowRight: [39], Space: [32, ' '] };
		if (!Object.hasOwn(keys, key)) throw new Failure(`unknown key ${key}; use one of ${Object.keys(keys).join(', ')}`);
		const [windowsVirtualKeyCode, text] = keys[key];
		const event = { key: key === 'Space' ? ' ' : key, code: key, windowsVirtualKeyCode };
		await this.call('Input.dispatchKeyEvent', { type: 'keyDown', ...event, ...(text && { text }) }, page.sessionId);
		await this.call('Input.dispatchKeyEvent', { type: 'keyUp', ...event }, page.sessionId);
	}

	async navigate(page, url) {
		const loaded = this.devtools.once(page.sessionId, 'Page.loadEventFired', LOAD_MS);
		const { errorText } = await this.call('Page.navigate', { url }, page.sessionId);
		if (errorText) throw new Failure(`navigation failed: ${errorText}`);
		return loaded;
	}

	async open(url, newContext, inContext, initScript) {
		if (!url) throw new Failure('open needs a URL');
		let source;
		if (initScript !== undefined) {
			if (!newContext && inContext === undefined)
				throw new Failure("--init-script takes --new-context or --context; it would run in every page of the user's profile");
			try {
				source = readFileSync(initScript, 'utf8');
			} catch (error) {
				throw new Failure(`cannot read the init script ${initScript}: ${error.code ?? error.message}`);
			}
		}
		let context = 'default';
		let browserContextId;
		if (inContext !== undefined) {
			if (newContext) throw new Failure('open takes --new-context or --context, not both');
			browserContextId = this.contexts.get(inContext);
			if (!browserContextId) throw new Failure(`${inContext} is not a context this broker opened`);
			context = inContext;
		} else if (newContext) {
			({ browserContextId } = await this.call('Target.createBrowserContext', { disposeOnDetach: true }));
			context = `c${++this.counter}`;
			this.contexts.set(context, browserContextId);
		}
		const { targetId } = await this.call('Target.createTarget', {
			url: 'about:blank',
			newWindow: true,
			...(browserContextId && { browserContextId }),
		});
		let sessionId;
		try {
			({ sessionId } = await this.call('Target.attachToTarget', { targetId, flatten: true }));
			await this.call('Page.enable', {}, sessionId);
			// The page acts as focused and keeps drawing while its window is covered or minimised, so focus-dependent
			// sign-in fields take typing and timers run without bringing Chrome to the front. A page without it would
			// be hidden there, so a page whose setup failed is closed rather than handed out.
			await this.call('Emulation.setFocusEmulationEnabled', { enabled: true }, sessionId);
			await this.call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId);
			// Each script runs in every document the page loads from its first navigation on, before the page's own
			// scripts, which a later eval can't do for a document that hasn't loaded yet.
			const scripts = [...(this.initScripts.get(context) ?? []), ...(source === undefined ? [] : [source])];
			for (const script of scripts) await this.call('Page.addScriptToEvaluateOnNewDocument', { source: script }, sessionId);
			if (source !== undefined) this.initScripts.set(context, scripts);
		} catch (error) {
			await this.call('Target.closeTarget', { targetId }).catch(() => {});
			throw error;
		}
		const id = `p${++this.counter}`;
		this.pages.set(id, { targetId, sessionId, context, frames: new Set() });
		return { page: id, context, ...(await this.nav(id, url)) };
	}

	async nav(id, url) {
		if (!url) throw new Failure('nav needs PAGE URL');
		const page = this.page(id);
		const loaded = await this.navigate(page, url);
		const facts = await this.evaluate(page, '({ url: location.href, visibility: document.visibilityState })');
		return { ...facts, loaded };
	}

	async read(id, frame) {
		const facts = await this.evaluate(this.page(id), PAGE_FACTS);
		if (frame !== undefined) {
			const frames = (await this.inFrames(id, frame, PAGE_FACTS)).map(({ value, ...where }) => ({ ...where, ...value }));
			return { page: id, visibility: facts.visibility, frames };
		}
		return { page: id, ...facts };
	}

	async evalCommand(id, expression, frame, hold) {
		if (expression === undefined) throw new Failure('eval needs PAGE EXPRESSION');
		if (frame !== undefined && hold !== undefined) throw new Failure('eval takes --frame or --hold, not both');
		if (frame !== undefined) return { frames: await this.inFrames(id, frame, expression) };
		const value = await this.evaluate(this.page(id), expression);
		if (hold === undefined) return { value };
		return this.store(hold, typeof value === 'string' ? value : JSON.stringify(value) ?? '');
	}

	async status(id) {
		if (id === undefined) return this.summary();
		const page = this.page(id);
		const facts = await this.evaluate(page, '({ url: location.href, visibility: document.visibilityState })');
		return { page: id, context: page.context, ...facts, ...(page.watch?.ready && { watching: page.watch.host }) };
	}

	// Hides URL, its query and each query value of 8 characters or more, raw and decoded, in every later reply.
	hideCaught(url) {
		// A query may hold further question marks, so it runs from the first one to the fragment.
		const query = url.split('#')[0].split('?').slice(1).join('?');
		const values = query.split('&').map((pair) => pair.slice(pair.indexOf('=') + 1));
		const decoded = values.map((value) => {
			try {
				return decodeURIComponent(value.replace(/\+/g, ' '));
			} catch {
				return value;
			}
		});
		for (const form of [url, query, ...values, ...decoded])
			if (form.length >= 8) this.caught.set(`hand-over ${this.caught.size + 1}`, form);
	}

	// Stops the first request on SOURCE whose URL starts with PREFIX and returns that URL and PREFIX's host. Every
	// other matching request on SOURCE while it waits is stopped too, so none reaches PREFIX's site from SOURCE. The
	// URL goes nowhere but this.caught, which hides it, and the caller. NOTHING names what was not done on a failure.
	async stopRedirect(sourceId, prefix, wait, nothing) {
		const source = this.page(sourceId);
		if (source.watch) throw new Failure(`${sourceId} is already watched by another hand-over or catch`);
		let parsed;
		try {
			parsed = new URL(prefix);
		} catch {}
		if (parsed?.protocol !== 'https:' && parsed?.protocol !== 'http:')
			throw new Failure('URL-PREFIX must be an http or https URL, such as https://example.com/callback/');
		// Chrome reports request URLs in this normal form, such as a lower-case host without its default port.
		const { host, href: watched } = parsed;
		const seconds = wait === undefined ? HAND_OVER_S : Number(wait);
		if (!Number.isInteger(seconds) || seconds < 1 || seconds > HAND_OVER_MAX_S)
			throw new Failure(`--wait takes whole seconds from 1 to ${HAND_OVER_MAX_S}`);
		// One entry per matching request, in the order Chrome paused them. Each settles once Chrome answers its stop, and
		// the result is read only after the watch has ended and every entry has settled, so no stop is still open.
		const stops = [];
		let closed = false;
		let arrive;
		const arrived = new Promise((resolve) => (arrive = resolve));
		const unlisten = this.devtools.listen(({ method, params, sessionId }) => {
			if (method !== 'Fetch.requestPaused' || sessionId !== source.sessionId) return;
			const { requestId, request } = params;
			if (!request.url.startsWith(watched)) {
				this.call('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
				return;
			}
			this.hideCaught(request.url);
			// A request that pauses once the watch is closing may be let through by the disable, so it fails the watch.
			const late = closed;
			stops.push(
				Promise.resolve()
					.then(() => this.call('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sessionId))
					.then(
						() => ({ url: request.url, late }),
						(error) => ({ error }),
					),
			);
			arrive();
		});
		const watch = { host, ready: false };
		source.watch = watch;
		let timer;
		let refused = null;
		try {
			const urlPattern = `${watched.replace(/[\\*?]/g, '\\$&')}*`;
			await this.call('Fetch.enable', { patterns: [{ urlPattern, requestStage: 'Request' }] }, source.sessionId);
			// status shows "watching", the signal to press the button that sends the redirect, only from here.
			watch.ready = true;
			await Promise.race([arrived, new Promise((resolve) => (timer = setTimeout(resolve, seconds * 1000)))]);
		} catch (error) {
			refused = error;
		}
		clearTimeout(timer);
		closed = true;
		watch.ready = false;
		const ended = await this.call('Fetch.disable', {}, source.sessionId).then(
			() => true,
			() => false,
		);
		unlisten();
		// A page whose watch Chrome didn't confirm ended may still hold requests back, so it stays reserved.
		if (ended) delete source.watch;
		const results = await Promise.all(stops);
		if (!ended)
			throw new Failure(
				`Chrome did not confirm that the watch on ${sourceId} ended; close that page` +
					`${refused ? ` (the watch itself failed: ${refused.message})` : ''}; ${nothing}`,
			);
		if (refused) throw refused;
		const unconfirmed = results.find((result) => result.error || result.late);
		if (unconfirmed)
			throw new Failure(
				`Chrome did not confirm that every request from ${sourceId} to ${host} was stopped` +
					`${unconfirmed.error ? ` (${unconfirmed.error.message})` : ', because one came as the watch ended'}; ${nothing}`,
			);
		if (results.length === 0) throw new Failure(`no request to ${host} left ${sourceId} within ${seconds} s; ${nothing}`);
		return { url: results[0].url, host };
	}

	// Loads the redirect stopRedirect caught on SOURCE in TARGET, which may be in another context.
	async handOver(sourceId, targetId, prefix, wait) {
		if (prefix === undefined) throw new Failure('hand-over needs SOURCE TARGET URL-PREFIX');
		const source = this.page(sourceId);
		const target = this.page(targetId);
		if (source === target) throw new Failure('hand-over needs two different pages');
		const { url, host } = await this.stopRedirect(sourceId, prefix, wait, 'nothing was handed over');
		try {
			return { handedOver: true, host, loaded: await this.navigate(target, url) };
		} catch (error) {
			throw new Failure(`${sourceId}'s request to ${host} was stopped, but ${targetId} could not load it: ${error.message}`);
		}
	}

	// Writes the redirect stopRedirect caught on SOURCE to FILE, a new file with mode 0600, and loads it in no page.
	// The broker writes FILE itself, so the URL never travels in a reply, and FILE must be absolute because the
	// broker runs in another folder than its caller. The reply leaves FILE out, since the reply filter can mask a
	// path; the caller already knows it.
	async catchRedirect(sourceId, prefix, file, wait) {
		if (file === undefined) throw new Failure('catch needs SOURCE URL-PREFIX FILE');
		if (!isAbsolute(file)) throw new Failure('FILE must be an absolute path, because the broker runs in another folder');
		// FILE is made and its mode checked before the watch starts, so no redirect is taken for a file that can't
		// hold it privately. O_EXCL refuses anything already at the path, a link that points nowhere included.
		let fd;
		try {
			fd = openSync(file, 'wx', 0o600);
		} catch (error) {
			throw new Failure(`${file} can't be made as a new file (${error.code ?? error.message}); catch writes only a new file`);
		}
		try {
			// A umask such as 0477 narrows the mode at creation, and a Windows drive under WSL may not keep it at all.
			fchmodSync(fd, 0o600);
			const mode = fstatSync(fd).mode & 0o777;
			if (mode !== 0o600)
				throw new Failure(`${file} has mode ${mode.toString(8)}, not 600, as on a Windows drive; use a Linux folder`);
			const { url, host } = await this.stopRedirect(sourceId, prefix, wait, 'nothing was written');
			try {
				writeFileSync(fd, url);
				closeSync(fd);
				fd = undefined;
			} catch (error) {
				throw new Failure(`${sourceId}'s request to ${host} was stopped, but ${file} could not be written (${error.code ?? error.message})`);
			}
			return { caught: true, host };
		} catch (error) {
			if (fd !== undefined)
				try {
					closeSync(fd);
				} catch {}
			try {
				unlinkSync(file);
			} catch (unlinkError) {
				error.message += `, and ${file} could not be removed (${unlinkError.code ?? unlinkError.message})`;
			}
			throw error;
		}
	}

	async close(id) {
		const page = this.page(id);
		this.pages.delete(id);
		await this.call('Target.closeTarget', { targetId: page.targetId });
		return { closed: id };
	}

	async dispose(context) {
		const browserContextId = this.contexts.get(context);
		if (!browserContextId) throw new Failure(`${context ?? '(none)'} is not a context this broker opened`);
		for (const [id, page] of this.pages) if (page.context === context) this.pages.delete(id);
		this.contexts.delete(context);
		this.initScripts.delete(context);
		await this.call('Target.disposeBrowserContext', { browserContextId });
		return { disposed: context };
	}

	// Chrome holds the setting on the context and on the broker's DevTools session, so it ends when either ends and
	// needs no reset. FOLDER must already exist, because Chrome would make a missing one with access of its own, and
	// must take the form of Chrome's own system, because Windows Chrome reads /mnt/c/x as C:\mnt\c\x.
	async downloadDir(context, folder) {
		if (folder === undefined) throw new Failure('download-dir needs CONTEXT FOLDER');
		if (context === 'default')
			throw new Failure("download-dir takes only a context opened with --new-context; Chrome would set the user's whole profile");
		const browserContextId = this.contexts.get(context);
		if (!browserContextId) throw new Failure(`${context} is not a context this broker opened`);
		const { userAgent } = await this.call('Browser.getVersion');
		const windows = userAgent.includes('Windows');
		if (windows && !/^[A-Za-z]:\\/.test(folder))
			throw new Failure('FOLDER must be a Windows path such as C:\\Users\\NAME\\AppData\\Local\\FOLDER, since Chrome runs on Windows; wslpath -w gives it');
		if (!windows && !isAbsolute(folder)) throw new Failure('FOLDER must be an absolute path');
		const local = windows ? execFileSync('wslpath', ['-u', folder], { encoding: 'utf8' }).trim() : folder;
		if (!statSync(local, { throwIfNoEntry: false })?.isDirectory()) throw new Failure(`${folder} is not an existing folder; make it first`);
		await this.call('Browser.setDownloadBehavior', { behavior: 'allow', browserContextId, downloadPath: folder });
		return { context, downloads: folder };
	}

	// Switches the user's remote debugging setting off over this connection before it ends, and reads it back.
	shutDown() {
		this.shuttingDown ??= (async () => {
			this.connectAttempt += 1;
			if (this.state === 'connected') {
				for (const id of [...this.pages.keys()]) await this.close(id).catch(() => {});
				for (const context of [...this.contexts.keys()]) await this.dispose(context).catch(() => {});
			}
			const approved = this.state === 'connected';
			const outcome = await switchOffOver(this.portFile, approved ? async (...call) => this.call(...call) : undefined, () => {
				const devtools = this.devtools;
				this.devtools = null;
				this.state = 'disconnected';
				devtools?.close();
			});
			return { stopped: true, setting: outcome.state, report: sentence(outcome) };
		})();
		return this.shuttingDown;
	}

	async run(argv, stdin) {
		const [command, ...rest] = argv;
		const known = {
			open: ['--new-context', '--context=', '--init-script='],
			read: ['--frame='],
			eval: ['--frame=', '--hold='],
			type: ['--enter'],
			'type-held': ['--enter'],
			'hand-over': ['--wait='],
			catch: ['--wait='],
		}[command] ?? [];
		const flags = new Map();
		const args = [];
		for (let at = 0; at < rest.length; at++) {
			const arg = rest[at];
			if (!arg.startsWith('--')) args.push(arg);
			else if (known.includes(arg)) flags.set(arg, true);
			else if (known.includes(`${arg}=`) && at + 1 < rest.length) flags.set(arg, rest[++at]);
			else throw new Failure(`${command} does not take ${arg}${known.includes(`${arg}=`) ? ' without a value' : ''}`);
		}
		switch (command) {
			case 'status':
				return this.status(args[0]);
			case 'connect':
				this.connect();
				return this.summary();
			case 'open':
				return this.open(args[0], flags.has('--new-context'), flags.get('--context'), flags.get('--init-script'));
			case 'nav':
				return { page: args[0], ...(await this.nav(args[0], args[1])) };
			case 'activate':
				await this.call('Target.activateTarget', { targetId: this.page(args[0]).targetId });
				return { activated: args[0] };
			case 'read':
				return this.read(args[0], flags.get('--frame'));
			case 'eval':
				return this.evalCommand(args[0], args[1], flags.get('--frame'), flags.get('--hold'));
			case 'click':
				return this.click(args[0], args[1]);
			case 'type':
				return this.type(args[0], args[1], args[2], flags.has('--enter'));
			case 'hand-over':
				return this.handOver(args[0], args[1], args[2], flags.get('--wait'));
			case 'catch':
				if (args.length > 3) throw new Failure('catch takes SOURCE URL-PREFIX FILE; quote a FILE that holds spaces');
				return this.catchRedirect(args[0], args[1], args[2], flags.get('--wait'));
			case 'key':
				await this.press(this.page(args[0]), args[1]);
				return { pressed: args[1] };
			case 'store':
				if (args.length !== 1 || stdin === undefined)
					throw new Failure('store takes NAME alone and its value on standard input only, as in: store NAME < file');
				return this.store(args[0], stdin);
			case 'read-field':
				return this.readField(...args.slice(0, 3));
			case 'type-held':
				return this.typeHeld(args[0], args[1], args[2], flags.has('--enter'));
			case 'eq-held':
				return this.eqHeld(...args.slice(0, 3));
			case 'held':
				return [...this.held].map(([name, value]) => ({ name, length: value.length }));
			case 'drop':
				if (!this.held.delete(args[0])) throw new Failure(`nothing is held as ${args[0] ?? '(none)'}`);
				return { dropped: args[0] };
			case 'close':
				return this.close(args[0]);
			case 'dispose':
				return this.dispose(args[0]);
			case 'download-dir':
				if (args.length > 2) throw new Failure('download-dir takes CONTEXT FOLDER; quote a FOLDER that holds spaces');
				return this.downloadDir(args[0], args[1]);
			case 'stop':
				return this.shutDown();
			default:
				throw new Failure(`unknown command ${command ?? '(none)'}\n${USAGE}`);
		}
	}
}

async function serve(argv) {
	const option = (name) => {
		const at = argv.indexOf(name);
		return at === -1 ? undefined : argv[at + 1];
	};
	const socket = option('--socket') ?? socketPath();
	const portFile = option('--port-file');
	if (!portFile) throw new Failure('serve needs --port-file');
	if (existsSync(socket)) {
		if (await request(socket, ['status']).then(() => true, () => false)) throw new Failure(`a broker already answers on ${socket}`);
		unlinkSync(socket);
	}
	const broker = new Broker(portFile);
	const server = http.createServer((req, res) => {
		let body = '';
		// Without it, a letter such as ø that arrives in two parts breaks.
		req.setEncoding('utf8');
		req.on('data', (chunk) => (body += chunk));
		req.on('end', async () => {
			let status = 200;
			let reply;
			try {
				const { argv: commandArgv, stdin } = JSON.parse(body);
				reply = { ok: true, result: await broker.run(commandArgv, stdin) };
			} catch (error) {
				status = error instanceof Failure ? 400 : 500;
				reply = { ok: false, error: error.message };
			}
			res.on('error', () => {});
			res.writeHead(status, { 'content-type': 'application/json' });
			const hidden = new Map([...broker.held, ...broker.caught]);
			res.end(hideHeld(JSON.stringify(hide(reply, hidden)), hidden));
			if (reply.result?.stopped) server.close(() => process.exit(0));
		});
	});
	const quit = () => broker.shutDown().finally(() => process.exit(0));
	process.on('SIGTERM', quit);
	process.on('SIGINT', quit);
	const umask = process.umask(0o177);
	await new Promise((resolve, reject) => server.listen(socket, resolve).once('error', reject));
	process.umask(umask);
	chmodSync(socket, 0o600);
	process.on('exit', () => {
		try {
			unlinkSync(socket);
		} catch {}
	});
	broker.connect();
}

// ---- The client ---------------------------------------------------------------------------------------------------

function request(socket, argv, stdin) {
	return new Promise((resolve, reject) => {
		const req = http.request({ socketPath: socket, path: '/', method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
			let body = '';
			res.setEncoding('utf8');
			res.on('data', (chunk) => (body += chunk));
			res.on('end', () => {
				try {
					resolve(JSON.parse(body));
				} catch {
					reject(new Failure('the broker sent an unreadable reply'));
				}
			});
		});
		req.on('error', (error) =>
			reject(
				['ENOENT', 'ECONNREFUSED'].includes(error.code)
					? new Failure('no broker is running; start one with: bun --no-env-file --config=/dev/null chrome-broker.mjs start')
					: error,
			),
		);
		req.end(JSON.stringify({ argv, ...(stdin !== undefined && { stdin }) }));
	});
}

async function waitWhileConnecting(socket) {
	const deadline = Date.now() + START_MS;
	for (;;) {
		const reply = await request(socket, ['status']).catch(() => null);
		if (reply && (!reply.ok || reply.result.state !== 'connecting')) return reply;
		if (Date.now() > deadline) return reply;
		await new Promise((resolve) => setTimeout(resolve, 250));
	}
}

async function start() {
	const socket = socketPath();
	const running = await request(socket, ['status']).catch(() => null);
	let reply;
	if (running) {
		if (!running.ok) throw new Failure(running.error ?? 'the broker is not connected');
		if (running.result.state === 'connected') {
			return { ...running, result: { ...running.result, note: 'already running' } };
		}
		if (running.result.state === 'disconnected') {
			const connectReply = await request(socket, ['connect']);
			if (!connectReply.ok) throw new Failure(connectReply.error ?? 'the broker could not connect');
			if (connectReply.result.state !== 'connecting') reply = connectReply;
		}
		reply ??= await waitWhileConnecting(socket);
		if (reply && reply.ok && running.result.state !== 'disconnected' && reply.result.state === 'connected') {
			reply.result.note = 'already running';
		}
	} else {
		const portFile = process.env.CHROME_BROKER_PORT_FILE || windowsPortFile();
		await probeDevToolsPort(portFile);
		const launched = spawnSync(
			'systemd-run',
			[
				'--user',
				`--unit=${unitName()}`,
				'--collect',
				'--quiet',
				process.execPath,
				...(process.versions.bun ? ['--no-env-file', `--config=${devNull}`] : []),
				SCRIPT,
				'serve',
				'--socket',
				socket,
				'--port-file',
				portFile,
			],
			{ encoding: 'utf8', timeout: START_MS },
		);
		if (launched.status !== 0) throw new Failure(`systemd-run could not start the broker: ${(launched.stderr || launched.error?.message || '').trim()}`);
		reply = await waitWhileConnecting(socket);
	}
	if (!reply) throw new Failure(`the broker did not answer; read: journalctl --user -u ${unitName()}`);
	if (!reply.ok) throw new Failure(reply.error ?? 'the broker is not connected');
	if (reply.result.state === 'connecting')
		throw new Failure('still waiting for Chrome to accept the connection, such as an "Allow remote debugging?" prompt; check again with status');
	if (reply.result.state !== 'connected') throw new Failure(reply.result.error ?? 'the broker is not connected');
	return reply;
}

async function main(given) {
	const [command] = given;
	if (!command || command === '--help' || command === '-h') {
		console.log(USAGE);
		return command ? 0 : 2;
	}
	if (command === 'serve') {
		await serve(given.slice(1));
		return null;
	}
	const at = given.indexOf('--who');
	if (at !== -1 && !given[at + 1]) throw new Failure('--who needs the task name');
	const who = at === -1 ? process.env.CHROME_BROKER_WHO : given[at + 1];
	const argv = at === -1 ? given : given.toSpliced(at, 2);
	// The broker runs in a folder of its own, so it reads the init script at the path as the caller meant it.
	const script = command === 'open' ? argv.indexOf('--init-script') : -1;
	if (script !== -1 && argv[script + 1]) argv[script + 1] = resolve(argv[script + 1]);
	if (command === 'start' || command === 'open') {
		const refusal = claimRefusal(who);
		if (refusal) {
			console.error(refusal);
			return 3;
		}
	}
	let stdin;
	if (command === 'store') {
		if (argv.length !== 2) throw new Failure('store takes NAME alone and its value on standard input only, as in: store NAME < file');
		if (process.stdin.isTTY) throw new Failure('store reads its value from standard input, as in: store NAME < file');
		stdin = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
	}
	const reply = command === 'start' ? await start() : await request(socketPath(), argv, stdin);
	if (!reply.ok) {
		console.error(reply.error);
		return 1;
	}
	console.log(JSON.stringify(reply.result));
	return ['on', 'unknown'].includes(reply.result?.setting) ? 5 : 0;
}

if (import.meta.main) {
	main(process.argv.slice(2)).then(
		(code) => {
			if (code !== null) process.exitCode = code;
		},
		(error) => {
			console.error(hideText(error.message));
			process.exitCode = 1;
		},
	);
}
