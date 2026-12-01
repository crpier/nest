// Use the pinned Pi AI account login flows without falling back to ambient credentials.
import { createModels } from "@earendil-works/pi-ai";
import type { AuthInteraction } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { copilotEnterpriseDomain, openProviderCredentials } from "./provider-credentials.ts";
import { claimInstallation } from "./writer-lock.ts";

const providers = { anthropic: anthropicProvider, "github-copilot": githubCopilotProvider };
type AccountProvider = keyof typeof providers;

/** Sign in with Pi AI's Anthropic browser callback under the installation's writer lease. */
export function connectAnthropic(path: string, interaction: AuthInteraction) {
	const host = process.env.PI_OAUTH_CALLBACK_HOST;
	if (host && host !== "127.0.0.1") {
		throw new Error("Nest requires the Anthropic OAuth callback to bind to 127.0.0.1");
	}
	return connect(path, "anthropic", {
		...interaction,
		prompt(prompt) {
			if (prompt.type === "select" && prompt.options.some(({ id }) => id === "browser")) {
				return Promise.resolve("browser");
			}
			return interaction.prompt(prompt);
		},
	});
}

/** Sign in with Pi AI's GitHub Copilot device flow; it may enable eligible models. */
export function connectCopilot(path: string, interaction: AuthInteraction, enterpriseDomain?: string) {
	if (enterpriseDomain !== undefined && !copilotEnterpriseDomain.test(enterpriseDomain)) {
		throw new Error("Use a GitHub Enterprise Cloud hostname ending in .ghe.com");
	}
	return connect(path, "github-copilot", {
		...interaction,
		prompt(prompt) {
			return prompt.type === "text" ? Promise.resolve(enterpriseDomain ?? "") : interaction.prompt(prompt);
		},
	});
}

/** Open the signed-in provider for an installation whose writer lease is already held. */
export async function openAccountModels(directory: string, id: AccountProvider) {
	const models = await subscriptionModels(directory, id);
	if (!(await models.checkAuth(id))) {
		throw new Error(`Nest has no ${id} subscription login for this state directory`);
	}
	return models;
}

async function connect(path: string, id: AccountProvider, interaction: AuthInteraction) {
	const { directory, writer } = await claimInstallation(path);
	try {
		const models = await subscriptionModels(directory, id);
		await models.login(id, "oauth", interaction);
	} catch {
		throw new Error(
			interaction.signal?.aborted ? "Provider sign-in cancelled" : "Provider sign-in did not complete",
		);
	} finally {
		writer.close();
	}
}

async function subscriptionModels(directory: string, id: AccountProvider) {
	const provider = providers[id]();
	const oauth = provider.auth.oauth;
	if (!oauth) {
		throw new Error("Pi AI does not expose this subscription authentication");
	}
	const models = createModels({ credentials: await openProviderCredentials(directory, id) });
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
						throw new Error("Subscription refresh failed; sign in again if the problem persists");
					}
				},
			},
		},
	});
	return models;
}
