import type { RawProduct } from "./types";

export function formatPrice(product: Pick<RawProduct, "currency" | "price">): string {
	return `${product.currency} ${product.price}`;
}

export function formatAvailability(product: Pick<RawProduct, "inStock" | "stockCount" | "stockCountUnit">): string {
	if (!product.inStock) return "Out of stock";
	if (!product.stockCountUnit || product.stockCount <= 0) return "In stock";
	const noun = product.stockCountUnit === "variants" ? "variant" : "unit";
	const plural = product.stockCount === 1 ? "" : "s";
	return `In stock (${product.stockCount} ${noun}${plural} available)`;
}
