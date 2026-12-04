import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import test from "node:test";

import { buildAcpPromptBlocks, isLearnHarnessPermissionRequest } from "../src/agent/antigravity/acp-agent.ts";
import { AcpClient } from "../src/agent/antigravity/acp-client.ts";
import { resolveAntigravityBinary } from "../src/agent/antigravity/binary.ts";
import { inspectAntigravityInstallation } from "../src/agent/antigravity/installation.ts";
import { ANTIGRAVITY_MODELS, toAcpModelId } from "../src/agent/antigravity/provider.ts";
import { ensureNonEmptyAcpPrompt, hasAcpPromptContent, toAcpPromptBlocks } from "../src/agent/antigravity/transcript.ts";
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

test("buildAcpPromptBlocks converts custom subagent-steer markers and skips UI-only plan blocks", () => {
	const steerBlocks = buildAcpPromptBlocks([
		{
			id: "msg_steer",
			role: "custom",
			customType: "subagent-steer",
			content: "The figure is ready: Figure 1.",
			display: true,
			details: {},
			timestamp: 1,
		},
	]);
	assert.deepEqual(steerBlocks, [{ type: "text", text: "The figure is ready: Figure 1." }]);
	assert.equal(hasAcpPromptContent(steerBlocks), true);

	const uiOnlyBlocks = buildAcpPromptBlocks([
		{
			id: "msg_plan",
			role: "custom",
			customType: "plan-block",
			content: "",
			display: true,
			details: {},
			timestamp: 2,
		},
	]);
	assert.deepEqual(uiOnlyBlocks, []);
	assert.equal(hasAcpPromptContent(uiOnlyBlocks), false);
	assert.deepEqual(ensureNonEmptyAcpPrompt(uiOnlyBlocks), [{ type: "text", text: "Continue." }]);
});

test("runVisualMaker routes Antigravity provider through ACP MCP tools instead of pi-ai tool loop", { timeout: 10000 }, async () => {
	const { runVisualMaker } = await import("../src/agent/subagents/visual-maker.ts");
	const { streamAntigravity } = await import("../src/agent/antigravity/stream.ts");

	const sampleSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80"><rect width="120" height="80" fill="white"/><circle cx="60" cy="40" r="20" fill="black"/></svg>`;
	// 1x1 valid PNG
	const tinyPng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
	let renderCalls = 0;

	const fakeAcpScript = `
		const readline = require("node:readline");
		const rl = readline.createInterface({ input: process.stdin });
		let mcpUrl = null;
		let mcpAuth = null;
		const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
		async function callMcp(method, params) {
			const res = await fetch(mcpUrl, {
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: mcpAuth },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
			});
			return res.json();
		}
		rl.on("line", async (line) => {
			const msg = JSON.parse(line);
			if (msg.method === "initialize") {
				send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
			} else if (msg.method === "session/new") {
				const srv = msg.params.mcpServers[0];
				mcpUrl = srv.url;
				mcpAuth = srv.headers.find((h) => h.name === "Authorization").value;
				send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_vm", models: { currentModelId: "gemini-4-neon-medium" } } });
			} else if (msg.method === "session/set_model") {
				send({ jsonrpc: "2.0", id: msg.id, result: {} });
			} else if (msg.method === "session/prompt") {
				await callMcp("tools/call", { name: "write_svg", arguments: { svg: ${JSON.stringify(sampleSvg)} } });
				const rendered = await callMcp("tools/call", { name: "render_svg", arguments: {} });
				const hasImage = Array.isArray(rendered?.result?.content) && rendered.result.content.some((c) => c.type === "image");
				if (!hasImage) throw new Error("render_svg did not return an image block");
				send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess_vm", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Verified circle diagram." } } } });
				send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } } });
			}
		});
	`;

	const result = await runVisualMaker(
		{ brief: "Draw a circle" },
		{
			engine: {
				model: ANTIGRAVITY_MODELS.find((m) => m.id === "gemini-4-neon")!,
				streamFn: streamAntigravity,
				level: "medium",
			},
			headless: {
				unavailableReason: () => null,
				renderSvg: async () => {
					renderCalls++;
					return tinyPng;
				},
				renderPdfPages: async () => [],
				screenshotDemo: async () => tinyPng,
			} as never,
			runAcp: (_args, options) => spawn(process.execPath, ["-e", fakeAcpScript], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] }),
		},
	);

	assert.equal(result.svg, sampleSvg);
	assert.equal(result.notes, "Verified circle diagram.");
	assert.equal(renderCalls, 1);
});
