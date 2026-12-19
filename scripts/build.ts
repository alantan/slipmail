// Builds a provider-locked binary. Inputs come from the build environment only:
//   IMAP_HOST (required), IMAP_PORT (default 993), MAILBOX_ADDRESS (required), SCRATCH_DIR (required, absolute)
//   optional folder overrides: FOLDER_SENT, FOLDER_DRAFTS, FOLDER_ARCHIVE; OUT (default dist/slipmail)
//   ACCOUNT_NAME (default "default"): the name of the account above, which is the default account.
//   EXTRA_ACCOUNTS (optional): comma-separated names of more accounts. For each NAME, the same settings
//   are read with the upper-case NAME_ prefix (NAME_IMAP_HOST, NAME_IMAP_PORT, NAME_MAILBOX_ADDRESS,
//   NAME_FOLDER_*); its scratch dir is SCRATCH_DIR/NAME. Every account's host:port is baked in.
// The values become literals in a generated entry point and baked --allow-* flags. The resulting
// binary reads none of them from its own environment or arguments.

import { ACCOUNT_NAME } from "../src/config.ts";
import { validAddress } from "../src/mime_out.ts";

const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/;
// Deliberately narrow: commas would split --allow-read=a,b into several paths.
const SAFE_PATH = /^\/[A-Za-z0-9._\/+@-]*$/;

interface AccountSettings {
  host: string;
  port: number;
  mailbox: string;
  overrides: Record<string, string>;
}

