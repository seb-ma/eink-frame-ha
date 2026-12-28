/**
 * systemd watchdog: tells the service manager that the event loop still runs.
 *
 * A native call that never returns freezes the whole application, signal
 * handlers included. Nothing inside the process can recover from that: the
 * notifications stop, and systemd kills and restarts the service.
 * @packageDocumentation
 */

/** Sends one keep-alive to systemd. */
async function notifySystemd(): Promise<void> {
	const { success, stderr } = await new Deno.Command("systemd-notify", { args: ["WATCHDOG=1"] }).output();
	if (!success) throw new Error(new TextDecoder().decode(stderr).trim());
}

/**
 * Notifies the watchdog a few times per period. Does nothing when the service
 * has no `WatchdogSec`, i.e. outside systemd.
 * @param periodUs The watchdog period in µs, as systemd passes it in `WATCHDOG_USEC`.
 * @param notify Sends one keep-alive.
 * @returns Stops the notifications.
 */
export function startWatchdog(
	periodUs: string | undefined = Deno.env.get("WATCHDOG_USEC"),
	notify: () => Promise<void> = notifySystemd,
): () => void {
	const periodMs = Number(periodUs) / 1000;
	if (!(Number.isFinite(periodMs) && periodMs > 0)) return () => {};

	const beat = () => {
		notify().catch((error) => console.warn("watchdog notification failed:", (error as Error).message));
	};
	beat();
	const timer = setInterval(beat, periodMs / 4);
	console.log(`watchdog: notifying systemd every ${Math.round(periodMs / 4000)} s`);
	return () => clearInterval(timer);
}
