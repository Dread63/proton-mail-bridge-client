import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/index.js";
import { defaultFromAddress } from "../dist/tools/compose.js";

import { closeTrackedIndexes } from "./helpers/close-indexes.mjs";

// A reply or forward with no `from` goes out from the address of the user's that the original was sent to.

const ADDRESS = "owner@example.com";
const ALIAS = "shop@example.com";
const detail = {
  id: "INBOX::1", folder: "INBOX", uid: 1, subject: "Numbers", from: [{ name: "Ann", address: "ann@example.com" }],
  to: [{ address: ALIAS }, { address: "dan@example.com" }], cc: [], bcc: [], replyTo: [], date: "2026-11-20T10:00:00.000Z",
  messageId: "<orig@example.com>", references: ["<Root@protonmail.internalid>"], text: "q".repeat(2000), body: "q".repeat(2000),
  attachments: [
    { id: "a1", part: "2", filename: "report.pdf", contentType: "application/pdf" },
    { id: "a2", part: "3", filename: "invite.ics", contentType: "text/calendar", isCalendarInvite: true, kind: "calendar" },
  ],
  isRead: true, isStarred: false, flags: [], labels: [],
};
const attachment = { filename: "note.txt", contentType: "text/plain", content: Buffer.from("hello").toString("base64") };

async function withServer(fn) {
  const dir = await mkdtemp(join(tmpdir(), "reply-from-alias-"));
  const conn = { host: "127.0.0.1", port: 9, secure: false, username: ADDRESS, password: "x" };
  const config = {
    smtp: conn, imap: conn, dataDir: dir, debug: false, cacheEnabled: true, analyticsEnabled: true, autoSync: false, syncInterval: 5,
    accounts: [{ address: ADDRESS, slug: "owner-example-com", imap: conn, smtp: conn, dataDir: dir }],
    runtime: { readOnly: false, allowSend: true, allowRemoteDraftSync: false, allowedActions: [], startupSync: false, autoSyncFolder: "INBOX", autoSyncFull: false,
      autoSyncLimitPerFolder: 25, idleWatchEnabled: false, idleMaxSeconds: 30, confirmDestructive: false, allowEmptyFolder: false, restrictOutboundToSelf: false,
      maxInlineBytes: 40960, opDelayMs: 0, sendDelaySeconds: 0 },
  };
  const { server, imapService, smtpService, draftStore } = createServer(config, { startBackgroundSync: false });
  imapService.getEmailById = async () => structuredClone(detail);
  imapService.getAttachmentForForward = async () => ({ filename: "report.pdf", contentType: "application/pdf", content: Buffer.from("%PDF").toString("base64") });
  imapService.searchEmails = async () => ({ emails: [], total: 0 });
  const sent = [];
  smtpService.sendEmail = async (payload) => { sent.push(payload); return { messageId: "<sent@example.com>", accepted: payload.to, rejected: [], response: "250 OK" }; };
  const client = new Client({ name: "t", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  try { await fn({ call, sent, draftStore }); } finally {
    await client.close(); await server.close(); await closeTrackedIndexes();
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}


async function withAliases(value, fn) {
  const saved = process.env.PROTONMAIL_ADDRESSES;
  if (value === undefined) delete process.env.PROTONMAIL_ADDRESSES; else process.env.PROTONMAIL_ADDRESSES = value;
  try { await fn(); } finally { if (saved === undefined) delete process.env.PROTONMAIL_ADDRESSES; else process.env.PROTONMAIL_ADDRESSES = saved; }
}

for (const [tool, args] of [
  ["reply_to_email", { emailId: "INBOX::1", body: "Thanks", confirmed: true }],
  ["reply_all_email", { emailId: "INBOX::1", body: "Thanks", confirmed: true }],
  ["forward_email", { emailId: "INBOX::1", to: "bob@example.com", confirmed: true }],
]) {
  test(`${tool}: mail sent to an alias in PROTONMAIL_ADDRESSES is answered from that alias`, () =>
    withAliases(`${ALIAS}, not-an-address`, () =>
      withServer(async ({ call, sent }) => {
        await call(tool, args);
        assert.equal(sent[0].from, ALIAS);
        assert.ok(![...sent[0].to, ...(sent[0].cc ?? [])].includes(ALIAS), "the alias is not a recipient of its own reply");
      })));
}

test("create_reply_draft stores the alias as the draft's sender", () =>
  withAliases(ALIAS, () =>
    withServer(async ({ call, draftStore }) => {
      const result = await call("create_reply_draft", { emailId: "INBOX::1", body: "Thanks" });
      const draft = await draftStore.getDraft(result.draft?.id ?? result.id ?? result.draftId);
      assert.equal(draft.from, ALIAS);
    })));

test("an explicit from wins, and without PROTONMAIL_ADDRESSES nothing changes", async () => {
  await withAliases(ALIAS, () =>
    withServer(async ({ call, sent }) => {
      await call("reply_to_email", { emailId: "INBOX::1", body: "Thanks", from: "other@example.com", confirmed: true });
      assert.equal(sent[0].from, "other@example.com");
    }));
  await withAliases(undefined, () =>
    withServer(async ({ call, sent }) => {
      await call("reply_to_email", { emailId: "INBOX::1", body: "Thanks", confirmed: true });
      assert.equal(sent[0].from, undefined);
    }));
});

test("defaultFromAddress: the login wins when it comes first; mail the user sent from an alias continues from it", () => {
  const mail = (from, to, cc = []) => ({ from: [{ address: from }], to: to.map((address) => ({ address })), cc: cc.map((address) => ({ address })) });
  assert.equal(defaultFromAddress(mail("ann@x.com", [ADDRESS, ALIAS]), ADDRESS, [ALIAS]), undefined);
  assert.equal(defaultFromAddress(mail("ann@x.com", ["list@x.com"], [ALIAS]), ADDRESS, [ALIAS]), ALIAS);
  assert.equal(defaultFromAddress(mail(ALIAS.toUpperCase(), ["bob@x.com"]), ADDRESS, [ALIAS]), ALIAS.toUpperCase());
  assert.equal(defaultFromAddress(mail("ann@x.com", ["bob@x.com"]), ADDRESS, [ALIAS]), undefined);
});