/** Reads one account's settings; `prefix` is "" for the default account, else "NAME_". */
function resolveAccount(env: (k: string) => string | undefined, prefix: string): AccountSettings {
  const host = (env(`${prefix}IMAP_HOST`) ?? "").toLowerCase();
  if (!HOST.test(host)) throw new Error(`${prefix}IMAP_HOST must be a plain hostname`);
  const portStr = env(`${prefix}IMAP_PORT`) ?? "993";
  const port = Number(portStr);
  if (!/^\d{1,5}$/.test(portStr) || port < 1 || port > 65535) {
    throw new Error(`${prefix}IMAP_PORT must be 1-65535`);
  }
  const mailbox = env(`${prefix}MAILBOX_ADDRESS`) ?? "";
  if (!validAddress(mailbox)) throw new Error(`${prefix}MAILBOX_ADDRESS is not a valid address`);
  const overrides: Record<string, string> = {};
  for (
    const [k, v] of [["sent", "FOLDER_SENT"], ["drafts", "FOLDER_DRAFTS"], ["archive", "FOLDER_ARCHIVE"]]
  ) {
    const name = `${prefix}${v}`;
    const val = env(name);
    if (val) {
      // deno-lint-ignore no-control-regex
      if (/[\u0000-\u001f"\\]/.test(val)) throw new Error(`${name} contains unsupported characters`);
      if (/[^\x20-\x7e]/.test(val)) {
        throw new Error(
          `${name} must be ASCII: give the server's raw folder name (modified UTF-7 for non-ASCII names)`,
        );
      }
      overrides[k] = val;
    }
  }
  return { host, port, mailbox, overrides };
}

export function resolveBuildConfig(env: (k: string) => string | undefined) {
  const { host, port, mailbox, overrides } = resolveAccount(env, "");
  const scratchDir = (env("SCRATCH_DIR") ?? "").replace(/\/+$/, "");
  // Empty, "." and ".." segments would normalise to a different directory (e.g. "/." is the root).
  const badSegment = scratchDir.split("/").slice(1).some((s) => s === "" || s === "." || s === "..");
  if (!SAFE_PATH.test(scratchDir) || scratchDir === "" || scratchDir.includes("..") || badSegment) {
    throw new Error(
      "SCRATCH_DIR must be an absolute path using only [A-Za-z0-9._/+@-], without '..', '.' or empty segments",
    );
  }
  const accountName = env("ACCOUNT_NAME") || "default";
  if (!ACCOUNT_NAME.test(accountName)) throw new Error("ACCOUNT_NAME must match [a-z][a-z0-9]{0,19}");
  const extras: Array<AccountSettings & { name: string }> = [];
  const seen = new Set([accountName]);
  for (const raw of (env("EXTRA_ACCOUNTS") ?? "").split(",")) {
    const name = raw.trim();
    if (!name) continue;
    if (!ACCOUNT_NAME.test(name)) throw new Error("EXTRA_ACCOUNTS names must match [a-z][a-z0-9]{0,19}");
    if (seen.has(name)) throw new Error(`account name ${name} is used twice`);
    seen.add(name);
    extras.push({ name, ...resolveAccount(env, `${name.toUpperCase()}_`) });
  }
  // Unique host:port pairs in order; these are the only network endpoints the binary may reach.
  const endpoints = [...new Set([`${host}:${port}`, ...extras.map((a) => `${a.host}:${a.port}`)])];
  return { host, port, mailbox, scratchDir, overrides, accountName, extras, endpoints };
}

function accountsSource(c: ReturnType<typeof resolveBuildConfig>): string {
  const all = [
    {
      name: c.accountName,
      host: c.host,
      port: c.port,
      mailbox: c.mailbox,
      overrides: c.overrides,
      dir: c.scratchDir,
    },
    ...c.extras.map((a) => ({ ...a, dir: `${c.scratchDir}/${a.name}` })),
  ];
  return all.map((a) =>
    `    ${JSON.stringify(a.name)}: {
      host: ${JSON.stringify(a.host)},
      port: ${a.port},
      mailbox: ${JSON.stringify(a.mailbox)},
      scratchDir: ${JSON.stringify(a.dir)},
      folderOverrides: ${JSON.stringify(a.overrides)},
      limits: DEFAULT_LIMITS,
    },`
  ).join("\n");
}

/** The generated entry point. A single-account build gets a plain BrokerConfig, exactly as before. */
export function entrySource(c: ReturnType<typeof resolveBuildConfig>): string {
  const single = c.extras.length === 0;
  const configSource = single
    ? `const config: BrokerConfig = {
  host: ${JSON.stringify(c.host)},
  port: ${c.port},
  mailbox: ${JSON.stringify(c.mailbox)},
  scratchDir: ${JSON.stringify(c.scratchDir)},
  folderOverrides: ${JSON.stringify(c.overrides)},
  limits: DEFAULT_LIMITS,
};`
    : `const config: AccountTable = {
  defaultAccount: ${JSON.stringify(c.accountName)},
  accounts: {
${accountsSource(c)}
  },
};`;
  return `// GENERATED by scripts/build.ts - do not edit or commit.
import { ${single ? "type BrokerConfig" : "type AccountTable"}, DEFAULT_LIMITS } from "../src/config.ts";
import { readCapped, run } from "../src/cli.ts";
import { KeychainStore } from "../src/secrets.ts";

${configSource}

const code = await run(Deno.args, config, {
  secrets: new KeychainStore("slipmail"),
  readStdin: (max) => readCapped(Deno.stdin.readable, max),
  readFile: async (path, max) => readCapped((await Deno.open(path)).readable, max, "batch file"),
  write: (json) => console.log(json),
});
Deno.exit(code);
`;
}

if (import.meta.main) {
  const c = resolveBuildConfig((k) => Deno.env.get(k));
  const out = Deno.env.get("OUT") ?? "dist/slipmail";
  await Deno.mkdir("dist", { recursive: true });
  await Deno.writeTextFile("dist/entry.ts", entrySource(c));
  const flags = [
    `--allow-net=${c.endpoints.join(",")}`,
    // Remote-import permission defaults to a list of public CDNs; pin it to the same endpoints.
    `--allow-import=${c.endpoints.join(",")}`,
    "--allow-run=/usr/bin/security",
    `--allow-read=${c.scratchDir}`,
    `--allow-write=${c.scratchDir}`,
    "--no-prompt",
  ];
  const res = await new Deno.Command("deno", {
    args: ["compile", "--config", "deno.json", ...flags, "-o", out, "dist/entry.ts"],
    stdout: "inherit",
    stderr: "inherit",
  }).output();
  if (!res.success) Deno.exit(1);
  await Deno.writeTextFile(
    "dist/build-manifest.json",
    JSON.stringify(
      {
        out,
        host: c.host,
        port: c.port,
        scratchDir: c.scratchDir,
        endpoints: c.endpoints,
        accounts: [
          { name: c.accountName, mailbox: c.mailbox, host: c.host, port: c.port },
          ...c.extras.map((a) => ({ name: a.name, mailbox: a.mailbox, host: a.host, port: a.port })),
        ],
        flags,
      },
      null,
      2,
    ),
  );
  console.log(
    `built ${out} for ${c.endpoints.join(", ")} (accounts: ${
      [
        c.accountName,
        ...c.extras.map((a) => a.name),
      ].join(", ")
    })`,
  );
}
