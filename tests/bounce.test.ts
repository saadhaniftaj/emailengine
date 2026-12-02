import test from "node:test";
import assert from "node:assert";
import {
  Ctx, norm, get, set,
  scheduleNew, sendOne, sendLatest, scanReplies, mark
} from "../lib/engine";
import { State, GlobalCfg } from "../lib/config";

function makeCtx(rows: string[][]): Ctx {
  const header = [
    "Name", "Email", "Company", "Location", "Status",
    "Reply Status", "Due At", "Follow-ups Sent", "Last Sent At", "Notes"
  ];
  const col: Record<string, number> = {};
  header.forEach((h, i) => { col[norm(h)] = i; });
  return {
    p: { id: "market-research", tab: "Market Research", label: "Market Research" },
    cfg: {
      paused: false,
      delays: [24, 48, 168],
      templates: [
        { subject: "Intro", body: "Hello {{FirstName}}" },
        { subject: "Follow up 1", body: "Checking in {{FirstName}}" }
      ],
      startH: 0,
      endH: 24,
      cap: 75,
      startRow: 0,
    },
    tab: "Market Research",
    gid: 0,
    col,
    header,
    rows: [header, ...rows],
    writes: [],
    colors: [],
  };
}

function makeState(bouncedEmails: string[] = []): State {
  return {
    nextAllowed: 0,
    stamps: [],
    seen: [],
    rrIndex: 0,
    lastCompany: "",
    companyLast: {},
    bouncedEmails: [...bouncedEmails],
  };
}

const mockGlobal: GlobalCfg = {
  paused: false,
  senderName: "Sohail Anwar",
  fromAddress: "sohail@sourcepivot.co",
  signatureHtml: "",
  dc: "com",
  cap: 150,
  minGap: 1,
  maxGap: 5,
  breakChance: 0,
};

test("scheduleNew: strictly ignores and clears Due At on leads marked Bounced (any case)", () => {
  const ctx = makeCtx([
    ["John Doe", "john@bounced.com", "Acme Corp", "US", "Bounced", "", "2026-11-28T10:00:00Z", "0", "", ""],
    ["Jane Smith", "jane@bounced.com", "Beta Inc", "US", "bounced", "", "2026-11-28T10:00:00Z", "0", "", ""],
    ["Bob Builder", "bob@active.com", "Builder Co", "US", "Not Sent", "", "", "0", "", ""]
  ]);
  const state = makeState();

  const fresh = scheduleNew(ctx, state);

  // John & Jane must NOT be in fresh scheduled rows
  assert.strictEqual(get(ctx, 1, "Status"), "Bounced");
  assert.strictEqual(get(ctx, 1, "Due At"), "", "Due At must be wiped for John");
  assert.strictEqual(get(ctx, 2, "Status"), "Bounced");
  assert.strictEqual(get(ctx, 2, "Due At"), "", "Due At must be wiped for Jane");

  // Bob is normal and should be queued
  assert.strictEqual(get(ctx, 3, "Status"), "Not Sent");
  assert.deepStrictEqual(fresh, [3]);
});

test("scheduleNew: cross-pipeline bounce registry blocks lead and clears Due At", () => {
  const ctx = makeCtx([
    ["Alice Wonderland", "alice@deadmail.com", "Wonderland", "US", "Not Sent", "", "2026-11-28T10:00:00Z", "0", "", ""]
  ]);
  // alice already bounced in another pipeline previously
  const state = makeState(["alice@deadmail.com"]);

  const fresh = scheduleNew(ctx, state);

  assert.strictEqual(fresh.length, 0, "Alice must not be queued");
  assert.strictEqual(get(ctx, 1, "Status"), "Bounced", "Status must be forced to Bounced");
  assert.strictEqual(get(ctx, 1, "Due At"), "", "Due At must be wiped");
});

test("sendOne: hard safety guard refuses to send email or follow-up to bounced lead", async () => {
  const ctx = makeCtx([
    ["Bounced Lead", "dead@target.com", "Dead Target", "US", "Bounced", "BOUNCED", "2026-11-28T10:00:00Z", "1", "", ""]
  ]);
  const state = makeState();

  let zohoCalled = false;
  const mockZoho: any = {
    send: async () => { zohoCalled = true; throw new Error("Zoho.send should NEVER be called for bounced lead!"); },
    reply: async () => { zohoCalled = true; throw new Error("Zoho.reply should NEVER be called for bounced lead!"); }
  };

  const res = await sendOne(ctx, 1, mockZoho, mockGlobal, state);

  assert.strictEqual(zohoCalled, false, "Zoho must never be called");
  assert.match(res, /skipped bounced email/i);
  assert.strictEqual(get(ctx, 1, "Due At"), "", "Due At must remain cleared");
});

