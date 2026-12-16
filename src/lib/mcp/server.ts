// A small Model Context Protocol (MCP) server over JSON-RPC, so an AI
// assistant can prepare and send envelopes for the sender the connector
// acts for. It is stateless: each POST carries one request or notification
// and gets a plain JSON response (the Streamable HTTP transport without
// server-sent events). The tools call the same functions as the app's own
// routes, so drafts, sends and voids follow every rule the web app follows
// and land in the same audit trail.
//
// Nobody signs through the connector. Signers, the sender included, sign
// from the link in their email.

import { z } from "zod";

import { createDownloadResponse } from "../download-response.ts";
import {
  DownloadAccessError,
  getSenderEnvelopeDownload,
} from "../downloads.ts";
import { getDb, type DbPool } from "../db/connection.ts";
import {
  createDraftEnvelope,
  EnvelopeMutationError,
  getDraftSignerStepDataForUser,
  getEnvelopeDetailDataForUser,
  listEnvelopesForUser,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
  sendDraftEnvelope,
  voidSentEnvelope,
} from "../envelopes.ts";
import { envelopeStatuses, fieldTypes } from "../types/domain.ts";
import { DocumentImportError } from "../services/document-import.ts";
import type { McpSender } from "./auth.ts";

export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];
export const MCP_USER_AGENT = "SignuDoc MCP connector";

/** The largest PDF the connector accepts, before base64. */
export const MAX_MCP_PDF_BYTES = 3 * 1024 * 1024;
/** The largest file the connector returns, before base64. */
export const MAX_MCP_DOWNLOAD_BYTES = 8 * 1024 * 1024;

type JsonRpcId = number | string | null;

type JsonRpcRequest = {
  id?: JsonRpcId;
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
};

type ToolContent =
  | { text: string; type: "text" }
  | {
      resource: { blob: string; mimeType: string; uri: string };
      type: "resource";
    };

type ToolResult = { content: ToolContent[]; isError?: boolean };

export type McpContext = {
  appUrl?: string;
  database?: DbPool;
  ipAddress?: string | null;
  sender: McpSender;
};

class ToolInputError extends Error {}

const envelopeIdSchema = z.string().trim().min(1).max(64);

