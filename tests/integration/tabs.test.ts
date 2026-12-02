/// <reference types="mocha" />
import * as assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import * as vscode from "vscode";
import type { TestApi } from "../../src/extension";
import type { RequestTab } from "../../src/host/panels";
import { listRequests } from "../../src/core/storage/tree";

const ROOT = "api-collections/Tabs";
const ECHO = `${ROOT}/echo.yml`;
const BODY = JSON.stringify({ items: Array.from({ length: 200 }, (_, i) => ({ id: i, name: `item ${i}` })) });
/* Small bodies come back in a slice of Node's shared buffer pool, which must not leak into the tab. */
const SMALL = JSON.stringify({ ok: true, note: "small" });

function pdf(pages: number): string {
	const kids = Array.from({ length: pages }, (_, i) => `${i + 3} 0 R`).join(" ");
	const objects = ["<</Type/Catalog/Pages 2 0 R>>", `<</Type/Pages/Count ${pages}/Kids[${kids}]>>`, ...Array.from({ length: pages }, () => "<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]>>")];
	let text = "%PDF-1.4\n";
	const offsets = objects.map((object, i) => {
		const at = text.length;
		text += `${i + 1} 0 obj${object}endobj\n`;
		return `${String(at).padStart(10, "0")} 00000 n \n`;
	});
	return `${text}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.join("")}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${text.length}\n%%EOF`;
}

