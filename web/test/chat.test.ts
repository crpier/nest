import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rename, rm, copyFile, symlink, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { delimiter, join, resolve } from "node:path";
import { homedir } from "node:os";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { chromium } from "playwright-core";
import type { Locator, Page } from "playwright-core";
import { createServer } from "vite";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { startBackgroundDemo, startBranchNamingDemo, startDemo } from "./demo-daemon.ts";
import { resolveCheckout } from "../../src/project.ts";

async function vimKeys(page: Page, keys: string) {
	for (const key of keys) {
		await page.keyboard.press(key);
	}
}

async function vimLabel(page: Page, target: Locator) {
	const bounds = await target.boundingBox();
	assert.ok(bounds);
	const hints = page.locator("[data-vim-label]");
	await hints.first().waitFor();
	const label = await hints.evaluateAll(
		(elements, point) =>
			elements.find((element) => {
				const [x, y] = (element.getAttribute("data-vim-anchor") ?? "").split(",").map(Number);
				return Math.abs(x - point.x) < 1 && Math.abs(y - point.y) < 1;
			})?.textContent,
		bounds,
	);
	assert.ok(label, `Missing visible hint for ${target}`);
	return label;
}

async function vimHint(page: Page, target: Locator) {
	await target.and(page.locator(":not(:disabled):not([aria-disabled=true])")).waitFor();
	const fixed = await target.getAttribute("data-vim-hint");
	await page.keyboard.press(fixed ? "f" : "Shift+F");
	await vimKeys(page, fixed ?? (await vimLabel(page, target)));
	await target.and(page.locator(":focus")).waitFor();
}

async function vimActivate(page: Page, target: Locator) {
	await vimHint(page, target);
	await page.keyboard.press("Enter");
}

async function vimWalk(page: Page, target: Locator) {
	const focused = target.and(page.locator(":focus"));
	const trail: Array<string | null> = [];
	for (let i = 0; i < 32 && !(await focused.count()); i++) {
		await page.keyboard.press("j");
		trail.push(await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 170) ?? null));
	}
	assert.equal(await focused.count(), 1, JSON.stringify(trail));
}

void test(
	"Vim navigation reaches transcript, composer, session actions and model dialog without pointer input",
	{ timeout: 30_000 },
	async (t) => {
		const { url, browser, daemon } = await launch(t);
		await daemon.sessions.setTitle(daemon.root, "Vim keyboard sandbox", context);
		const artifacts = process.env.NEST_VIM_ARTIFACTS;
		const viewport = { width: 1200, height: 820 };
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
		}
		const profile = await browser.newContext({
			viewport,
			recordVideo: artifacts ? { dir: artifacts, size: viewport } : undefined,
		});
		await profile.grantPermissions(["clipboard-read", "clipboard-write"], { origin: url });
		const page = await profile.newPage();
		page.setDefaultTimeout(5000);
		const posts: Array<string> = [];
		page.on("request", (request) => {
			if (request.method() === "POST") {
				posts.push(new URL(request.url()).pathname);
			}
		});
		await page.goto(url);
		await connected(page);
		const main = page.locator("main");
		const shortcuts = main.getByRole("button", { name: "Vim shortcuts" });
		await page.keyboard.press("f");
		assert.equal(await page.locator("[data-vim-label]").count(), 0);
		for (let i = 0; i < 30 && !(await shortcuts.and(page.locator(":focus")).count()); i++) {
			await page.keyboard.press("Tab");
		}
		await shortcuts.and(page.locator(":focus")).waitFor();
		await page.keyboard.press("Enter");
		const help = page.getByRole("dialog", { name: "Vim shortcuts" });
		await help.getByRole("button", { name: "Vim navigation: Off" }).and(page.locator(":focus")).waitFor();
		await page.keyboard.press("Enter");
		await page.keyboard.press("Escape");
		await shortcuts.and(page.locator(":focus")).waitFor();
		await vimKeys(page, "gs");
		const row = page.getByRole("button", { name: /^Vim keyboard sandbox/ });
		await row.and(page.locator(":focus")).waitFor();
		await vimHint(page, row);
		await page.keyboard.press("a");
		const copySession = page.getByRole("menuitem", { name: "Copy session link" });
		await page.keyboard.press("f");
		assert.equal(await vimLabel(page, copySession), "cp");
		await vimKeys(page, "cp");
		await copySession.and(page.locator(":focus")).waitFor();
		await page.keyboard.press("Escape");
		await page.keyboard.press("i");
		const editor = page.getByRole("textbox", { name: "Message" });
		await editor.and(page.locator(":focus")).waitFor();
		const text = "Inspect the local fixture. j k f gg G ?";
		await page.keyboard.type(text);
		await editor.dispatchEvent("keydown", {
			key: "Enter",
			keyCode: 229,
			isComposing: false,
			bubbles: true,
			cancelable: true,
		});
		await page.keyboard.press("Escape");
		assert.equal(await editor.inputValue(), text);
		assert.deepEqual(posts, []);
		const submit = page.getByRole("button", { name: "Send message", exact: true });
		const hints = page.locator("[data-vim-label]");
		await page.keyboard.press("f");
		assert.equal(await vimLabel(page, submit), "se");
		assert.ok((await hints.allTextContents()).every((label) => /^[a-z]{2}$/.test(label)));
		await vimKeys(page, "se");
		await submit.and(page.locator(":focus")).waitFor();
		await page.keyboard.press("f");
		const change = page.getByRole("button", { name: "Change model" });
		assert.equal(await vimLabel(page, change), "mo");
		await vimKeys(page, "m");
		await change.evaluate((element) => element.setAttribute("disabled", ""));
		await page.keyboard.press("o");
		await page.getByText(/^That hint is no longer available/).waitFor();
		await page.keyboard.press("Enter");
		await page.keyboard.press("Space");
		assert.deepEqual(posts, []);
		await page.keyboard.press("f");
		assert.equal(await hints.filter({ hasText: /^mo$/ }).count(), 0);
		assert.equal(await vimLabel(page, submit), "se");
		await page.keyboard.press("Escape");
		await change.evaluate((element) => element.removeAttribute("disabled"));
		await vimHint(page, change);
		await page.keyboard.down("k");
		await page.keyboard.down("k");
		await page.keyboard.up("k");
		assert.notEqual(await editor.evaluate((element) => element === document.activeElement), true);
		assert.equal(await editor.inputValue(), text);
		await page.keyboard.press("f");
		const label = await vimLabel(page, editor);
		await vimKeys(page, label.slice(0, -1));
		const finalKey = label.at(-1) ?? "Escape";
		await page.keyboard.down(finalKey);
		await page.keyboard.down(finalKey);
		await page.keyboard.up(finalKey);
		await editor.and(page.locator(":focus")).waitFor();
		assert.equal(await editor.inputValue(), text);
		await page.keyboard.press("Enter");
		await page.getByText("What I verified", { exact: true }).waitFor();
		const fixtureLink = page.getByRole("link", { name: "Fixture link" });
		await fixtureLink.waitFor();
		assert.equal(await fixtureLink.getAttribute("data-vim-composer"), null);
		assert.equal(await fixtureLink.getAttribute("aria-keyshortcuts"), null);
		await page.keyboard.press("Escape");
		await page.keyboard.press("i");
		await editor.and(page.locator(":focus")).waitFor();
		await page.keyboard.press("Escape");
		await vimKeys(page, "gt");
		const prompt = page.getByRole("group", { name: "Prompt", exact: true });
		await prompt.and(page.locator(":focus")).waitFor();
		await page.keyboard.press("a");
		const copy = page.getByRole("menuitem", { name: "Copy message text" });
		await copy.and(page.locator(":focus")).waitFor();
		assert.equal(await page.getByRole("menuitem", { name: "Fork here" }).count(), 0);
		await page.keyboard.press("f");
		assert.equal(await vimLabel(page, copy), "cp");
		await vimKeys(page, "cp");
		await page.keyboard.press("Enter");
		await page.getByText("Message text copied.", { exact: true }).waitFor();
		assert.equal(await page.evaluate(() => navigator.clipboard.readText()), text);
		await page.keyboard.press("j");
		const model = page.getByRole("button", { name: "Change model" });
		if (artifacts) {
			await page.keyboard.press("f");
			await page.locator("[data-vim-label]").first().waitFor();
			await page.screenshot({ path: join(artifacts, "vim-control-hints.png") });
			await page.waitForTimeout(1200);
			await page.keyboard.press("Escape");
		}
		await vimHint(page, model);
		assert.equal(posts.length, 1);
		await page.keyboard.press("Enter");
		const models = page.getByRole("dialog", { name: "Change model" });
		await models.waitFor();
		const picker = models.getByRole("combobox");
		await picker.and(page.locator(":focus")).waitFor();
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("Tab");
		await vimHint(page, models.getByRole("button", { name: "Close model picker" }));
		await page.keyboard.press("Enter");
		await model.and(page.locator(":focus")).waitFor();
		assert.equal(posts.length, 1);
		await page.keyboard.press("?");
		await help.waitFor();
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "vim-shortcuts.png") });
			await page.waitForTimeout(1400);
		}
		await page.keyboard.press("Escape");
		await page.reload();
		await connected(page);
		await page.keyboard.press("f");
		assert.equal(await vimLabel(page, model), "mo");
		await vimKeys(page, "mo");
		await model.and(page.locator(":focus")).waitFor();
		assert.equal(posts.length, 1);
		const video = page.video();
		await page.close();
		if (artifacts && video) {
			await video.saveAs(join(artifacts, "vim-navigation.webm"));
			await video.delete();
		}
	},
);

void test(
	"Vim navigation keeps hints and Escape inside the mobile drawer and project dialog",
	{ timeout: 20_000 },
	async (t) => {
		const { url, browser } = await launch(t);
		const page = await browser.newPage({ viewport: { width: 390, height: 720 } });
		page.setDefaultTimeout(5000);
		await page.addInitScript(() => localStorage.setItem("nest:vim-navigation", "on"));
		await page.goto(url);
		await connected(page);
		const main = page.locator("main");
		const rail = page.getByRole("complementary", { name: "Workspace navigation" });
		await vimKeys(page, "gs");
		await rail.locator(".session-open").and(page.locator(":focus")).waitFor();
		assert.notEqual(await main.getAttribute("inert"), null);
		await page.keyboard.press("f");
		const hints = page.locator("[data-vim-label]");
		await hints.first().waitFor();
		const railBox = await rail.boundingBox();
		assert.ok(railBox);
		assert.ok(
			await hints.evaluateAll(
				(elements, right) => elements.every((element) => element.getBoundingClientRect().left < right),
				railBox.x + railBox.width,
			),
		);
		await page.keyboard.press("Escape");
		assert.equal(await hints.count(), 0);
		assert.notEqual(await main.getAttribute("inert"), null);
		await vimKeys(page, "gp");
		const project = page.getByRole("dialog", { name: "Open a project" });
		const checkout = project.getByRole("textbox", { name: "Absolute checkout path" });
		await checkout.and(page.locator(":focus")).waitFor();
		const text = "/tmp/worktree-gsfjk";
		await page.keyboard.type(text);
		await page.keyboard.press("Escape");
		assert.equal(await checkout.inputValue(), text);
		await project.waitFor();
		await page.keyboard.press("f");
		await project.locator("[data-vim-label]").first().waitFor();
		await page.keyboard.press("Escape");
		await project.waitFor();
		await page.keyboard.press("Escape");
		await project.waitFor({ state: "hidden" });
		assert.notEqual(await main.getAttribute("inert"), null);
		const tree = rail.getByRole("button", { name: "Session tree", exact: true });
		await vimHint(page, tree);
		await page.keyboard.press("h");
		assert.equal(await tree.getAttribute("aria-expanded"), "false");
		await vimKeys(page, "gb");
		await rail
			.getByRole("button", { name: "Main thread", exact: true })
			.and(page.locator(":focus"))
			.waitFor();
		await page.keyboard.press("a");
		await page.getByRole("menuitem", { name: "Copy thread link" }).waitFor();
		await page.keyboard.press("Escape");
		await vimKeys(page, "gt");
		await page
			.getByRole("button", { name: /^Explore the codebase/ })
			.and(page.locator(":focus"))
			.waitFor();
		assert.equal(await main.getAttribute("inert"), null);
		await page.keyboard.press("i");
		await page.getByRole("textbox", { name: "Message" }).and(page.locator(":focus")).waitFor();
	},
);

void test(
	"Vim activation cannot cross branch attachment or change meaning during a held Space",
	{ timeout: 20_000 },
	async (t) => {
		const { url, browser, state, daemon } = await launch(t);
		const checkout = await gitCheckout(state, "vim-destination");
		const { id } = await daemon.projects.createSession(
			await resolveCheckout(checkout),
			{ requestId: "vim-destination" },
			context,
		);
		const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
		page.setDefaultTimeout(5000);
		await page.addInitScript(() => localStorage.setItem("nest:vim-navigation", "on"));
		const posts: Array<string> = [];
		page.on("request", (request) => {
			const path = new URL(request.url()).pathname;
			if (request.method() === "POST" && path.endsWith("/input")) {
				posts.push(path);
			}
		});
		await page.goto(`${url}/?chat=${id}`);
		await connected(page);
		const editor = page.getByRole("textbox", { name: "Message" });
		await page.keyboard.press("i");
		await editor.and(page.locator(":focus")).waitFor();
		await page.keyboard.type("Keep this destination draft unsent.");
		await page.goto(url);
		await connected(page);
		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		await page.route(`**/api/chats/${id}/view`, async (route) => {
			await release.promise;
			await route.continue().catch(() => undefined);
		});
		await vimActivate(page, page.getByRole("button", { name: /^Session.*vim-destination/ }));
		await page.getByText("Switching branch…", { exact: true }).waitFor();
		assert.equal(await editor.getAttribute("readonly"), "");
		await vimHint(page, editor);
		release.resolve();
		await connected(page);
		assert.equal(await editor.inputValue(), "Keep this destination draft unsent.");
		await page.keyboard.press("Control+Enter");
		await page.getByText(/^That hint is no longer available/).waitFor();
		await page.keyboard.press("Enter");
		assert.deepEqual(posts, []);
		assert.equal(await editor.inputValue(), "Keep this destination draft unsent.");
		await page.keyboard.press("Escape");
		await page.keyboard.press("Escape");
		const send = page.getByRole("button", { name: "Send message", exact: true });
		await vimHint(page, send);
		await page.keyboard.down("Space");
		await send.evaluate((button) => button.setAttribute("aria-label", "Queue follow-up"));
		await page.keyboard.up("Space");
		await page.getByText(/^That hint is no longer available/).waitFor();
		assert.deepEqual(posts, []);
		assert.equal(await editor.inputValue(), "Keep this destination draft unsent.");
	},
);

void test(
	"a Vim hint cannot acknowledge a replacement Claude checkout interruption",
	{ timeout: 15_000 },
	async (t) => {
		const { url, browser, state, daemon } = await launch(t);
		const checkout = await gitCheckout(state, "vim-claude-checkout");
		const { id } = await daemon.projects.createSession(
			await resolveCheckout(checkout),
			{ requestId: "vim-claude-checkout" },
			context,
		);
		const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
		page.setDefaultTimeout(5000);
		await page.addInitScript(() => localStorage.setItem("nest:vim-navigation", "on"));
		let handoff = "interruption-a";
		const acknowledged: Array<string | null> = [];
		await page.route(`**/api/chats/${id}/checkout`, (route) =>
			route.fulfill({
				json: {
					session: id,
					checkout,
					holder: id,
					removal: null,
					settlement: { requestId: "same-cutoff", status: "claude-interrupted", branch: id, handoff },
				},
			}),
		);
		await page.route(`**/api/chats/${id}/claude-code?requestId=*`, (route) => {
			const request = new URL(route.request().url()).searchParams.get("requestId");
			if (route.request().method() === "POST") {
				acknowledged.push(request);
			}
			return route.fulfill({ json: { status: "interrupted", acknowledged: acknowledged.includes(request) } });
		});
		await page.goto(`${url}/?chat=${id}`);
		await connected(page);
		await vimActivate(page, page.getByRole("button", { name: "Checkout details" }));
		const panel = page.getByRole("dialog", { name: "Checkout", exact: true });
		const button = panel.getByRole("button", { name: "I checked the checkout", exact: true });
		await vimHint(page, button.and(page.locator(`[data-vim-action="${id}:${handoff}"]`)));
		handoff = "interruption-b";
		await button
			.and(page.locator(`[data-vim-action="${id}:${handoff}"]`))
			.and(page.locator(":focus"))
			.waitFor();
		await page.keyboard.press("Enter");
		await panel.getByText(/^That hint is no longer available/).waitFor();
		assert.deepEqual(acknowledged, []);
		await page.keyboard.press("Escape");
		await vimActivate(page, button);
		await panel.getByRole("button", { name: "Retry settlement", exact: true }).waitFor();
		assert.deepEqual(acknowledged, ["interruption-b"]);
	},
);

