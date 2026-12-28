/**
 * Housekeeping of the Chromium profile directory.
 *
 * Chromium refuses to start on a profile another instance holds ("The browser is
 * already running for <profile>"). That is what a Ctrl+C leaves behind, since the
 * shutdown path cannot wait for the browser to exit, and what a kill -9 or an OOM
 * kill of the application leaves behind too. Before every launch the profile is
 * therefore made usable: the browser still owning it is killed, then the stale
 * single-instance files are removed.
 * @packageDocumentation
 */
import { sleepSync } from "../util/async.ts";

/** Chromium's single-instance files inside the profile directory. */
/** A /proc entry that is a process id. */
const NUMERIC = /^\d+$/;

const SINGLETON_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"] as const;

/**
 * PID Chromium writes into SingletonLock, whose target is "<hostname>-<pid>".
 * Hostnames contain dashes, so the PID is the segment after the last one.
 * @param path SingletonLock path.
 * @returns The owner PID, undefined when the link is missing or unreadable.
 */
function lockOwnerPid(path: string): number | undefined {
	try {
		const target = Deno.readLinkSync(path);
		const pid = Number(target.slice(target.lastIndexOf("-") + 1));
		return Number.isInteger(pid) && pid > 0 ? pid : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Tells whether a PID exists and has not exited.
 *
 * A zombie ("Z") has already released every descriptor, so it cannot hold the
 * profile: counting it as alive would make the release loop wait forever.
 * @param pid Process id.
 */
function isAlive(pid: number): boolean {
	try {
		const stat = Deno.readTextFileSync(`/proc/${pid}/stat`);
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] !== "Z";
	} catch {
		return false;
	}
}

/** Command line of a process, arguments separated by spaces; undefined when it cannot be read. */
function commandLine(pid: number): string | undefined {
	try {
		return Deno.readTextFileSync(`/proc/${pid}/cmdline`).replaceAll("\0", " ");
	} catch {
		return undefined;
	}
}

/**
 * Tells whether a PID is a process actually started on this profile.
 *
 * Liveness alone is not enough: a lock left by a SIGKILLed browser names a PID
 * the kernel has since recycled for an unrelated process. That process is alive,
 * so the lock was never removed, and the next launch spent 57 s in Chromium's
 * single-instance negotiation with a browser that did not exist.
 * @param pid Process id.
 * @param dir Chromium user data dir the process must name on its command line.
 */
function ownsProfile(pid: number, dir: string): boolean {
	return commandLine(pid)?.includes(dir) ?? false;
}

/**
 * Kills every process started with this profile directory on its command line.
 *
 * Scans /proc instead of shelling out to pkill: pkill -f would also match its own
 * command line, and a name-based match could hit the user's own browser.
 * SIGTERM first - Chromium flushes its profile cache - then SIGKILL.
 * @param dir Chromium user data dir to match.
 * @returns PIDs that were signalled.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: a linear signal/wait/kill sequence, split would hide the order
export function killProfileBrowsersSync(dir: string): number[] {
	const victims: number[] = [];

	for (const entry of Deno.readDirSync("/proc")) {
		if (!(entry.isDirectory && NUMERIC.test(entry.name))) continue;
		const pid = Number(entry.name);
		if (pid !== Deno.pid && commandLine(pid)?.includes(dir)) victims.push(pid);
	}

	if (victims.length === 0) return victims;

	for (const pid of victims) {
		try {
			Deno.kill(pid, "SIGTERM");
		} catch {
			// Already gone.
		}
	}

	// 30 x 100 ms: a Chromium flushing its cache exits well inside this bound, and
	// this runs before the first launch, where latency is already paid.
	for (let i = 0; i < 30 && victims.some((pid) => isAlive(pid)); i++) sleepSync(100);

	for (const pid of victims) {
		if (!isAlive(pid)) continue;
		try {
			Deno.kill(pid, "SIGKILL");
		} catch {
			// Race with its own exit.
		}
	}
	if (victims.some((pid) => isAlive(pid))) sleepSync(200);

	return victims;
}

/**
 * Makes the profile usable: kills the browser owning it, then removes the
 * single-instance files.
 *
 * Order matters. Unlinking SingletonLock while its real owner is alive is what
 * turns this into two browsers sharing one profile - the Home Assistant cache,
 * cookies and Local Storage then get written by both, and the corruption outlives
 * the run. The ownership check, not liveness, is what makes that distinction.
 * @param dir Chromium user data dir.
 */
export function releaseProfileSync(dir: string): void {
	const killed = killProfileBrowsersSync(dir);
	if (killed.length > 0) console.warn("profile: killed leftover chromium", killed);

	for (const name of SINGLETON_FILES) {
		const path = `${dir}/${name}`;
		const owner = lockOwnerPid(path);

		if (owner !== undefined && isAlive(owner)) {
			if (ownsProfile(owner, dir)) {
				console.error(`profile: ${name} owned by live chromium pid ${owner}, not removed`);
				continue;
			}
			console.warn(`profile: ${name} names pid ${owner}, which does not carry this profile: stale, removed`);
		}

		try {
			Deno.removeSync(path);
		} catch {
			// Absent, which is the expected state.
		}
	}
}
