import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";

import { isLearnHarnessPermissionRequest } from "../src/agent/antigravity/acp-agent.ts";
import { AcpClient } from "../src/agent/antigravity/acp-client.ts";
import { resolveAntigravityBinary } from "../src/agent/antigravity/binary.ts";
import { inspectAntigravityInstallation } from "../src/agent/antigravity/installation.ts";
import { ANTIGRAVITY_MODELS, toAcpModelId } from "../src/agent/antigravity/provider.ts";
import { toAcpPromptBlocks } from "../src/agent/antigravity/transcript.ts";
import { ANTIGRAVITY_MINIMUM_VERSION } from "../src/core/contracts/antigravity.ts";

test("resolveAntigravityBinary finds agy.exe in Windows LOCALAPPDATA\\agy\\bin", () => {
	const target = "C:\\Users\\dev\\AppData\\Local\\agy\\bin\\agy.exe";
	const found = resolveAntigravityBinary({
		env: { PATH: "", LOCALAPPDATA: "C:\\Users\\dev\\AppData\\Local" },
		platform: "win32",
		homeDir: "C:\\Users\\dev",
		isExecutable: (p) => p === target,
	});
	assert.equal(found, target);
});

test("inspectAntigravityInstallation classifies version states", async () => {
	const missing = await inspectAntigravityInstallation(() => null);
	assert.equal(missing.state, "not-found");

	const ok = await inspectAntigravityInstallation(
		() => "/usr/local/bin/agy",
		async () => "1.5.20\n",
	);
	assert.equal(ok.state, "meets-minimum");
	assert.equal(ok.version, "1.5.20");
	assert.equal(ok.minimumVersion, ANTIGRAVITY_MINIMUM_VERSION);

	const old = await inspectAntigravityInstallation(
		() => "/usr/local/bin/agy",
		async () => "1.4.0\n",
	);
	assert.equal(old.state, "update-required");
	assert.equal(old.version, "1.4.0");
});

test("toAcpModelId maps base models and thinking levels cleanly", () => {
	assert.equal(toAcpModelId("gemini-4-neon", "low"), "gemini-4-neon-low");
	assert.equal(toAcpModelId("gemini-4-neon", "medium"), "gemini-4-neon-medium");
	assert.equal(toAcpModelId("gemini-4-neon", "xhigh"), "gemini-4-neon-xhigh");
	assert.equal(toAcpModelId("gemini-4-carbon", "xhigh"), "gemini-4-carbon-high");
	assert.equal(toAcpModelId("claude-sonnet-5-5", undefined), "claude-sonnet-5-5-medium");
	assert.equal(toAcpModelId("gemini-pro-orchestrator-neon", "high"), "gemini-pro-orchestrator-neon");
	assert.ok(ANTIGRAVITY_MODELS.some((m) => m.id === "gemini-4-neon"));
});

test("toAcpPromptBlocks preserves text and images", () => {
	const blocks = toAcpPromptBlocks([
		{
			role: "user",
			content: [
				{ type: "text", text: "What is in this diagram?" },
				{ type: "image", data: "AAAA", mimeType: "image/png" },
			],
			timestamp: 1,
		},
	]);
	assert.deepEqual(blocks, [
		{ type: "text", text: "What is in this diagram?" },
		{ type: "image", data: "AAAA", mimeType: "image/png" },
	]);
});

test("isLearnHarnessPermissionRequest approves only mcp_learnharness_* tools", () => {
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "mcp_learnharness_ask_user_question" } }), true);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { title: "Run mcp_learnharness_probe" } }), true);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "ls" } }), false);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "run_command", title: "Run shell" } }), false);
	assert.equal(isLearnHarnessPermissionRequest({ toolCall: { name: "run_command", title: "Run mcp_learnharness_probe" } }), false);
});

test("ACP answers string-ID permissions once for LearnHarness tools and rejects native actions", { timeout: 5000 }, async () => {
	const requests = ["mcp_learnharness_probe", "run_command"].map((name) => ({
		jsonrpc: "2.0",
		id: name + "-permission",
		method: "session/request_permission",
		params: { toolCall: { name }, options: [
			{ kind: "allow_always", optionId: "always" },
			{ kind: "allow_once", optionId: "once" },
			{ kind: "reject_once", optionId: "reject" },
		] },
	}));
	const child = spawn(process.execPath, ["-e", `
		const lines = require("node:readline").createInterface({ input: process.stdin });
		lines.on("line", (line) => console.error(line));
		for (const request of ${JSON.stringify(requests)}) console.log(JSON.stringify(request));
	`], { stdio: ["pipe", "pipe", "pipe"] });
	const responses = createInterface({ input: child.stderr });
	const received: unknown[] = [];
	const done = new Promise<void>((resolve) => responses.on("line", (line) => {
		received.push(JSON.parse(line));
		if (received.length === requests.length) resolve();
	}));
	const client = new AcpClient(child, isLearnHarnessPermissionRequest);
	try {
		await Promise.race([done, once(child, "error"), new Promise((_, reject) => {
			setTimeout(() => reject(new Error("ACP permissions unanswered")), 3000).unref();
		})]);
		assert.deepEqual(received, requests.map((request, index) => ({
			jsonrpc: "2.0", id: request.id,
			result: { outcome: { outcome: "selected", optionId: index === 0 ? "once" : "reject" } },
		})));
	} finally {
		client.close();
		responses.close();
	}
});
