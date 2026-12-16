import { NextResponse } from "next/server";

import { getDb } from "@/lib/db/connection";
import { findMcpSender, mcpKeyMatches, readMcpConfig } from "@/lib/mcp/auth";
import { handleMcpMessage } from "@/lib/mcp/server";
import { logRouteError, logSecurityEvent } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress } from "@/lib/security/request";
import { getEnv } from "@/lib/utils/env";

// The MCP connector. Off unless SIGNUDOC_MCP_KEY and SIGNUDOC_MCP_USER_EMAIL
// are set; see docs/mcp.md.

type McpRouteContext = {
  params: Promise<{ key: string }>;
};

const NO_STORE = { "cache-control": "private, no-store" };

function notFound() {
  return NextResponse.json(
    { error: "Not found." },
    { status: 404, headers: NO_STORE },
  );
}

async function authorize(request: Request, context: McpRouteContext) {
  const config = readMcpConfig();

  if (!config) {
    return notFound();
  }

  const { key } = await context.params;

  if (!mcpKeyMatches(key, config.key)) {
    logSecurityEvent("warn", {
      category: "mcp_key_rejected",
      ipAddress: getClientIpAddress(request.headers),
      message: "Rejected an MCP request with a wrong key.",
      path: "/api/mcp/[key]",
      userId: null,
    });

    return notFound();
  }

  return config;
}

export async function POST(request: Request, context: McpRouteContext) {
  const config = await authorize(request, context);

  if (config instanceof Response) {
    return config;
  }

  const database = getDb();
  const sender = await findMcpSender(config.userEmail, database);

  if (!sender) {
    return NextResponse.json(
      {
        error:
          "The connector's sender account was not found or is not verified.",
      },
      { status: 503, headers: NO_STORE },
    );
  }

  const rateLimitResponse = await applyRateLimit({
    category: "mcp_request",
    key: buildRateLimitKey(["mcp", sender.id]),
    limit: 120,
    request,
    userId: sender.id,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const body: unknown = await request.json().catch(() => undefined);

  if (body === undefined) {
    return NextResponse.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error." },
      },
      { status: 400, headers: NO_STORE },
    );
  }

  const ipAddress = getClientIpAddress(request.headers);
  const mcpContext = {
    appUrl: getEnv().appUrl ?? undefined,
    database,
    ipAddress,
    sender,
  };
  const onUnexpectedError = (error: unknown) =>
    logRouteError(error, {
      category: "mcp_tool_failure",
      ipAddress,
      message: "Unexpected failure in an MCP tool call.",
      path: "/api/mcp/[key]",
      userId: sender.id,
    });

  if (Array.isArray(body)) {
    const responses = (
      await Promise.all(
        body.map((message) =>
          handleMcpMessage(message, mcpContext, onUnexpectedError),
        ),
      )
    ).filter((response) => response !== null);

    return responses.length
      ? NextResponse.json(responses, { headers: NO_STORE })
      : new Response(null, { status: 202, headers: NO_STORE });
  }

  const response = await handleMcpMessage(body, mcpContext, onUnexpectedError);

  return response
    ? NextResponse.json(response, { headers: NO_STORE })
    : new Response(null, { status: 202, headers: NO_STORE });
}

// No server-sent event stream: every response comes back on the POST.
export async function GET(request: Request, context: McpRouteContext) {
  const config = await authorize(request, context);

  if (config instanceof Response) {
    return config;
  }

  return new Response(null, {
    status: 405,
    headers: { ...NO_STORE, allow: "POST" },
  });
}

export async function DELETE(request: Request, context: McpRouteContext) {
  return GET(request, context);
}
