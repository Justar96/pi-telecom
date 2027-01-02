/**
 * config — every knob, read from the environment at call time (never at import).
 *
 * Telecom has no config file on purpose: a knob is an environment variable, so a launcher
 * (tmux script, pi-subagents, CI) can set it per process without touching shared state.
 */
import { CALLSIGN_PATTERN } from "./callsign.ts";

/** How hard the edit guard pushes back when a peer's work collides with this agent's. */
export type GuardMode = "strict" | "standard" | "off";

export interface TelecomConfig {
	/** `strict`: block stale edits and every claimed path. `standard`: block stale whole-file
	 *  writes, warn on stale edits, block a claimed path once. `off`: never block. */
	guard: GuardMode;
	/** Default wait for `ask`, in milliseconds. */
	askTimeoutMs: number;
	/** Peer messages that may wake (start a turn in) this agent per rolling minute. Messages over
	 *  the limit still arrive, passively, so a chatty peer cannot burn this agent's tokens. 0 = never
	 *  wake automatically (asks and explicit human team tasks still wake). */
	maxWakesPerMinute: number;
	/** Fixed address for this session. */
	callsign: string | undefined;
	/** Use numbers for automatic addresses, including subagents. */
	numbers: boolean;
	/** Start disconnected unless this session has an explicit command override. */
	disabled: boolean;
	/** Claim time-to-live without activity, in milliseconds. */
	claimTtlMs: number;
	/** Name the pi session after its callsign and task (`Runtime.nameSession`). On unless turned off. */
	sessionName: boolean;
	/** How often the inbox loop runs, in milliseconds. Tests shorten it; users have no reason to. */
	tickMs: number;
	/** How often the heartbeat (claim expiry, the sweep) runs, in milliseconds. Tests shorten it too. */
	heartbeatMs: number;
}

export const ENV = {
	dir: "PI_TELECOM_DIR",
	guard: "PI_TELECOM_GUARD",
	askTimeout: "PI_TELECOM_ASK_TIMEOUT_MS",
	maxWakes: "PI_TELECOM_MAX_WAKES",
	callsign: "PI_TELECOM_CALLSIGN",
	numbers: "PI_TELECOM_NUMBERS",
	disable: "PI_TELECOM_DISABLE",
	claimTtl: "PI_TELECOM_CLAIM_TTL_MIN",
	sessionName: "PI_TELECOM_SESSION_NAME",
	tickMs: "PI_TELECOM_TICK_MS",
	heartbeatMs: "PI_TELECOM_HEARTBEAT_MS",
} as const;

/** How long an ask stays open before its asker is told no answer came. Nothing blocks on it, and
 *  it is meant for "tell me when your job is done": peers' jobs run for tens of minutes. */
const DEFAULT_ASK_TIMEOUT_MS = 30 * 60_000;
export const MAX_ASK_TIMEOUT_MS = 60 * 60_000;
const DEFAULT_MAX_WAKES = 6;
const DEFAULT_CLAIM_TTL_MIN = 120;
const DEFAULT_TICK_MS = 500;
const DEFAULT_HEARTBEAT_MS = 15_000;

function positive(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** Like `positive`, but 0 is a meaningful value ("never"). */
function nonNegative(raw: string | undefined, fallback: number): number {
	if (raw === undefined || raw.trim() === "") return fallback;
	const value = Number(raw);
	return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function truthy(raw: string | undefined): boolean {
	return /^(1|true|yes|on)$/i.test(raw?.trim() ?? "");
}

/** For a setting that is on by default: only an explicit "no" turns it off. */
function falsy(raw: string | undefined): boolean {
	return /^(0|false|no|off)$/i.test(raw?.trim() ?? "");
}

export function readConfig(env: NodeJS.ProcessEnv = process.env): TelecomConfig {
	const guardRaw = env[ENV.guard]?.trim().toLowerCase();
	const guard: GuardMode =
		guardRaw === "strict" || guardRaw === "off" || guardRaw === "standard" ? guardRaw : "standard";
	const callsign = env[ENV.callsign]?.trim().toLowerCase();
	return {
		guard,
		askTimeoutMs: Math.min(positive(env[ENV.askTimeout], DEFAULT_ASK_TIMEOUT_MS), MAX_ASK_TIMEOUT_MS),
		maxWakesPerMinute: Math.floor(nonNegative(env[ENV.maxWakes], DEFAULT_MAX_WAKES)),
		callsign: callsign && CALLSIGN_PATTERN.test(callsign) ? callsign : undefined,
		numbers: truthy(env[ENV.numbers]),
		disabled: truthy(env[ENV.disable]),
		claimTtlMs: positive(env[ENV.claimTtl], DEFAULT_CLAIM_TTL_MIN) * 60_000,
		sessionName: !falsy(env[ENV.sessionName]),
		tickMs: positive(env[ENV.tickMs], DEFAULT_TICK_MS),
		heartbeatMs: positive(env[ENV.heartbeatMs], DEFAULT_HEARTBEAT_MS),
	};
}