void test(
	"context menus act on the exact session, branch, and completed message",
	{ timeout: 25_000 },
	async (t) => {
		const { url, browser, daemon } = await launch(t);
		await daemon.sessions.setTitle(daemon.root, "Context menu sandbox", context);
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		const viewport = { width: 1200, height: 820 };
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
		}
		const profile = await browser.newContext({
			viewport,
			recordVideo: artifacts ? { dir: artifacts, size: viewport } : undefined,
		});
		await profile.grantPermissions(["clipboard-read", "clipboard-write"], { origin: url });
		const page = await profile.newPage();
		const pauseForCapture = (ms: number) => (artifacts ? page.waitForTimeout(ms) : undefined);
		await page.goto(url);
		await connected(page);
		const row = page.getByRole("button", { name: /^Context menu sandbox/ });
		const menu = page.getByRole("menu");
		const item = (name: string) => menu.getByRole("menuitem", { name, exact: true });
		await row.click({ button: "right" });
		await item("Open session").and(page.locator(":focus")).waitFor();
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "session-context-menu.png") });
		}
		await pauseForCapture(1300);
		await page.keyboard.press("ArrowDown");
		await item("Copy session link").and(page.locator(":focus")).waitFor();
		await page.keyboard.press("Enter");
		await page.getByText("Session link copied.", { exact: true }).waitFor();
		const home = new URL(await page.evaluate(() => navigator.clipboard.readText()));
		assert.equal(home.origin, url);
		assert.equal(home.searchParams.has("chat"), false);
		assert.ok(home.searchParams.get("installation")?.startsWith("nest:"));
		await row.and(page.locator(":focus")).waitFor();
		await row.press("Shift+F10");
		await item("Snooze for 1 hour").click();
		const snoozed = page.getByRole("button", { name: "Snoozed", exact: true });
		await snoozed.waitFor();
		if ((await snoozed.getAttribute("aria-expanded")) === "false") {
			await snoozed.click();
		}
		await row.click({ button: "right" });
		await item("Unsnooze").click();
		await snoozed.waitFor({ state: "hidden" });
		const editor = page.getByRole("textbox", { name: "Message" });
		await editor.fill("Inspect the local fixture and show what you verified.");
		await row.click({ button: "right" });
		await menu.waitFor();
		assert.equal(await item("Snooze for 1 hour").count(), 0);
		await page.keyboard.press("Escape");
		await row.and(page.locator(":focus")).waitFor();
		await editor.press("Enter");
		const answer = page.getByText("What I verified", { exact: true });
		await answer.waitFor();
		await page
			.getByText("Inspect the local fixture and show what you verified.", { exact: true })
			.click({ button: "right" });
		await item("Copy message text").waitFor();
		assert.equal(await item("Fork here").count(), 0);
		await page.locator(".crumbs").click();
		await menu.waitFor({ state: "hidden" });
		assert.equal(
			await answer.evaluate((element) => {
				const selected = window.getSelection();
				const range = document.createRange();
				range.selectNodeContents(element);
				selected?.removeAllRanges();
				selected?.addRange(range);
				const native = element.dispatchEvent(
					new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
				);
				selected?.removeAllRanges();
				return native;
			}),
			true,
		);
		await answer.hover();
		await page.getByRole("button", { name: "Fork here", exact: true }).waitFor();
		await answer.click({ button: "right" });
		await item("Fork here").waitFor();
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "message-context-menu.png") });
		}
		await pauseForCapture(1500);
		await item("Copy message text").click();
		await page.getByText("Message text copied.", { exact: true }).waitFor();
		assert.match(await page.evaluate(() => navigator.clipboard.readText()), /I checked the cache path/);
		await answer.evaluate((element) =>
			element.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					clientX: innerWidth - 1,
					clientY: innerHeight - 1,
				}),
			),
		);
		const bounds = await menu.boundingBox();
		assert.ok(
			bounds && bounds.x + bounds.width <= viewport.width && bounds.y + bounds.height <= viewport.height,
		);
		await item("Fork here").click();
		await page.waitForURL(/chat=\d+/);
		await connected(page);
		const branch = new URL(page.url()).searchParams.get("chat");
		const tree = page.locator("#selected-session-tree");
		if (!(await tree.isVisible())) {
			await page.getByRole("button", { name: "Session tree", exact: true }).click();
		}
		await tree.getByRole("button", { name: `Branch ${branch}`, exact: true }).click({ button: "right" });
		await item("Copy branch link").click();
		await page.getByText("Branch link copied.", { exact: true }).waitFor();
		const link = new URL(await page.evaluate(() => navigator.clipboard.readText()));
		assert.equal(link.searchParams.get("chat"), branch);
		assert.equal(link.searchParams.get("installation"), home.searchParams.get("installation"));
		const selected = tree.getByRole("button", { name: `Branch ${branch}`, exact: true });
		await selected.press("Shift+F10");
		await item("Branch actions…").click();
		const actions = page.getByRole("dialog", { name: "Branch actions", exact: true });
		await actions.waitFor();
		await actions.getByRole("button", { name: "Close branch actions" }).click();
		await selected.and(page.locator(":focus")).waitFor();
		await pauseForCapture(1400);
		const video = page.video();
		await page.close();
		if (artifacts && video) {
			await video.saveAs(join(artifacts, "context-menus.webm"));
			await video.delete();
		}

		const other = await profile.newPage();
		await other.goto(link.href);
		await other.locator(".crumbs").getByText(`Branch ${branch}`, { exact: true }).waitFor();
		link.searchParams.set("installation", "nest:another-installation");
		await other.goto(link.href);
		await other.getByRole("heading", { name: "Choose a session" }).waitFor();
		await other.getByText(/This session link belongs to a different installation/).waitFor();
		await other.close();
	},
);

void test(
	"the composer switches exact models for the current fork without losing the draft",
	{ timeout: 22_000 },
	async (t) => {
		const accepted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		const { url, browser, daemon } = await launch(t);
		const fork = await daemon.branches.forkStart(daemon.root, { id: "model-picker-fork" }, context);
		assert.ok(fork.status === "forked");
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		const viewport = { width: 1200, height: 820 };
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
		}
		const page = await browser.newPage({
			viewport,
			recordVideo: artifacts ? { dir: artifacts, size: viewport } : undefined,
		});
		const pauseForCapture = (ms: number) => (artifacts ? page.waitForTimeout(ms) : undefined);
		await page.goto(`${url}/?chat=${fork.branch}`);
		await connected(page);
		const composer = page.getByRole("button", { name: "Change model", exact: true });
		const draft = page.getByRole("textbox", { name: "Message" });
		await draft.fill("Keep this draft when switching models.");
		await composer.getByText("faux-1", { exact: true }).waitFor();
		await pauseForCapture(900);
		await composer.press("Enter");
		const picker = page.getByRole("dialog", { name: "Change model", exact: true });
		const exact = picker.getByLabel("Exact model");
		await exact.and(page.locator(":focus")).waitFor();
		assert.equal(await picker.getByRole("button", { name: "Generate title" }).count(), 0);
		const saved = new Array<{ id: string | null; body: unknown }>();
		await page.route(`**/api/chats/${fork.branch}/switch-model?*`, async (route) => {
			const request = route.request();
			if (request.method() === "POST") {
				saved.push({
					id: new URL(request.url()).searchParams.get("requestId"),
					body: request.postDataJSON(),
				});
				if (saved.length === 1) {
					accepted.resolve();
					await release.promise;
				}
			}
			await route.continue();
		});
		const queue = picker.getByRole("button", { name: "Queue model switch" });
		await exact.selectOption({ label: "faux / faux-2 — Fixture Two" });
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "composer-model-picker.png") });
		}
		await pauseForCapture(1500);
		await queue.click();
		await testMilestone(accepted.promise, "first model switch posted");
		assert.match(await picker.innerText(), /Active model: faux \/ faux-1/u);
		assert.equal(await queue.isEnabled(), false);
		await pauseForCapture(900);
		release.resolve();
		await picker.getByText("Model switch · applied", { exact: true }).waitFor();
		await picker.getByText("Active model: faux / faux-2", { exact: true }).waitFor();
		await picker.getByRole("button", { name: "Close model picker" }).click();
		await composer.and(page.locator(":focus")).waitFor();
		await composer.getByText("faux-2", { exact: true }).waitFor();
		assert.equal(await draft.inputValue(), "Keep this draft when switching models.");
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "composer-model-applied.png") });
		}
		await pauseForCapture(1600);
		await composer.click();
		await exact.selectOption({ label: "faux / faux-1 — Fixture One" });
		await queue.click();
		await picker.getByText("Active model: faux / faux-1", { exact: true }).waitFor();
		assert.deepEqual(
			saved.map(({ body }) => body),
			[
				{ provider: "faux", modelId: "faux-2" },
				{ provider: "faux", modelId: "faux-1" },
			],
		);
		assert.ok(saved[0]?.id && saved[1]?.id && saved[0].id !== saved[1].id);
		await page.keyboard.press("Escape");
		await composer.and(page.locator(":focus")).waitFor();
		await pauseForCapture(1000);
		const video = page.video();
		await page.close();
		if (artifacts && video) {
			await video.saveAs(join(artifacts, "composer-model-switch.webm"));
			await video.delete();
		}
	},
);

void test(
	"fork names appear live, can be edited separately, and survive reload",
	{ timeout: 22_000 },
	async (t) => {
		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		const { url, browser, daemon } = await launch(t, undefined, undefined, undefined, undefined, (state) =>
			startBranchNamingDemo(state, release.promise),
		);
		const fork = await daemon.branches.forkStart(daemon.root, { id: "named-fork" }, context);
		const sibling = await daemon.branches.forkStart(daemon.root, { id: "unnamed-sibling" }, context);
		assert.ok(fork.status === "forked" && sibling.status === "forked");
		await daemon.sessions.setTitle(daemon.root, "Storage design", context);
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		const viewport = { width: 1200, height: 820 };
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
		}
		const page = await browser.newPage({
			viewport,
			recordVideo: artifacts ? { dir: artifacts, size: viewport } : undefined,
		});
		const pauseForCapture = (ms: number) => (artifacts ? page.waitForTimeout(ms) : undefined);
		await page.goto(`${url}/?chat=${fork.branch}`);
		await connected(page);
		const crumbs = page.locator(".crumbs");
		await crumbs.getByText(`Branch ${fork.branch}`, { exact: true }).waitFor();
		const tree = page.locator("#selected-session-tree");
		if (!(await tree.isVisible())) {
			await page.getByRole("button", { name: "Session tree", exact: true }).click();
		}
		const editor = page.getByRole("textbox", { name: "Message" });
		await editor.fill("Compare SQLite write-ahead logging for this fork.");
		await pauseForCapture(1100);
		await editor.press("Enter");
		await page.getByText("The fork compares write-ahead logging.", { exact: true }).waitFor();
		await crumbs.getByText(`Branch ${fork.branch}`, { exact: true }).waitFor();
		await pauseForCapture(1100);
		release.resolve();
		await crumbs.getByText("Compare SQLite WAL", { exact: true }).waitFor();
		await tree.getByRole("button", { name: "Compare SQLite WAL", exact: true }).waitFor();
		await tree.getByRole("button", { name: `Branch ${sibling.branch}`, exact: true }).waitFor();
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "branch-auto-name.png") });
		}
		await pauseForCapture(1800);
		await openBranchActions(page);
		const panel = page.getByRole("dialog", { name: "Branch actions" });
		const name = panel.getByRole("textbox", { name: "Branch name", exact: true });
		assert.equal(await name.inputValue(), "Compare SQLite WAL");
		await name.fill("WAL benchmark plan");
		if (artifacts) {
			await name.scrollIntoViewIfNeeded();
			await page.screenshot({ path: join(artifacts, "branch-rename.png") });
		}
		await pauseForCapture(1800);
		await panel.getByRole("button", { name: "Save branch name" }).click();
		await panel.getByText("Branch renamed.", { exact: true }).waitFor();
		await panel.getByRole("button", { name: "Close branch actions" }).click();
		await page.reload();
		await connected(page);
		await crumbs.getByText("WAL benchmark plan", { exact: true }).waitFor();
		await crumbs.getByText("Storage design", { exact: true }).waitFor();
		await pauseForCapture(1600);
		const video = page.video();
		await page.close();
		if (artifacts && video) {
			await video.saveAs(join(artifacts, "branch-naming.webm"));
			await video.delete();
		}
	},
);

void test(
	"checkout opens the holding session and recovers a lost settlement receipt on reload",
	{ timeout: 27_000 },
	async (t) => {
		const finishTurn = Promise.withResolvers<void>();
		const { url, browser, state, daemon } = await launch(t, {
			followUp: finishTurn.promise,
			title: Promise.resolve(),
		});
		const safety = setTimeout(() => finishTurn.resolve(), 15_000);
		t.after(() => {
			clearTimeout(safety);
			finishTurn.resolve();
		});
		const checkout = await gitCheckout(state, "shared-checkout");
		const location = await resolveCheckout(checkout);
		const first = await daemon.projects.createSession(location, { requestId: "first-checkout" }, context);
		const second = await daemon.projects.createSession(location, { requestId: "second-checkout" }, context);
		await daemon.projects.enableClaims(location, context);
		const page = await browser.newPage({ viewport: { width: 1200, height: 820 } });
		await page.goto(`${url}/?chat=${first.id}`);
		await connected(page);
		const editor = page.getByRole("textbox", { name: "Message" });
		await editor.fill("Check this repository.");
		await editor.press("Enter");
		await page.getByText("What I verified", { exact: true }).waitFor();
		await page.goto(`${url}/?chat=${second.id}`);
		await connected(page);
		const details = page.getByRole("button", { name: "Checkout details" });
		await details.click();
		const panel = page.getByRole("dialog", { name: "Checkout", exact: true });
		await panel.getByText(`Held by session ${first.id}`, { exact: true }).waitFor();
		assert.equal(await panel.getByRole("button", { name: "Settle session" }).count(), 0);
		await panel.getByRole("button", { name: "Open holding session" }).click();
		await page.waitForURL((location) => location.searchParams.get("chat") === String(first.id));
		await connected(page);
		await editor.fill("Run one more check before settling.");
		await editor.press("Enter");
		await page.getByRole("button", { name: "Stop current work and queue" }).waitFor();
		await editor.fill("Keep this draft while settling.");
		const posts = new Array<string>();
		await page.route(`**/api/chats/${first.id}/settlement?*`, async (route) => {
			if (route.request().method() !== "POST") {
				return route.continue();
			}
			posts.push(new URL(route.request().url()).searchParams.get("requestId") ?? "");
			const result = await route.fetch();
			assert.ok(result.ok());
			return route.abort("failed");
		});
		await details.click();
		await panel.getByText("Held by this session", { exact: true }).waitFor();
		const settle = panel.getByRole("button", { name: "Settle session" });
		assert.match((await details.getAttribute("aria-label")) ?? "", /shared-checkout/);
		await settle.click();
		await panel.getByRole("button", { name: "Go back" }).click();
		assert.equal(await settle.evaluate((button) => button === document.activeElement), true);
		await settle.click();
		const confirm = panel.getByRole("button", { name: "Confirm settlement" });
		await panel.getByText(/It does not stop current work or remove files/).waitFor();
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
			await page.screenshot({ path: join(artifacts, "settle-desktop.png") });
		}
		const lost = page.waitForEvent("requestfailed", {
			predicate: (request) => request.method() === "POST" && request.url().includes("/settlement?"),
		});
		await confirm.click();
		await lost;
		await page.reload();
		await connected(page);
		await details.click();
		await panel.getByText("Waiting for accepted work to finish", { exact: true }).waitFor();
		await panel.getByText("Held by this session", { exact: true }).waitFor();
		finishTurn.resolve();
		await panel.getByText("Settlement completed", { exact: true }).waitFor();
		await panel.getByText("No session holds this checkout", { exact: true }).waitFor();
		assert.equal(posts.length, 1);
		assert.ok(posts[0]);
		await page.keyboard.press("Escape");
		await panel.waitFor({ state: "hidden" });
		assert.equal(await editor.inputValue(), "Keep this draft while settling.");

		// Simulate another client with a newer cutoff while reading this tab's real, completed receipt.
		await page.route(`**/api/chats/${first.id}/checkout`, (route) =>
			route.fulfill({
				json: {
					session: first.id,
					checkout,
					holder: first.id,
					removal: null,
					settlement: { requestId: "newer-active-cutoff", status: "waiting" },
				},
			}),
		);
		await page.reload();
		await connected(page);
		const originalRead = page.waitForResponse((response) => {
			const request = new URL(response.url());
			return (
				response.request().method() === "GET" &&
				request.pathname.endsWith("/settlement") &&
				request.searchParams.get("requestId") === posts[0]
			);
		});
		await details.click();
		assert.ok((await originalRead).ok());
		await panel.getByText("Saved settlement request", { exact: true }).waitFor();
		await panel.getByText("Settlement completed", { exact: true }).waitFor();
		await panel.getByText("Waiting for accepted work to finish", { exact: true }).waitFor();
		assert.equal(posts.length, 1);
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "settle-saved-and-active.png") });
		}
		await page.close();
	},
);

