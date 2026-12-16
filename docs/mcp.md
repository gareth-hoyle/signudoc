# Connect an AI assistant (MCP)

SignuDoc can act as a [Model Context Protocol](https://modelcontextprotocol.io) server, so an AI assistant such as Claude can prepare and send documents for signature for you: upload a PDF, add the signers, place the fields, send it, check who has signed and download the finished copy.

Nobody signs through the connector. Every signer, you included, signs from the link in their email, exactly as with a document sent from the web app. Everything the connector does is recorded in the envelope's audit trail like any other send.

The connector is **off** until you turn it on.

## Turn it on

1. Make a long random key, at least 32 characters. For example:

   ```sh
   openssl rand -base64 48 | tr -d '/+=' | cut -c1-48
   ```

2. Add two environment variables to your install (on Vercel: Project, Settings, Environment Variables), then redeploy:

   | Variable                  | Value                                                                                   |
   | ------------------------- | --------------------------------------------------------------------------------------- |
   | `SIGNUDOC_MCP_KEY`        | The key from step 1                                                                     |
   | `SIGNUDOC_MCP_USER_EMAIL` | The email of the SignuDoc account the assistant sends as. It must be a verified sender. |

3. The connector's address is your install's address followed by `/api/mcp/` and the key:

   ```
   https://sign.example.com/api/mcp/<your key>
   ```

4. Add that address to your AI assistant as a remote MCP server. In Claude, go to Settings, Connectors, Add custom connector, and paste the address.

Treat the address like a password: anyone who has it can send documents as that account. To revoke it, change or remove `SIGNUDOC_MCP_KEY` and redeploy. A wrong key gets the same "not found" answer as a turned-off connector, and each attempt is logged.

## What the assistant can do

| Tool                | What it does                                                                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `list_envelopes`    | Lists your envelopes and their status, optionally filtered                                                                                      |
| `get_envelope`      | Shows one envelope: signers, who has signed, deadline and timeline                                                                              |
| `create_envelope`   | Uploads a PDF (up to 3 MB) and makes a draft                                                                                                    |
| `set_signers`       | Sets the signers, in order, and anyone who gets a copy                                                                                          |
| `set_fields`        | Places signature, date, name, text and other fields                                                                                             |
| `send_envelope`     | Sends the draft. The assistant must confirm it is an ordinary business agreement allowed under [/electronic-signatures](/electronic-signatures) |
| `void_envelope`     | Cancels an envelope that is out for signature, with a reason                                                                                    |
| `download_envelope` | Returns the signed PDF or its audit certificate                                                                                                 |

Field positions are fractions of the page, from 0 to 1, measured from the page's **top-left** corner: `x` and `y` are the field's top-left corner, `width` and `height` its size. `create_envelope` returns each page's size in points, which helps an assistant convert positions it measured on the PDF.

## Limits

- One account per install: every call acts as `SIGNUDOC_MCP_USER_EMAIL`, with that account's documents only.
- 120 calls per 10 minutes, on top of the app's own limits on drafts and sends.
- PDFs up to 3 MB in, files up to 8 MB out. Larger documents go through the web app.
- Stateless JSON responses only: no server-sent event stream, and no resources or prompts, only tools.
