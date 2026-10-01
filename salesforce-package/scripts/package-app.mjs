#!/usr/bin/env node
// Package this project's External Client App so users of other orgs can log in.
//
//   node scripts/package-app.mjs check   --dev-hub <alias>
//   node scripts/package-app.mjs prepare --dev-hub <alias> --namespace <prefix> [--app <ApiName>]
//   node scripts/package-app.mjs build   --dev-hub <alias> [--release]
//
// Runs the Salesforce CLI with *your* CLI login. It retrieves the app's
// metadata and builds package versions in the Dev Hub. It never deploys to,
// or deletes anything from, any org, and never retrieves the consumer secret.
// See ../README.md for the one-time setup these steps assume.

import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { ECA_SUFFIX, OAUTH_SUFFIX, installUrl, prepareApp, readTag, validNamespace } from "./eca.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROJECT = join(ROOT, "sfdx-project.json");
const SOURCE = join(ROOT, "force-app");

class Stop extends Error {}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const options = {};
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (!arg.startsWith("--")) throw new Stop(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (key === "release") options.release = true;
    else if (i + 1 < rest.length && !rest[i + 1].startsWith("--")) options[key] = rest[++i];
    else throw new Stop(`--${key} needs a value`);
  }
  return { command, options };
}

/** Run `sf ... --json`; return its `result`, or stop with the CLI's own message. */
function sf(args, { quiet = false } = {}) {
  const full = [...args, "--json"];
  const windows = process.platform === "win32";
  // Windows needs a shell to run sf.cmd; quote every argument for it.
  const argv = windows ? full.map((a) => `"${String(a).replace(/"/g, '\\"')}"`) : full;
  if (!quiet) console.log(`> sf ${args.join(" ")}`);
  const run = spawnSync("sf", argv, {
    cwd: ROOT,
    encoding: "utf8",
    shell: windows,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) throw new Stop(`Could not start the Salesforce CLI (${run.error.message}).`);
  const start = (run.stdout ?? "").indexOf("{");
  let output;
  try {
    output = JSON.parse(run.stdout.slice(start));
  } catch {
    const detail = `${run.stdout ?? ""}${run.stderr ?? ""}`.trim().split("\n").slice(-5).join("\n");
    throw new Stop(
      start < 0 && /not recognized|not found/i.test(detail)
        ? "The Salesforce CLI is not installed. Run: npm install --global @salesforce/cli"
        : `The Salesforce CLI did not return JSON:\n${detail}`,
    );
  }
  if (output.status !== 0) throw new Stop(`Salesforce CLI: ${output.message ?? output.name}`);
  return output.result;
}

function need(options, key, example) {
  if (!options[key]) throw new Stop(`Missing --${key} (for example --${key} ${example}).`);
  return options[key];
}

function devHubOrg(alias) {
  let org;
  try {
    org = sf(["org", "display", "--target-org", alias], { quiet: true });
  } catch (error) {
    if (!(error instanceof Stop) || !/No authorization information/i.test(error.message)) throw error;
    throw new Stop(
      `The Salesforce CLI is not logged in to ${alias}. Run this and log in as the Dev Hub org's user:\n` +
        `  sf org login web --alias ${alias} --set-default-dev-hub`,
    );
  }
  const listed = sf(["org", "list"], { quiet: true });
  const all = [...(listed.devHubs ?? []), ...(listed.nonScratchOrgs ?? []), ...(listed.other ?? [])];
  const entry = all.find((o) => o.username === org.username);
  return { id: org.id, username: org.username, isDevHub: Boolean(entry?.isDevHub) };
}

function files(dir, suffix, found = []) {
  if (!existsSync(dir)) return found;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files(path, suffix, found);
    else if (entry.name.endsWith(suffix)) found.push(path);
  }
  return found;
}

function appName(path) {
  return path.split(/[\\/]/).pop().slice(0, -ECA_SUFFIX.length);
}

function project() {
  return JSON.parse(readFileSync(PROJECT, "utf8"));
}

/** The one app in force-app with its OAuth settings. */
function localApp(choice) {
  const apps = files(SOURCE, ECA_SUFFIX);
  const names = apps.map(appName);
  if (!apps.length) throw new Stop("No External Client App in force-app. Run prepare first.");
  const app = choice ?? (names.length === 1 ? names[0] : null);
  if (!app || !names.includes(app)) {
    throw new Stop(`Choose the app with --app. Retrieved: ${names.join(", ")}`);
  }
  const ecaPath = apps[names.indexOf(app)];
  const oauthPaths = files(SOURCE, OAUTH_SUFFIX);
  const oauthPath = oauthPaths.find(
    (p) => readTag(readFileSync(p, "utf8"), "externalClientApplication") === app,
  );
  return { app, ecaPath, oauthPath, apps, oauthPaths };
}