test("sendLatest ('Send one now'): skips latest entry if it bounced", async () => {
  const ctx = makeCtx([
    ["Earlier Lead", "earlier@co.com", "Earlier Co", "US", "Sent", "", "", "0", "", ""],
    ["Latest Lead", "latest@bounced.com", "Latest Co", "US", "Bounced", "", "", "0", "", ""]
  ]);
  const state = makeState();
  const mockZoho: any = {
    send: async () => { throw new Error("Should not be called"); }
  };

  const res = await sendLatest([ctx], mockZoho, mockGlobal, state);

  assert.match(res, /has bounced, skipped/i);
  assert.strictEqual(get(ctx, 2, "Status"), "Bounced");
});

test("scanReplies: catches NDR bounce notice, marks lead Bounced, clears Due At, records in state", async () => {
  const ctx = makeCtx([
    ["Prospect", "invaliduser@client.com", "Client Co", "US", "Awaiting Reply", "", "2026-11-28T15:00:00Z", "0", "2026-11-27T10:00:00Z", ""]
  ]);
  const state = makeState();

  const mockZoho: any = {
    inbox: async () => [
      {
        messageId: "bounce_msg_101",
        fromAddress: "MAILER-DAEMON@mail.zoho.com",
        subject: "Mail delivery failed: returning message to sender",
        summary: "This message was created automatically by mail delivery software.",
        receivedTime: String(Date.now()),
      }
    ],
    content: async () => "Diagnostic-Code: smtp; 550 5.1.1 <invaliduser@client.com>: Recipient address rejected: User unknown"
  };

  await scanReplies([ctx], mockZoho, state, 7);

  assert.strictEqual(get(ctx, 1, "Status"), "Bounced");
  assert.strictEqual(get(ctx, 1, "Reply Status"), "BOUNCED");
  assert.strictEqual(get(ctx, 1, "Due At"), "", "Due At must be wiped");
  assert.ok(state.bouncedEmails.includes("invaliduser@client.com"), "invaliduser@client.com must be in state.bouncedEmails");
});

test("tick candidate loop: lead with status Bounced and existing Due At is strictly ineligible for follow-up", () => {
  const ctx = makeCtx([
    ["Bounced User", "dead@company.com", "Company X", "US", "Bounced", "", "2026-11-20T10:00:00Z", "1", "2026-11-19T10:00:00Z", ""]
  ]);
  const state = makeState();

  // Run scheduleNew first
  scheduleNew(ctx, state);

  // Status must be Bounced and Due At must be wiped
  assert.strictEqual(get(ctx, 1, "Status"), "Bounced");
  assert.strictEqual(get(ctx, 1, "Due At"), "", "Due At must be empty");
});

test("cross-pipeline bounce safety: bounce in Market Research blocks follow-up in Consultancy", () => {
  const mrCtx = makeCtx([
    ["Lead", "shared@bounced.com", "Target Corp", "US", "Bounced", "BOUNCED", "", "1", "", ""]
  ]);
  const consultCtx = makeCtx([
    ["Lead Consult", "shared@bounced.com", "Target Corp", "US", "Awaiting Reply", "", "2026-11-20T10:00:00Z", "1", "", ""]
  ]);
  // Populate state with shared@bounced.com from the bounce
  const state = makeState(["shared@bounced.com"]);

  scheduleNew(consultCtx, state);

  assert.strictEqual(get(consultCtx, 1, "Status"), "Bounced", "Consultancy row must be marked Bounced");
  assert.strictEqual(get(consultCtx, 1, "Due At"), "", "Due At must be wiped in Consultancy");
});

import { followupWindowOk } from "../lib/engine";
test("follow-ups only in receiver's local business hours", () => {
  // 2026-12-02 (Wed). 14:00 UTC = 14:00 London, 09:00 New York, 18:00 Dubai
  const t = new Date("2026-12-02T14:00:00Z");
  assert.equal(followupWindowOk(t, "UK", 0, 24), true);
  assert.equal(followupWindowOk(t, "United States", 0, 24), true);
  assert.equal(followupWindowOk(t, "UAE", 0, 24), false);
  const night = new Date("2026-12-02T02:00:00Z"); // 02:00 London
  assert.equal(followupWindowOk(night, "UK", 0, 24), false);
  const sat = new Date("2026-12-05T14:00:00Z");
  assert.equal(followupWindowOk(sat, "UK", 0, 24), false);
});
