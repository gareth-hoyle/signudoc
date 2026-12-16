import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

import { PDFDocument } from "pdf-lib";
import type pg from "pg";

import { openTestDatabase } from "../db/test-database.ts";
import { findMcpSender, type McpSender } from "./auth.ts";
import { handleMcpMessage } from "./server.ts";

// The MCP connector end to end, against a real Postgres, real files and the
// capture email driver: draft, signers, fields, send, status and void, all
// through the JSON-RPC tool calls. Run with `npm run test:db`.

const SETTINGS = [
  "APP_URL",
  "DATABASE_URL",
  "EMAIL_CAPTURE_DIR",
  "EMAIL_DRIVER",
  "STORAGE_DRIVER",
  "STORAGE_LOCAL_DIR",
] as const;

let database: pg.Pool;
let workDir: string;
let pdfBase64: string;
const createdUsers: string[] = [];
const settingsBefore = new Map<string, string | undefined>();

before(async () => {
  database = await openTestDatabase();
  workDir = await mkdtemp(path.join(tmpdir(), "signudoc-mcp-"));

  for (const name of SETTINGS) {
    settingsBefore.set(name, process.env[name]);
  }

  process.env.APP_URL = "http://localhost:3000";
  process.env.DATABASE_URL =
    process.env.E2E_DATABASE_URL ??
    "postgres://signudoc:signudoc@127.0.0.1:5432/signudoc_e2e";
  process.env.EMAIL_CAPTURE_DIR = path.join(workDir, "outbox");
  process.env.EMAIL_DRIVER = "capture";
  process.env.STORAGE_DRIVER = "local";
  process.env.STORAGE_LOCAL_DIR = path.join(workDir, "storage");

  const pdf = await PDFDocument.create();

  pdf.addPage([595, 842]);
  pdf.addPage([595, 842]);
  pdfBase64 = Buffer.from(await pdf.save()).toString("base64");
});

after(async () => {
  await database.query(`delete from public."user" where id = any($1)`, [
    createdUsers,
  ]);
  await database.end();
  await rm(workDir, { force: true, recursive: true });

  for (const [name, value] of settingsBefore) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
});

async function createUser(verified: boolean): Promise<string> {
  const userId = randomUUID();
  const email = `${userId}@example.test`;

  createdUsers.push(userId);
  await database.query(
    `insert into public."user" (id, name, email, role, "emailVerified") values ($1, 'Sam Sender', $2, 'user', $3)`,
    [userId, email, verified],
  );

  return email;
}

let nextId = 1;

async function call(sender: McpSender, name: string, args: unknown) {
  const response = (await handleMcpMessage(
    {
      jsonrpc: "2.0",
      id: nextId++,
      method: "tools/call",
      params: { name, arguments: args },
    },
    { appUrl: "http://localhost:3000", database, sender },
    (error) => {
      throw error;
    },
  )) as { result: { content: { text: string }[]; isError?: boolean } };

  return {
    isError: response.result.isError === true,
    text: response.result.content[0]!.text,
    json: () =>
      JSON.parse(response.result.content[0]!.text) as Record<string, unknown>,
  };
}

test("only a verified account can be the connector's sender", async () => {
  const unverified = await createUser(false);
  const verified = await createUser(true);

  assert.equal(await findMcpSender(unverified, database), null);
  assert.equal(
    (await findMcpSender(verified.toUpperCase(), database))?.email,
    verified,
  );
});