function check(options) {
  const alias = need(options, "dev-hub", "inspector-devhub");
  const version = spawnSync("sf", ["--version"], { encoding: "utf8", shell: process.platform === "win32" });
  if (version.status !== 0) {
    throw new Stop("The Salesforce CLI is not installed. Run: npm install --global @salesforce/cli");
  }
  console.log(`Salesforce CLI: ${version.stdout.trim()}`);
  const org = devHubOrg(alias);
  console.log(`Org ${alias}: ${org.username} (${org.id})`);
  if (!org.isDevHub) {
    throw new Stop(
      `${alias} is not a Dev Hub. In that org: Setup > Dev Hub > Enable Dev Hub, and enable ` +
        "Unlocked Packages and Second-Generation Managed Packages. Then log in again with " +
        `sf org login web --alias ${alias} --set-default-dev-hub`,
    );
  }
  console.log("Dev Hub: yes. Next: prepare.");
}

function prepare(options) {
  const alias = need(options, "dev-hub", "inspector-devhub");
  const namespace = need(options, "namespace", "inspectorai");
  if (!validNamespace(namespace)) {
    throw new Stop(`"${namespace}" is not a namespace prefix (letters, digits, single underscores, 15 max).`);
  }
  const org = devHubOrg(alias);
  if (!org.isDevHub) throw new Stop(`${alias} is not a Dev Hub. Run check for the steps.`);

  sf(["project", "retrieve", "start", "--manifest", "manifest/eca.xml", "--target-org", alias]);
  const { app, ecaPath, oauthPath, apps, oauthPaths } = localApp(options.app);
  const ecaXml = readFileSync(ecaPath, "utf8");
  const oauthXml = oauthPath ? readFileSync(oauthPath, "utf8") : null;
  const { problems, changes, eca } = prepareApp({ app, ecaXml, oauthXml, devHubOrgId: org.id });
  if (problems.length) {
    throw new Stop(`${app} cannot be packaged yet; nothing was changed:\n- ${problems.join("\n- ")}`);
  }

  writeFileSync(ecaPath, eca);
  // Only this app goes in the package; other retrieved apps are local copies.
  for (const path of [...apps, ...oauthPaths]) {
    if (path !== ecaPath && path !== oauthPath) rmSync(path);
  }
  const config = project();
  config.namespace = namespace;
  writeFileSync(PROJECT, `${JSON.stringify(config, null, 2)}\n`);

  console.log(`\nReady to package ${app} (namespace ${namespace}).`);
  for (const change of changes) console.log(`  changed: ${change}`);
  console.log(`  ${relative(ROOT, ecaPath)}\n  ${relative(ROOT, oauthPath)}`);
  console.log("\nNext: node scripts/package-app.mjs build --dev-hub " + alias + " --release");
}

function build(options) {
  const alias = need(options, "dev-hub", "inspector-devhub");
  const config = project();
  if (!validNamespace(config.namespace)) throw new Stop("No namespace in sfdx-project.json. Run prepare first.");
  const org = devHubOrg(alias);
  const { app, ecaPath, oauthPath } = localApp(options.app);
  const ecaXml = readFileSync(ecaPath, "utf8");
  const { problems, changes } = prepareApp({
    app,
    ecaXml,
    oauthXml: oauthPath ? readFileSync(oauthPath, "utf8") : null,
    devHubOrgId: org.id,
  });
  if (problems.length || changes.length) {
    throw new Stop(`Run prepare again first:\n- ${[...problems, ...changes].join("\n- ")}`);
  }

  const name = config.packageDirectories[0].package;
  if (!config.packageAliases?.[name]) {
    sf(["package", "create", "--name", name, "--package-type", "Managed", "--path", "force-app",
      "--target-dev-hub", alias]);
  }
  console.log("Building a package version; this usually takes a few minutes.");
  const version = sf(["package", "version", "create", "--package", name, "--installation-key-bypass",
    "--code-coverage", "--wait", "60", "--target-dev-hub", alias]);
  const versionId = version.SubscriberPackageVersionId;
  if (!versionId) throw new Stop(`The version did not finish: ${JSON.stringify(version)}`);

  if (options.release) {
    sf(["package", "version", "promote", "--package", versionId, "--no-prompt", "--target-dev-hub", alias]);
    console.log(`\nReleased ${name} (${versionId}).`);
    console.log(`Install link:\n  ${installUrl(versionId)}`);
    console.log(`\nIn agent-backend/.env set:\n  AGENT_SALESFORCE_PACKAGE_INSTALL_URL=${installUrl(versionId)}`);
  } else {
    console.log(`\nBeta ${name} (${versionId}). Salesforce installs beta versions only in test orgs:`);
    console.log(`  ${installUrl(versionId, true)}`);
    console.log("For production and Developer Edition orgs, build again with --release.");
  }
}

try {
  const { command, options } = parseArgs(process.argv.slice(2));
  const run = { check, prepare, build }[command];
  if (!run) throw new Stop("Commands: check, prepare, build. See README.md.");
  run(options);
} catch (error) {
  if (!(error instanceof Stop)) throw error;
  console.error(`\n${error.message}`);
  process.exit(1);
}
