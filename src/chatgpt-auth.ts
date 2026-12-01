// Use Pi AI's existing ChatGPT OAuth flow with Nest-owned credentials, never API-key fallback.
import { createModels } from "@earendil-works/pi-ai";
import type { AuthInteraction } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { loadChatGPTCatalog } from "./chatgpt-catalog.ts";
import { ChatGPTCredentials, chatGPTProviderId } from "./chatgpt-credentials.ts";
import { ProviderModelUnavailable } from "./provider-model.ts";
import { claimInstallation } from "./writer-lock.ts";

/** Sign in under the writer lease. Only the browser interaction is shared with the caller. */
export async function connectChatGPT(path: string, interaction: AuthInteraction): Promise<void> {
	const callbackHost = process.env.PI_OAUTH_CALLBACK_HOST;
	if (callbackHost && callbackHost !== "127.0.0.1") {
		throw new Error("Nest requires the ChatGPT OAuth callback to bind to 127.0.0.1");
	}
	const { directory, writer } = await claimInstallation(path);
	try {
		const credentials = await ChatGPTCredentials.open(directory);
		const device = await credentials.prepareLogin();
		const models = chatGPTModels(credentials);
		try {
			await models.login(chatGPTProviderId, "oauth", interaction, {
				getDeviceId: () => device,
				agentName: "Nest",
			});
		} catch {
			// Provider errors can include a raw token response. Do not surface it through Nest.
			throw new Error(
				interaction.signal?.aborted ? "ChatGPT sign-in cancelled" : "ChatGPT sign-in did not complete",
			);
		}
	} finally {
		writer.close();
	}
}

/** Load subscription-only models for an already connected installation whose writer lease is held. */
export async function openChatGPTModels(directory: string, modelId?: string) {
	const credentials = await ChatGPTCredentials.open(directory);
	const models = chatGPTModels(credentials);
	const provider = models.getProvider(chatGPTProviderId);
	if (!provider || !(await models.checkAuth(chatGPTProviderId))) {
		throw new Error("Nest has no ChatGPT subscription login for this state directory");
	}
	const builtin = provider.getModels();
	const imported = await loadChatGPTCatalog(
		directory,
		modelId && !models.getModel(chatGPTProviderId, modelId) ? modelId : undefined,
	);
	const extra = imported.filter(({ id }) => !builtin.some((model) => model.id === id));
	if (extra.length) {
		const chat = [...builtin, ...extra];
		const all = [...(provider.getAllModels?.() ?? builtin), ...extra];
		models.setProvider({ ...provider, getModels: () => chat, getAllModels: () => all });
	}
	if (modelId !== undefined && !models.getModel(chatGPTProviderId, modelId)) {
		throw new ProviderModelUnavailable("unlisted", "built-in, Pi, and cached ChatGPT catalogs");
	}
	return models;
}

function chatGPTModels(credentials: ChatGPTCredentials) {
	const provider = openaiProvider();
	const oauth = provider.auth.oauth;
	if (!oauth) {
		throw new Error("Pi AI does not expose ChatGPT subscription authentication");
	}
	const models = createModels({ credentials });
	models.setProvider({
		...provider,
		auth: {
			oauth: {
				...oauth,
				async refresh(credential, signal) {
					try {
						return await oauth.refresh(credential, signal);
					} catch {
						signal.throwIfAborted();
						throw new Error("ChatGPT subscription refresh failed; sign in again if the problem persists");
					}
				},
			},
		},
	});
	return models;
}
