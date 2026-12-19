import { assertEquals, assertThrows } from "@std/assert";
import { run, selectAccount } from "../src/cli.ts";
import { type AccountTable, type BrokerConfig, DEFAULT_LIMITS } from "../src/config.ts";
import { OpError } from "../src/session.ts";
import { entrySource, resolveBuildConfig } from "../scripts/build.ts";
import { checkPermissions } from "../scripts/security_check.ts";
import { FakeSecrets } from "./support/ctx.ts";
import { rfc822, standardFolders, startHarness, USER } from "./support/harness.ts";

const base = (over: Partial<BrokerConfig> = {}): BrokerConfig => ({
  host: "imap.example.test",
  port: 993,
  mailbox: "a@example.test",
  scratchDir: "/var/tmp/slipmail",
  limits: DEFAULT_LIMITS,
  ...over,
});
const table: AccountTable = {
  defaultAccount: "first",
  accounts: {
    first: base(),
    second: base({ mailbox: "b@example.test", scratchDir: "/var/tmp/slipmail/second" }),
  },
};

Deno.test("selectAccount: default without --account, named with a leading --account", () => {
  const d = selectAccount(["list-new", "--after-uid", "0"], table);
  assertEquals([d.account, d.config.mailbox, d.argv], ["first", "a@example.test", [
    "list-new",
    "--after-uid",
    "0",
  ]]);
  const n = selectAccount(["--account", "second", "fetch", "3"], table);
  assertEquals([n.account, n.config.mailbox, n.argv], ["second", "b@example.test", ["fetch", "3"]]);
});

Deno.test("selectAccount: unknown, missing, malformed and prototype names are usage errors", () => {
  for (
    const argv of [
      ["--account"],
      ["--account", "third", "fetch", "1"],
      ["--account", "Second", "fetch", "1"],
      ["--account", "--after-uid", "0"],
      ["--account", "constructor", "fetch", "1"],
      ["--account", "toString", "fetch", "1"],
    ]
  ) {
    const e = assertThrows(() => selectAccount(argv, table), OpError);
    assertEquals(e.code, "usage", JSON.stringify(argv));
  }
});

function capture() {
  const writes: string[] = [];
  return {
    writes,
    deps: (secrets: FakeSecrets) => ({
      secrets,
      readStdin: () => Promise.resolve(new Uint8Array(0)),
      readFile: () => Promise.reject(new Deno.errors.NotFound()),
      write: (j: string) => writes.push(j),
    }),
  };
}

Deno.test("run: --account selects that mailbox and the result names the account", async () => {
  const h = await startHarness(
    standardFolders([{ raw: rfc822({ From: "x@example.com", Subject: "s" }, "b\n") }]),
  );
  try {
    const live = (mailbox: string): BrokerConfig =>
      base({ host: "127.0.0.1", port: h.server.port, mailbox, ca: h.ca });
    const t: AccountTable = {
      defaultAccount: "first",
      accounts: { first: live("someone-else@example.test"), second: live(USER) },
    };
    const secrets = new FakeSecrets();
    const c = capture();
    const code = await run(["--account", "second", "list-new", "--after-uid", "0"], t, c.deps(secrets));
    assertEquals(code, 0);
    const doc = JSON.parse(c.writes[0]);
    assertEquals([doc.ok, doc.account, doc.messages.length], [true, "second", 1]);
    assertEquals(secrets.calls, [USER]);
  } finally {
    await h.close();
  }
});

Deno.test("run: a bad --account is one usage document, exit 2, and no password lookup", async () => {
  const secrets = new FakeSecrets();
  const c = capture();
  const code = await run(["--account", "nope", "list-new", "--after-uid", "0"], table, c.deps(secrets));
  assertEquals(code, 2);
  assertEquals(c.writes.length, 1);
  assertEquals(JSON.parse(c.writes[0]).error.code, "usage");
  assertEquals(secrets.calls, []);
});

Deno.test("run: --account after the command is refused", async () => {
  const c = capture();
  const code = await run(
    ["list-new", "--account", "second", "--after-uid", "0"],
    table,
    c.deps(new FakeSecrets()),
  );
  assertEquals(code, 2);
});

Deno.test("run: a single BrokerConfig keeps the old output (no account field) and refuses --account", async () => {
  const c = capture();
  const code = await run(
    ["--account", "first", "list-new", "--after-uid", "0"],
    base(),
    c.deps(new FakeSecrets()),
  );
  assertEquals(code, 2);
  assertEquals("account" in JSON.parse(c.writes[0]), false);
});

const env = (o: Record<string, string | undefined>) => (k: string) => o[k];
const ok = {
  IMAP_HOST: "imap.example.test",
  MAILBOX_ADDRESS: "a@example.test",
  SCRATCH_DIR: "/var/tmp/slipmail",
};

Deno.test("build: extra accounts are read with their NAME_ prefix; endpoints are unique", () => {
  const c = resolveBuildConfig(env({
    ...ok,
    ACCOUNT_NAME: "first",
    EXTRA_ACCOUNTS: "second, third",
    SECOND_IMAP_HOST: "imap.example.test",
    SECOND_MAILBOX_ADDRESS: "b@example.test",
    SECOND_FOLDER_DRAFTS: "Entw",
    THIRD_IMAP_HOST: "mail.example.test",
    THIRD_IMAP_PORT: "1993",
    THIRD_MAILBOX_ADDRESS: "c@example.test",
  }));
  assertEquals(c.accountName, "first");
  assertEquals(c.extras.map((a) => [a.name, a.host, a.port, a.mailbox]), [
    ["second", "imap.example.test", 993, "b@example.test"],
    ["third", "mail.example.test", 1993, "c@example.test"],
  ]);
  assertEquals(c.extras[0].overrides, { drafts: "Entw" });
  assertEquals(c.endpoints, ["imap.example.test:993", "mail.example.test:1993"]);
});

