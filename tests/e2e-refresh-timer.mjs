// An OMP extension for the end-to-end tests (see e2e-harness.mjs). OMP waits four and a half minutes before it
// refreshes a prompt cache. Here it waits REFRESH_AFTER_MS, in every thread that loads the extension.

if (!globalThis.refreshTimer) {
	const { setTimeout } = globalThis;
	const wait = Number(process.env.REFRESH_AFTER_MS);
	globalThis.refreshTimer = (run, ms, ...args) => setTimeout(run, ms > 200_000 && ms <= 270_000 ? wait : ms, ...args);
	globalThis.setTimeout = Object.assign(globalThis.refreshTimer, setTimeout);
}

export default function () {}
