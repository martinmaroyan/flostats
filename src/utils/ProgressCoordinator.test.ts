import { afterEach, expect, it, vi } from "vitest";
import { nprogress, nprogressStore } from "@mantine/nprogress";
import { ProgressCoordinator } from "./ProgressCoordinator";

afterEach(() => { nprogress.reset(); vi.useRealTimers(); });

it("does not advance on elapsed time and updates only when measured work completes", async () => {
	vi.useFakeTimers();
	vi.stubGlobal("window", globalThis);
	const progress = new ProgressCoordinator();
	progress.registerOperation("download", 1);
	progress.start();
	await vi.advanceTimersByTimeAsync(5000);
	expect(nprogressStore.getState().progress).toBe(0);
	progress.updateOperation("download", 40);
	await vi.advanceTimersByTimeAsync(20);
	expect(nprogressStore.getState().progress).toBe(40);
	await vi.advanceTimersByTimeAsync(5000);
	expect(nprogressStore.getState().progress).toBe(40);
});
