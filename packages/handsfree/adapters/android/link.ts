/**
 * A Link is one connection to the app, line-oriented. The bridge client and the fake companion app only know this
 * interface; `connectUnix` is the real transport (Unix-domain socket), `memoryLinkPair` a synchronous in-memory
 * one used by the contract tests so the core scenarios can stay synchronous.
 */
import { lstatSync, type Stats } from "node:fs";
import net from "node:net";
import { dirname } from "node:path";
import { createLineSplitter, encode } from "./protocol.ts";

export interface LinkHandlers {
	onLine(line: string): void;
	/** Called exactly once, whoever closed. */
	onClose(reason?: string): void;
	/** The endpoint is untrustworthy: nothing was connected or sent, and retrying will not help. Followed by `onClose`. */
	onRefuse?(reason: string): void;
}

export interface Link {
	/** One JSON line (the `\n` is added here). No-op after close. */
	write(msg: object): void;
	close(): void;
}

/** Opens a connection; failures are reported through `h.onClose`, never thrown. */
export type Connect = (h: LinkHandlers) => Link;

export function wrapSocket(sock: net.Socket, h: LinkHandlers): Link {
	let closed = false;
	const finish = (reason?: string): void => {
		if (closed) return;
		closed = true;
		h.onClose(reason);
	};
	const split = createLineSplitter(
		(l) => !closed && h.onLine(l),
		() => {
			sock.destroy();
			finish("line too long");
		},
	);
	sock.on("data", (d: Buffer) => split.push(d));
	sock.on("error", (e) => finish(e.message));
	sock.on("close", () => finish());
	return {
		write(msg) {
			if (!closed && sock.writable) sock.write(encode(msg));
		},
		close() {
			sock.destroy();
			finish();
		},
	};
}

export interface SocketCheckDeps {
	/** `lstat` (never follows a final symlink). */
	lstat(path: string): Pick<Stats, "uid" | "mode" | "isSocket" | "isDirectory">;
	/** The current uid; undefined where there is none (the owner check is then skipped). */
	uid: number | undefined;
}

export const realSocketCheckDeps: SocketCheckDeps = {
	lstat: (p) => lstatSync(p),
	uid: typeof process.getuid === "function" ? process.getuid() : undefined,
};

/**
 * Whether the bridge socket may be trusted with the token: a real socket (not a symlink, not a regular file)
 * owned by us with no group/other access, inside a directory owned by us that no group/other can write to
 * (otherwise someone else could swap in their own socket and read the token). Returns the refusal reason;
 * `transient` = the socket is just not there (yet): the app may still be starting, so the caller keeps retrying.
 */
export function checkSocketPath(path: string, d: SocketCheckDeps = realSocketCheckDeps): { reason: string; transient: boolean } | undefined {
	const dir = dirname(path);
	const fail = (what: string, transient = false) => ({ reason: `refusing to send the bridge token: ${what}`, transient });
	let sock: ReturnType<SocketCheckDeps["lstat"]>;
	let parent: ReturnType<SocketCheckDeps["lstat"]>;
	try {
		sock = d.lstat(path);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		return fail(`cannot stat socket ${path} (${code ?? "error"})`, code === "ENOENT");
	}
	try {
		parent = d.lstat(dir);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		return fail(`cannot stat directory ${dir} (${code ?? "error"})`, code === "ENOENT");
	}
	if (!sock.isSocket()) return fail(`${path} is not a socket (symlinks are not followed)`);
	if (!parent.isDirectory()) return fail(`${dir} is not a directory`);
	if (d.uid !== undefined) {
		if (sock.uid !== d.uid) return fail(`socket ${path} is not owned by the current user`);
		if (parent.uid !== d.uid) return fail(`directory ${dir} is not owned by the current user`);
	}
	if ((sock.mode & 0o077) !== 0) return fail(`socket ${path} is accessible by group/other (mode ${(sock.mode & 0o777).toString(8)}); it must be 0600`);
	if ((parent.mode & 0o022) !== 0) return fail(`directory ${dir} is writable by group/other (mode ${(parent.mode & 0o777).toString(8)}); it must be 0700`);
	return undefined;
}

export function connectUnix(path: string, deps: SocketCheckDeps = realSocketCheckDeps): Connect {
	return (h) => {
		const bad = checkSocketPath(path, deps);
		if (bad) {
			let closed = false;
			queueMicrotask(() => {
				if (closed) return;
				closed = true;
				h.onClose(bad.reason);
			});
			if (!bad.transient) h.onRefuse?.(bad.reason);
			return { write() {}, close() { closed = true; } };
		}
		const sock = net.connect({ path });
		return wrapSocket(sock, h);
	};
}

/** Connects straight to an acceptor (the fake app); delivery is synchronous. */
export type Acceptor = () => LinkHandlers & { attach(l: Link): void };

export function memoryConnect(accept: Acceptor): Connect {
	return (ha) => {
		let closed = false;
		const hb = accept();
		const close = (reason?: string): void => {
			if (closed) return;
			closed = true;
			ha.onClose(reason);
			hb.onClose(reason);
		};
		const linkA: Link = {
			write: (m) => !closed && hb.onLine(JSON.stringify(m)),
			close: () => close(),
		};
		const linkB: Link = {
			write: (m) => !closed && ha.onLine(JSON.stringify(m)),
			close: () => close(),
		};
		hb.attach(linkB);
		return linkA;
	};
}
