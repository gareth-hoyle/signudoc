// Access for the Model Context Protocol (MCP) connector.
//
// The connector is off unless SIGNUDOC_MCP_KEY is set. Its address carries
// the key (/api/mcp/<key>), so it works with AI clients that connect to a
// plain URL, and the key is compared in constant time. Every call acts as
// the one sender named by SIGNUDOC_MCP_USER_EMAIL, with that sender's own
// documents and limits. See docs/mcp.md.

import { createHash, timingSafeEqual } from "node:crypto";

import { queryOne, type DbExecutor } from "../db/connection.ts";

export const MIN_MCP_KEY_LENGTH = 32;

export type McpConfig = {
  key: string;
  userEmail: string;
};

/** The connector's settings, or null when it is turned off or incomplete. */
export function readMcpConfig(
  env: Record<string, string | undefined> = process.env,
): McpConfig | null {
  const key = env.SIGNUDOC_MCP_KEY?.trim() ?? "";
  const userEmail = env.SIGNUDOC_MCP_USER_EMAIL?.trim().toLowerCase() ?? "";

  if (key.length < MIN_MCP_KEY_LENGTH || !userEmail.includes("@")) {
    return null;
  }

  return { key, userEmail };
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Whether the key in the address matches, without leaking timing. */
export function mcpKeyMatches(provided: string, expected: string): boolean {
  return timingSafeEqual(digest(provided), digest(expected));
}

export type McpSender = {
  email: string;
  id: string;
  name: string;
};

/** The sender the connector acts for, if that account exists and is verified. */
export async function findMcpSender(
  email: string,
  database: DbExecutor,
): Promise<McpSender | null> {
  const row = await queryOne<{
    email: string;
    emailVerified: boolean | null;
    id: string;
    name: string | null;
  }>(
    database,
    `SELECT u.id, u.email, u.name, u."emailVerified" AS "emailVerified"
       FROM "user" u
      WHERE lower(u.email) = lower($1)
      LIMIT 1`,
    [email],
  );

  if (!row || row.emailVerified !== true) {
    return null;
  }

  return {
    email: row.email,
    id: row.id,
    name: row.name?.trim() ? row.name : row.email,
  };
}