test("a draft can be prepared, sent and voided through the tools", async () => {
  const sender = (await findMcpSender(await createUser(true), database))!;

  const created = await call(sender, "create_envelope", {
    title: "Mutual NDA: Example and Sample",
    filename: "nda",
    pdfBase64,
  });
  assert.equal(created.isError, false, created.text);
  const { envelopeId, pageCount, pages } = created.json() as {
    envelopeId: string;
    pageCount: number;
    pages: { heightPt: number; widthPt: number }[];
  };
  assert.equal(pageCount, 2);
  assert.equal(pages[0]!.widthPt, 595);

  const fieldsBeforeSigners = await call(sender, "set_fields", {
    envelopeId,
    fields: [
      {
        signerEmail: "alex@example.test",
        type: "signature",
        page: 2,
        x: 0.1,
        y: 0.2,
        width: 0.3,
        height: 0.05,
      },
    ],
  });
  assert.equal(fieldsBeforeSigners.isError, true);
  assert.match(fieldsBeforeSigners.text, /not a signer/);

  const signers = await call(sender, "set_signers", {
    envelopeId,
    signers: [
      { name: "Alex Seller", email: "alex@example.test", signOrder: 1 },
      { name: "Sam Sender", email: sender.email, signOrder: 2 },
    ],
  });
  assert.equal(signers.isError, false, signers.text);

  const fields = await call(sender, "set_fields", {
    envelopeId,
    fields: [
      {
        signerEmail: "ALEX@example.test",
        type: "signature",
        page: 2,
        x: 0.1,
        y: 0.2,
        width: 0.3,
        height: 0.05,
      },
      {
        signerEmail: "alex@example.test",
        type: "date",
        page: 2,
        x: 0.1,
        y: 0.27,
        width: 0.2,
        height: 0.03,
      },
      {
        signerEmail: sender.email,
        type: "signature",
        page: 2,
        x: 0.1,
        y: 0.5,
        width: 0.3,
        height: 0.05,
      },
      {
        signerEmail: sender.email,
        type: "date",
        page: 2,
        x: 0.1,
        y: 0.57,
        width: 0.2,
        height: 0.03,
      },
    ],
  });
  assert.equal(fields.isError, false, fields.text);
  assert.equal(fields.json().fieldsPlaced, 4);

  const unconfirmed = await call(sender, "send_envelope", { envelopeId });
  assert.equal(unconfirmed.isError, true);

  const sent = await call(sender, "send_envelope", {
    envelopeId,
    confirmOrdinaryBusinessAgreement: true,
    expiresInDays: 14,
    reminderIntervalDays: 3,
  });
  assert.equal(sent.isError, false, sent.text);
  assert.equal(sent.json().firstSignerNotified, "Alex Seller");

  const outbox = await readdir(path.join(workDir, "outbox"));
  assert.ok(outbox.length >= 1, "a signing invitation was emailed");

  const detail = await call(sender, "get_envelope", { envelopeId });
  const detailJson = detail.json() as {
    signers: { status: string }[];
    status: string;
  };
  assert.equal(detailJson.status, "sent");
  assert.deepEqual(
    detailJson.signers.map((signer) => signer.status),
    ["waiting", "pending"],
  );

  const listed = await call(sender, "list_envelopes", { status: "sent" });
  assert.ok(
    (JSON.parse(listed.text) as { envelopeId: string }[]).some(
      (item) => item.envelopeId === envelopeId,
    ),
  );

  const notFinished = await call(sender, "download_envelope", { envelopeId });
  assert.equal(notFinished.isError, true);

  const resend = await call(sender, "set_signers", {
    envelopeId,
    signers: [{ name: "Someone Else", email: "else@example.test" }],
  });
  assert.equal(
    resend.isError,
    true,
    "a sent envelope's signers cannot be changed",
  );

  const voided = await call(sender, "void_envelope", {
    envelopeId,
    reason: "Sent in a test.",
  });
  assert.equal(voided.isError, false, voided.text);
  assert.equal(
    (await call(sender, "get_envelope", { envelopeId })).json().status,
    "voided",
  );
});

test("one sender cannot see another sender's envelopes", async () => {
  const owner = (await findMcpSender(await createUser(true), database))!;
  const other = (await findMcpSender(await createUser(true), database))!;
  const created = await call(owner, "create_envelope", {
    title: "Private",
    filename: "p.pdf",
    pdfBase64,
  });
  const { envelopeId } = created.json() as { envelopeId: string };

  const peek = await call(other, "get_envelope", { envelopeId });
  assert.equal(peek.isError, true);
  assert.match(peek.text, /not found/i);
});