void test(
	"checkout settlement rechecks ownership after reconnect and before retrying an unknown request",
	{ timeout: 22_000 },
	async (t) => {
		const { url, browser, state, daemon, server } = await launch(t);
		const checkout = await gitCheckout(state, "reconnect-checkout");
		const location = await resolveCheckout(checkout);
		const { id } = await daemon.projects.createSession(
			location,
			{ requestId: "settlement-reconnect" },
			context,
		);
		const { id: other } = await daemon.projects.createSession(
			location,
			{ requestId: "settlement-new-holder" },
			context,
		);
		const page = await browser.newPage();
		const allowCheckout = Promise.withResolvers<void>();
		t.after(() => allowCheckout.resolve());
		let reconnecting = false;
		let posts = 0;
		await page.route(`**/api/chats/${id}/checkout`, async (route) => {
			if (reconnecting) {
				await allowCheckout.promise;
			}
			return route.fulfill({
				json: { session: id, checkout, holder: reconnecting ? other : id, removal: null, settlement: null },
			});
		});
		await page.route(`**/api/chats/${id}/settlement?*`, (route) => {
			if (route.request().method() === "POST") {
				posts++;
			}
			return route.continue();
		});
		await page.goto(`${url}/?chat=${id}`);
		await connected(page);
		const details = page.getByRole("button", { name: /Checkout details/ });
		const panel = page.getByRole("dialog", { name: "Checkout", exact: true });
		await details.click();
		await panel.getByRole("button", { name: "Settle session" }).click();
		const confirm = panel.getByRole("button", { name: "Confirm settlement" });
		await confirm.waitFor();
		reconnecting = true;
		assert.ok(server.httpServer && "closeAllConnections" in server.httpServer);
		server.httpServer.closeAllConnections();
		await panel.getByText("Disconnected. Checkout controls are unavailable.").waitFor();
		await connected(page);
		await panel.getByText("Checking checkout…", { exact: true }).waitFor();
		assert.equal(await confirm.count(), 0, "chat connection does not validate a prior checkout snapshot");
		allowCheckout.resolve();
		await panel.getByText(`Held by session ${other}`, { exact: true }).waitFor();
		assert.equal(await confirm.count(), 0);
		const headers = await installationHeaders(url);
		await page.evaluate(
			(key) => sessionStorage.setItem(key, "unknown-saved-receipt"),
			`nest:${headers["x-nest-installation"]}:settlement:${id}`,
		);
		await page.reload();
		await connected(page);
		await details.click();
		await panel.getByText("Settlement request not found yet", { exact: true }).waitFor();
		assert.equal(await panel.getByRole("button", { name: "Retry settlement" }).count(), 0);
		assert.equal(posts, 0);
		await page.close();
	},
);

void test(
	"an interrupted settlement opens the exact branch and job, then retries the original cutoff",
	{ timeout: 27_000 },
	async (t) => {
		const { url, browser, state, daemon } = await launch(t);
		const checkout = await gitCheckout(state, "interrupted-checkout");
		const { id } = await daemon.projects.createSession(
			await resolveCheckout(checkout),
			{ requestId: "blocked-checkout" },
			context,
		);
		const headers = await installationHeaders(url);
		const fork = await fetch(`${url}/api/chats/${id}/fork?requestId=blocked-fork&point=start`, {
			method: "POST",
			headers,
		});
		assert.ok(fork.ok);
		const result: unknown = await fork.json();
		assert.ok(
			result && typeof result === "object" && "branch" in result && typeof result.branch === "number",
		);
		const branch = result.branch;
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		const tab = await browser.newContext({
			viewport: { width: 390, height: 740 },
			recordVideo: artifacts ? { dir: state, size: { width: 390, height: 740 } } : undefined,
		});
		await tab.addInitScript(() => localStorage.setItem("nest:vim-navigation", "on"));
		const page = await tab.newPage();
		let acknowledgmentCount = 0;
		let acknowledged = false;
		let finished = false;
		const retries = new Array<string | null>();
		await page.route(`**/api/chats/${id}/checkout`, (route) =>
			route.fulfill({
				json: {
					session: id,
					checkout,
					holder: finished ? null : id,
					removal: null,
					settlement: finished
						? null
						: { requestId: "original-cutoff", status: "interrupted", branch, job: "48" },
				},
			}),
		);
		await page.route(`**/api/chats/${branch}/jobs`, (route) =>
			route.fulfill({
				json: {
					jobs: { "47": { state: "interrupted" }, "48": { state: "interrupted", acknowledged } },
				},
			}),
		);
		await page.route(`**/api/chats/${branch}/jobs/48/acknowledge`, (route) => {
			assert.equal(route.request().method(), "POST");
			acknowledgmentCount++;
			acknowledged = true;
			return route.fulfill({ json: { state: "interrupted", acknowledged } });
		});
		await page.route(`**/api/chats/${id}/settlement?*`, (route) => {
			if (route.request().method() === "POST") {
				assert.equal(acknowledged, true);
				retries.push(new URL(route.request().url()).searchParams.get("requestId"));
				finished = true;
			}
			return route.fulfill({ json: { status: "settled" } });
		});
		await page.goto(`${url}/?chat=${id}`);
		await connected(page);
		await vimActivate(page, page.getByRole("button", { name: "Checkout details" }));
		const panel = page.getByRole("dialog", { name: "Checkout", exact: true });
		await panel.getByText("Settlement blocked by an interrupted Bash job").waitFor();
		assert.equal(await panel.getByRole("button", { name: "Retry settlement" }).count(), 0);
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
			await page.screenshot({ path: join(artifacts, "settle-blocked-mobile.png") });
			await page.waitForTimeout(2100);
		}
		await vimActivate(page, panel.getByRole("button", { name: "Open Bash job #48" }));
		await page.waitForURL((location) => location.searchParams.get("chat") === String(branch));
		const work = page.getByRole("dialog", { name: "Background work" });
		await work.locator('[data-job="48"].work-target').waitFor();
		assert.equal(
			await work.locator('[data-job="48"]').evaluate((row) => row === document.activeElement),
			true,
		);
		await vimActivate(page, work.getByRole("button", { name: "Acknowledge Bash job 48" }));
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "settle-job-mobile.png") });
			await page.waitForTimeout(2200);
		}
		await vimHint(page, work.getByRole("button", { name: "Acknowledge interruption" }));
		assert.equal(acknowledgmentCount, 0);
		await page.keyboard.down("Enter");
		await page.keyboard.down("Enter");
		await page.keyboard.up("Enter");
		await work.getByText("Interrupted · acknowledged").waitFor();
		assert.equal(acknowledgmentCount, 1);
		await vimActivate(page, work.getByRole("button", { name: "Back to settlement" }));
		await vimActivate(page, panel.getByRole("button", { name: "Retry settlement" }));
		await panel.getByText("Settlement completed", { exact: true }).waitFor();
		await panel.getByText("No session holds this checkout", { exact: true }).waitFor();
		assert.deepEqual(retries, ["original-cutoff"]);
		if (artifacts) {
			await page.waitForTimeout(1800);
		}
		const video = page.video();
		await tab.close();
		if (artifacts && video) {
			await video.saveAs(join(artifacts, "settlement.webm"));
		}
	},
);

void test(
	"background work stays scoped to its chat and separates stop from acknowledgment",
	{ timeout: 30_000 },
	async (t) => {
		const { url, browser, state, daemon } = await launch(t, undefined, undefined, true);
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		const session = await browser.newContext({
			viewport: { width: 1200, height: 820 },
			recordVideo: artifacts ? { dir: state, size: { width: 1200, height: 820 } } : undefined,
		});
		await session.addInitScript(() => localStorage.setItem("nest:vim-navigation", "on"));
		const page = await session.newPage();
		const workPosts: Array<string> = [];
		page.on("request", (request) => {
			const path = new URL(request.url()).pathname;
			if (
				request.method() === "POST" &&
				(/\/jobs\/[^/]+\/cancel$/.test(path) || path.endsWith("/delegate-cancellation"))
			) {
				workPosts.push(path);
			}
		});
		await page.goto(url);
		await connected(page);
		const trigger = page.getByRole("button", { name: "Background work", exact: true });
		const panel = page.getByRole("dialog", { name: "Background work" });
		assert.equal(await trigger.count(), 0);
		const editor = page.getByRole("textbox", { name: "Message" });
		await editor.fill("Run the local check.");
		await editor.press("Enter");
		await page.getByText("That Bash job is now running in the background.", { exact: true }).waitFor();
		await page.keyboard.type("Keep this draft while I check the job.");
		await page.keyboard.press("Escape");
		await vimActivate(page, trigger);
		const stop = panel.getByRole("button", { name: /Stop Bash job/ });
		await vimActivate(page, stop);
		assert.equal(
			await panel
				.getByRole("button", { name: "Go back" })
				.evaluate((button) => button === document.activeElement),
			true,
		);
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
			await page.screenshot({ path: join(artifacts, "background-stop-desktop.png") });
			await page.waitForTimeout(2200); // Hold the confirmation long enough to read in the walkthrough.
		}
		await page.keyboard.press("Enter");
		assert.equal(await stop.evaluate((button) => button === document.activeElement), true);
		await page.keyboard.press("Enter");
		await vimHint(page, panel.getByRole("button", { name: "Confirm stop" }));
		assert.deepEqual(workPosts, []);
		await page.keyboard.down("Enter");
		await page.keyboard.down("Enter");
		await page.keyboard.up("Enter");
		await panel.getByText("Cancelled", { exact: true }).waitFor();
		await page.keyboard.press("Escape");
		await panel.waitFor({ state: "hidden" });
		assert.equal(await trigger.evaluate((button) => button === document.activeElement), true);
		assert.equal(await editor.inputValue(), "Keep this draft while I check the job.");
		await page.getByText("The job result was delivered here.", { exact: true }).waitFor();

		const delegate = await daemon.delegation.spawn(
			daemon.root,
			{ id: "background-fixture", brief: "Review the local patch." },
			context,
		);
		await page.getByRole("button", { name: `Delegate ${delegate.id}` }).waitFor();
		await page.getByRole("button", { name: `Delegate ${delegate.id}` }).click();
		await connected(page);
		await trigger.click();
		await panel.getByText("No handed-off Bash jobs.").waitFor();
		const delegateJobs = `**/api/chats/${delegate.id}/jobs`;
		let delegateAcknowledgmentPosts = 0;
		await page.route(delegateJobs, (route) =>
			delegateAcknowledgmentPosts
				? route.fulfill({ status: 503, json: { error: "Jobs unavailable" } })
				: route.fulfill({ json: { jobs: { "432": { state: "interrupted" } } } }),
		);
		await page.route(`${delegateJobs}/432/acknowledge`, (route) => {
			delegateAcknowledgmentPosts++;
			return route.abort("timedout");
		});
		await panel.getByRole("button", { name: "Acknowledge Bash job 432" }).click();
		await panel.getByRole("button", { name: "Acknowledge interruption" }).click();
		const delegateJobWarning = panel
			.getByRole("alert")
			.getByText("Action not confirmed for Bash job #432.", { exact: false });
		await delegateJobWarning.waitFor();
		await vimActivate(page, panel.getByRole("button", { name: "Cancel delegate" }));
		const confirm = panel.getByRole("button", { name: "Confirm cancellation" });
		await panel.getByText(/cancels their active work, queued prompts, and background jobs/).waitFor();
		const response = page.waitForResponse(
			(response) =>
				response.request().method() === "POST" &&
				new URL(response.url()).pathname === `/api/chats/${delegate.id}/delegate-cancellation`,
		);
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "background-delegate-desktop.png") });
			await page.waitForTimeout(2200);
		}
		await vimHint(page, confirm);
		assert.equal(workPosts.length, 1);
		await page.keyboard.press("Space");
		assert.ok((await response).ok());
		assert.equal(workPosts.length, 2);
		assert.match(workPosts[0] ?? "", new RegExp(`^/api/chats/${daemon.root}/jobs/[^/]+/cancel$`));
		assert.equal(workPosts[1], `/api/chats/${delegate.id}/delegate-cancellation`);
		await panel.getByText("Cancelled", { exact: true }).waitFor();
		assert.equal(
			await delegateJobWarning.isVisible(),
			true,
			"delegate cancellation cannot clear Bash uncertainty",
		);
		assert.equal(delegateAcknowledgmentPosts, 1);
		await page.keyboard.press("Escape");
		await page.getByRole("button", { name: "Main thread" }).click();
		await connected(page);

		let acknowledged = false;
		let acknowledgmentPosts = 0;
		const allowTimeout = Promise.withResolvers<void>();
		t.after(() => allowTimeout.resolve());
		const jobsRoute = `**/api/chats/${daemon.root}/jobs`;
		await page.route(jobsRoute, (route) =>
			route.fulfill({
				json: {
					jobs: {
						"431": { state: "interrupted", acknowledged },
						"430": { state: "completed", exitCode: 1 },
						"429": { state: "completed", exitCode: 0 },
					},
				},
			}),
		);
		await page.route(`${jobsRoute}/431/acknowledge`, async (route) => {
			assert.equal(route.request().method(), "POST");
			acknowledgmentPosts++;
			await allowTimeout.promise;
			return route.abort("timedout");
		});
		await page.setViewportSize({ width: 390, height: 740 });
		await trigger.click();
		await panel.getByText("Failed · exit 1", { exact: true }).waitFor();
		await panel.getByText("Completed", { exact: true }).waitFor();
		await panel.getByRole("button", { name: "Acknowledge Bash job 431" }).click();
		for (const name of ["Go back", "Acknowledge interruption"]) {
			const description = await panel
				.getByRole("button", { name, exact: true })
				.evaluate(
					(button) => document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent,
				);
			assert.match(description ?? "", /the process may still be running/);
		}
		assert.equal(acknowledged, false);
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "background-acknowledge-mobile.png") });
			await page.waitForTimeout(2600);
		}
		await panel.getByRole("button", { name: "Acknowledge interruption" }).click();
		await panel.getByText("Waiting for Nest…", { exact: true }).waitFor();
		const staleRead = page.waitForResponse(
			(response) => new URL(response.url()).pathname === `/api/chats/${daemon.root}/jobs` && response.ok(),
		);
		allowTimeout.resolve();
		const warning = panel
			.getByRole("alert")
			.getByText("Action not confirmed for Bash job #431.", { exact: false });
		await warning.waitFor();
		await staleRead;
		await panel.getByText("Could not verify current status.", { exact: true }).waitFor({ state: "hidden" });
		assert.equal(await warning.isVisible(), true, "a successful GET returning old state is not proof");
		assert.equal(await panel.getByRole("button", { name: "Acknowledge Bash job 431" }).isDisabled(), true);
		await page.keyboard.press("Escape");
		await panel.waitFor({ state: "hidden" });
		await page.goBack();
		await page.locator(".crumbs").getByText(`Delegate ${delegate.id}`, { exact: true }).waitFor();
		await connected(page);
		await trigger.click();
		await delegateJobWarning.waitFor();
		assert.equal(await warning.isVisible(), false, "each conversation keeps its own unresolved jobs");
		await page.keyboard.press("Escape");
		await page.goForward();
		await page.locator(".crumbs").getByText("Main thread", { exact: true }).waitFor();
		await connected(page);
		await trigger.click();
		await warning.waitFor();
		assert.equal(await panel.getByRole("button", { name: "Acknowledge Bash job 431" }).isDisabled(), true);
		acknowledged = true;
		await panel.getByText("Interrupted · acknowledged").waitFor();
		await warning.waitFor({ state: "hidden" });
		assert.equal(acknowledgmentPosts, 1, "read-back does not resend the acknowledgment");
		if (artifacts) {
			await page.waitForTimeout(1800);
		}
		await page.keyboard.press("Escape");
		await panel.waitFor({ state: "hidden" });
		assert.equal(await editor.inputValue(), "Keep this draft while I check the job.");
		const video = page.video();
		await session.close();
		if (artifacts && video) {
			await video.saveAs(join(artifacts, "background-work.webm"));
		}
	},
);

void test(
	"the chat input grows through fifteen visual lines, then scrolls",
	{ timeout: 20_000 },
	async (t) => {
		const { url, browser, state } = await launch(t);
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		const context = await browser.newContext({
			viewport: { width: 1024, height: 768 },
			recordVideo: artifacts ? { dir: state } : undefined,
		});
		const page = await context.newPage();
		await page.goto(url);
		await connected(page);
		const editor = page.getByRole("textbox", { name: "Message" });
		const height = () => editor.evaluate((element) => element.getBoundingClientRect().height);
		const baseline = await height();
		await editor.fill("Review the checkout plan.");
		await editor.press("Shift+Enter");
		await editor.press("Shift+Enter");
		await editor.pressSequentially("Keep the current branch.");
		assert.ok((await height()) > baseline);
		await editor.fill("Review the checkout plan and preserve unrelated changes. ".repeat(16).trim());
		assert.ok((await height()) > baseline, "wrapped paragraphs also grow the editor");
		const lines = Array.from({ length: 21 }, (_, index) => `${index + 1}. Check the current branch.`);
		await editor.fill(lines.slice(0, 15).join("\n"));
		const cap = await height();
		const lineHeight = await editor.evaluate((element) =>
			Number.parseFloat(getComputedStyle(element).lineHeight),
		);
		assert.ok(Math.abs(cap - (15 * lineHeight + 10)) < 1);
		await editor.press("End");
		await editor.press("Shift+Enter");
		await editor.pressSequentially("16. Keep the existing tests.");
		assert.equal(await height(), cap);
		assert.ok(await editor.evaluate((element) => element.scrollTop > 0));
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
			await page.screenshot({ path: join(artifacts, "composer-expanded.png") });
		}
		await page.setViewportSize({ width: 667, height: 320 });
		assert.ok((await height()) < cap);
		assert.ok(
			await page
				.getByRole("button", { name: "Send message" })
				.evaluate((element) => element.getBoundingClientRect().bottom <= innerHeight),
		);
		await editor.fill("");
		assert.equal(await height(), 38);
		await page.route("**/api/chats/*/input", (route) =>
			route.fulfill({ status: 413, json: { error: "Fixture rejected the message." } }),
		);
		await editor.fill("Leave a rejected prompt receipt.");
		await editor.press("Enter");
		await page.getByRole("button", { name: /Show receipts and status/ }).click();
		await page.getByText("Fixture rejected the message.", { exact: true }).waitFor();
		await editor.fill(lines.join("\n"));
		const send = page.getByRole("button", { name: "Send message" });
		for (const viewport of [
			{ width: 667, height: 320 },
			{ width: 900, height: 450 },
		]) {
			await page.setViewportSize(viewport);
			assert.ok(
				await send.evaluate((button) => {
					const { left, top, right, bottom } = button.getBoundingClientRect();
					return (
						top >= 0 &&
						bottom <= innerHeight &&
						button.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2))
					);
				}),
				`Send must be reachable with a long draft and a visible receipt at ${viewport.width}×${viewport.height}`,
			);
			assert.ok(await page.locator(".top").evaluate((header) => header.getBoundingClientRect().top >= 0));
			if (artifacts && viewport.height === 320) {
				await page.screenshot({ path: join(artifacts, "composer-short-with-receipt.png") });
			}
		}
		const video = page.video();
		await context.close();
		if (artifacts && video) {
			await video.saveAs(join(artifacts, "composer.webm"));
		}
	},
);