async function eventually(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
	const deadline = Date.now() + 10_000;
	while (!(await check())) {
		if (Date.now() > deadline) assert.fail(`Timed out waiting until ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

describe("Request and settings tabs", () => {
	let api: TestApi;
	let server: Server;
	let url: string;
	/* Requests to /slow never get an answer; each is resolved when its connection closes. */
	const slowClosed: Promise<void>[] = [];
	/* Each answer from /pdf has one page more than the last. */
	let pdfsSent = 0;
	const tabFor = (file: string): RequestTab | undefined => [...api.panels.requests].find((t) => t.file === file);
	const shown = (tab: RequestTab) => tab.view.call("shownResponse");

	before(async () => {
		api = await vscode.extensions.getExtension<TestApi>("carbonconfig.carbonwire")!.activate();
		server = createServer((req, res) => {
			if (req.url === "/slow") {
				slowClosed.push(new Promise((resolve) => res.on("close", resolve)));
				return;
			}
			if (req.url === "/pdf") {
				res.setHeader("content-type", "application/pdf");
				res.end(pdf(++pdfsSent));
				return;
			}
			res.setHeader("content-type", "application/json");
			res.end(req.url === "/small" ? SMALL : BODY);
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/items`;
		const root = join(vscode.workspace.workspaceFolders![0]!.uri.fsPath, ROOT);
		await mkdir(root, { recursive: true });
		await writeFile(join(root, "opencollection.yml"), "opencollection: 1.0.0\ninfo:\n  name: Tabs\n");
		await writeFile(join(root, "echo.yml"), `info:\n  name: echo\nhttp:\n  method: GET\n  url: ${url}\n`);
		await eventually(() => api.app.collectionFor(ECHO) !== undefined, "the collection is indexed");
	});

	after(async () => {
		await vscode.commands.executeCommand("workbench.action.closeAllEditors");
		server.closeAllConnections();
		server.close();
	});

	it("opens a saved request, sends it with the Send command, and shows the whole response", async () => {
		api.panels.openRequest(ECHO);
		await eventually(() => (tabFor(ECHO)?.loads ?? 0) > 0, "the tab has loaded");
		const tab = tabFor(ECHO)!;
		await eventually(() => tab.panel.active, "the tab is focused");
		await vscode.commands.executeCommand("carbonwire.sendRequest");
		await eventually(async () => (await shown(tab))?.status === 200, "the response is shown");
		assert.equal((await shown(tab))?.body, BODY);
		assert.deepEqual(api.panels.problems, []);
	});

	it("shows the response again when a hidden tab comes back", async () => {
		const tab = tabFor(ECHO)!;
		api.panels.openDraft({ name: "Other" });
		const other = [...api.panels.requests].find((t) => t.panel.title === "Other")!;
		const times: number[] = [];
		for (let i = 0; i < 5; i++) {
			await eventually(() => !tab.panel.visible, "the first tab is hidden");
			const loads = tab.loads;
			const started = Date.now();
			tab.reveal();
			await eventually(async () => tab.loads > loads && (await shown(tab))?.status === 200, "the first tab shows its response again");
			times.push(Date.now() - started);
			other.reveal();
		}
		console.log(`Switching back to a hidden tab: ${times.join(", ")} ms`);
	});

	it("shows a variable's value on hover, and opens where it's set on Ctrl+Click", async () => {
		const root = join(vscode.workspace.workspaceFolders![0]!.uri.fsPath, ROOT);
		await writeFile(join(root, "opencollection.yml"), "opencollection: 1.0.0\ninfo:\n  name: Tabs\nrequest:\n  variables:\n    - name: tabsBase\n      value: http://example.test\n");
		const file = `${ROOT}/vars.yml`;
		await writeFile(join(root, "vars.yml"), `info:\n  name: vars\nhttp:\n  method: POST\n  url: "{{tabsBase}}/items?q={{tabsMissing}}"\n  body:\n    type: json\n    data: '{"v": "{{tabsBase}}"}'\n`);
		await eventually(() => api.app.collectionFor(file) !== undefined, "the request is indexed");
		api.panels.openRequest(file);
		await eventually(() => (tabFor(file)?.loads ?? 0) > 0, "the tab has loaded");
		const tab = tabFor(file)!;
		const hover = (selector: string) => tab.view.call("testHover", selector);
		const url = ".carbonwire-url-mirror mark[data-variable='tabsBase']";
		await eventually(async () => (await hover(url))?.startsWith("http://example.test") === true, "the URL's variable shows its value");
		assert.match((await hover(url))!, /From the Tabs collection.*\+Click to edit/);
		await eventually(async () => (await hover(".carbonwire-url-mirror mark[data-variable='tabsMissing']"))?.startsWith("Not set") === true, "an unset variable says so");
		await eventually(async () => (await hover(".cm-content .carbonwire-var"))?.startsWith("http://example.test") === true, "the body's variable shows its value");

		await tab.view.call("testHover", url, true);
		await eventually(() => [...api.panels.settings].some((t) => t.file === `${ROOT}/opencollection.yml`), "the collection's settings open");
		assert.deepEqual(api.panels.problems, []);
		await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
	});

	it("marks a mistake in a JSON body, and accepts comments and unquoted variables", async () => {
		const root = join(vscode.workspace.workspaceFolders![0]!.uri.fsPath, ROOT);
		const broken = `${ROOT}/broken.yml`;
		const fine = `${ROOT}/fine.yml`;
		const write = (name: string, json: string) =>
			writeFile(join(root, name), `info:\n  name: ${name}\nhttp:\n  method: POST\n  url: ${url}\n  body:\n    type: json\n    data: ${JSON.stringify(json)}\n`);
		await write("broken.yml", '{\n  "a": 1\n  "b": 2\n}');
		await write("fine.yml", '{"a":1, // why\n// "old": true,\n"id":{{tabsBase}},\n}');
		await eventually(() => api.app.collectionFor(broken) !== undefined && api.app.collectionFor(fine) !== undefined, "the requests are indexed");

		api.panels.openRequest(broken);
		await eventually(() => (tabFor(broken)?.loads ?? 0) > 0, "the broken request has loaded");
		const tab = tabFor(broken)!;
		await eventually(async () => (await tab.view.call("testText", ".carbonwire-json-problem")) !== undefined, "the mistake is described");
		assert.match((await tab.view.call("testText", ".carbonwire-json-problem"))!, /^\s*Line 3, column 3\s+A comma is missing before this\.\s*$/);
		assert.equal(await tab.view.call("testText", ".cm-content .carbonwire-json-error"), '"');
		// Format leaves a body with a mistake as it is.
		const format = ".carbonwire-body-bar button[aria-label='Format JSON']";
		const before = await readFile(join(root, "broken.yml"), "utf8");
		assert.ok(await tab.view.call("testClick", format));
		await new Promise((resolve) => setTimeout(resolve, 1500));
		assert.equal(await readFile(join(root, "broken.yml"), "utf8"), before);

		api.panels.openRequest(fine);
		await eventually(() => (tabFor(fine)?.loads ?? 0) > 0, "the other request has loaded");
		const other = tabFor(fine)!;
		await eventually(async () => (await other.view.call("testText", ".cm-content")) !== undefined, "its body is shown");
		await new Promise((resolve) => setTimeout(resolve, 500));
		assert.equal(await other.view.call("testText", ".carbonwire-json-problem"), undefined);
		assert.ok(await other.view.call("testClick", format));
		const formatted = '{\n  "a": 1, // why\n  // "old": true,\n  "id": {{tabsBase}},\n}';
		await eventually(async () => JSON.stringify((await api.app.store.loadRequest(fine)).http?.body).includes(JSON.stringify(formatted)), "the formatted body is saved, comments and variables kept");
		assert.deepEqual(api.panels.problems, []);
		await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
		await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
	});

	it("suggests variables after {{ and header names and values, and edits headers in bulk", async () => {
		const root = join(vscode.workspace.workspaceFolders![0]!.uri.fsPath, ROOT);
		const file = `${ROOT}/suggest.yml`;
		await writeFile(join(root, "suggest.yml"), `info:\n  name: suggest\nhttp:\n  method: POST\n  url: http://example.test/\n  headers:\n    - name: Accept\n      value: "*/*"\n  body:\n    type: json\n    data: '{"a": '\n`);
		await eventually(() => api.app.collectionFor(file) !== undefined, "the request is indexed");
		api.panels.openRequest(file);
		await eventually(() => (tabFor(file)?.loads ?? 0) > 0, "the tab has loaded");
		const tab = tabFor(file)!;
		const saved = () => api.app.store.loadRequest(file);

		const url = ".carbonwire-url-field textarea";
		await tab.view.call("testType", url, "{{tabsB");
		await eventually(async () => (await tab.view.call("testType", url, ""))?.includes("tabsBase") === true, "the URL suggests the variable");
		await tab.view.call("testKey", url, "Enter");
		await eventually(async () => (await saved()).http?.url === "http://example.test/{{tabsBase}}", "Enter puts the variable in the URL");
		assert.equal(await shown(tab), undefined, "Enter picked the suggestion instead of sending");

		await tab.view.call("testType", ".cm-content", "{{tabsB");
		await eventually(async () => (await tab.view.call("testType", ".cm-content", ""))?.includes("tabsBase") === true, "the body suggests the variable");
		await tab.view.call("testKey", ".cm-content", "Tab");
		await eventually(async () => JSON.stringify((await saved()).http?.body).includes('{\\"a\\": {{tabsBase}}'), "Tab puts the variable in the body");

		assert.ok(await tab.view.call("testClick", ".carbonwire-pane-request .carbonwire-tabs button:nth-of-type(2)"));
		await eventually(async () => (await tab.view.call("testClick", ".carbonwire-kv-add")) === true, "the Headers tab is shown");
		const row = ".carbonwire-kv > .carbonwire-kv-row:nth-child(2)";
		assert.deepEqual(await tab.view.call("testType", `${row} .carbonwire-kv-name input`, "cont"), ["Content-Type", "Cache-Control"]);
		await tab.view.call("testKey", `${row} .carbonwire-kv-name input`, "Enter");
		assert.ok((await tab.view.call("testType", `${row} .carbonwire-kv-value input`, ""))?.includes("application/json"), "an empty value lists the header's usual values");
		await tab.view.call("testKey", `${row} .carbonwire-kv-value input`, "Enter");

		assert.ok(await tab.view.call("testClick", ".carbonwire-kv-bulk-toggle"));
		assert.equal(await tab.view.call("testText", ".carbonwire-kv-bulk"), "Accept: */*\nContent-Type: application/json");
		await tab.view.call("testType", ".carbonwire-kv-bulk", "\n// X-Off: 1");
		await eventually(
			async () => JSON.stringify((await saved()).http?.headers) === JSON.stringify([{ name: "Accept", value: "*/*" }, { name: "Content-Type", value: "application/json" }, { name: "X-Off", value: "1", disabled: true }]),
			"the bulk text is saved as rows",
		);
		assert.deepEqual(api.panels.problems, []);
		await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
	});

	it("runs a request's checks and keeps the variables it takes from the response", async () => {
		const root = join(vscode.workspace.workspaceFolders![0]!.uri.fsPath, ROOT);
		const file = `${ROOT}/tests.yml`;
		const set = (expression: string, name: string, scope: string) => `    - type: set-variable\n      phase: after-response\n      selector:\n        expression: "${expression}"\n        method: jsonq\n      variable:\n        name: ${name}\n        scope: ${scope}\n`;
		await writeFile(
			join(root, "tests.yml"),
			`info:\n  name: tests\nhttp:\n  method: GET\n  url: ${url}\nruntime:\n  assertions:\n    - expression: res.status\n      operator: eq\n      value: "200"\n    - expression: $.items[0].name\n      operator: eq\n      value: item 0\n    - expression: $.items\n      operator: isEmpty\n  actions:\n` +
				set("$.items[1].name", "secondName", "runtime") + set("$.items[2].id", "thirdId", "collection") + set("$.items[199].id", "lastId", "request"),
		);
		await eventually(() => api.app.collectionFor(file) !== undefined, "the request is indexed");
		api.panels.openRequest(file);
		await eventually(() => (tabFor(file)?.loads ?? 0) > 0, "the tab has loaded");
		const tab = tabFor(file)!;
		await eventually(() => tab.panel.active, "the tab is focused");
		await vscode.commands.executeCommand("carbonwire.sendRequest");
		await eventually(async () => (await shown(tab))?.status === 200, "the response is shown");

		// The response's data arrives a moment before the page draws its Tests tab.
		await eventually(async () => (await tab.view.call("testText", ".carbonwire-response-bar button.is-failed .carbonwire-count")) === "2/3", "the Tests tab says two of three checks pass");
		assert.equal(api.app.runtime.get("secondName"), "item 1");
		await eventually(async () => (await api.app.store.loadDocument<{ request?: { variables?: { name: string; value?: unknown }[] } }>(`${ROOT}/opencollection.yml`)).request?.variables?.some((v) => v.name === "thirdId" && v.value === "2") === true, "the collection keeps its variable");
		await eventually(async () => (await api.app.store.loadRequest(file)).runtime?.variables?.some((v) => v.name === "lastId" && v.value === "199") === true, "the request keeps its variable");
		const variables = new Map((await api.app.variables(file, await api.app.store.loadRequest(file))).map((v) => [v.name, v]));
		assert.equal(variables.get("secondName")?.source, "runtime");

		assert.ok(await tab.view.call("testClick", ".carbonwire-response-bar button.is-failed"));
		await eventually(async () => (await tab.view.call("testText", ".carbonwire-test-results"))?.includes("$.items is empty") === true, "the results list the failed check");
		assert.deepEqual(api.panels.problems, []);
		await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
	});

	it("shows each PDF when the request is sent again, and when its tab is reopened", async () => {
		api.panels.openDraft({ name: "Pdf", request: { http: { method: "GET", url: url.replace("/items", "/pdf") } } });
		await eventually(() => [...api.panels.requests].some((t) => t.panel.title === "Pdf" && t.loads > 0), "the request has loaded");
		const tab = [...api.panels.requests].find((t) => t.panel.title === "Pdf")!;
		await eventually(() => tab.panel.active, "the request is focused");
		const page = async (n: number) => (await tab.view.call("testText", `.carbonwire-pdf-page[data-drawn]:nth-child(${n}):last-child`)) !== undefined;
		for (let n = 1; n <= 3; n++) {
			await vscode.commands.executeCommand("carbonwire.sendRequest");
			await eventually(() => page(n), `PDF ${n} is shown`);
		}
		const tabs = ".carbonwire-response-bar .carbonwire-tabs button";
		for (let i = 0; i < 5; i++) {
			assert.ok(await tab.view.call("testClick", `${tabs}:nth-of-type(2)`));
			assert.ok(await tab.view.call("testClick", `${tabs}:nth-of-type(1)`));
		}
		await eventually(() => page(3), "the PDF is shown again");
		assert.deepEqual(api.panels.problems, []);
		await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
	});

	it("opens the sidebar to the focused request, however much is collapsed", async () => {
		const root = join(vscode.workspace.workspaceFolders![0]!.uri.fsPath, ROOT);
		await mkdir(join(root, "Deep/Deeper"), { recursive: true });
		const write = (name: string) => writeFile(join(root, name), `info:\n  name: ${name}\nhttp:\n  method: GET\n  url: ${url}\n`);
		for (let i = 0; i < 80; i++) await write(`Deep/filler ${String(i).padStart(2, "0")}.yml`);
		await write("Deep/Deeper/nested.yml");
		await write("last.yml");
		const nested = `${ROOT}/Deep/Deeper/nested.yml`;
		const last = `${ROOT}/last.yml`;
		const row = (path: string) => async () => (await api.sidebar.activeRow()) === path;
		await eventually(() => api.app.collectionFor(last) !== undefined, "the requests are indexed");
		await vscode.commands.executeCommand("carbonwire.sidebar.focus");
		await eventually(() => api.sidebar.loads > 0, "the sidebar has loaded");
		api.sidebar.collapseAll();

		api.panels.openRequest(nested);
		await eventually(row(nested), "a new tab's request is shown");
		api.panels.openRequest(last);
		await eventually(row(last), "one further down is scrolled to");
		api.sidebar.collapseAll();
		tabFor(nested)!.reveal();
		await eventually(row(nested), "switching back opens what was collapsed");

		api.sidebar.collapseAll();
		await vscode.commands.executeCommand("workbench.view.explorer");
		const loads = api.sidebar.loads;
		tabFor(last)!.reveal();
		await vscode.commands.executeCommand("carbonwire.sidebar.focus");
		await eventually(() => api.sidebar.loads > loads, "the sidebar has loaded again");
		await eventually(row(last), "the sidebar opens at the request focused meanwhile");

		const renamed = (await api.app.actions.renameRequest(last, "renamed"))!;
		await eventually(row(renamed), "a rename keeps it highlighted");
		assert.deepEqual(api.sidebar.problems, []);
		for (const path of [nested, renamed]) tabFor(path)!.panel.dispose();
	});

	it("keeps environments in the order they're dragged to, with new ones last", async () => {
		const dir = api.app.environmentsFolder();
		const before = api.app.environments();
		for (const name of ["order a", "order b", "order c"]) await api.app.store.createEnvironmentIn(dir, name, { name, variables: [] });
		const path = (name: string) => `${dir}/${name}.yml`;
		const order = () => api.app.environments().filter((p) => p.includes("/order ")).map((p) => p.slice(dir.length + 7, -4)).join("");
		await eventually(() => order() === "abc", "the environments are listed");
		await api.app.moveEnvironment(path("order c"), path("order a"), "before");
		assert.equal(order(), "cab");
		await api.app.setSortOrder("name-desc");
		assert.equal(order(), "cab", "sorting collections leaves environments alone");
		await api.app.setSortOrder("manual");
		await api.app.store.createEnvironmentIn(dir, "order 1", { name: "order 1", variables: [] });
		await eventually(() => order() === "cab1", "a new one comes last");
		for (const name of ["order a", "order b", "order c", "order 1"]) await vscode.workspace.fs.delete(vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0]!.uri, path(name)));
		await eventually(() => api.app.environments().length === before.length, "they're gone again");
	});

	it("keeps a folder inheriting its auth when a response's variable gives it a file", async () => {
		const root = join(vscode.workspace.workspaceFolders![0]!.uri.fsPath, ROOT);
		await mkdir(join(root, "Bare"), { recursive: true });
		const file = `${ROOT}/Bare/r.yml`;
		await writeFile(join(root, "Bare/r.yml"), `info:\n  name: r\nhttp:\n  method: GET\n  url: ${url}\n  auth: inherit\n`);
		await eventually(() => api.app.collectionFor(file) !== undefined, "the request is indexed");
		await api.app.setVariable(file, "folder", "taken", "1");
		const folder = await api.app.store.loadDocument<{ request?: { auth?: unknown; variables?: unknown } }>(`${ROOT}/Bare/folder.yml`);
		assert.deepEqual(folder.request, { auth: "inherit", variables: [{ name: "taken", value: "1" }] });
	});

	it("goes to a request picked by name", async () => {
		const [first] = listRequests(await api.app.collections());
		assert.ok(first);
		void vscode.commands.executeCommand("carbonwire.goToRequest");
		await new Promise((resolve) => setTimeout(resolve, 500));
		await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem");
		await eventually(() => tabFor(first.path)?.panel.active === true, "the first request opens");
	});

	it("sends an unsaved request and keeps it in history", async () => {
		api.panels.openDraft({ name: "Draft", request: { http: { method: "GET", url: url.replace("/items", "/small") } } });
		await eventually(() => [...api.panels.requests].some((t) => !t.file && t.panel.title === "Draft" && t.loads > 0), "the draft has loaded");
		const draft = [...api.panels.requests].find((t) => t.panel.title === "Draft")!;
		await eventually(() => draft.panel.active, "the draft is focused");
		await vscode.commands.executeCommand("carbonwire.sendRequest");
		await eventually(async () => (await shown(draft))?.status === 200, "the draft's response is shown");
		assert.equal((await shown(draft))?.body, SMALL);
		const [latest] = await api.app.history.list();
		assert.equal(latest?.name, "Draft");
		assert.equal(latest?.source, undefined);
	});

	it("cancels from the response pane, and keeps the cancelled send out of history", async () => {
		api.panels.openDraft({ name: "Slow", request: { http: { method: "GET", url: url.replace("/items", "/slow") } } });
		await eventually(() => [...api.panels.requests].some((t) => t.panel.title === "Slow" && t.loads > 0), "the request has loaded");
		const tab = [...api.panels.requests].find((t) => t.panel.title === "Slow")!;
		await eventually(() => tab.panel.active, "the request is focused");
		const before = (await api.app.history.list()).length;
		await vscode.commands.executeCommand("carbonwire.sendRequest");
		await eventually(() => slowClosed.length === 1, "the server has the request");
		await eventually(() => tab.view.call("testClick", ".carbonwire-response .carbonwire-cancel"), "the Cancel button is shown and clicked");
		await slowClosed[0];
		await eventually(async () => (await tab.view.call("testState"))?.text.includes("Cancelled after") === true, "the response pane says it was cancelled");
		assert.equal((await api.app.history.list()).length, before);
	});

	it("saves the split between request and response for every tab", async () => {
		const tab = [...api.panels.requests].find((t) => t.panel.title === "Slow")!;
		await api.app.setRequestLayout({ orientation: "vertical", ratio: 0.3 });
		assert.ok(await tab.view.call("testClick", ".carbonwire-divider", "dblclick"));
		await eventually(() => api.app.requestLayout().ratio === 0.5, "the reset split is saved");
		assert.deepEqual(api.panels.problems, []);
	});

	it("keeps the tab it was showing when a hidden tab comes back", async () => {
		const tab = [...api.panels.requests].find((t) => t.panel.title === "Slow")!;
		assert.ok(await tab.view.call("testClick", ".carbonwire-pane-request .carbonwire-tabs button:nth-of-type(7)"));
		await eventually(async () => (await tab.view.call("testState"))?.view.tab === "code", "the Code tab is shown");
		api.panels.openDraft({ name: "Another" });
		await eventually(() => !tab.panel.visible, "the tab is hidden");
		const loads = tab.loads;
		tab.reveal();
		await eventually(() => tab.loads > loads, "the tab has loaded again");
		await eventually(async () => (await tab.view.call("testState"))?.view.tab === "code", "the Code tab is shown again");
	});

	it("opens collection settings and environments without problems", async () => {
		api.panels.openSettings(`${ROOT}/opencollection.yml`);
		await eventually(() => [...api.panels.settings].some((t) => t.file === `${ROOT}/opencollection.yml` && t.loads > 0), "collection settings have loaded");
		const environment = api.app.environments()[0];
		if (environment) {
			api.panels.openSettings(environment);
			await eventually(() => [...api.panels.settings].some((t) => t.file === environment && t.loads > 0), "the environment has loaded");
		}
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(api.panels.problems, []);
	});

	it("follows a rename, and closes when the request is deleted in CarbonWire", async () => {
		const tab = tabFor(ECHO)!;
		const renamed = await api.app.actions.renameRequest(ECHO, "echo all");
		assert.equal(tab.file, renamed);
		assert.equal(tab.panel.title, "echo all");
		await api.app.actions.deleteRequest(renamed!);
		await eventually(() => !api.panels.requests.has(tab), "the tab has closed");
	});
});
