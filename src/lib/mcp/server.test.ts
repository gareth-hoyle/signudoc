import assert from "node:assert/strict";
import { test } from "node:test";

import type { DbPool } from "../db/connection.ts";
import { mcpKeyMatches, MIN_MCP_KEY_LENGTH, readMcpConfig } from "./auth.ts";
import { handleMcpMessage, MCP_PROTOCOL_VERSION } from "./server.ts";

const context = {
  // Never reached: these tests stop before any database call.
  database: {} as DbPool,
  sender: { email: "sender@example.com", id: "user-1", name: "Sender" },
};

const longKey = "k".repeat(MIN_MCP_KEY_LENGTH);

test("the connector is off without a long enough key and a sender email", () => {
  assert.equal(readMcpConfig({}), null);
  assert.equal(
    readMcpConfig({
      SIGNUDOC_MCP_KEY: "short",
      SIGNUDOC_MCP_USER_EMAIL: "a@b.co",
    }),
    null,
  );
  assert.equal(readMcpConfig({ SIGNUDOC_MCP_KEY: longKey }), null);
  assert.deepEqual(
    readMcpConfig({
      SIGNUDOC_MCP_KEY: longKey,
      SIGNUDOC_MCP_USER_EMAIL: " Sender@Example.com ",
    }),
    { key: longKey, userEmail: "sender@example.com" },
  );
});

test("the key must match exactly", () => {
  assert.equal(mcpKeyMatches(longKey, longKey), true);
  assert.equal(mcpKeyMatches(`${longKey}x`, longKey), false);
  assert.equal(mcpKeyMatches("", longKey), false);
});

test("initialize answers with the server's details", async () => {
  const response = (await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2099-01-01" },
    },
    context,
  )) as { result: { protocolVersion: string; serverInfo: { name: string } } };

  assert.equal(response.result.protocolVersion, MCP_PROTOCOL_VERSION);
  assert.equal(response.result.serverInfo.name, "signudoc");
});

test("notifications get no response", async () => {
  assert.equal(
    await handleMcpMessage(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      context,
    ),
    null,
  );
});

test("tools/list names every tool, and none of them signs", async () => {
  const response = (await handleMcpMessage(
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    context,
  )) as { result: { tools: { name: string }[] } };
  const names = response.result.tools.map((tool) => tool.name);

  assert.deepEqual(names, [
    "list_envelopes",
    "get_envelope",
    "create_envelope",
    "set_signers",
    "set_fields",
    "send_envelope",
    "void_envelope",
    "download_envelope",
  ]);
  assert.ok(!names.some((name) => name.includes("sign_")));
});

test("bad tool input comes back as a tool error, not a crash", async () => {
  const response = (await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_envelope", arguments: {} },
    },
    context,
  )) as { result: { content: { text: string }[]; isError: boolean } };

  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0]!.text, /envelopeId/);
});

test("sending needs the business-agreement confirmation", async () => {
  const response = (await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "send_envelope", arguments: { envelopeId: "env-1" } },
    },
    context,
  )) as { result: { isError: boolean } };

  assert.equal(response.result.isError, true);
});

test("a PDF that is not base64 is refused before anything is stored", async () => {
  const response = (await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "create_envelope",
        arguments: {
          title: "NDA",
          filename: "nda.pdf",
          pdfBase64: "not base64!",
        },
      },
    },
    context,
  )) as { result: { content: { text: string }[]; isError: boolean } };

  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0]!.text, /base64/);
});

test("unknown methods and tools are JSON-RPC errors", async () => {
  const method = (await handleMcpMessage(
    { jsonrpc: "2.0", id: 6, method: "resources/list" },
    context,
  )) as { error: { code: number } };
  const tool = (await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "sign_for_me" },
    },
    context,
  )) as { error: { code: number } };

  assert.equal(method.error.code, -32601);
  assert.equal(tool.error.code, -32602);
});

test("a malformed message is an invalid request", async () => {
  const response = (await handleMcpMessage({ hello: "world" }, context)) as {
    error: { code: number };
  };

  assert.equal(response.error.code, -32600);
});
