import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
	extends: [cloudflare],
	env: cloudflare.env,
	ignorePatterns: cloudflare.ignorePatterns,
	overrides: [
		{
			files: ["web/**/*.tsx"],
			// Solid uses DOM attributes and runs component setup once, unlike React.
			rules: { "react/no-unknown-property": "off", "react/refs": "off", "react/immutability": "off" },
		},
	],
});
