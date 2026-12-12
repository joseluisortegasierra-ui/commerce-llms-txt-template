/**
 * Commerce llms.txt Worker
 *
 * Dynamically generates /llms.txt for a merchant's product catalog,
 * following the llms.txt spec (https://llmstxt.org) but extended for
 * commerce with real-time inventory and agent-friendly descriptions.
 *
 * This builds on Cloudflare's existing Markdown for Agents feature
 * (which converts HTML to markdown on-the-fly) by going one step
 * further: generating a structured, agent-optimized product catalog
 * that an AI shopping agent can consume in a single request.
 *
 * Endpoints:
 *   GET /llms.txt           — The dynamic llms.txt file (agent-friendly)
 *   GET /llms-full.txt      — Expanded version with full enriched descriptions
 *   GET /api/products       — Full enriched catalog as JSON
 *   GET /api/products/:slug — Single product detail
 *   GET /                   — Service info and endpoint listing
 *
 * Runs on port 8787 (default wrangler dev port).
 */

import { Hono } from "hono";
import { getCatalogWithLiveInventory } from "../lib/catalog";
import { fetchShopifyCatalog } from "../lib/shopify";
import { formatAvailability, formatPrice } from "../lib/product-display";
import { enrichCatalog, fallbackEnrichment } from "../enrichment";
import type { RawProduct, EnrichedProduct } from "../lib/types";

interface Env {
	AI?: Ai;
	ENRICHMENT_CACHE: KVNamespace;
	SHOPIFY_STORE_DOMAIN?: string;
	SHOPIFY_STORE_PASSWORD?: string;
	MERCHANT_NAME?: string;
	MERCHANT_DESCRIPTION?: string;
	STORE_CURRENCY?: string;
	SHIPPING_POLICY?: string;
	RETURN_POLICY?: string;
	MERCHANT_VERTICAL?: string;
	ENRICHMENT_CACHE_TTL?: string;
	AI_MODEL?: string;
}

const app = new Hono<{ Bindings: Env }>();

// Global error handler
app.onError((err, c) => {
	console.error(`[Error] ${c.req.method} ${c.req.path}: ${err.message}`);
	return c.json({ error: "Internal server error" }, 500);
});

/** Resolve merchant config from env vars with sensible defaults. */
function getMerchantConfig(env: Env) {
	return {
		name: env.MERCHANT_NAME || "My Store",
		description:
			env.MERCHANT_DESCRIPTION ||
			"Product catalog powered by Commerce llms.txt",
		currency: env.STORE_CURRENCY?.trim().toUpperCase() || "USD",
		shippingPolicy: env.SHIPPING_POLICY || "",
		returnPolicy: env.RETURN_POLICY || "",
		vertical: env.MERCHANT_VERTICAL || "general retail",
		cacheTtl: parseInt(env.ENRICHMENT_CACHE_TTL || "3600", 10),
	};
}

// ---------------------------------------------------------------------------
// Enrichment with KV-backed caching
// ---------------------------------------------------------------------------

interface Catalog<T> {
	products: T[];
	source: string;
	fallbackReason?: "shopify-unavailable";
}

function configuredShop(env: Env): string {
	return env.SHOPIFY_STORE_DOMAIN?.trim().toLowerCase() || "";
}

async function loadRawCatalog(env: Env): Promise<Catalog<RawProduct>> {
	const shop = configuredShop(env);
	if (!shop) return { products: getCatalogWithLiveInventory(), source: "sample catalog" };
	try {
		const products = await fetchShopifyCatalog(shop, env.SHOPIFY_STORE_PASSWORD, getMerchantConfig(env).currency);
		return { products, source: `shopify (${shop})` };
	} catch {
		console.warn("[Catalog] Shopify is unavailable. Serving the sample catalog.");
		return { products: getCatalogWithLiveInventory(), source: "sample catalog", fallbackReason: "shopify-unavailable" };
	}
}

