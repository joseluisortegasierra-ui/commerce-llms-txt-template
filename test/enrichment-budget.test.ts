import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENRICHMENT_BUDGET_MS, enrichCatalog, enrichProduct } from "../src/enrichment";
import type { RawProduct } from "../src/lib/types";

const product = (n: number): RawProduct => ({
	slug: `product-${n}`, name: `Product ${n}`, price: 39.95, currency: "EUR",
	category: "outdoor", inStock: true, stockCount: 2, specs: { material: "wood" },
	description: "Source description.", lastUpdated: "2026-12-12T00:00:00Z",
});
const modelResult = { response: JSON.stringify({
	agentSummary: "Model summary.", useCaseTags: ["outdoor"],
	highlights: ["Wood"], bestFor: "Outdoor use",
}) };

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-12-12T00:00:00Z"));
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe("bounded catalog enrichment", () => {
	it("aborts stalled calls at one shared deadline and never starts another batch", async () => {
		const signals: AbortSignal[] = [];
		const complete: Array<(value: unknown) => void> = [];
		const ai = { run: vi.fn((_model: string, _input: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
			signals.push(options!.signal!);
			// Simulate a provider that ignores abort, then finishes late.
			return new Promise<unknown>((resolve) => complete.push(resolve));
		}) };
		const source = Array.from({ length: 11 }, (_, i) => product(i));
		const pending = enrichCatalog(source, ai, "outdoor", "test-model");
		expect(ai.run).toHaveBeenCalledTimes(5);
		await vi.advanceTimersByTimeAsync(ENRICHMENT_BUDGET_MS);
		const results = await pending;
		expect(results).toHaveLength(11);
		expect(new Set(signals).size).toBe(1);
		expect(signals.every((signal) => signal.aborted)).toBe(true);
		expect(results.every((p) => p.enrichment?.mode === "fallback" && p.enrichment.reason === "deadline-exceeded")).toBe(true);
		complete.forEach((resolve) => resolve(modelResult));
		await vi.advanceTimersByTimeAsync(0);
		expect(ai.run).toHaveBeenCalledTimes(5);
		expect(results.map((p) => p.price)).toEqual(source.map((p) => p.price));
		expect(results.every((p) => p.enrichment?.mode === "fallback")).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("gives later batches only the remaining catalog budget", async () => {
		let calls = 0;
		const ai = { run: vi.fn(() => {
			calls++;
			return calls <= 5
				? new Promise<unknown>((resolve) => setTimeout(() => resolve(modelResult), 6_000))
				: new Promise<unknown>(() => {});
		}) };
		const pending = enrichCatalog(Array.from({ length: 11 }, (_, i) => product(i)), ai);
		await vi.advanceTimersByTimeAsync(6_000);
		expect(ai.run).toHaveBeenCalledTimes(10);
		await vi.advanceTimersByTimeAsync(2_000);
		const results = await pending;
		expect(results.slice(0, 5).every((p) => p.enrichment?.mode === "model")).toBe(true);
		expect(results.slice(5).every((p) => p.enrichment?.reason === "deadline-exceeded")).toBe(true);
		expect(ai.run).toHaveBeenCalledTimes(10);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps successful model output and original catalog facts without a leftover timer", async () => {
		const signals: AbortSignal[] = [];
		const ai = { run: vi.fn(async (_model: string, _input: Record<string, unknown>, options?: { signal?: AbortSignal }) => {
			signals.push(options!.signal!);
			return modelResult;
		}) };
		const source = Array.from({ length: 6 }, (_, i) => product(i));
		const results = await enrichCatalog(source, ai, "outdoor", "test-model");
		expect(ai.run).toHaveBeenCalledTimes(6);
		for (let i = 0; i < source.length; i++) {
			expect(results[i]).toMatchObject(source[i]);
			expect(results[i].enrichment).toEqual({ mode: "model", model: "test-model" });
			expect(results[i].agentSummary).toBe("Model summary.");
		}
		await vi.advanceTimersByTimeAsync(ENRICHMENT_BUDGET_MS);
		expect(signals.every((signal) => !signal.aborted)).toBe(true);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("labels invalid model output as fallback instead of claiming AI enrichment", async () => {
		const result = await enrichProduct(product(1), { run: async () => ({ response: "{}" }) }, "outdoor");
		expect(result.enrichment).toEqual({ mode: "fallback", reason: "invalid-response" });
		expect(result.price).toBe(39.95);
		expect(result.description).toBe("Source description.");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("handles a late provider rejection after returning the bounded fallback", async () => {
		let rejectLate: (reason: Error) => void = () => {};
		const pending = enrichProduct(product(1), { run: () => new Promise<unknown>((_, reject) => { rejectLate = reject; }) }, "outdoor");
		await vi.advanceTimersByTimeAsync(ENRICHMENT_BUDGET_MS);
		const result = await pending;
		rejectLate(new Error("provider failed after timeout"));
		await vi.advanceTimersByTimeAsync(0);
		expect(result.enrichment?.reason).toBe("deadline-exceeded");
		expect(vi.getTimerCount()).toBe(0);
	});
});
