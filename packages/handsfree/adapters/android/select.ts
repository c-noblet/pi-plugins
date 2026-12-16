/** Which adapter set to use, from the environment the companion app gave pi (or the developer gave it). */
import { ENV_SOCKET, ENV_TOKEN } from "./protocol.ts";

export type AdapterChoice =
	| { kind: "sim" }
	| { kind: "desktop" }
	| { kind: "android"; socket: string; token: string }
	/** Android was asked for but the spawn env is incomplete: one clear error, no adapters. */
	| { kind: "android-misconfigured"; message: string };

/**
 * `HANDSFREE_ADAPTER=sim` always wins (developer override). `HANDSFREE_ADAPTER=android`, or a socket path in
 * `HANDSFREE_BRIDGE_SOCKET` (the companion spawn), selects the phone bridge; it then needs `HANDSFREE_BRIDGE_TOKEN`
 * too. Otherwise desktop (when pi has a terminal UI; the caller falls back to sim without one).
 */
export function chooseAdapter(env: Record<string, string | undefined>): AdapterChoice {
	const forced = env.HANDSFREE_ADAPTER?.trim().toLowerCase();
	if (forced === "sim") return { kind: "sim" };
	if (forced === "desktop") return { kind: "desktop" };
	const socket = env[ENV_SOCKET]?.trim();
	const token = env[ENV_TOKEN];
	if (forced !== "android" && !socket) return { kind: "desktop" };
	if (!socket) return { kind: "android-misconfigured", message: `handsfree: Android bridge requested but ${ENV_SOCKET} is not set` };
	if (!token) return { kind: "android-misconfigured", message: `handsfree: Android bridge requested but ${ENV_TOKEN} is not set (the token is required)` };
	return { kind: "android", socket, token };
}