void test(
	"all machines share a sidebar with drafts, activity, snooze and settled sessions",
	{ timeout: 45_000 },
	async (t) => {
		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		const { url, browser, state, socket } = await launch(
			t,
			{ followUp: release.promise, title: Promise.resolve() },
			"Lab",
		);
		const local = await gitCheckout(state, "local-project");
		const lab = await gitCheckout(state, "lab-project");
		const another = await gitCheckout(state, "other-project");
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		const context = await browser.newContext({
			viewport: { width: 1180, height: 820 },
			recordVideo: artifacts ? { dir: state } : undefined,
		});
		const page = await context.newPage();
		await page.goto(url);
		await connected(page);
		const sidebar = page.getByRole("complementary", { name: "Workspace navigation" });
		assert.equal(await sidebar.getByRole("tab").count(), 0);
		for (const label of ["Active", "Working", "Drafts", "Snoozed", "Settled"]) {
			assert.equal(await sidebar.getByRole("button", { name: label, exact: true }).count(), 0);
		}
		const active = sidebar.getByRole("list", { name: "Active sessions" });
		const labHome = sidebar.getByRole("button", { name: /^Home.*Lab/ });
		const localHome = sidebar.getByRole("button", { name: /^Home.*This machine/ });
		const create = async (checkout: string) => {
			await openProject(page, checkout);
			await page.getByRole("dialog").getByRole("button", { name: "New session" }).click();
			await page.getByRole("dialog").waitFor({ state: "hidden" });
			await page.locator(".checkout-line").getByText(checkout, { exact: true }).waitFor();
			const id = new URL(page.url()).searchParams.get("chat");
			assert.ok(id);
			return id;
		};
		const localId = await create(local);
		await page.getByRole("textbox", { name: "Message" }).fill("A draft that never leaves this tab.");
		await labHome.click();
		await connected(page);
		const labId = await create(lab);
		assert.equal(labId, localId, "session IDs can repeat on another machine");
		assert.equal(new URL(page.url()).searchParams.get("machine"), "lab");
		assert.equal(await page.getByRole("textbox", { name: "Message" }).inputValue(), "");
		const draftRow = active.getByRole("button", { name: /^Session.*local-project.*This machine.*Draft/ });
		const labRow = sidebar.getByRole("button", { name: /^Session.*lab-project.*Lab/ });
		await labRow.waitFor();
		await sidebar.getByRole("button", { name: /Snooze Session.*lab-project.*Lab/ }).click();
		await sidebar.getByRole("button", { name: "For 1 hour", exact: true }).click();
		const labSnooze = sidebar.getByRole("button", { name: /Unsnooze Session.*lab-project.*Lab/ });
		await labSnooze.waitFor();
		await page.getByRole("textbox", { name: "Message" }).fill("Draft on the lab machine only.");
		await active.getByRole("button", { name: /^Session.*lab-project.*Lab.*Draft/ }).waitFor();
		assert.equal(await sidebar.getByRole("region", { name: "Drafts" }).count(), 0);
		const wrongIdentity = await page.request.post(`${url}/api/machines/lab/chats/${labId}/input`, {
			headers: { "x-nest-client": "web", "x-nest-installation": "00000000-0000-0000-0000-000000000000" },
			data: { requestId: "not-for-this-installation", text: "This should never be placed." },
		});
		assert.equal(wrongIdentity.status(), 409);
		assert.equal(await page.getByText("This should never be placed.", { exact: true }).count(), 0);
		await draftRow.click();
		assert.equal(new URL(page.url()).searchParams.get("machine"), null);
		const editor = page.getByRole("textbox", { name: "Message" });
		await connected(page);
		assert.equal(await editor.inputValue(), "A draft that never leaves this tab.");
		await localHome.waitFor();
		await connected(page);
		await editor.press("Enter");
		await page.getByText("What I verified", { exact: true }).waitFor();
		await draftRow.waitFor({ state: "hidden" });
		await editor.fill("Hold this second turn until the sidebar updates.");
		await editor.press("Enter");
		const working = sidebar.getByRole("region", { name: "Working" });
		const workingHeading = working.getByRole("button", { name: "Working", exact: true });
		const workingRow = working.getByRole("button", { name: /^Session.*local-project.*Working/ });
		await workingRow.waitFor();
		await workingHeading.press("Enter");
		await workingRow.waitFor({ state: "hidden" });
		await localHome.waitFor();
		await workingHeading.press("Enter");
		await workingRow.waitFor();
		await editor.fill("Draft while another turn is still running.");
		await active.getByRole("button", { name: /^Session.*local-project.*Draft.*Working/ }).waitFor();
		await workingHeading.waitFor({ state: "hidden" });
		await editor.fill("");
		await workingRow.waitFor();
		const otherId = await create(another);
		await promisify(execFile)(process.execPath, [
			"src/test-client.ts",
			"--state",
			state,
			"--chat",
			otherId,
			"/loop",
			"1h",
			"Check the fixture later.",
		]);
		await working.getByRole("button", { name: /other-project.*Waiting/ }).waitFor();
		const snoozedHeading = sidebar.getByRole("button", { name: "Snoozed", exact: true });
		assert.equal(await snoozedHeading.count(), 0);
		await sidebar
			.getByRole("button", { name: `Snooze Session ${otherId} · other-project · This machine`, exact: true })
			.click();
		await sidebar.getByRole("button", { name: "For 1 hour", exact: true }).click();
		const snoozed = sidebar.getByRole("region", { name: "Snoozed" });
		const snoozedRow = snoozed.getByRole("button", { name: /other-project.*Waiting/ });
		await snoozedRow.waitFor();
		await snoozedHeading.press("Enter");
		await snoozedRow.waitFor({ state: "hidden" });
		await snoozedHeading.press("Enter");
		await snoozedRow.waitFor();
		const loop = await promisify(execFile)(process.execPath, [
			"src/test-client.ts",
			"--state",
			state,
			"--chat",
			otherId,
			"/loop",
			"status",
		]);
		assert.match(loop.stdout, /waiting/);
		await page.reload();
		await snoozed.getByRole("button", { name: /other-project.*Waiting/ }).waitFor();
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
			await page.screenshot({ path: join(artifacts, "sidebar-live-shelves.png") });
		}
		await workingRow.focus();
		release.resolve();
		const completedRow = active.getByRole("button", { name: /local-project.*Done/ });
		await completedRow.waitFor();
		assert.ok(await completedRow.evaluate((button) => button === document.activeElement));
		await workingHeading.waitFor({ state: "hidden" });
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
			await page.screenshot({ path: join(artifacts, "sidebar-all-sessions.png") });
		}
		await snoozed
			.getByRole("button", {
				name: `Unsnooze Session ${otherId} · other-project · This machine`,
				exact: true,
			})
			.click();
		await working.getByRole("button", { name: /other-project.*Waiting/ }).waitFor();
		await snoozedHeading.waitFor({ state: "hidden" });
		await workingHeading.focus();
		await new Promise<void>((resolve, reject) => {
			const settlement = request(
				{ socketPath: socket, path: `/chats/${otherId}/settlement?requestId=sidebar-test`, method: "POST" },
				(response) => {
					response.resume();
					if (response.statusCode === 202 || response.statusCode === 200) {
						resolve();
					} else {
						reject(new Error(`Settlement returned ${response.statusCode}`));
					}
				},
			);
			settlement.on("error", reject);
			settlement.end();
		});
		const settledHeading = sidebar.getByRole("button", { name: "Settled", exact: true });
		const settled = sidebar.getByRole("region", { name: "Settled" });
		const settledRow = settled.getByRole("button", { name: /other-project/ });
		await settledRow.waitFor();
		assert.ok(await sidebar.evaluate((rail) => rail.contains(document.activeElement)));
		await localHome.waitFor();
		await settledHeading.press("Enter");
		await settledRow.waitFor({ state: "hidden" });
		await localHome.waitFor();
		await page.reload();
		assert.equal(await settledHeading.getAttribute("aria-expanded"), "false");
		await settledHeading.press("Enter");
		await settledRow.waitFor();
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "sidebar-settled.png") });
		}
		await settledRow.click();
		await connected(page);
		await editor.fill("Reopen this settled session.");
		const settledDraft = active.getByRole("button", { name: /^Session.*other-project.*Draft/ });
		await settledDraft.waitFor();
		await settledHeading.waitFor({ state: "hidden" });
		await localHome.click();
		await settledDraft.click();
		await connected(page);
		assert.equal(await editor.inputValue(), "Reopen this settled session.");
		await editor.fill("");
		await settledRow.waitFor();
		await editor.fill("Reopen this settled session.");
		await connected(page);
		await editor.press("Enter");
		await settledHeading.waitFor({ state: "hidden" });
		const done = sidebar.getByRole("button", { name: /^Session.*local-project.*Done/ });
		await done.click();
		await done.waitFor({ state: "hidden" });
		const remoteIndex = "**/api/machines/lab/sessions";
		const rowPosition = () =>
			labRow.evaluate((button) =>
				[...(button.closest("ol, ul")?.querySelectorAll(".session-open") ?? [])].indexOf(button),
			);
		assert.ok((await rowPosition()) > 0);
		await labSnooze.focus();
		await page.route(remoteIndex, (route) => {
			const now = Date.now();
			return route.fulfill({
				json: {
					now,
					sessions: [
						{
							id: Number(labId),
							members: [Number(labId)],
							project: lab,
							checkout: lab,
							settled: false,
							activity: "idle",
							completion: { entry: 7, at: now },
						},
					],
				},
			});
		});
		await active.getByRole("button", { name: /^Session.*lab-project.*Draft.*Done/ }).waitFor();
		assert.equal(await rowPosition(), 0);
		assert.ok(await labSnooze.evaluate((button) => button === document.activeElement));
		await page.unroute(remoteIndex);
		await page.route(remoteIndex, (route) =>
			route.fulfill({ status: 503, json: { error: "Fixture lab disconnected" } }),
		);
		await sidebar.getByText("Lab · Sessions unavailable", { exact: true }).waitFor();
		const offlineDraft = active.getByRole("button", { name: /^Session.*lab-project.*Draft.*Offline/ });
		await offlineDraft.waitFor();
		await page.reload();
		await offlineDraft.waitFor();
		assert.equal(await offlineDraft.isDisabled(), true);
		assert.equal(await labSnooze.count(), 0);
		await localHome.waitFor();
		const retryLab = sidebar.getByRole("button", { name: "Retry", exact: true });
		await retryLab.focus();
		await page.waitForResponse(
			(response) =>
				new URL(response.url()).pathname === "/api/machines/lab/sessions" && response.status() === 503,
		);
		assert.ok(await retryLab.evaluate((button) => button === document.activeElement));
		await page.unroute(remoteIndex);
		await retryLab.click();
		await sidebar.getByText("Lab · Sessions unavailable", { exact: true }).waitFor({ state: "hidden" });
		await labSnooze.waitFor();
		await labRow.click();
		await connected(page);
		assert.equal(await editor.inputValue(), "Draft on the lab machine only.");
		await localHome.click();
		await connected(page);
		await page.setViewportSize({ width: 390, height: 720 });
		await page.getByRole("button", { name: "Show sidebar" }).click();
		const closeSidebar = sidebar.getByRole("button", { name: "Close sidebar" });
		const sessionTree = sidebar.getByRole("button", { name: "Session tree", exact: true });
		if ((await sessionTree.getAttribute("aria-expanded")) === "true") {
			await sessionTree.click();
		}
		await closeSidebar.focus();
		await page.keyboard.press("Shift+Tab");
		assert.ok(
			await sidebar
				.getByRole("button", { name: "Fork from session start", exact: true })
				.evaluate((button) => button === document.activeElement),
		);
		await page.keyboard.press("Tab");
		assert.ok(await closeSidebar.evaluate((button) => button === document.activeElement));
		const snoozeOptions = sidebar.getByRole("button", { name: "Snooze session" }).first();
		await snoozeOptions.press("Enter");
		assert.equal(await snoozeOptions.getAttribute("aria-expanded"), "true");
		await page.keyboard.press("Escape");
		assert.equal(await snoozeOptions.getAttribute("aria-expanded"), "false");
		await closeSidebar.waitFor();
		assert.ok(await sidebar.evaluate((rail) => rail.scrollWidth <= innerWidth));
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "sidebar-mobile.png"), animations: "disabled" });
		}
		const video = page.video();
		await context.close();
		if (artifacts && video) {
			await video.saveAs(join(artifacts, "sidebar-walkthrough.webm"));
		}
	},
);

void test(
	"mobile machine recovery remains reachable without a working installation",
	{ timeout: 15_000 },
	async (t) => {
		const { url, browser } = await launch(t, undefined, "Lab");
		const page = await browser.newPage({
			viewport: { width: 390, height: 720 },
			isMobile: true,
			hasTouch: true,
		});
		const unavailable = "**/api/machines/lab/installation";
		await page.route(unavailable, (route) =>
			route.fulfill({ status: 503, json: { error: "Fixture lab disconnected" } }),
		);
		await page.goto(`${url}/?machine=lab`);
		const retry = page.getByRole("button", { name: "Retry connection", exact: true });
		await retry.waitFor();
		assert.ok(
			await retry.evaluate((button) => {
				const { left, top, width, height } = button.getBoundingClientRect();
				return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
			}),
		);
		await page.unroute(unavailable);
		await retry.tap();
		await connected(page);
		await page.addInitScript(() => localStorage.setItem("nest:vim-navigation", "on"));
		await page.goto(`${url}/?machine=missing`);
		await page.getByRole("heading", { name: "This machine is not configured." }).waitFor();
		assert.equal(await retry.count(), 0);
		await vimActivate(page, page.getByRole("button", { name: /^Home.*This machine/ }));
		await connected(page);
		assert.equal(new URL(page.url()).searchParams.get("machine"), null);
	},
);

void test(
	"replacing a local installation does not retarget an open or reloaded session",
	{ timeout: 15_000 },
	async (t) => {
		const { url, browser, state, browserSocket } = await launch(t);
		const page = await browser.newPage();
		const original = await installationHeaders(url);
		await page.goto(url);
		await connected(page);
		const originalId = await newProjectSession(page, await gitCheckout(state, "original-project"));
		const saved = await page.evaluate(() => history.state as unknown);
		const editor = page.getByRole("textbox", { name: "Message" });
		const draft = "This prompt belongs to the original installation.";
		await editor.fill(draft);
		const replacementState = join(state, "replacement");
		await mkdir(replacementState, { mode: 0o700 });
		const replacement = await startDemo(replacementState);
		try {
			const next = join(state, "next.sock");
			await symlink(replacement.socket, next);
			await rename(next, browserSocket);
			const response = page.waitForResponse(
				(result) => result.request().method() === "POST" && new URL(result.url()).pathname.endsWith("/input"),
			);
			await editor.press("Enter");
			const write = await response;
			assert.equal(write.status(), 409);
			assert.equal(write.request().headers()["x-nest-installation"], original["x-nest-installation"]);
			const payload: unknown = write.request().postDataJSON();
			assert.ok(
				payload &&
					typeof payload === "object" &&
					"requestId" in payload &&
					typeof payload.requestId === "string",
			);
			const attached = await installationHeaders(url);
			assert.notEqual(attached["x-nest-installation"], original["x-nest-installation"]);
			const replacementPage = await browser.newPage();
			await replacementPage.goto(url);
			await connected(replacementPage);
			const replacementId = await newProjectSession(
				replacementPage,
				await gitCheckout(replacementState, "replacement-project"),
			);
			assert.equal(replacementId, originalId, "session IDs can repeat across installations");
			const lookup = new URL(`/api/chats/${replacementId}/prompt`, url);
			lookup.searchParams.set("requestId", payload.requestId);
			assert.equal((await fetch(lookup, { headers: attached })).status, 404);
			await page.getByText("Prompt rejected", { exact: false }).first().waitFor();
			assert.equal(await editor.inputValue(), draft);
			await replacementPage.close();
			const mismatch = page.getByText(
				"This session link belongs to a different installation. Choose a session to continue.",
				{ exact: true },
			);
			await page.reload();
			await mismatch.waitFor();
			assert.equal(await editor.count(), 0);
			assert.deepEqual(await page.evaluate(() => history.state as unknown), saved);
			assert.equal(new URL(page.url()).searchParams.get("chat"), originalId);
			const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
			if (artifacts) {
				await page.screenshot({ path: join(artifacts, "installation-replacement.png") });
			}
			await page.getByRole("button", { name: /^Session.*replacement-project/ }).click();
			await connected(page);
			assert.equal(await editor.inputValue(), "");
			const replacementEntry = await page.evaluate(() => history.state as unknown);
			assert.notDeepEqual(replacementEntry, saved);
			await page.goBack();
			await mismatch.waitFor();
			assert.equal(await editor.count(), 0);
			assert.deepEqual(await page.evaluate(() => history.state as unknown), saved);
			await page.goForward();
			await connected(page);
			assert.equal(await editor.inputValue(), "");
			assert.deepEqual(await page.evaluate(() => history.state as unknown), replacementEntry);
		} finally {
			await replacement.close();
		}
	},
);

