/** Test-only provider: completes turns locally, with an explicit barrier for testing busy delivery. */
import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Text that, when the request's context holds it, the reply says it read: proof a message reached a model call. */
const PROBE = "fixture-probe";

/** Does any message of the request carry `PROBE`? Custom messages reach the provider as user messages. */
function sawProbe(context: { messages?: ReadonlyArray<{ content?: unknown }> } | undefined): boolean {
	return (context?.messages ?? []).some((m) => JSON.stringify(m.content ?? "").includes(PROBE));
}

export default function rpcFixture(pi: ExtensionAPI): void {
	let holdNext = false;
	// The next request asks for a three-second tool call, so a run has a step to be steered into.
	let toolNext = false;
	/** The command that call runs instead, when one was given. */
	let toolCommand: string | undefined;
	// One draft from an earlier extension, to check that telecom composes the boundary.
	let boundaryNext = false;
	let release: (() => void) | undefined;
	pi.registerProvider("telecom-rpc-test", {
		api: "openai-completions",
		apiKey: "local-test-only",
		baseUrl: "http://localhost/unused",
		models: [{
			id: "fixture", name: "Telecom RPC fixture", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 128,
		}],
		streamSimple(model, context, options) {
			const stream = createAssistantMessageEventStream();
			const response: AssistantMessage = {
				role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				stopReason: "stop", timestamp: Date.now(),
			};
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				release = undefined;
				options?.signal?.removeEventListener("abort", finish);
				if (options?.signal?.aborted) {
					response.stopReason = "aborted";
					stream.push({ type: "error", reason: "aborted", error: response });
				} else {
					response.content = [{ type: "text", text: sawProbe(context) ? "RPC fixture completed. Saw the probe." : "RPC fixture completed." }];
					stream.push({ type: "done", reason: "stop", message: response });
				}
				stream.end();
			};
			stream.push({ type: "start", partial: response });
			if (toolNext) {
				toolNext = false;
				response.stopReason = "toolUse";
				response.content = [{ type: "toolCall", id: "fixture-tool", name: "bash", arguments: { command: toolCommand ?? 'node -e "setTimeout(function(){},3000)"' } }];
				toolCommand = undefined;
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "toolUse", message: response });
					stream.end();
				});
				return stream;
			}
			if (holdNext && !options?.signal?.aborted) {
				holdNext = false;
				release = finish;
				options?.signal?.addEventListener("abort", finish, { once: true });
			} else {
				queueMicrotask(finish);
			}
			return stream;
		},
	});
	pi.on("agent_before_settle", (event) => {
		if (!boundaryNext || event.outcome !== "completed") return;
		boundaryNext = false;
		return {
			entries: [...event.entries, {
				type: "custom_message", customType: "rpc-boundary-fixture",
				content: "Keep the earlier extension's boundary message.", display: true,
			}],
		};
	});
	pi.registerCommand("telecom-test", {
		description: "Control the local RPC fixture",
		handler: async (args) => {
			if (args.trim() === "hold") holdNext = true;
			if (args.trim() === "tool") toolNext = true;
			if (args.startsWith("run ")) {
				toolNext = true;
				toolCommand = args.slice("run ".length);
			}
			if (args.trim() === "boundary") boundaryNext = true;
			if (args.trim() === "release") release?.();
		},
	});
}