const tools = [
  {
    name: "list_envelopes",
    description:
      "List the sender's envelopes, newest first, with their status. Filter by status or by a search term (title or email).",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: [...envelopeStatuses] },
        search: {
          type: "string",
          description: "Words in the title or a signer's email.",
        },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_envelope",
    description:
      "Show one envelope: its status, each signer and whether they have signed, the deadline and the timeline of events. A signer's status is waiting (their link has been sent), pending (not their turn yet), signed or declined.",
    inputSchema: {
      type: "object",
      properties: { envelopeId: { type: "string" } },
      required: ["envelopeId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "create_envelope",
    description:
      "Upload a PDF and create a draft envelope. Returns the envelope ID and each page's size in points. Nothing is sent yet.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description:
            "Shown to signers, for example 'Mutual NDA: Acme and Example Ltd'.",
        },
        filename: { type: "string", description: "File name ending in .pdf." },
        pdfBase64: {
          type: "string",
          description: `The PDF, base64-encoded. Up to ${String(MAX_MCP_PDF_BYTES / 1024 / 1024)} MB.`,
        },
      },
      required: ["title", "filename", "pdfBase64"],
      additionalProperties: false,
    },
  },
  {
    name: "set_signers",
    description:
      "Set who signs a draft envelope, in signing order, and optionally who gets a copy of the finished document. Replaces any signers already set.",
    inputSchema: {
      type: "object",
      properties: {
        envelopeId: { type: "string" },
        signers: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              email: { type: "string" },
              signOrder: {
                type: "integer",
                minimum: 1,
                description: "1 signs first. Leave out for everyone at once.",
              },
            },
            required: ["name", "email"],
            additionalProperties: false,
          },
        },
        copyRecipients: {
          type: "array",
          items: {
            type: "object",
            properties: { name: { type: "string" }, email: { type: "string" } },
            required: ["name", "email"],
            additionalProperties: false,
          },
        },
      },
      required: ["envelopeId", "signers"],
      additionalProperties: false,
    },
  },
  {
    name: "set_fields",
    description:
      "Place fields on a draft envelope. Replaces any fields already placed. Positions are fractions of the page (0 to 1) measured from the top-left corner: x and y are the field's top-left corner, width and height its size. Each field belongs to a signer, named by email.",
    inputSchema: {
      type: "object",
      properties: {
        envelopeId: { type: "string" },
        fields: {
          type: "array",
          items: {
            type: "object",
            properties: {
              signerEmail: { type: "string" },
              type: { type: "string", enum: [...fieldTypes] },
              page: { type: "integer", minimum: 1 },
              x: { type: "number", minimum: 0, maximum: 1 },
              y: { type: "number", minimum: 0, maximum: 1 },
              width: { type: "number", exclusiveMinimum: 0, maximum: 1 },
              height: { type: "number", exclusiveMinimum: 0, maximum: 1 },
              required: { type: "boolean", default: true },
              label: {
                type: "string",
                description:
                  "For text fields, what to enter, for example 'Title'.",
              },
            },
            required: [
              "signerEmail",
              "type",
              "page",
              "x",
              "y",
              "width",
              "height",
            ],
            additionalProperties: false,
          },
        },
      },
      required: ["envelopeId", "fields"],
      additionalProperties: false,
    },
  },
  {
    name: "send_envelope",
    description:
      "Send a draft envelope: each signer gets an email with their signing link. Only for ordinary business agreements: see /electronic-signatures on this site for documents that must not be signed this way.",
    inputSchema: {
      type: "object",
      properties: {
        envelopeId: { type: "string" },
        confirmOrdinaryBusinessAgreement: {
          type: "boolean",
          const: true,
          description:
            "Must be true: the sender confirms this is an ordinary business agreement allowed on this site.",
        },
        expiresInDays: { type: "integer", minimum: 1, maximum: 365 },
        reminderIntervalDays: { type: "integer", minimum: 1, maximum: 30 },
      },
      required: ["envelopeId", "confirmOrdinaryBusinessAgreement"],
      additionalProperties: false,
    },
    annotations: { destructiveHint: false, openWorldHint: true },
  },
  {
    name: "void_envelope",
    description:
      "Cancel an envelope that is out for signature. Its signing links stop working. This cannot be undone.",
    inputSchema: {
      type: "object",
      properties: {
        envelopeId: { type: "string" },
        reason: {
          type: "string",
          description: "Why it is cancelled, for the audit trail.",
        },
      },
      required: ["envelopeId", "reason"],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true },
  },
  {
    name: "download_envelope",
    description:
      "Get a finished envelope as a PDF: 'signed' for the signed document, 'evidence' for its audit certificate.",
    inputSchema: {
      type: "object",
      properties: {
        envelopeId: { type: "string" },
        type: {
          type: "string",
          enum: ["signed", "evidence"],
          default: "signed",
        },
      },
      required: ["envelopeId"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
] as const;

const listInput = z.object({
  status: z.enum(envelopeStatuses).optional(),
  search: z.string().trim().max(160).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const getInput = z.object({ envelopeId: envelopeIdSchema });
const createInput = z.object({
  title: z.string().trim().min(1).max(200),
  filename: z.string().trim().min(1).max(255),
  pdfBase64: z.string().min(1),
});
const signersInput = z.object({
  envelopeId: envelopeIdSchema,
  signers: z
    .array(
      z.object({
        name: z.string(),
        email: z.string(),
        signOrder: z.number().int().positive().optional(),
      }),
    )
    .min(1),
  copyRecipients: z
    .array(z.object({ name: z.string(), email: z.string() }))
    .optional(),
});
const fieldsInput = z.object({
  envelopeId: envelopeIdSchema,
  fields: z.array(
    z.object({
      signerEmail: z.string().trim().min(1),
      type: z.enum(fieldTypes),
      page: z.number().int().positive(),
      x: z.number(),
      y: z.number(),
      width: z.number(),
      height: z.number(),
      required: z.boolean().optional(),
      label: z.string().optional(),
    }),
  ),
});
const sendInput = z.object({
  envelopeId: envelopeIdSchema,
  confirmOrdinaryBusinessAgreement: z.literal(true),
  expiresInDays: z.number().int().min(1).max(365).optional(),
  reminderIntervalDays: z.number().int().min(1).max(30).optional(),
});
const voidInput = z.object({
  envelopeId: envelopeIdSchema,
  reason: z.string().trim().min(1).max(500),
});
const downloadInput = z.object({
  envelopeId: envelopeIdSchema,
  type: z.enum(["signed", "evidence"]).optional(),
});

function parse<T>(schema: z.ZodType<T>, args: unknown): T {
  const result = schema.safeParse(args ?? {});

  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new ToolInputError(`${where}${issue?.message ?? "Invalid input."}`);
  }

  return result.data;
}

function text(value: unknown): ToolResult {
  return {
    content: [
      {
        type: "text",
        text:
          typeof value === "string" ? value : JSON.stringify(value, null, 2),
      },
    ],
  };
}

function link(context: McpContext, path: string): string | undefined {
  const base = context.appUrl?.replace(/\/+$/, "");
  return base ? `${base}${path}` : undefined;
}

function decodePdf(base64: string): Uint8Array {
  const cleaned = base64
    .replace(/^data:application\/pdf;base64,/, "")
    .replace(/\s+/g, "");

  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new ToolInputError("pdfBase64 is not valid base64.");
  }

  const bytes = new Uint8Array(Buffer.from(cleaned, "base64"));

  if (bytes.byteLength === 0) {
    throw new ToolInputError("The PDF is empty.");
  }

  if (bytes.byteLength > MAX_MCP_PDF_BYTES) {
    throw new ToolInputError(
      `The PDF is larger than ${String(MAX_MCP_PDF_BYTES / 1024 / 1024)} MB. Upload it in the web app instead.`,
    );
  }

  return bytes;
}

async function callTool(
  name: string,
  args: unknown,
  context: McpContext,
): Promise<ToolResult> {
  const database = context.database ?? getDb();
  const { sender } = context;

  switch (name) {
    case "list_envelopes": {
      const input = parse(listInput, args);
      const items = await listEnvelopesForUser(
        sender.id,
        {
          status: input.status,
          search: input.search,
          limit: input.limit ?? 20,
          page: 1,
        },
        database,
      );

      return text(
        items.map((item) => ({
          envelopeId: item.id,
          title: item.title,
          status: item.status,
          statusLabel: item.statusLabel,
          created: item.createdAtLabel,
          expired: item.expired ?? false,
        })),
      );
    }

    case "get_envelope": {
      const input = parse(getInput, args);
      const detail = await getEnvelopeDetailDataForUser(
        sender.id,
        input.envelopeId,
        database,
      );

      if (!detail) {
        throw new ToolInputError("Envelope not found.");
      }

      return text({
        envelopeId: detail.envelopeId,
        title: detail.title,
        status: detail.status,
        created: detail.createdAtLabel,
        deadline: detail.deadline,
        reminderIntervalDays: detail.reminderIntervalDays,
        signers: [...detail.signers]
          .sort((a, b) => a.order - b.order)
          .map((signer) => ({
            name: signer.name,
            email: signer.email,
            order: signer.order,
            status: signer.status,
            detail: signer.metaLabel,
            when: signer.statusDateLabel ?? null,
          })),
        copyRecipients: detail.copyRecipients.map((recipient) => ({
          name: recipient.name,
          email: recipient.email,
        })),
        timeline: detail.timeline.map((item) => ({
          when: item.timestamp,
          what: item.description,
        })),
        url: link(context, `/envelopes/${detail.envelopeId}`),
      });
    }

    case "create_envelope": {
      const input = parse(createInput, args);
      const filename = input.filename.toLowerCase().endsWith(".pdf")
        ? input.filename
        : `${input.filename}.pdf`;
      const result = await createDraftEnvelope(
        sender.id,
        {
          sourcePdf: {
            body: decodePdf(input.pdfBase64),
            contentType: "application/pdf",
            filename,
          },
          title: input.title,
        },
        { database },
      );

      return text({
        envelopeId: result.envelope.id,
        title: result.envelope.title,
        status: result.envelope.status,
        pageCount: result.envelope.pageCount,
        pages: result.pages.map((page) => ({
          page: page.pageNumber,
          widthPt: page.widthPt,
          heightPt: page.heightPt,
        })),
        next: "Call set_signers, then set_fields, then send_envelope.",
        url: link(context, `/envelopes/${result.envelope.id}`),
      });
    }

    case "set_signers": {
      const input = parse(signersInput, args);
      const result = await replaceDraftEnvelopeSigners(
        sender.id,
        input.envelopeId,
        {
          signers: input.signers.map((signer) => ({
            name: signer.name,
            email: signer.email,
            signOrder: signer.signOrder,
          })),
          copyRecipients: input.copyRecipients,
        },
        database,
      );

      return text({
        envelopeId: result.envelopeId,
        signers: result.signers.map((signer) => ({
          signerId: signer.id,
          name: signer.name,
          email: signer.email,
        })),
        copyRecipients: result.copyRecipients.map((recipient) => ({
          name: recipient.name,
          email: recipient.email,
        })),
      });
    }

    case "set_fields": {
      const input = parse(fieldsInput, args);
      const step = await getDraftSignerStepDataForUser(
        sender.id,
        input.envelopeId,
        database,
      );

      if (!step) {
        throw new ToolInputError("Envelope not found.");
      }

      const signerIds = new Map(
        step.signers.map((signer) => [signer.email.toLowerCase(), signer.id]),
      );
      const fields = input.fields.map((field, index) => {
        const signerId = signerIds.get(field.signerEmail.toLowerCase());

        if (!signerId) {
          throw new ToolInputError(
            `fields.${String(index)}.signerEmail: ${field.signerEmail} is not a signer on this envelope. Call set_signers first.`,
          );
        }

        return {
          signerId,
          type: field.type,
          page: field.page,
          x: field.x,
          y: field.y,
          width: field.width,
          height: field.height,
          required: field.required ?? true,
          label: field.label,
        };
      });
      const result = await replaceDraftEnvelopeFields(
        sender.id,
        input.envelopeId,
        { fields },
        database,
      );

      return text({
        envelopeId: result.envelopeId,
        fieldsPlaced: result.fields.length,
        url: link(context, `/envelopes/${result.envelopeId}`),
      });
    }

    case "send_envelope": {
      const input = parse(sendInput, args);
      const result = await sendDraftEnvelope(
        sender.id,
        input.envelopeId,
        {
          expiresInDays: input.expiresInDays,
          reminderIntervalDays: input.reminderIntervalDays,
          ipAddress: context.ipAddress ?? null,
          senderEmail: sender.email,
          senderName: sender.name,
          userAgent: MCP_USER_AGENT,
        },
        { database },
      );

      return text({
        envelopeId: result.envelopeId,
        sentAt: new Date(result.sentAt * 1000).toISOString(),
        expiresAt: result.expiresAt
          ? new Date(result.expiresAt * 1000).toISOString()
          : null,
        firstSignerNotified: result.notifiedSignerName,
      });
    }

    case "void_envelope": {
      const input = parse(voidInput, args);
      const result = await voidSentEnvelope(
        sender.id,
        input.envelopeId,
        {
          ipAddress: context.ipAddress ?? null,
          reason: input.reason,
          senderEmail: sender.email,
          senderName: sender.name,
          userAgent: MCP_USER_AGENT,
        },
        { database },
      );

      return text({
        envelopeId: result.envelopeId,
        voidedAt: new Date(result.voidedAt * 1000).toISOString(),
      });
    }

    case "download_envelope": {
      const input = parse(downloadInput, args);
      const fileType = input.type ?? "signed";
      const download = await getSenderEnvelopeDownload(
        sender.id,
        input.envelopeId,
        fileType,
        {
          database,
        },
      );
      const response = await createDownloadResponse(download);
      const bytes = new Uint8Array(await response.arrayBuffer());

      if (bytes.byteLength > MAX_MCP_DOWNLOAD_BYTES) {
        throw new ToolInputError(
          "This file is too large to return here. Download it from the web app.",
        );
      }

      return {
        content: [
          {
            type: "text",
            text: `${download.fileName} (${String(Math.round(bytes.byteLength / 1024))} KB)`,
          },
          {
            type: "resource",
            resource: {
              uri: `signudoc://envelopes/${input.envelopeId}/${fileType}`,
              mimeType: download.contentType || "application/pdf",
              blob: Buffer.from(bytes).toString("base64"),
            },
          },
        ],
      };
    }

    default:
      throw new MethodNotFound(`Unknown tool: ${name}`);
  }
}

class MethodNotFound extends Error {}

function rpcResult(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0" as const, id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string) {
  return { jsonrpc: "2.0" as const, id, error: { code, message } };
}

function toolError(message: string): ToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function isRequest(value: unknown): value is JsonRpcRequest {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { jsonrpc?: unknown }).jsonrpc === "2.0" &&
    typeof (value as { method?: unknown }).method === "string"
  );
}