void test(
	"the visible session tree and project picker retain the source checkout during a pending switch",
	{ timeout: 20_000 },
	async (t) => {
		const { url, browser, state } = await launch(t);
		const page = await browser.newPage();
		await page.goto(url);
		await connected(page);
		const beta = await gitCheckout(state, "beta-project");
		const betaId = await newProjectSession(page, beta);
		const alpha = await gitCheckout(state, "alpha-project");
		const alphaId = await newProjectSession(page, alpha);
		await page.getByRole("button", { name: /^Session.*beta-project/ }).click();
		await page.locator(".checkout-line").getByText(beta, { exact: true }).waitFor();
		await page.getByRole("button", { name: /^Session.*alpha-project/ }).click();
		await page.locator(".checkout-line").getByText(alpha, { exact: true }).waitFor();
		await verifySwitch(page);
		await page.close();

		const fresh = await browser.newPage();
		await fresh.goto(`${url}/?chat=${alphaId}`);
		await fresh.locator(".checkout-line").getByText(alpha, { exact: true }).waitFor();
		assert.equal(await storedCheckout(fresh), "");
		await verifySwitch(fresh);
		await fresh.close();

		const late = await browser.newPage();
		const checkoutRead = Promise.withResolvers<void>();
		const releaseCheckout = Promise.withResolvers<void>();
		t.after(() => releaseCheckout.resolve());
		await late.route(`**/api/chats/${alphaId}/checkout`, async (route) => {
			checkoutRead.resolve();
			await releaseCheckout.promise;
			await route.continue().catch(() => undefined);
		});
		await late.goto(`${url}/?chat=${alphaId}`);
		await checkoutRead.promise;
		await late.getByRole("button", { name: "Main thread", exact: true }).waitFor();
		assert.equal(await storedCheckout(late), "");
		await verifySwitch(late, async () => {
			await late.locator(".checkout-line").getByText("Workspace not verified", { exact: true }).waitFor();
			releaseCheckout.resolve();
			await late.locator(".checkout-line").getByText(alpha, { exact: true }).waitFor();
		});

		async function verifySwitch(source: Page, whilePending?: () => Promise<void>) {
			const editor = source.getByRole("textbox", { name: "Message" });
			await editor.fill("Keep this on Alpha.");
			const arrived = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			t.after(() => release.resolve());
			await source.route(`**/api/chats/${betaId}/view`, async (route) => {
				arrived.resolve();
				await release.promise;
				await route.continue().catch(() => undefined);
			});
			await source.getByRole("button", { name: /^Session.*beta-project/ }).click();
			await arrived.promise;
			await source.getByText("Switching branch…", { exact: true }).waitFor();
			await whilePending?.();
			const projectButton = source.locator(".project-button");
			assert.match(await projectButton.innerText(), /alpha-project/);
			await projectButton.click();
			const dialog = source.getByRole("dialog");
			assert.equal(await dialog.getByRole("textbox", { name: "Absolute checkout path" }).inputValue(), alpha);
			await dialog.getByRole("button", { name: "Close", exact: true }).click();
			await source.getByRole("button", { name: "Main thread", exact: true }).click();
			release.resolve();
			await connected(source);
			assert.equal(new URL(source.url()).searchParams.get("chat"), alphaId);
			assert.equal(await storedCheckout(source), alpha);
			assert.match(await projectButton.innerText(), /alpha-project/);
			assert.equal(await editor.inputValue(), "Keep this on Alpha.");
		}
	},
);

void test(
	"goal continuations stay in chat without an Automation dialog or browser routes",
	{ timeout: 15_000 },
	async (t) => {
		const { url, browser, state } = await launch(t);
		const page = await browser.newPage();
		await page.goto(url);
		await connected(page);
		assert.equal(await page.getByRole("button", { name: "Automation", exact: true }).count(), 0);
		assert.equal(await page.getByRole("dialog", { name: "Automation", includeHidden: true }).count(), 0);
		const headers = await installationHeaders(url);
		for (const [method, route] of [
			["GET", "loop"],
			["GET", "goal"],
			["POST", "loop"],
			["POST", "stop-loop"],
			["POST", "goal"],
		]) {
			const response = await page.request.fetch(`${url}/api/chats/1/${route}`, { headers, method });
			assert.equal(response.status(), 404);
		}
		await promisify(execFile)(process.execPath, [
			"src/test-client.ts",
			"--state",
			state,
			"/goal",
			"Verify the fixture.",
			"--max-turns",
			"1",
		]);
		await page.getByText("Goal continuation · 1", { exact: true }).waitFor();
		await page.getByText("What I verified", { exact: true }).waitFor();
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
			await page.screenshot({ path: join(artifacts, "goal-in-chat.png") });
		}
	},
);

void test(
	"two tabs preserve admission order and ignore stale model and title responses",
	{ timeout: 45_000 },
	async (t) => {
		const { url, browser } = await launch(t);
		const context = await browser.newContext();
		const first = await context.newPage();
		const second = await context.newPage();
		for (const tab of [first, second]) {
			tab.setDefaultTimeout(7000);
			await tab.goto(url);
			await connected(tab);
		}
		const promptArrived = Promise.withResolvers<void>();
		const admitPrompt = Promise.withResolvers<void>();
		const admittedPrompt = Promise.withResolvers<void>();
		const commandArrived = Promise.withResolvers<void>();
		const admitCommand = Promise.withResolvers<void>();
		const peerCheckArrived = Promise.withResolvers<void>();
		const failPeerCheck = Promise.withResolvers<void>();
		const releaseOldModel = Promise.withResolvers<void>();
		const oldModelRead = Promise.withResolvers<void>();
		const allowTitleResponse = Promise.withResolvers<void>();
		const titleWritten = Promise.withResolvers<void>();
		t.after(() => {
			admitPrompt.resolve();
			admitCommand.resolve();
			failPeerCheck.resolve();
			releaseOldModel.resolve();
			allowTitleResponse.resolve();
		});
		await first.route(
			"**/api/chats/*/input",
			async (route) => {
				promptArrived.resolve();
				await admitPrompt.promise;
				assert.equal((await route.fetch()).status(), 202);
				admittedPrompt.resolve();
				await route.abort().catch(() => undefined);
			},
			{ times: 1 },
		);
		const message = first.getByRole("textbox", { name: "Message" });
		await message.fill("Queue the replay fixture before any model change.");
		await message.press("Enter");
		await testMilestone(promptArrived.promise, "prompt intercepted");
		await first.getByRole("button", { name: /^Retry:/ }).waitFor({ timeout: 12_000 });

		const panelA = first.getByRole("dialog", { name: "Branch actions" });
		const panelB = second.getByRole("dialog", { name: "Branch actions" });
		const switchButton = panelB.getByRole("button", { name: "Queue model switch" });
		await openBranchActions(second);
		await panelB.getByLabel("Exact model").selectOption({ label: "faux / faux-2 — Fixture Two" });
		assert.ok(await switchButton.isDisabled());
		admitPrompt.resolve();
		await testMilestone(admittedPrompt.promise, "prompt admitted");
		await first.getByRole("button", { name: "Fork here", exact: true }).waitFor();

		await first.route(
			"**/api/chats/*/compact-here?*",
			async (route) => {
				commandArrived.resolve();
				await admitCommand.promise;
				await route.continue();
			},
			{ times: 1 },
		);
		const peerRequests: Array<string> = [];
		await second.route("**/api/chats/*/compact-here?*", async (route) => {
			peerRequests.push(route.request().method());
			if (peerRequests.length === 1) {
				peerCheckArrived.resolve();
				await failPeerCheck.promise;
				await route.fulfill({ status: 503 });
			} else {
				await route.continue();
			}
		});
		await openBranchActions(first);
		await panelA.getByRole("button", { name: "Compact here", exact: true }).click();
		await testMilestone(commandArrived.promise, "ordered compaction intercepted");
		await testMilestone(peerCheckArrived.promise, "peer compaction check intercepted");
		assert.ok(await switchButton.isDisabled());
		admitCommand.resolve();
		await panelA.getByText(/^Compact here · (compacted|empty)$/).waitFor();
		failPeerCheck.resolve();
		await panelB.getByText(/^Compact here · (compacted|empty)$/).waitFor();
		assert.deepEqual(peerRequests, ["GET", "GET"]);

		await second.route(
			"**/api/chats/*/model",
			async (route) => {
				const old = await route.fetch();
				oldModelRead.resolve();
				await releaseOldModel.promise;
				await route.fulfill({ response: old });
			},
			{ times: 1 },
		);
		await panelB.getByRole("button", { name: "Close branch actions" }).click();
		await openBranchActions(second);
		await testMilestone(oldModelRead.promise, "old model captured");
		await panelB.getByLabel("Exact model").selectOption({ label: "faux / faux-2 — Fixture Two" });
		await switchButton.press("Enter");
		await panelB.getByText("Active model: faux / faux-2", { exact: true }).waitFor();
		const oldDelivered = second.waitForResponse(
			(response) => response.url().endsWith("/model") && response.ok(),
		);
		releaseOldModel.resolve();
		await (await oldDelivered).finished();
		assert.equal(await panelB.getByText("Active model: faux / faux-2", { exact: true }).count(), 1);
		assert.ok(await switchButton.evaluate((element) => element === document.activeElement));

		await first.route("**/api/chats/*/title", async (route) => {
			const response = await route.fetch();
			assert.equal(response.status(), 200);
			titleWritten.resolve();
			await allowTitleResponse.promise;
			await route.fulfill({ response });
		});
		const title = panelA.getByLabel("Session title");
		await title.fill("First submitted title");
		await panelA.getByRole("button", { name: "Save title" }).click();
		await testMilestone(titleWritten.promise, "title written");
		await title.fill("Newer unsaved title");
		allowTitleResponse.resolve();
		await panelA.getByText("Session title saved.").waitFor();
		assert.equal(await title.inputValue(), "Newer unsaved title");
		await panelB.getByRole("button", { name: "Close branch actions" }).click();
		await openBranchActions(second);
		await second.waitForFunction(
			() => document.querySelector<HTMLInputElement>("#branch-title")?.value === "First submitted title",
		);

		await second.setViewportSize({ width: 667, height: 320 });
		await panelB.getByRole("button", { name: /^Receipts/ }).press("Enter");
		await second.keyboard.press("Tab");
		await second.keyboard.press("End");
		await second.keyboard.press("Shift+Tab");
		const generate = panelB.getByRole("button", { name: "Generate title" });
		await generate.waitFor();
		assert.ok(
			await generate.evaluate((button) => {
				const { x, y, width, height } = button.getBoundingClientRect();
				return (
					document.activeElement === button &&
					button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
				);
			}),
		);

		await panelB
			.getByRole("article", { name: "Model switch receipt" })
			.getByRole("button", { name: "Dismiss receipt" })
			.click();
		assert.ok(
			await panelB
				.getByRole("heading", { name: "Action receipts" })
				.evaluate((heading) => heading === document.activeElement),
		);
		await panelB.getByRole("article", { name: "Model switch receipt" }).waitFor({ state: "detached" });
		await second.route("**/api/chats/*/model", (route) => route.fulfill({ status: 503 }));
		await panelB.getByLabel("Exact model").selectOption({ label: "faux / faux-1 — Fixture One" });
		await switchButton.click();
		await panelB.getByText("Model switch · applied", { exact: true }).waitFor();
		await panelB.getByText("Active model: Model not verified", { exact: true }).waitFor();
		assert.equal(await second.locator(".composer .model").textContent(), "Model not verified");
		await second.unroute("**/api/chats/*/model");
		await panelB.getByRole("button", { name: "Check active model" }).press("Enter");
		const modelStatus = panelB.getByText("Active model: faux / faux-1", { exact: true });
		await modelStatus.waitFor();
		assert.ok(await modelStatus.evaluate((element) => element === document.activeElement));

		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		await first.route(
			"**/api/chats/*/compaction?*",
			async (route) => {
				await release.promise;
				await route.continue();
			},
			{ times: 1 },
		);
		const compactAfter = panelA.getByRole("button", { name: "Compact after queue" });
		await compactAfter.press("Enter");
		const peer = panelB.getByRole("article", { name: "Compact after queue receipt" });
		await peer.getByText(/^Nest has no receipt yet/).waitFor();
		release.resolve();
		await peer.getByText(/^Compact after queue · (compacted|empty)$/).waitFor();
		assert.ok(await compactAfter.evaluate((element) => element === document.activeElement));
	},
);

void test(
	"tabs reopened after interrupted admission cleanup retry recovery once and allow new work",
	{ timeout: 25_000 },
	async (t) => {
		const { url, browser } = await launch(t);
		const context = await browser.newContext();
		const first = await context.newPage();
		first.setDefaultTimeout(7000);
		await first.goto(url);
		await connected(first);
		const editor = first.getByRole("textbox", { name: "Message" });
		await editor.fill("Seed a completed turn before compacting.");
		await editor.press("Enter");
		await first.getByRole("button", { name: "Fork here", exact: true }).waitFor();
		await openBranchActions(first);
		const action = first.getByRole("button", { name: "Compact here", exact: true });
		const intercepted = Promise.withResolvers<string>();
		const admit = Promise.withResolvers<void>();
		t.after(() => admit.resolve());
		await first.route(
			"**/api/chats/*/compact-here?*",
			async (route) => {
				assert.equal(route.request().method(), "POST");
				intercepted.resolve(route.request().url());
				await admit.promise;
				await route.continue();
			},
			{ times: 1 },
		);
		await action.click();
		const receiptUrl = await testMilestone(intercepted.promise, "ordered compaction POST intercepted");
		const requestId = new URL(receiptUrl).searchParams.get("requestId");
		assert.ok(requestId);
		const gate = await first.evaluate(async () => {
			const key = Object.keys(localStorage).find((key) => key.includes(":admission:"));
			if (!key) {
				throw new Error("Missing admission gate");
			}
			// Closing this tab releases the lock but leaves the stored gate behind.
			await new Promise<void>((acquired, reject) => {
				void navigator.locks
					.request(key, () => {
						acquired();
						return new Promise<void>(() => {});
					})
					.catch(reject);
			});
			return key;
		});
		admit.resolve();
		await first.waitForFunction(
			({ gate, requestId }) => {
				return (
					localStorage.getItem(gate)?.includes(requestId) &&
					Object.keys(localStorage).some((key) => {
						if (!key.endsWith(":compact-here")) {
							return false;
						}
						const saved = localStorage.getItem(key);
						return saved?.includes(requestId) && saved.includes('"confirmed":true');
					})
				);
			},
			{ gate, requestId },
		);
		await first.close();
		const terminal = /^Compact here · (compacted|empty)$/;

		for (const failure of ["persistent", "transient"] as const) {
			const peer = await context.newPage();
			peer.setDefaultTimeout(7000);
			let reads = 0;
			let outage = true;
			const requests: Array<string> = [];
			const bothChecks = Promise.withResolvers<void>();
			await peer.route(
				(url) => url.href === receiptUrl,
				async (route) => {
					const method = route.request().method();
					requests.push(method);
					if (method === "GET") {
						reads++;
					}
					if (method === "GET" && outage && (failure === "persistent" || reads === 1)) {
						await route.fulfill({ status: 503 });
					} else {
						await route.continue();
					}
					if (reads === 2) {
						bothChecks.resolve();
					}
				},
			);
			if (failure === "persistent") {
				await peer.addInitScript((key) => {
					sessionStorage.setItem("test-initial-admission", localStorage.getItem(key) ?? "");
				}, gate);
			}
			await peer.goto(url);
			await connected(peer);
			if (failure === "persistent") {
				const interrupted = await peer.evaluate(() => sessionStorage.getItem("test-initial-admission"));
				assert.ok(interrupted?.includes(requestId));
			}
			await openBranchActions(peer);
			const panel = peer.getByRole("dialog", { name: "Branch actions" });
			const receipt = panel.getByRole("article", { name: "Compact here receipt" });
			await testMilestone(bothChecks.promise, "bounded receipt recheck after reopening");
			if (failure === "persistent") {
				const unavailable = receipt.getByText("Current status unavailable.", { exact: true });
				await unavailable.waitFor();
				await receipt.getByText("Compact here · Accepted", { exact: true }).waitFor();
				await peer.waitForFunction((key) => localStorage.getItem(key) === null, gate);
				assert.equal(await receipt.getByRole("button", { name: "Retry same action" }).count(), 0);
				assert.deepEqual(requests, ["GET", "GET"]);
				await panel.getByLabel("Exact model").selectOption({ label: "faux / faux-2 — Fixture Two" });
				assert.ok(await panel.getByRole("button", { name: "Queue model switch" }).isEnabled());
				await panel.getByRole("button", { name: "Close branch actions" }).click();
				await peer.getByRole("textbox", { name: "Message" }).fill("A later follow-up can be sent.");
				assert.ok(await peer.getByRole("button", { name: "Send message" }).isEnabled());
				await openBranchActions(peer);

				const check = receipt.getByRole("button", { name: "Check status" });
				const manualFailure = peer.waitForResponse(
					(response) => response.url() === receiptUrl && response.status() === 503,
				);
				const extraRead = assert.rejects(
					peer.waitForRequest((request) => request.url() === receiptUrl && requests.length >= 3, {
						timeout: 750,
					}),
					/Timeout/,
				);
				await check.click();
				await manualFailure;
				await unavailable.waitFor();
				await extraRead;
				assert.deepEqual(requests, ["GET", "GET", "GET"]);
				outage = false;
				await check.click();
			}
			await receipt.getByText(terminal).waitFor();
			assert.deepEqual(requests, failure === "persistent" ? ["GET", "GET", "GET", "GET"] : ["GET", "GET"]);
			await peer.close();
		}
	},
);