async function getEnrichedCatalog(
	env: Env,
	ctx?: Pick<ExecutionContext, "waitUntil">,
): Promise<Catalog<EnrichedProduct>> {
	const config = getMerchantConfig(env);
	const cacheTtlSeconds = config.cacheTtl;
	const shop = configuredShop(env);
	// Older entries do not identify the currency and inventory units used for descriptions.
	const cacheKey = shop ? `enriched-catalog:v3:shop:${shop}:${config.currency}` : "enriched-catalog:v3:demo";
	const cached = await env.ENRICHMENT_CACHE.get<Catalog<EnrichedProduct>>(cacheKey, "json");
	if (cached) {
		return cached;
	}

	const raw = await loadRawCatalog(env);
	if (raw.fallbackReason) {
		const reason = raw.fallbackReason;
		return { ...raw, products: raw.products.map((product) => fallbackEnrichment(product, reason)) };
	}
	const catalog = raw.products;

	// Enrich with Workers AI, or fall back to rule-based enrichment
	let enriched: EnrichedProduct[];
	if (env.AI) {
		try {
			enriched = await enrichCatalog(
				catalog,
				env.AI,
				config.vertical,
				env.AI_MODEL,
			);
			console.log(
				`[Enrichment] ${enriched.filter((p) => p.enrichment?.mode === "model").length} model results, ${enriched.filter((p) => p.enrichment?.mode === "fallback").length} fallback results`,
			);
		} catch (err) {
			console.log(`[Enrichment] AI call failed, using fallback: ${err}`);
			enriched = catalog.map((product) => fallbackEnrichment(product, "model-error"));
		}
	} else {
		console.log(
			`[Enrichment] No AI binding available (local dev), using fallback enrichment`,
		);
		enriched = catalog.map((product) => fallbackEnrichment(product));
	}

	const result = { ...raw, products: enriched };
	const kvWrite = env.ENRICHMENT_CACHE.put(
		cacheKey,
		JSON.stringify(result),
		{
			expirationTtl: cacheTtlSeconds,
		},
	).then(() => {
		console.log(
			`[Cache] Wrote ${enriched.length} products to KV cache (TTL: ${cacheTtlSeconds}s)`,
		);
	});
	if (ctx) {
		ctx.waitUntil(kvWrite);
	} else {
		await kvWrite;
	}

	return result;
}

// ---------------------------------------------------------------------------
// llms.txt generation (follows https://llmstxt.org spec)
// ---------------------------------------------------------------------------

interface MerchantConfig {
	name: string;
	description: string;
	currency: string;
	shippingPolicy: string;
	returnPolicy: string;
	vertical: string;
	cacheTtl: number;
}

/** Old cache entries have no provenance; do not relabel them as model output. */
function enrichmentStatus(products: EnrichedProduct[]): string {
	const model = products.filter((p) => p.enrichment?.mode === "model").length;
	const fallback = products.filter((p) => p.enrichment?.mode === "fallback").length;
	const unknown = products.length - model - fallback;
	return `${model} model, ${fallback} fallback, ${unknown} unverified cached`;
}

function generateLlmsTxt(
	catalog: Catalog<EnrichedProduct>,
	full: boolean,
	config: MerchantConfig,
): string {
	const { products } = catalog;
	const inStockProducts = products.filter((p) => p.inStock);
	const outOfStockProducts = products.filter((p) => !p.inStock);
	const categories = [...new Set(products.map((p) => p.category))];
	const now = new Date().toISOString();

	let txt = `# ${config.name}

> ${config.description}.

- **Generated**: ${now}
- **Catalog source**: ${catalog.source}${catalog.fallbackReason ? " (Shopify unavailable)" : ""}${catalog.source === "sample catalog" ? " — demonstration products and simulated inventory" : ""}
- **Total products**: ${products.length} (${inStockProducts.length} in stock, ${outOfStockProducts.length} out of stock)
- **Categories**: ${categories.join(", ")}
- **Description provenance**: ${enrichmentStatus(products)}. Fallback descriptions use the existing catalog rules; unverified cached entries predate provenance metadata.
- **Pricing**: All prices in ${products[0]?.currency ?? config.currency}, tax not included
`;

	if (config.shippingPolicy) {
		txt += `- **Shipping**: ${config.shippingPolicy}\n`;
	}
	if (config.returnPolicy) {
		txt += `- **Returns**: ${config.returnPolicy}\n`;
	}

	txt += `
## Products In Stock

`;

	for (const product of inStockProducts) {
		txt += `### ${product.name}\n`;
		txt += `- **Price**: ${formatPrice(product)}\n`;
		txt += `- **Category**: ${product.category}\n`;
		txt += `- **Availability**: ${formatAvailability(product)}\n`;
		txt += `- **Summary**: ${product.agentSummary}\n`;
		txt += `- **Best for**: ${product.bestFor}\n`;
		txt += `- **Use cases**: ${product.useCaseTags.join(", ")}\n`;

		if (full) {
			txt += `- **Highlights**:\n`;
			for (const h of product.highlights) {
				txt += `  - ${h}\n`;
			}
			txt += `- **Specs**:\n`;
			for (const [key, val] of Object.entries(product.specs)) {
				txt += `  - ${key.replace(/_/g, " ")}: ${val}\n`;
			}
		}

		txt += `- [Product details](/api/products/${product.slug})\n\n`;
	}

	if (outOfStockProducts.length > 0) {
		txt += `## Currently Out of Stock\n\n`;
		for (const product of outOfStockProducts) {
			txt += `### ${product.name}\n`;
			txt += `- **Price**: ${formatPrice(product)}\n`;
			txt += `- **Category**: ${product.category}\n`;
			txt += `- **Availability**: Out of stock\n`;
			txt += `- **Summary**: ${product.agentSummary}\n`;
			txt += `- [Product details](/api/products/${product.slug})\n\n`;
		}
	}

	txt += `## Optional

- [Raw product catalog JSON](/api/raw-catalog): Product data before enrichment
- [API documentation](/api): Available API endpoints for programmatic access
`;

	return txt;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

app.get("/llms.txt", async (c) => {
	const catalog = await getEnrichedCatalog(c.env, c.executionCtx);
	const config = getMerchantConfig(c.env);
	const txt = generateLlmsTxt(catalog, false, config);

	return new Response(txt, {
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			// Rough token estimate (chars / 4) so consuming agents can gauge size before parsing.
			"x-markdown-tokens": String(Math.ceil(txt.length / 4)),
			// Content-Signal is a proposed header for signaling content preferences to AI agents.
			// ai-input=yes: this content is intended for AI consumption.
			// search=yes: this content may be indexed by search engines.
			// ai-train=no: this content should not be used for model training.
			// See: https://contentcredentials.org/
			"Content-Signal": "ai-input=yes, search=yes, ai-train=no",
			"Cache-Control": catalog.fallbackReason ? "no-store" : "public, max-age=300",
		},
	});
});

