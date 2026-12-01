// Map CLI provider selections to model IDs and report safe startup model errors.
import { chatGPTProviderId } from "./chatgpt-credentials.ts";

export type SubscriptionProvider = "chatgpt" | "anthropic" | "github-copilot";

/** Check a provider name received at the CLI boundary. */
export function isSubscriptionProvider(value: string | undefined): value is SubscriptionProvider {
	return value === "chatgpt" || value === "anthropic" || value === "github-copilot";
}

/** Map the login name to the provider ID used in Durable's model selection. */
export function modelProviderId(provider: SubscriptionProvider) {
	return provider === "chatgpt" ? chatGPTProviderId : provider;
}
export class ProviderModelUnavailable extends Error {
	constructor(reason: "unlisted" | "existing-root", catalog = "selected provider's catalog") {
		super(
			reason === "unlisted"
				? `The exact model is unavailable in the ${catalog}; no substitute was selected.`
				: "The root conversation already uses a different model; Nest did not change it or start with a substitute.",
		);
	}
}