void test(
	"branch actions inspect existing compaction and title requests without resubmitting",
	{ timeout: 35_000 },
	async (t) => {
		const followUp = Promise.withResolvers<void>();
		const title = Promise.withResolvers<void>();
		t.after(() => {
			followUp.resolve();
			title.resolve();
		});
		const { url, browser } = await launch(t, { followUp: followUp.promise, title: title.promise });
		try {
			const page = await browser.newPage();
			const headers = await installationHeaders(url);
			const post = (path: string) => fetch(`${url}/api${path}`, { headers, method: "POST" });
			await page.goto(url);
			await connected(page);
			const editor = page.getByRole("textbox", { name: "Message" });
			await editor.fill("Seed a completed turn for title evidence.");
			await editor.press("Enter");
			await page.getByRole("button", { name: "Fork here", exact: true }).waitFor();
			await editor.fill("Hold this turn while checking the existing request.");
			await editor.press("Enter");
			await page.getByRole("button", { name: "Queue follow-up" }).waitFor();
			assert.equal((await post("/compaction?requestId=outside-compaction")).status, 202);
			await page.getByRole("button", { name: "Branch actions", exact: true }).click();
			const panel = page.getByRole("dialog", { name: "Branch actions" });
			await panel.getByRole("button", { name: "Compact after queue", exact: true }).click();
			await panel.getByText(/outside-compaction/).waitFor();
			await panel.getByRole("button", { name: "Check existing request" }).click();
			const compaction = panel.getByRole("article", { name: "Compact after queue receipt" });
			await compaction.getByText("Compact after queue · queued", { exact: true }).waitFor();
			await compaction.getByRole("button", { name: "Cancel action" }).click();
			await compaction.getByText("Compact after queue · cancelled", { exact: true }).waitFor();

			const fork = await post("/fork?requestId=outside-fork&point=start");
			assert.equal(fork.status, 200);
			const child: unknown = await fork.json();
			assert.ok(child && typeof child === "object" && "branch" in child && typeof child.branch === "number");
			assert.equal((await post(`/chats/${child.branch}/auto-name?requestId=outside-title`)).status, 202);
			await panel.getByRole("button", { name: "Generate title" }).click();
			await panel.getByText(/outside-title/).waitFor();
			await panel.getByRole("button", { name: "Check existing request" }).click();
			const naming = panel.getByRole("article", { name: "Auto-name receipt" });
			await naming.getByText(/Auto-name · (queued|running)/).waitFor();
			assert.equal(await naming.getByRole("button", { name: "Retry same action" }).count(), 0);
			title.resolve();
			followUp.resolve();
			await naming.getByText("Auto-name · named", { exact: true }).waitFor();
		} finally {
			followUp.resolve();
			title.resolve();
		}
	},
);

void test(
	"branch actions switch exact models, fork a different model, compact, name, and merge back",
	{ timeout: 50_000 },
	async (t) => {
		const { url, browser, state } = await launch(t);
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
		}
		const context = await browser.newContext({
			viewport: { width: 1280, height: 840 },
			recordVideo: artifacts ? { dir: state, size: { width: 1280, height: 840 } } : undefined,
		});
		const page = await context.newPage();
		const diagnostics: Array<string> = [];
		page.on("pageerror", (error) => diagnostics.push(error.message));
		page.on("console", (message) => {
			if (message.type() === "warning" && message.text().includes("computations created outside")) {
				diagnostics.push(message.text());
			}
		});
		await page.goto(url);
		await connected(page);
		const editor = page.getByRole("textbox", { name: "Message" });
		await editor.fill("Review the replay fixture and show what you verified.");
		await editor.press("Enter");
		await page.getByRole("button", { name: "Fork here", exact: true }).waitFor();
		const openActions = () => page.getByRole("button", { name: "Branch actions", exact: true }).click();
		const panel = page.getByRole("dialog", { name: "Branch actions" });
		const close = () => panel.getByRole("button", { name: "Close branch actions" }).click();

		await openActions();
		const exact = panel.getByLabel("Exact model");
		assert.equal(await panel.getByRole("button", { name: "Queue model switch" }).isEnabled(), false);
		await exact.selectOption({ label: "faux / faux-2 — Fixture Two" });
		let switchId: string | null = null;
		let recoveredId: string | null = null;
		let switches = 0;
		await page.route("**/api/chats/*/switch-model?*", async (route) => {
			const request = route.request();
			const id = new URL(request.url()).searchParams.get("requestId");
			if (request.method() === "GET") {
				recoveredId = id;
				await route.continue();
			} else {
				switches += 1;
				switchId = id;
				assert.deepEqual(request.postDataJSON(), { provider: "faux", modelId: "faux-2" });
				assert.equal((await route.fetch()).ok(), true);
				await route.abort();
			}
		});
		await panel.getByRole("button", { name: "Queue model switch" }).click();
		await panel
			.getByRole("article", { name: "Model switch receipt" })
			.getByText(/Delivery unconfirmed/)
			.waitFor();
		await page.reload();
		await connected(page);
		await openActions();
		await panel.getByText("Model switch · applied", { exact: true }).waitFor();
		await panel.getByText("Active model: faux / faux-2", { exact: true }).waitFor();
		assert.ok(switchId);
		assert.equal(recoveredId, switchId);
		assert.equal(switches, 1);
		if (artifacts) {
			await panel.getByRole("option", { name: "faux / faux-2 — Fixture Two" }).waitFor({ state: "attached" });
			await page.screenshot({ path: join(artifacts, "branch-actions.png") });
		}

		await panel.getByRole("button", { name: "Compact here", exact: true }).click();
		await panel.getByText(/^Compact here · (compacted|empty)$/).waitFor();
		await panel.getByRole("button", { name: "Compact after queue", exact: true }).click();
		await panel.getByText(/^Compact after queue · (compacted|empty)$/).waitFor();
		await panel.getByLabel("Session title").fill("Replay fixture review");
		const saveTitle = panel.getByRole("button", { name: "Save title" });
		await saveTitle.press("Enter");
		await panel.getByText("Session title saved.").waitFor();
		assert.ok(await saveTitle.evaluate((button) => button === document.activeElement));
		await close();
		await page.locator(".crumbs").getByText("Replay fixture review", { exact: true }).waitFor();
		await openActions();
		const clearTitle = panel.getByRole("button", { name: "Clear title" });
		await clearTitle.click({ trial: true });
		await clearTitle.press("Enter");
		await panel.getByText("Session title cleared.").waitFor();
		assert.ok(await clearTitle.evaluate((button) => button === document.activeElement));
		const generateTitle = panel.getByRole("button", { name: "Generate title" });
		await generateTitle.press("Enter");
		await panel.getByText("Auto-name · named", { exact: true }).waitFor();
		assert.ok(await generateTitle.evaluate((button) => button === document.activeElement));

		const forkRequests = new Array<URLSearchParams>();
		await page.route("**/api/chats/*/fork?*", async (route) => {
			if (route.request().method() === "POST") {
				forkRequests.push(new URL(route.request().url()).searchParams);
				if (forkRequests.length === 1) {
					await route.abort();
					return;
				}
			}
			await route.continue();
		});
		await exact.selectOption({ label: "faux / faux-1 — Fixture One" });
		await panel.getByRole("button", { name: "Fork tip with selected model" }).click();
		await page.getByRole("button", { name: "Retry same fork" }).waitFor();
		await page.reload();
		await page.getByRole("button", { name: "Retry same fork" }).click();
		await page.waitForURL(/chat=\d+/);
		assert.equal(forkRequests.length, 2);
		assert.equal(forkRequests[0]?.toString(), forkRequests[1]?.toString());
		assert.equal(forkRequests[1]?.get("point"), "tip");
		assert.equal(forkRequests[1]?.get("provider"), "faux");
		assert.equal(forkRequests[1]?.get("modelId"), "faux-1");
		await connected(page);
		await openActions();
		await panel.getByText("Active model: faux / faux-1", { exact: true }).waitFor();
		await close();
		await editor.fill("Keep a branch-only finding for the parent summary.");
		await editor.press("Enter");
		await page.getByText("This is a local scripted response.", { exact: true }).last().waitFor();
		await openActions();
		await panel.getByRole("button", { name: "Merge back as summary" }).click();
		await panel.getByText("Merge back · delivered", { exact: true }).waitFor();
		await close();
		await page.getByRole("button", { name: "Main thread", exact: true }).click();
		await page.getByText("Branch summary", { exact: true }).waitFor();
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "parent-summary.png") });
		}
		await connected(page);
		await openActions();
		await panel.getByText("Active model: faux / faux-2", { exact: true }).waitFor();
		await page.setViewportSize({ width: 390, height: 780 });
		assert.ok(await panel.evaluate((element) => element.getBoundingClientRect().width <= innerWidth));
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "branch-actions-mobile.png") });
		}
		await page.keyboard.press("Escape");
		await panel.waitFor({ state: "detached" });
		assert.deepEqual(diagnostics, []);
		const video = page.video();
		await context.close();
		if (artifacts && video) {
			await video.saveAs(join(artifacts, "branch-actions.webm"));
		}
	},
);

void test(
	"six connected tabs leave capacity for writes and a stalled reply cannot lock Send",
	{ timeout: 40_000 },
	async (t) => {
		const { url, browser } = await launch(t);
		const context = await browser.newContext();
		const tabs = await Promise.all(Array.from({ length: 6 }, () => context.newPage()));
		await Promise.all(tabs.map((tab) => tab.goto(url)));
		await Promise.all(tabs.map((tab) => tab.getByText(/^Connected/).waitFor()));
		assert.equal(
			(await Promise.all(tabs.map((tab) => tab.getByText("Connected · periodic updates").count()))).reduce(
				(a, b) => a + b,
				0,
			),
			4,
		);
		const page = tabs[5];
		assert.ok(page);
		const accepted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		t.after(() => release.resolve());
		await page.route(
			"**/api/chats/*/input",
			async (route) => {
				assert.equal((await route.fetch()).status(), 202);
				accepted.resolve();
				await release.promise;
				await route.abort().catch(() => undefined);
			},
			{ times: 1 },
		);
		const editor = page.getByRole("textbox", { name: "Message" });
		const send = page.getByRole("button", { name: "Send message" });
		await editor.fill("Check the cache-warming replay and report what still blocks the OAuth path.");
		await send.click();
		await accepted.promise;
		await page.getByText("What I verified", { exact: true }).waitFor();
		await editor.fill("A second draft stays ready");
		await send.waitFor();
		await page.waitForFunction(
			() => !document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')?.disabled,
			undefined,
			{ timeout: 5000 },
		);
		assert.equal(await editor.inputValue(), "A second draft stays ready");
		await page.getByRole("region", { name: "Prompt receipts" }).waitFor({ state: "hidden" });
		await page.getByRole("button", { name: "Fork here", exact: true }).waitFor();
		assert.equal(await page.getByText(/signal timed out/i).count(), 0);
	},
);

void test(
	"stream and queue chat, reconnect after a watch disconnect, and navigate a fork",
	{ timeout: 40_000 },
	async (t) => {
		const { state, url, browser, server } = await launch(t);
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
		}
		const headers = await installationHeaders(url);
		assert.equal((await fetch(`${url}/api/view`)).status, 403);
		assert.equal(
			(await fetch(`${url}/api/view`, { headers: { ...headers, origin: "https://example.invalid" } })).status,
			403,
		);
		assert.equal((await fetch(`${url}/api/unknown`, { headers })).status, 404);
		assert.equal(
			(await fetch(`${url}/api/stop`, { headers: { "x-nest-client": "web" }, method: "POST" })).status,
			409,
		);

		const desktop = await browser.newContext({
			viewport: { width: 1280, height: 840 },
			recordVideo: artifacts ? { dir: state, size: { width: 1280, height: 840 } } : undefined,
		});
		const page = await desktop.newPage();
		const errors: Array<string> = [];
		const scripts = new Set<string>();
		page.on("pageerror", (error) => errors.push(error.message));
		page.on("request", (request) => {
			if (request.resourceType() === "script") {
				scripts.add(request.url());
			}
		});
		let watches = 0;
		await page.route("**/api/chats/*/watch", async (route) => {
			watches += 1;
			if (watches === 1) {
				await route.fulfill({ contentType: "application/x-ndjson", body: "" });
			} else {
				await route.continue();
			}
		});
		await page.goto(url);
		await connected(page);
		assert.ok(watches >= 2);
		const message = page.getByRole("textbox", { name: "Message" });
		await page.getByText("Installation default workspace", { exact: true }).waitFor();
		assert.ok(scripts.size < 100, `Unexpected dev script fan-out: ${scripts.size} requests`);
		await message.fill("Check the cache-warming replay and report what still blocks the OAuth path.");
		await page.route("**/api/chats/*/checkout", (route) =>
			route.fulfill({ status: 503, json: { error: "Temporarily unavailable" } }),
		);
		assert.ok(server.httpServer && "closeAllConnections" in server.httpServer);
		server.httpServer.closeAllConnections();
		await page.getByText("Workspace not verified", { exact: true }).waitFor();
		await connected(page);
		assert.equal(await page.getByRole("button", { name: "Send message" }).isDisabled(), true);
		await page.unroute("**/api/chats/*/checkout");
		await page.getByRole("button", { name: "Check workspace" }).click();
		await page.getByText("Installation default workspace", { exact: true }).waitFor();
		await message.press("Enter");
		await page.getByText("Working", { exact: true }).waitFor();
		await message.fill("Also record what the mock verified.");
		await page.getByRole("button", { name: "Queue follow-up" }).click();
		await page.getByText("What I verified", { exact: true }).waitFor();
		await page.getByText("The follow-up is recorded.", { exact: true }).waitFor();
		assert.equal(await page.locator('img[src*="invalid.example"]').count(), 0);
		await page.getByText("bash", { exact: true }).click();
		await page.getByText("Fixture passed", { exact: false }).waitFor();
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "chat-desktop.png") });
		}
		await page.reload();
		await page.getByText("The follow-up is recorded.", { exact: true }).waitFor();
		assert.equal(await page.getByText("Also record what the mock verified.", { exact: true }).count(), 1);
		const fork = page.getByRole("button", { name: "Fork here", exact: true }).first();
		const actions = fork.locator("..");
		await page.locator(".top").hover();
		assert.equal(await actions.evaluate((element) => getComputedStyle(element).opacity), "0");
		const slot = await actions.boundingBox();
		await fork.focus();
		assert.equal(await actions.evaluate((element) => getComputedStyle(element).opacity), "1");
		await message.focus();
		await fork.locator("../..").hover();
		assert.equal(await actions.evaluate((element) => getComputedStyle(element).opacity), "1");
		assert.equal((await actions.boundingBox())?.height, slot?.height);
		await fork.click();
		await page.waitForURL(/chat=\d+/);
		await page.getByText("The follow-up is recorded.", { exact: true }).waitFor({ state: "hidden" });
		await page.getByText("What I verified", { exact: true }).waitFor();
		const branchId = new URL(page.url()).searchParams.get("chat");
		assert.ok(branchId);
		const mainThread = page.getByRole("button", { name: "Main thread", exact: true });
		const branchThread = page.getByRole("button", { name: `Branch ${branchId}`, exact: true });
		await mainThread.click();
		await page.getByText("The follow-up is recorded.", { exact: true }).waitFor();
		await message.fill("Main thread draft");
		const shell = await page.locator(".shell").elementHandle();
		const conversation = await page.getByRole("region", { name: "Conversation" }).elementHandle();
		const arrived = Promise.withResolvers<void>();
		const releaseBranch = Promise.withResolvers<void>();
		t.after(() => releaseBranch.resolve());
		const destination = `**/api/chats/${branchId}/view`;
		await page.route(destination, async (route) => {
			arrived.resolve();
			await releaseBranch.promise;
			await route.continue().catch(() => undefined);
		});
		await branchThread.click();
		await arrived.promise;
		await page.getByText("Switching branch…", { exact: true }).waitFor();
		assert.equal(await page.getByText("The follow-up is recorded.", { exact: true }).count(), 1);
		assert.equal(await page.getByRole("button", { name: "Send message" }).isDisabled(), true);
		assert.equal(await message.evaluate((field) => field.hasAttribute("readonly")), true);
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "branch-switch-loading.png") });
		}
		await mainThread.click();
		releaseBranch.resolve();
		await connected(page);
		assert.equal(await mainThread.getAttribute("aria-current"), "page");
		assert.equal(await message.inputValue(), "Main thread draft");
		await page.unroute(destination);
		await page.route(destination, (route) =>
			route.fulfill({ status: 503, json: { error: "Fixture view unavailable" } }),
		);
		await branchThread.click();
		await page.getByText("Could not load the destination branch.", { exact: false }).waitFor();
		assert.equal(await page.getByText("The follow-up is recorded.", { exact: true }).count(), 1);
		assert.equal(await message.inputValue(), "Main thread draft");
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "branch-switch-recovery.png") });
		}
		await page.getByRole("button", { name: "Stay on current branch" }).click();
		await connected(page);
		assert.equal(await mainThread.getAttribute("aria-current"), "page");
		await page.unroute(destination);
		const tree = `**/api/chats/${branchId}/tree`;
		await page.route(tree, (route) =>
			route.fulfill({ status: 503, json: { error: "Fixture tree unavailable" } }),
		);
		await branchThread.click();
		await page.getByText("Could not load the destination session tree.", { exact: false }).waitFor();
		assert.equal(await mainThread.getAttribute("aria-current"), "page");
		assert.equal(await page.getByText("The follow-up is recorded.", { exact: true }).count(), 1);
		assert.equal(await message.evaluate((field) => field.hasAttribute("readonly")), true);
		await page.unroute(tree);
		await page.getByRole("button", { name: "Retry branch" }).click();
		await page.waitForFunction(() =>
			document.querySelector('.nav-item[aria-current="page"]')?.textContent?.includes("Branch"),
		);
		assert.equal(await message.inputValue(), "");
		assert.equal(await shell.evaluate((node) => node === document.querySelector(".shell")), true);
		assert.equal(await conversation.evaluate((node) => node === document.querySelector(".scroll")), true);
		assert.equal(await page.getByText("The follow-up is recorded.", { exact: true }).count(), 0);
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "branch-switch-ready.png") });
		}
		const video = page.video();
		await desktop.close();
		if (artifacts && video) {
			await copyFile(await video.path(), join(artifacts, "chat-walkthrough.webm"));
		}
		const mobile = await browser.newPage({
			viewport: { width: 390, height: 780 },
			isMobile: true,
			hasTouch: true,
		});
		await mobile.goto(url);
		await mobile.getByText("The follow-up is recorded.", { exact: true }).waitFor();
		const touchFork = mobile.getByRole("button", { name: "Fork here", exact: true }).first();
		assert.equal(await touchFork.locator("..").evaluate((element) => getComputedStyle(element).opacity), "1");
		const toggle = mobile.getByRole("button", { name: "Show sidebar", exact: true });
		await toggle.click();
		const close = mobile.getByRole("button", { name: "Close sidebar", exact: true });
		assert.equal(await close.evaluate((element) => element === document.activeElement), true);
		assert.equal(await mobile.locator("main").evaluate((element) => element.hasAttribute("inert")), true);
		await mobile.keyboard.press("Shift+Tab");
		assert.equal(
			await mobile.locator("aside").evaluate((element) => element.contains(document.activeElement)),
			true,
		);
		await mobile.keyboard.press("Escape");
		assert.equal(await toggle.evaluate((element) => element === document.activeElement), true);
		if (artifacts) {
			await mobile.screenshot({ path: join(artifacts, "chat-mobile.png"), animations: "disabled" });
		}
		assert.deepEqual(errors, []);
	},
);

