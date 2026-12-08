import { defineWorkersProject } from "@cloudflare/vitest-pool-workers/config";
import worker from "./wrangler.json";

export default defineWorkersProject({
	test: {
		testTimeout: 60000,
		poolOptions: {
			workers: {
				main: worker.main,
				singleWorker: true,
				remoteBindings: false,
				miniflare: {
					compatibilityDate: worker.compatibility_date,
					compatibilityFlags: worker.compatibility_flags,
					kvNamespaces: ["ENRICHMENT_CACHE"],
					bindings: { ...worker.vars, SHOPIFY_STORE_DOMAIN: "" },
				},
			},
		},
	},
});
