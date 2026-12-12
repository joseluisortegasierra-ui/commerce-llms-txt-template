import { SELF, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, it, expect, vi } from "vitest";
import worker from "../src/llms-txt-worker";

describe("catalog origin at the HTTP endpoints", () => {
	afterEach(() => vi.unstubAllGlobals());

	function client() {
		const records = new Map<string, string>();
		const kv = {
			get: async (key: string) => JSON.parse(records.get(key) ?? "null"),
			put: async (key: string, value: string) => { records.set(key, value); },
		} as unknown as KVNamespace;
		return async (path: string, shop: string, options: { AI?: Ai; STORE_CURRENCY?: string } = {}) => {
			const ctx = createExecutionContext();
			const response = await worker.request(path, {}, {
				ENRICHMENT_CACHE: kv, SHOPIFY_STORE_DOMAIN: shop, ...options,
			}, ctx);
			await waitOnExecutionContext(ctx);
			return response;
		};
	}

	const shop = "books.myshopify.com";
	const book = {
		handle: "hardcover", title: "Hardcover", body_html: "A book", tags: [], options: [],
		product_type: "Books", variants: [{ price: "19.95", available: true, grams: 0 }],
	};
	const storePage = (url: string) => Response.json({
		products: new URL(url).searchParams.get("page") === "1" ? [book] : [],
	});

	it("skips model calls during a store outage and resumes once on recovery", async () => {
		const request = client();
		const run = vi.fn(async () => ({ response: JSON.stringify({ agentSummary: "A bound book." }) }));
		const options = { AI: { run } as unknown as Ai, STORE_CURRENCY: "EUR" };
		const fetchStore = vi.fn(async (_url: string) => new Response(null, { status: 503 }));
		vi.stubGlobal("fetch", fetchStore);

		const degraded = await request("/api/products", shop, options);
		const markdown = await request("/llms.txt", shop, options);
		expect(run).toHaveBeenCalledTimes(0);
		expect(degraded.headers.get("cache-control")).toBe("no-store");
		expect(await degraded.json()).toMatchObject({
			fallbackReason: "shopify-unavailable",
			products: expect.arrayContaining([expect.objectContaining({
				currency: "USD", enrichment: { mode: "fallback", reason: "shopify-unavailable" },
			})]),
		});
		expect(await markdown.text()).toContain("All prices in USD");

		fetchStore.mockImplementation(async (url: string) => storePage(url));
		for (let i = 0; i < 2; i++) {
			const recovered = await request("/api/products/hardcover", shop, options);
			expect(await recovered.json()).toMatchObject({
				source: `shopify (${shop})`, product: { currency: "EUR", enrichment: { mode: "model" } },
			});
		}
		expect(run).toHaveBeenCalledTimes(1);
		expect(run).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
			messages: expect.arrayContaining([expect.objectContaining({
				role: "user", content: expect.stringContaining("Price: EUR 19.95"),
			})]),
		}), expect.anything());
	});

	it("preserves the source currency and distinguishes available variants from units", async () => {
		const request = client();
		vi.stubGlobal("fetch", (url: string) => storePage(url));
		const options = { STORE_CURRENCY: "EUR" };
		for (const path of ["/api/raw-catalog", "/api/products"]) {
			expect(await (await request(path, shop, options)).json()).toMatchObject({
				products: [{ price: 19.95, currency: "EUR", stockCount: 1, stockCountUnit: "variants" }],
			});
		}
		for (const path of ["/llms.txt", "/llms-full.txt"]) {
			const text = await (await request(path, shop, options)).text();
			expect(text).toContain("**Price**: EUR 19.95");
			expect(text).toContain("1 variant available");
			expect(text).toContain("Priced at EUR 19.95");
			expect(text).toContain("[Raw product catalog JSON](/api/raw-catalog)");
		}
		expect(await (await request("/api/products/hardcover", shop, { STORE_CURRENCY: "GBP" })).json())
			.toMatchObject({ product: { currency: "GBP" } });
	});

	it("labels a fallback on every surface and retries the store when it recovers", async () => {
		const request = client();
		const shop = "books.myshopify.com";
		const fetchStore = vi.fn(async () => new Response(null, { status: 503 }));
		vi.stubGlobal("fetch", fetchStore);

		for (const path of ["/api/raw-catalog", "/api/products", "/api/products/little-ripper-70-skis"]) {
			const response = await request(path, shop);
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({ source: "sample catalog", fallbackReason: "shopify-unavailable" });
		}
		for (const path of ["/llms.txt", "/llms-full.txt"]) {
			const response = await request(path, shop);
			expect(await response.text()).toContain("sample catalog");
			expect(response.headers.get("cache-control")).toBe("no-store");
		}
		const unavailable = await request("/api/products/store-only-item", shop);
		expect(unavailable.status).toBe(503);
		expect(unavailable.headers.get("cache-control")).toBe("no-store");
		fetchStore.mockImplementation(async () => Response.json({ products: [] }));
		const recovered = await request("/api/products", shop);
		expect(await recovered.json()).toMatchObject({ source: `shopify (${shop})`, productCount: 0 });
		expect((await request("/api/products/store-only-item", shop)).status).toBe(404);
	});

	it("keeps the demonstration and each configured storefront in separate caches", async () => {
		const request = client();
		const fetchStore = vi.fn(async () => Response.json({ products: [] }));
		vi.stubGlobal("fetch", fetchStore);
		expect(await (await request("/api/products", "")).json()).toMatchObject({ source: "sample catalog" });
		for (const shop of ["one.myshopify.com", "two.myshopify.com", "one.myshopify.com"]) {
			expect(await (await request("/api/products", shop)).json()).toMatchObject({
				source: `shopify (${shop})`, productCount: 0,
			});
		}
		expect(fetchStore).toHaveBeenCalledTimes(2);
	});
});