void test(
	"lost accepted prompt and fork recover on reload without duplicate work",
	{ timeout: 30_000 },
	async (t) => {
		const { url, browser } = await launch(t);
		const context = await browser.newContext();
		const page = await context.newPage();
		const accepted = Promise.withResolvers<void>();
		const unload = Promise.withResolvers<void>();
		let writes = 0;
		await page.route("**/api/chats/*/input", async (route) => {
			writes += 1;
			assert.equal((await route.fetch()).status(), 202);
			accepted.resolve();
			await unload.promise;
			await route.abort().catch(() => undefined);
		});
		await page.goto(url);
		await connected(page);
		const message = page.getByRole("textbox", { name: "Message" });
		await message.fill("One prompt, even after reload.");
		await message.press("Enter");
		await accepted.promise;
		const slowReceipt = Promise.withResolvers<void>();
		const checkingReceipt = Promise.withResolvers<void>();
		await page.route("**/api/chats/*/prompt?*", async (route) => {
			checkingReceipt.resolve();
			await slowReceipt.promise;
			await route.continue().catch(() => undefined);
		});
		await page.reload();
		unload.resolve();
		await checkingReceipt.promise;
		await connected(page);
		slowReceipt.resolve();
		await page.getByText("What I verified", { exact: true }).waitFor();
		assert.equal(await message.inputValue(), "");
		await message.press("Enter");
		assert.equal(writes, 1);
		const second = await page.context().newPage();
		await second.goto(url);
		await connected(second);
		const forkIds = new Map<Page, string>();
		const recoveredIds = new Map<Page, string>();
		for (const tab of [page, second]) {
			await tab.route("**/api/chats/*/fork?*", async (route) => {
				const id = new URL(route.request().url()).searchParams.get("requestId");
				assert.ok(id);
				if (route.request().method() === "GET") {
					recoveredIds.set(tab, id);
					await route.continue();
					return;
				}
				forkIds.set(tab, id);
				assert.equal((await route.fetch()).status(), 200);
				await route.abort();
			});
		}
		for (const tab of [page, second]) {
			const fork = tab.getByRole("button", { name: "Fork here", exact: true });
			await fork.locator("../..").hover();
			await fork.click();
			await tab.getByRole("button", { name: "Retry same fork" }).waitFor();
		}
		const third = await context.newPage();
		await third.goto(url);
		await third.getByText("Connected · periodic updates", { exact: true }).waitFor();
		await third.getByRole("button", { name: "Recover saved fork", exact: true }).waitFor();
		assert.equal(await third.getByRole("button", { name: "Open branch", exact: true }).count(), 0);
		assert.equal(await third.getByRole("button", { name: "Fork here", exact: true }).isEnabled(), true);
		const lookup = Promise.withResolvers<void>();
		const releaseLookup = Promise.withResolvers<void>();
		t.after(() => releaseLookup.resolve());
		await third.route("**/api/chats/*/fork?*", async (route) => {
			lookup.resolve();
			await releaseLookup.promise;
			await route.continue();
		});
		await third.getByRole("button", { name: "Recover saved fork", exact: true }).click();
		await lookup.promise;
		const newDraft = third.getByRole("textbox", { name: "Message" });
		await newDraft.fill("Keep typing while the fork loads");
		releaseLookup.resolve();
		await third.getByRole("button", { name: "Open branch", exact: true }).waitFor();
		assert.ok(await newDraft.evaluate((element) => element === document.activeElement));
		assert.equal(await newDraft.inputValue(), "Keep typing while the fork loads");
		await third.close();
		assert.notEqual(forkIds.get(page), forkIds.get(second));
		for (const tab of [page, second]) {
			await tab.reload();
			await tab.getByRole("button", { name: "Open branch", exact: true }).click();
			await tab.waitForURL(/chat=\d+/);
			assert.equal(recoveredIds.get(tab), forkIds.get(tab));
		}
		assert.notEqual(page.url(), second.url());
	},
);

void test(
	"a rejected prompt stays editable, and changing project requires explicit session selection",
	{ timeout: 30_000 },
	async (t) => {
		const { state, url, browser } = await launch(t);
		const alpha = await gitCheckout(state, "alpha");
		const beta = await gitCheckout(state, "beta");
		const context = await browser.newContext();
		await context.addInitScript(() => localStorage.setItem("nest:vim-navigation", "on"));
		const page = await context.newPage();
		page.setDefaultTimeout(5000);
		await page.goto(url);
		await connected(page);
		await vimKeys(page, "gp");
		await page.getByRole("textbox", { name: "Absolute checkout path" }).and(page.locator(":focus")).waitFor();
		await page.keyboard.type(alpha);
		await page.keyboard.press("Escape");
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
			await page.screenshot({ path: join(artifacts, "project-picker.png") });
		}
		const ids = new Array<string | null>();
		const created = Promise.withResolvers<void>();
		const dropResponse = Promise.withResolvers<void>();
		t.after(() => dropResponse.resolve());
		await page.route("**/api/project/chats?*", async (route) => {
			if (route.request().method() === "GET") {
				await route.fulfill({ status: 503, json: { error: "Intentional list failure" } });
				return;
			}
			ids.push(new URL(route.request().url()).searchParams.get("requestId"));
			if (ids.length === 1) {
				assert.equal((await route.fetch()).status(), 201);
				created.resolve();
				await dropResponse.promise;
				await route.abort().catch(() => undefined);
			} else {
				await route.continue();
			}
		});
		await vimHint(page, page.getByRole("button", { name: "New session", exact: true }));
		assert.deepEqual(ids, []);
		await page.keyboard.press("Enter");
		await created.promise;
		assert.equal(await page.getByRole("button", { name: "Close", exact: true }).isEnabled(), true);
		await page.getByText("Creation outcome unknown.", { exact: false }).waitFor({ timeout: 10_000 });
		dropResponse.resolve();
		await page.keyboard.press("Escape");
		await page.getByRole("dialog").waitFor({ state: "detached" });
		const second = await page.context().newPage();
		await second.goto(url);
		await openProject(second, beta);
		await second.getByRole("button", { name: "Recover session creation", exact: true }).waitFor();
		await page.reload();
		await connected(page);
		await vimKeys(page, "gp");
		await page.getByRole("textbox", { name: "Absolute checkout path" }).and(page.locator(":focus")).waitFor();
		await page.keyboard.press("Control+a");
		await page.keyboard.type(`${alpha}/`);
		await page.keyboard.press("Escape");
		const recover = page.getByRole("button", { name: "Recover session creation", exact: true });
		await recover.waitFor();
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "project-recovery.png") });
		}
		await vimHint(page, recover);
		assert.equal(ids.length, 1);
		await page.keyboard.press("Enter");
		await page.waitForURL(/chat=\d+/);
		assert.ok(ids[0]);
		assert.deepEqual(ids, [ids[0], ids[0]]);
		await page.getByText("Session created, but the project list could not refresh.").waitFor();
		await second
			.getByRole("button", { name: "Recover session creation", exact: true })
			.waitFor({ state: "detached" });
		assert.equal(await second.getByRole("button", { name: "New session", exact: true }).isEnabled(), true);
		assert.equal(await page.getByRole("dialog").count(), 0);
		assert.equal(await page.getByText(alpha, { exact: true }).count(), 1);
		await connected(page);
		await page.route("**/api/chats/*/input", (route) =>
			route.fulfill({ status: 413, json: { error: "Prompt too large" } }),
		);
		const message = page.getByRole("textbox", { name: "Message" });
		await message.fill("Keep this draft for editing.");
		await message.press("Enter");
		await page.getByText("Prompt too large", { exact: true }).waitFor();
		assert.equal(await message.inputValue(), "Keep this draft for editing.");
		assert.equal(await page.getByRole("button", { name: /^Retry:/ }).count(), 0);
		await page.unroute("**/api/project/chats?*");
		await openProject(page, beta);
		await page.getByRole("dialog").getByRole("button", { name: "Open project", exact: true }).click();
		await page.waitForURL(/chat=select/);
		assert.equal(await message.count(), 0);
		await page.reload();
		const chooser = page.getByRole("heading", { name: "Choose a session" });
		await chooser.waitFor();
		assert.equal(await message.count(), 0);
		let checkoutAvailable = false;
		await page.route("**/api/chats/*/checkout", (route) =>
			checkoutAvailable
				? route.continue()
				: route.fulfill({ status: 503, json: { error: "Checkout unavailable" } }),
		);
		await page.goBack();
		await connected(page);
		await page.getByText("Workspace not verified", { exact: true }).waitFor();
		assert.equal(await page.locator(".project-button").innerText(), "alpha");
		assert.equal(await page.getByRole("button", { name: "Send message" }).isDisabled(), true);
		checkoutAvailable = true;
		await page.getByRole("button", { name: "Check workspace" }).click();
		await page.getByText(alpha, { exact: true }).waitFor();
		await page.goForward();
		await chooser.waitFor();
		assert.equal(await page.locator(".project-button").innerText(), "beta");
		await openProject(page, alpha);
		await page.getByRole("dialog").getByRole("button", { name: "Open project", exact: true }).click();
		await page.getByRole("dialog").waitFor({ state: "detached" });
		assert.equal(await page.locator(".project-button").innerText(), "alpha");
		await page.goBack();
		assert.equal(await page.locator(".project-button").innerText(), "beta");
		await page.goForward();
		assert.equal(await page.locator(".project-button").innerText(), "alpha");
		assert.equal(await message.count(), 0);
	},
);

void test(
	"two tabs keep independent drafts and a bounded receipt stack on mobile",
	{ timeout: 35_000 },
	async (t) => {
		const { url, browser } = await launch(t);
		const context = await browser.newContext({
			viewport: { width: 390, height: 780 },
			isMobile: true,
			hasTouch: true,
		});
		const first = await context.newPage();
		const second = await context.newPage();
		await first.goto(url);
		await second.goto(url);
		await connected(first);
		await connected(second);
		const attempts = new Array<string>();
		await first.route("**/api/chats/*/input", async (route) => {
			attempts.push(route.request().postData() ?? "");
			if (attempts.length === 1) {
				await route.abort();
			} else {
				await route.fulfill({ status: 413, json: { error: "Safe retry rejected" } });
			}
		});
		const firstDraft = first.getByRole("textbox", { name: "Message" });
		await firstDraft.fill("This request needs a safe retry.");
		await firstDraft.press("Enter");
		await first.getByRole("button", { name: /^Retry:/ }).waitFor();
		const secondDraft = second.getByRole("textbox", { name: "Message" });
		await secondDraft.fill("Unrelated draft from a second tab.");
		await first.route("**/api/chats/*/prompt?*", (route) => route.fulfill({ status: 503 }));
		await first.reload();
		const retry = first.getByRole("button", { name: /^Retry:/ });
		await first
			.getByText("Could not check receipt status. Refresh to check again.", { exact: true })
			.waitFor();
		assert.equal(await firstDraft.inputValue(), "");
		assert.equal(await secondDraft.inputValue(), "Unrelated draft from a second tab.");
		assert.equal(await second.getByRole("button", { name: "Send message" }).isDisabled(), true);
		await firstDraft.fill("This request needs a safe retry.");
		await retry.click();
		await first.getByRole("button", { name: "Add to draft: This request needs a safe retry." }).waitFor();
		assert.equal(await firstDraft.inputValue(), "This request needs a safe retry.");
		assert.equal(attempts.length, 2);
		assert.equal(attempts[0], attempts[1]);

		await secondDraft.fill("Check the cache-warming replay and report what still blocks the OAuth path.");
		await second.getByRole("button", { name: "Send message" }).click();
		await second.getByRole("button", { name: "Fork here", exact: true }).waitFor();
		await second.route("**/api/chats/*/input", (route) =>
			route.fulfill({ status: 413, json: { error: "This fixture rejects the prompt." } }),
		);
		for (let i = 0; i < 15; i += 1) {
			const text = `Rejected attempt ${i}`;
			await secondDraft.fill(text);
			const [response] = await Promise.all([
				second.waitForResponse(
					(item) =>
						item.url().endsWith("/input") &&
						item.request().postData()?.includes(JSON.stringify(text)) === true,
					{ timeout: 5000 },
				),
				second.getByRole("button", { name: "Send message" }).click({ timeout: 5000 }),
			]).catch((error: unknown) => {
				throw new Error(`No POST response for ${text}`, { cause: error });
			});
			assert.equal(response.status(), 413);
			await second
				.getByRole("button", { name: `Add to draft: ${text}`, exact: true })
				.waitFor({ state: "attached" });
		}
		const stack = second.getByRole("region", { name: "Prompt receipts" });
		assert.equal(await stack.evaluate((element) => element.clientHeight < element.scrollHeight), true);
		const send = second.getByRole("button", { name: "Send message" });
		assert.equal(
			await send.evaluate((element) => element.getBoundingClientRect().bottom <= innerHeight),
			true,
		);
		assert.ok((await second.locator(".scroll").boundingBox())?.height);
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		if (artifacts) {
			await second.screenshot({ path: join(artifacts, "mobile-receipts.png") });
		}
		const rejecting = Promise.withResolvers<void>();
		const postArrived = Promise.withResolvers<void>();
		await second.route("**/api/chats/*/input", async (route) => {
			postArrived.resolve();
			await rejecting.promise;
			await route.fulfill({ status: 413, json: { error: "Late rejection fixture" } });
		});
		await secondDraft.fill("Rejected after typing a different draft");
		await send.click();
		await postArrived.promise;
		await secondDraft.fill("Keep this newer draft");
		rejecting.resolve();
		await second.getByText("Late rejection fixture", { exact: true }).waitFor();
		await second.reload();
		assert.equal(await secondDraft.inputValue(), "Keep this newer draft");
		const restoredReceipts = second.getByRole("region", { name: "Prompt receipts" });
		assert.match(
			await restoredReceipts.locator(".queue").first().innerText(),
			/Rejected after typing a different draft/,
		);
		await first.route("**/api/chats/*/fork?*", async (route) => {
			assert.equal((await route.fetch()).status(), 200);
			await route.abort();
		});
		await first.getByRole("button", { name: "Show sidebar" }).click();
		await first.getByRole("button", { name: "Fork from session start" }).click();
		await second.route("**/api/chats/*/fork?*", (route) => route.fulfill({ status: 503 }), { times: 1 });
		await second.getByRole("button", { name: "Recover saved fork" }).click();
		await second
			.locator("#composer-notices")
			.getByText("Cannot check fork status yet.", { exact: true })
			.waitFor();
		await second.setViewportSize({ width: 667, height: 320 });
		const toggle = second.getByRole("button", { name: /Show receipts and status/ });
		await toggle.waitFor();
		const baselineReceipts = await second.locator("#composer-notices .queue").count();
		const status = second.getByRole("status", { name: "Composer status" });
		for (let n = 1; n <= 2; n += 1) {
			const arrived = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			t.after(() => release.resolve());
			await second.route(
				"**/api/chats/*/input",
				async (route) => {
					arrived.resolve();
					await release.promise;
					await route.fulfill({ status: 413, json: { error: "Prompt too large" } });
				},
				{ times: 1 },
			);
			await secondDraft.fill(`Short viewport attempt ${n}`);
			await secondDraft.press("Enter");
			await arrived.promise;
			const pending = `${baselineReceipts + n} receipts · Sending…`;
			await toggle.getByText(pending, { exact: true }).waitFor();
			const before = await status.ariaSnapshot();
			assert.ok(before.includes(pending));
			assert.doesNotMatch(before, /Prompt too large/);
			assert.ok(await toggle.getByText("Fork needs attention", { exact: true }).isVisible());
			release.resolve();
			const summary = `${baselineReceipts + n} receipts · Prompt rejected`;
			await toggle.getByText(summary, { exact: true }).waitFor();
			const after = await status.ariaSnapshot();
			assert.ok(after.includes(`${summary}. Prompt too large`));
			assert.notEqual(after, before);
			assert.ok(await toggle.getByText("Fork needs attention", { exact: true }).isVisible());
			assert.equal(await toggle.getAttribute("aria-expanded"), "false");
			assert.ok(await secondDraft.evaluate((element) => element === document.activeElement));
		}
		await secondDraft.fill("Keep this newer draft");
		const checkedArtifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		if (checkedArtifacts) {
			await second.screenshot({ path: join(checkedArtifacts, "short-collapsed.png") });
		}
		const transcriptHeight = (await second.locator(".scroll").boundingBox())?.height ?? 0;
		assert.ok(transcriptHeight >= 90, `Short transcript height: ${transcriptHeight}px`);
		assert.equal(await restoredReceipts.isVisible(), false);
		await toggle.click();
		assert.ok(await restoredReceipts.isVisible());
		assert.ok(await send.evaluate((button) => button.getBoundingClientRect().bottom <= innerHeight));
		await send.click({ trial: true });
		if (checkedArtifacts) {
			await second.screenshot({ path: join(checkedArtifacts, "short-notices.png") });
		}
		await second.setViewportSize({ width: 390, height: 780 });
		const old = second.getByRole("button", {
			name: "Add to draft: Rejected after typing a different draft",
			exact: true,
		});
		await old.click();
		assert.equal(
			await secondDraft.inputValue(),
			"Keep this newer draft\n\nRejected after typing a different draft",
		);
		assert.equal(
			await second
				.getByRole("button", { name: "Retry: Rejected after typing a different draft", exact: true })
				.count(),
			0,
		);
	},
);