/**
 * Handles one JSON-RPC message. Returns the response to send, or null for a
 * notification, which gets none.
 */
export async function handleMcpMessage(
  message: unknown,
  context: McpContext,
  onUnexpectedError: (error: unknown) => void = () => undefined,
): Promise<object | null> {
  if (!isRequest(message)) {
    return rpcError(null, -32600, "Invalid request.");
  }

  const id = message.id ?? null;
  const isNotification = message.id === undefined;

  if (isNotification) {
    return null;
  }

  switch (message.method) {
    case "initialize": {
      const requested = (
        message.params as { protocolVersion?: unknown } | undefined
      )?.protocolVersion;
      const protocolVersion =
        typeof requested === "string" &&
        SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
          ? requested
          : MCP_PROTOCOL_VERSION;

      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "signudoc", version: "1.0.0" },
        instructions:
          "Prepare and send documents for e-signature with SignuDoc. Order: create_envelope, set_signers, set_fields, send_envelope. Field positions are fractions of the page from the top-left corner. Nobody signs through this connector: signers sign from the link in their email.",
      });
    }

    case "ping":
      return rpcResult(id, {});

    case "tools/list":
      return rpcResult(id, { tools });

    case "tools/call": {
      const params = (message.params ?? {}) as {
        arguments?: unknown;
        name?: unknown;
      };

      if (typeof params.name !== "string") {
        return rpcError(id, -32602, "A tool name is required.");
      }

      try {
        return rpcResult(
          id,
          await callTool(params.name, params.arguments, context),
        );
      } catch (error) {
        if (error instanceof MethodNotFound) {
          return rpcError(id, -32602, error.message);
        }

        if (
          error instanceof ToolInputError ||
          error instanceof EnvelopeMutationError ||
          error instanceof DownloadAccessError ||
          error instanceof DocumentImportError ||
          error instanceof z.ZodError
        ) {
          const messageText =
            error instanceof z.ZodError
              ? (error.issues[0]?.message ?? "Invalid input.")
              : error.message;

          return rpcResult(id, toolError(messageText));
        }

        onUnexpectedError(error);
        return rpcResult(
          id,
          toolError(
            "Something went wrong. Nothing was changed by this call unless the web app shows otherwise.",
          ),
        );
      }
    }

    default:
      return rpcError(id, -32601, `Method not found: ${message.method}`);
  }
}