describe("Commerce llms.txt", () => {
	it("returns 200 and JSON on /api (service info)", async () => {
		const response = await SELF.fetch("https://example.com/api");
		expect(response.status).toBe(200);
		const json = (await response.json()) as Record<string, unknown>;
		expect(json).toHaveProperty("merchant");
		expect(json).toHaveProperty("endpoints");
	});

	it("returns raw catalog (pre-enrichment) on /api/raw-catalog", async () => {
		const response = await SELF.fetch("https://example.com/api/raw-catalog");
		expect(response.status).toBe(200);
		const json = (await response.json()) as {
			merchant: string;
			productCount: number;
			products: Array<{ slug: string; name: string; specs: unknown }>;
		};
		expect(json.productCount).toBeGreaterThan(0);
		expect(json.products[0]).toHaveProperty("specs");
		// Raw products should not yet have enriched fields
		expect(json.products[0]).not.toHaveProperty("agentSummary");
	});

	it("returns llms.txt as markdown with correct headers", async () => {
		const response = await SELF.fetch("https://example.com/llms.txt");
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/markdown");
		expect(response.headers.get("content-signal")).toContain("ai-input=yes");
		expect(response.headers.get("cache-control")).toContain("public");
	});

	it("generates valid llms.txt content with products", async () => {
		const response = await SELF.fetch("https://example.com/llms.txt");
		const text = await response.text();
		expect(text).toContain("# ");
		expect(text).toContain("## Products In Stock");
		expect(text).toContain("**Price**");
		expect(text).toContain("**Summary**");
	});

	it("returns llms-full.txt with specs and highlights", async () => {
		const response = await SELF.fetch("https://example.com/llms-full.txt");
		expect(response.status).toBe(200);
		const text = await response.text();
		expect(text).toContain("**Highlights**");
		expect(text).toContain("**Specs**");
	});

	it("returns JSON product catalog on /api/products", async () => {
		const response = await SELF.fetch("https://example.com/api/products");
		expect(response.status).toBe(200);
		const json = (await response.json()) as {
			merchant: string;
			productCount: number;
			products: unknown[];
		};
		expect(json.productCount).toBeGreaterThan(0);
		expect(json.products).toBeInstanceOf(Array);
		expect(json.products.length).toBe(json.productCount);
	});

	it("returns single product by slug", async () => {
		// Use a known slug from the sample catalog to avoid needing two requests
		const response = await SELF.fetch(
			"https://example.com/api/products/little-ripper-70-skis",
		);
		expect(response.status).toBe(200);
		const json = (await response.json()) as {
			product: { slug: string; name: string; agentSummary: string };
		};
		expect(json.product.slug).toBe("little-ripper-70-skis");
		expect(json.product.name).toBeTruthy();
		expect(json.product.agentSummary).toBeTruthy();
	});

	it("returns 404 for unknown product slug", async () => {
		const response = await SELF.fetch(
			"https://example.com/api/products/nonexistent-product-xyz",
		);
		expect(response.status).toBe(404);
		const json = (await response.json()) as { error: string };
		expect(json.error).toBe("Product not found");
	});

	it("lists all documented endpoints on /api", async () => {
		const response = await SELF.fetch("https://example.com/api");
		expect(response.status).toBe(200);
		const json = (await response.json()) as {
			service: string;
			endpoints: Record<string, string>;
		};
		expect(json.endpoints).toHaveProperty("GET /llms.txt");
		expect(json.endpoints).toHaveProperty("GET /api/products");
		expect(json.endpoints).toHaveProperty("GET /api/raw-catalog");
	});

	it("includes merchant config from env vars in llms.txt output", async () => {
		const response = await SELF.fetch("https://example.com/llms.txt");
		const text = await response.text();
		// Default merchant name from wrangler.json vars
		expect(text).toContain("My Store");
		expect(text).toContain("USD");
	});
});