void test(
	"a queued withdrawal sends once even when the first response is delayed",
	{ timeout: 30_000 },
	async (t) => {
		const { url, browser } = await launch(t);
		const page = await browser.newPage();
		await page.goto(url);
		await connected(page);
		const editor = page.getByRole("textbox", { name: "Message" });
		await editor.fill("Keep working while I queue a second prompt.");
		await editor.press("Enter");
		await page.getByRole("button", { name: "Queue follow-up" }).waitFor();
		await editor.fill("Withdraw this follow-up.");
		await editor.press("Enter");
		const dispatched = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let count = 0;
		await page.route("**/api/chats/*/withdraw-prompt?*", async (route) => {
			count += 1;
			const response = await route.fetch();
			assert.equal(response.status(), 200);
			dispatched.resolve();
			await release.promise;
			await route.fulfill({ response });
		});
		const withdraw = page.getByRole("button", { name: /^Withdraw:/ });
		await withdraw.click();
		await dispatched.promise;
		assert.equal(await withdraw.isDisabled(), true);
		release.resolve();
		await page.getByText("stopped", { exact: true }).waitFor();
		await page.getByRole("button", { name: /^Dismiss receipt:/ }).click();
		assert.equal(await page.getByRole("region", { name: "Prompt receipts" }).count(), 0);
		assert.equal(count, 1);
	},
);

void test(
	"Claude Code is a reviewed turn in the same branch and a lost response never resends it",
	{ timeout: 24_000 },
	async (t) => {
		const { browser, url, daemon, state } = await launch(
			t,
			undefined,
			undefined,
			undefined,
			"claude-test-model",
		);
		await installClaudeFixture(t, state);
		const chat = await createClaudeProject(daemon, state);
		const artifacts = process.env.NEST_DEFAULT_ARTIFACTS;
		const viewport = { width: 1200, height: 820 };
		const browserContext = await browser.newContext(
			artifacts ? { viewport, recordVideo: { dir: artifacts, size: viewport } } : { viewport },
		);
		await browserContext.addInitScript(() => localStorage.setItem("nest:vim-navigation", "on"));
		await browserContext.grantPermissions(["clipboard-read", "clipboard-write"], { origin: url });
		const page = await browserContext.newPage();
		page.setDefaultTimeout(5000);
		let nativePosts = 0;
		page.on("request", (outbound) => {
			if (outbound.method() === "POST" && new URL(outbound.url()).pathname === `/api/chats/${chat}/input`) {
				nativePosts++;
			}
		});
		await page.goto(`${url}/?chat=${chat}`);
		await connected(page);
		const editor = page.getByRole("textbox", { name: "Message" });
		await page.keyboard.press("i");
		await editor.and(page.locator(":focus")).waitFor();
		await page.keyboard.type("Inspect the cache path");
		await page.keyboard.press("Enter");
		await page.getByText("What I verified", { exact: true }).waitFor();
		await page.keyboard.type("Give me a second opinion");
		await page.keyboard.press("Escape");
		const run = page.getByRole("button", { name: "Run in Claude Code" });
		await vimHint(page, run);
		await page.keyboard.press("Enter");
		const dialog = page.getByRole("dialog", { name: "Review Claude Code handoff" });
		await dialog.getByText("Give me a second opinion", { exact: true }).waitFor();
		assert.match(
			await dialog.innerText(),
			/Inspect the cache path[\s\S]*The replay preserves the same request prefix/,
		);
		assert.doesNotMatch(await dialog.innerText(), /Fixture passed/);
		assert.match(await dialog.innerText(), /read or search files and send their contents/);
		await dialog.getByRole("button", { name: "Go back" }).and(page.locator(":focus")).waitFor();
		await page.keyboard.press("Enter");
		await run.and(page.locator(":focus")).waitFor();
		assert.equal(await editor.inputValue(), "Give me a second opinion");
		await page.keyboard.press("Enter");
		await dialog.waitFor();
		if (artifacts) {
			await mkdir(artifacts, { recursive: true });
			await page.screenshot({ path: join(artifacts, "claude-review.png") });
		}
		const other = await browserContext.newPage();
		await other.goto(`${url}/?chat=${chat}`);
		await connected(other);
		let posts = 0;
		const sendToDaemon = Promise.withResolvers<void>();
		const responseHeld = Promise.withResolvers<void>();
		const allowResponse = Promise.withResolvers<void>();
		t.after(() => {
			sendToDaemon.resolve();
			allowResponse.resolve();
		});
		const otherDraft = other.getByRole("textbox", { name: "Message" });
		await otherDraft.fill("Different draft in another tab");
		await page.route(`**/api/chats/${chat}/claude-code?requestId=*`, async (route) => {
			if (route.request().method() !== "POST") {
				return route.continue();
			}
			posts++;
			await sendToDaemon.promise;
			const response = await route.fetch();
			assert.equal(response.status(), 202);
			responseHeld.resolve();
			await allowResponse.promise;
			return route.abort("failed");
		});
		await vimHint(page, dialog.getByRole("button", { name: "Send to Claude Code" }));
		assert.equal(posts, 0);
		await page.keyboard.down("Enter");
		await page.keyboard.down("Enter");
		await page.keyboard.up("Enter");
		await other.getByText("Checking Claude Code delivery…", { exact: true }).waitFor();
		assert.equal(await other.getByRole("button", { name: "Send message" }).isDisabled(), true);
		await otherDraft.press("Enter");
		assert.equal(await otherDraft.inputValue(), "Different draft in another tab");
		sendToDaemon.resolve();
		await testMilestone(responseHeld.promise, "Claude delivery response held");
		assert.equal(await page.getByRole("button", { name: "Send message" }).isDisabled(), true);
		await editor.press("Enter");
		assert.equal(nativePosts, 1);
		// Reload the original tab while its accepted POST still has no response.
		await page.reload();
		allowResponse.resolve();
		await page.getByText("Claude Code · completed", { exact: true }).waitFor();
		await other.close();
		await page.getByText("Claude Code · claude-test-model", { exact: true }).waitFor();
		await vimKeys(page, "gt");
		const scroll = page.getByRole("region", { name: "Conversation" });
		const top = await scroll.evaluate((element) => element.scrollTop);
		await page.keyboard.press("d");
		assert.ok((await scroll.evaluate((element) => element.scrollTop)) > top);
		await vimKeys(page, "gg");
		for (const [name, text] of [
			["Claude Code request", "Give me a second opinion"],
			["Claude Code answer", String.raw`^Read .* for Current request:\nGive me a second opinion`],
		]) {
			const message = page.getByRole("group", { name, exact: true });
			await vimWalk(page, message);
			await page.keyboard.press("a");
			await page.getByRole("menuitem", { name: "Copy message text" }).and(page.locator(":focus")).waitFor();
			await page.keyboard.press("Enter");
			await page.getByText("Message text copied.", { exact: true }).waitFor();
			assert.match(await page.evaluate(() => navigator.clipboard.readText()), new RegExp(text));
		}
		await vimWalk(page, page.getByText("Reported tokens", { exact: true }));
		await page.keyboard.press("l");
		await page.getByText(/8,000 cache read/).waitFor();
		assert.equal(posts, 1);
		assert.equal(await editor.inputValue(), "");
		assert.equal(new URL(page.url()).searchParams.get("chat"), String(chat));
		if (artifacts) {
			await page.screenshot({ path: join(artifacts, "claude-result.png") });
		}
		await editor.fill("Now continue in Nest");
		await editor.press("Enter");
		await page.getByText(/The follow-up is recorded/).waitFor();
		assert.equal(posts, 1);
		assert.equal(nativePosts, 2);
		const video = page.video();
		await browserContext.close();
		if (artifacts) {
			await video?.saveAs(join(artifacts, "claude-walkthrough.webm"));
		}
	},
);

void test(
	"Claude-first delivery dropped before admission recovers the original approval after reload",
	{ timeout: 24_000 },
	async (t) => {
		const { browser, url, daemon, state } = await launch(
			t,
			undefined,
			undefined,
			undefined,
			"claude-test-model",
		);
		await installClaudeFixture(t, state);
		const chat = await createClaudeProject(daemon, state);
		const page = await browser.newPage({ viewport: { width: 390, height: 780 } });
		const attempts = new Array<{ id: string | null; body: string | null }>();
		await page.route(`**/api/chats/${chat}/claude-code?requestId=*`, async (route) => {
			const outbound = route.request();
			if (outbound.method() !== "POST") {
				return route.continue();
			}
			attempts.push({ id: new URL(outbound.url()).searchParams.get("requestId"), body: outbound.postData() });
			return attempts.length === 1 ? route.abort("failed") : route.continue();
		});
		await page.goto(`${url}/?chat=${chat}`);
		await connected(page);
		const editor = page.getByRole("textbox", { name: "Message" });
		await editor.fill("Start with Claude Code");
		await page.getByRole("button", { name: "Run in Claude Code" }).click();
		await page.getByRole("button", { name: "Send to Claude Code" }).click();
		await page.getByText(/Status is not confirmed/).waitFor();
		await editor.fill("Newer draft, do not overwrite");
		await page.reload();
		await connected(page);
		const retry = page.getByRole("button", { name: "Retry same request" });
		await retry.waitFor();
		assert.equal(attempts.length, 1);
		assert.equal(await page.getByRole("button", { name: "Send message" }).isDisabled(), true);
		assert.equal(await editor.inputValue(), "Newer draft, do not overwrite");
		await retry.click();
		await page.getByText("Claude Code · completed", { exact: true }).waitFor();
		assert.deepEqual(attempts, [attempts[0], attempts[0]]);
		assert.equal(await editor.inputValue(), "Newer draft, do not overwrite");
		await page.getByText("Claude Code · claude-test-model", { exact: true }).waitFor();
		assert.equal(await page.getByText("What are we working on?", { exact: true }).count(), 0);
	},
);

async function createClaudeProject(daemon: Awaited<ReturnType<typeof startDemo>>, state: string) {
	const location = await resolveCheckout(await gitCheckout(state, "claude-project"));
	return (await daemon.projects.createSession(location, { requestId: "claude-project" }, context)).id;
}

async function installClaudeFixture(t: TestContext, state: string) {
	const env = { PATH: process.env.PATH, NEST_CLAUDE_FIXTURE_LOG: process.env.NEST_CLAUDE_FIXTURE_LOG };
	t.after(() => {
		for (const [key, value] of Object.entries(env)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	});
	const bin = join(state, "claude-fixture-bin");
	await mkdir(bin);
	await writeFile(
		join(bin, "claude"),
		`#!/bin/sh\nexec '${process.execPath}' '${resolve("test/fixtures/claude-cli.ts")}' "$@"\n`,
		{ mode: 0o700 },
	);
	process.env.PATH = `${bin}${delimiter}${env.PATH}`;
	process.env.NEST_CLAUDE_FIXTURE_LOG = join(state, "fixture-launches");
}

async function launch(
	t: TestContext,
	gates?: Parameters<typeof startDemo>[1],
	remoteLabel?: string,
	background?: true,
	claudeCodeModel?: string,
	start?: (state: string) => ReturnType<typeof startDemo>,
) {
	const state = await mkdtemp(join(homedir(), ".nt."));
	const cleanup = new Array<() => Promise<void>>();
	t.after(async () => {
		for (const close of cleanup.reverse()) {
			await close();
		}
		await rm(state, { recursive: true, force: true });
	});
	const daemon = await (start
		? start(state)
		: background
			? startBackgroundDemo(state)
			: startDemo(state, gates, claudeCodeModel));
	cleanup.push(() => daemon.close());
	const browserSocket = join(state, "browser.sock");
	await symlink(daemon.socket, browserSocket);
	process.env.NEST_WEB_SOCKET = browserSocket;
	if (remoteLabel) {
		const remoteState = join(state, "lab");
		await mkdir(remoteState, { mode: 0o700 });
		const remote = await startDemo(remoteState);
		cleanup.push(() => remote.close());
		const config = join(state, "machines.json");
		await writeFile(config, JSON.stringify([{ id: "lab", label: remoteLabel, socket: remote.socket }]));
		process.env.NEST_WEB_MACHINES = config;
	}
	const server = await createServer({
		root: resolve("web"),
		configFile: resolve("web/vite.config.ts"),
	}).finally(() => {
		if (remoteLabel) {
			delete process.env.NEST_WEB_MACHINES;
		}
	});
	cleanup.push(() => server.close());
	await server.listen(0);
	const address = server.httpServer?.address();
	assert.ok(address && typeof address === "object");
	const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_BIN ?? "/usr/bin/chromium" });
	cleanup.push(() => browser.close());
	return {
		state,
		daemon,
		socket: daemon.socket,
		browserSocket,
		url: `http://127.0.0.1:${address.port}`,
		browser,
		server,
	};
}

async function installationHeaders(url: string) {
	const headers = { "x-nest-client": "web" };
	const response = await fetch(`${url}/api/installation`, { headers });
	assert.ok(response.ok);
	const body: unknown = await response.json();
	assert.ok(body && typeof body === "object" && "identity" in body && typeof body.identity === "string");
	return { ...headers, "x-nest-installation": body.identity };
}

async function testMilestone<T>(promise: Promise<T>, label: string) {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 7000);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function openBranchActions(page: Page) {
	return page.getByRole("button", { name: "Branch actions", exact: true }).click();
}

function connected(page: Page) {
	return page.getByText("Connected", { exact: true }).waitFor();
}

async function openProject(page: Page, checkout: string) {
	await page.locator(".project-button").click();
	await page.getByRole("dialog").getByRole("textbox", { name: "Absolute checkout path" }).fill(checkout);
}

function storedCheckout(page: Page) {
	return page.evaluate(() => {
		const entry: unknown = history.state;
		return entry && typeof entry === "object" && "checkout" in entry && typeof entry.checkout === "string"
			? entry.checkout
			: undefined;
	});
}

async function newProjectSession(page: Page, checkout: string) {
	await openProject(page, checkout);
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("button", { name: "New session" }).click();
	await dialog.waitFor({ state: "hidden" });
	await page.locator(".checkout-line").getByText(checkout, { exact: true }).waitFor();
	await connected(page);
	const id = new URL(page.url()).searchParams.get("chat");
	assert.ok(id);
	return id;
}

async function gitCheckout(state: string, name: string) {
	const checkout = join(state, name);
	await mkdir(checkout);
	execFileSync("git", ["init", "-q", checkout]);
	return checkout;
}