app.get("/llms-full.txt", async (c) => {
	const catalog = await getEnrichedCatalog(c.env, c.executionCtx);
	const config = getMerchantConfig(c.env);
	const txt = generateLlmsTxt(catalog, true, config);

	return new Response(txt, {
		headers: {
			"Content-Type": "text/markdown; charset=utf-8",
			"x-markdown-tokens": String(Math.ceil(txt.length / 4)),
			"Content-Signal": "ai-input=yes, search=yes, ai-train=no", // see /llms.txt handler for docs
			"Cache-Control": catalog.fallbackReason ? "no-store" : "public, max-age=300",
		},
	});
});

app.get("/api/products", async (c) => {
	const catalog = await getEnrichedCatalog(c.env, c.executionCtx);
	const config = getMerchantConfig(c.env);
	if (catalog.fallbackReason) c.header("Cache-Control", "no-store");
	return c.json({
		merchant: config.name,
		productCount: catalog.products.length,
		generatedAt: new Date().toISOString(),
		...catalog,
	});
});

app.get("/api/products/:slug", async (c) => {
	const slug = c.req.param("slug");
	const { products, ...origin } = await getEnrichedCatalog(c.env, c.executionCtx);
	const product = products.find((p) => p.slug === slug);
	if (origin.fallbackReason) c.header("Cache-Control", "no-store");
	if (!product) {
		if (origin.fallbackReason) return c.json({ error: "Store catalog unavailable", slug, ...origin }, 503);
		return c.json({ error: "Product not found", slug, ...origin }, 404);
	}

	return c.json({ product, ...origin });
});

app.get("/api", (c) => {
	const config = getMerchantConfig(c.env);
	return c.json({
		service: `${config.name} — Commerce API`,
		merchant: config.name,
		description: config.description,
		configuredSource: configuredShop(c.env) || "sample catalog",
		dataSource: configuredShop(c.env) ? "See /api/raw-catalog for the active source" : "sample catalog",
		endpoints: {
			"GET /llms.txt":
				"Agent-optimized product catalog (llms.txt format, concise)",
			"GET /llms-full.txt":
				"Agent-optimized product catalog (llms.txt format, full details with specs)",
			"GET /api/products": "Complete product catalog as JSON",
			"GET /api/products/:slug": "Single product detail as JSON",
			"GET /api/raw-catalog":
				"Raw merchant catalog (pre-enrichment) — the input to Workers AI",
		},
		note: "Read /llms.txt for the product catalog, its source and description provenance.",
	});
});

// Raw (pre-enrichment) catalog — used by the built-in UI to visualize
// what Workers AI adds on top of the merchant's source data.
app.get("/api/raw-catalog", async (c) => {
	const catalog = await loadRawCatalog(c.env);
	if (catalog.fallbackReason) c.header("Cache-Control", "no-store");
	const config = getMerchantConfig(c.env);
	return c.json({
		merchant: config.name,
		productCount: catalog.products.length,
		...catalog,
	});
});

export default app;