Deno.test("build: defaults to one account named default", () => {
  const c = resolveBuildConfig(env(ok));
  assertEquals([c.accountName, c.extras.length, c.endpoints], ["default", 0, ["imap.example.test:993"]]);
});

Deno.test("build: bad account names and settings are refused", () => {
  for (
    const bad of [
      { ACCOUNT_NAME: "Bad" },
      { EXTRA_ACCOUNTS: "two words" },
      { EXTRA_ACCOUNTS: "default" },
      { EXTRA_ACCOUNTS: "x,x", X_IMAP_HOST: "h.example.test", X_MAILBOX_ADDRESS: "x@example.test" },
      { EXTRA_ACCOUNTS: "x" },
      { EXTRA_ACCOUNTS: "x", X_IMAP_HOST: "a,b", X_MAILBOX_ADDRESS: "x@example.test" },
      { EXTRA_ACCOUNTS: "x", X_IMAP_HOST: "h.example.test", X_MAILBOX_ADDRESS: "nope" },
      {
        EXTRA_ACCOUNTS: "x",
        X_IMAP_HOST: "h.example.test",
        X_MAILBOX_ADDRESS: "x@example.test",
        X_IMAP_PORT: "0",
      },
    ]
  ) {
    assertThrows(
      () => resolveBuildConfig(env({ ...ok, ...bad })),
      Error,
      undefined,
      JSON.stringify(bad),
    );
  }
});

Deno.test("security check: multi-endpoint manifests must match the baked set exactly", () => {
  const perms = (net: string[]) => ({
    permissions: {
      allow_env: null,
      allow_net: net,
      allow_ffi: null,
      allow_read: ["/var/tmp/slipmail"],
      allow_run: ["/usr/bin/security"],
      allow_sys: null,
      allow_write: ["/var/tmp/slipmail"],
      allow_import: net,
      prompt: false,
    },
  });
  const m = {
    out: "dist/slipmail",
    host: "imap.example.test",
    port: 993,
    scratchDir: "/var/tmp/slipmail",
    endpoints: ["imap.example.test:993", "mail.example.test:1993"],
  };
  assertEquals(checkPermissions(perms(m.endpoints), m), []);
  assertEquals(checkPermissions(perms(["imap.example.test:993"]), m).length > 0, true);
  assertEquals(checkPermissions(perms([...m.endpoints, "evil.example.test:25"]), m).length > 0, true);
});

Deno.test("selectAccount: a default name that is not an own key is refused (no prototype lookup)", () => {
  const t = { defaultAccount: "constructor", accounts: { first: base() } } as AccountTable;
  const e = assertThrows(() => selectAccount(["fetch", "1"], t), OpError);
  assertEquals(e.code, "usage");
});

Deno.test("run: without --account the default account is used and named", async () => {
  const h = await startHarness(
    standardFolders([{ raw: rfc822({ From: "x@example.com", Subject: "s" }, "b\n") }]),
  );
  try {
    const live = (mailbox: string): BrokerConfig =>
      base({ host: "127.0.0.1", port: h.server.port, mailbox, ca: h.ca });
    const t: AccountTable = {
      defaultAccount: "first",
      accounts: { first: live(USER), second: live("someone-else@example.test") },
    };
    const secrets = new FakeSecrets();
    const c = capture();
    assertEquals(await run(["list-new", "--after-uid", "0"], t, c.deps(secrets)), 0);
    assertEquals(JSON.parse(c.writes[0]).account, "first");
    assertEquals(secrets.calls, [USER]);
  } finally {
    await h.close();
  }
});

Deno.test("run: an extra account's --batch must be inside its own scratch dir", async () => {
  const c = capture();
  const code = await run(
    ["--account", "second", "save-draft", "--batch", "/var/tmp/slipmail/batch.jsonl"],
    table,
    c.deps(new FakeSecrets()),
  );
  assertEquals(code, 2);
  assertEquals(JSON.parse(c.writes[0]).error.code, "usage");
  // The same file under the account's own dir passes the path check (and then fails to read: no file).
  const c2 = capture();
  await run(
    ["--account", "second", "save-draft", "--batch", "/var/tmp/slipmail/second/batch.jsonl"],
    table,
    c2.deps(new FakeSecrets()),
  );
  assertEquals(JSON.parse(c2.writes[0]).error.message, "cannot read batch file");
});

Deno.test("build: host names are lower-cased so endpoints dedupe", () => {
  const c = resolveBuildConfig(env({
    ...ok,
    IMAP_HOST: "IMAP.Example.Test",
    EXTRA_ACCOUNTS: "x",
    X_IMAP_HOST: "imap.example.test",
    X_MAILBOX_ADDRESS: "x@example.test",
  }));
  assertEquals(c.endpoints, ["imap.example.test:993"]);
});

Deno.test("entrySource: single account emits a plain BrokerConfig; extras emit an AccountTable", () => {
  const single = entrySource(resolveBuildConfig(env(ok)));
  assertEquals(single.includes("const config: BrokerConfig"), true);
  assertEquals(single.includes("AccountTable"), false);
  assertEquals(single.includes("defaultAccount"), false);
  const multi = entrySource(resolveBuildConfig(env({
    ...ok,
    ACCOUNT_NAME: "first",
    EXTRA_ACCOUNTS: "second",
    SECOND_IMAP_HOST: "imap.example.test",
    SECOND_MAILBOX_ADDRESS: "b@example.test",
  })));
  assertEquals(multi.includes("const config: AccountTable"), true);
  assertEquals(multi.includes('defaultAccount: "first"'), true);
  assertEquals(multi.includes('scratchDir: "/var/tmp/slipmail/second"'), true);
});
