import assert from 'node:assert';
import { applyStreamLine, createStreamState, resolveOutput } from '../src/runtime.mjs';

console.log('🧪 Running Heimdall Stream Parser Test Suite...\n');

function parseClaudeStreamEvents(lines) {
  const state = createStreamState();
  for (const line of lines) applyStreamLine(state, line);
  return {
    outputText: resolveOutput(state),
    toolCalls: state.toolCalls,
    detectedSessionId: state.detectedSessionId,
  };
}

// ---------------------------------------------------------------------------
// Test 1: Multi-turn tool run with empty terminal result (The User's Exact Bug)
// ---------------------------------------------------------------------------
{
  const lines = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "sess-abc-123" }),
    // Turn 1: Claude runs kubectl get pods
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Checking pods for sandbox jb_9618956781..." },
          { type: "tool_use", name: "Bash", input: { command: "kubectl get pods -n jio-concierge" } }
        ]
      }
    }),
    // Turn 2: Claude inspects logs
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "tool_use", name: "Bash", input: { command: "kubectl logs sandbox-jb-9618956781" } }
        ]
      }
    }),
    // Turn 3: Claude delivers final diagnosis
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Latest message sent by user: 'Hello, what is my account balance?'. Agent responded with: 'Your current balance is 500 JioCoins.'" }
        ]
      }
    }),
    // Terminal event has empty result!
    JSON.stringify({
      type: "result",
      subtype: "success",
      session_id: "sess-abc-123",
      result: ""
    })
  ];

  const res = parseClaudeStreamEvents(lines);
  assert.strictEqual(
    res.outputText,
    "Latest message sent by user: 'Hello, what is my account balance?'. Agent responded with: 'Your current balance is 500 JioCoins.'"
  );
  assert.strictEqual(res.toolCalls.length, 2);
  assert.strictEqual(res.toolCalls[0].name, "Bash");
  assert.strictEqual(res.detectedSessionId, "sess-abc-123");
  console.log("✅ Test 1 Passed: Multi-turn tool run extracts final assistant response when result is empty");
}

// ---------------------------------------------------------------------------
// Test 2: Direct one-shot response via result event
// ---------------------------------------------------------------------------
{
  const lines = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "sess-def-456" }),
    JSON.stringify({
      type: "result",
      subtype: "success",
      session_id: "sess-def-456",
      result: "All 5 cluster nodes are Ready."
    })
  ];

  const res = parseClaudeStreamEvents(lines);
  assert.strictEqual(res.outputText, "All 5 cluster nodes are Ready.");
  assert.strictEqual(res.detectedSessionId, "sess-def-456");
  console.log("✅ Test 2 Passed: Direct result event captured correctly");
}

// ---------------------------------------------------------------------------
// Test 3: Streaming token deltas
// ---------------------------------------------------------------------------
{
  const lines = [
    JSON.stringify({ type: "system", subtype: "init", session_id: "sess-ghi-789" }),
    JSON.stringify({ type: "stream_event", event: { delta: { text: "Pod " } } }),
    JSON.stringify({ type: "stream_event", event: { delta: { text: "is " } } }),
    JSON.stringify({ type: "stream_event", event: { delta: { text: "running." } } }),
  ];

  const res = parseClaudeStreamEvents(lines);
  assert.strictEqual(res.outputText, "Pod is running.");
  console.log("✅ Test 3 Passed: Streaming token deltas reconstructed");
}

// ---------------------------------------------------------------------------
// Test 4: Non-JSON error lines fallback
// ---------------------------------------------------------------------------
{
  const lines = [
    "Error: Cannot connect to Docker daemon socket at /var/run/docker.sock",
    "Is docker running?"
  ];

  const res = parseClaudeStreamEvents(lines);
  assert.ok(res.outputText.includes("Cannot connect to Docker daemon"));
  console.log("✅ Test 4 Passed: Non-JSON error lines captured as fallback text");
}

console.log("\n🎉 All 4 parser tests passed with 100% success!");
