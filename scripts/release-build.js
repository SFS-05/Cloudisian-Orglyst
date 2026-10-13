/* eslint-env node */
// This script makes Release builds of Orglyst (the package uploaded to the browser stores).
// Dev builds use a different method: the addon/ folder is loaded unpacked.
// This script must be run through "npm run" so the PATH includes NPM dependencies.
// ORGLYST_AGENT=on keeps the Agent in the build (only once its backend is hosted for users).

(function() {
  "use strict";

  const fs = require("fs-extra");
  const {replaceInFileSync} = require("replace-in-file");
  const zipdir = require("zip-dir");

  let browserType = process.argv[2];

  fs.emptyDirSync(`target/${browserType}`);

  let target = `target/${browserType}/dist`;
  if (browserType == "chrome") {
    target += "/addon";
  }

  fs.copySync("addon", target, {
    filter(path) {
      let file = path.replace(/\\/g, "/");
      return !file.startsWith("addon/test-") // Skip the test framework
        && !file.endsWith("-test.js") // Skip individual tests
        // Skip files in .gitignore
        && !file.endsWith(".zip")
        && !file.endsWith(".xpi")
        // Skip developer notes and the Node test setup of the shared modules
        && !file.endsWith(".md")
        && file != "addon/shared/package.json"
        // Each store gets only its own manifest
        && (browserType == "firefox" || file != "addon/manifest-firefox.json")
        // Skip files where the release version will use minified versions instead
        && file != "addon/react.js"
        && file != "addon/react-dom.js";
    }
  });

  if (browserType === "firefox") {
    fs.copySync("addon/manifest-firefox.json", `${target}/manifest.json`);
    if (fs.existsSync(`${target}/manifest-firefox.json`)) {
      fs.unlinkSync(`${target}/manifest-firefox.json`);
    }
  }

  // The MIT license asks for its notice in every copy.
  fs.copySync("LICENSE", `${target}/LICENSE`);
  fs.copySync("THIRD_PARTY_NOTICES.md", `${target}/THIRD_PARTY_NOTICES.md`);

  // Use minified versions of React. The development versions contain extra checks and validations, which gives better error messages when developing, but are slower.
  replaceInFileSync({
    files: target + "/*.html",
    from: [
      '<script src="react.js"></script>',
      '<script src="react-dom.js"></script>'
    ],
    to: [
      '<script src="react.min.js"></script>',
      '<script src="react-dom.min.js"></script>'
    ]
  });

  // The Agent needs its backend, which store users do not have: switch it off unless asked to keep it.
  if (process.env.ORGLYST_AGENT !== "on") {
    const agentOff = replaceInFileSync({
      files: `${target}/shared/features.js`,
      from: "export const AGENT_ENABLED = true;",
      to: "export const AGENT_ENABLED = false;"
    });
    if (!agentOff.some(result => result.hasChanged)) {
      throw new Error("Could not switch the Agent off in shared/features.js; the release build stops here.");
    }
  }

  if (process.env.ENVIRONMENT_TYPE == "BETA") {
    replaceInFileSync({
      files: target + "/manifest.json",
      from: '"name": "Orglyst",',
      to: '"name": "Orglyst BETA",'
    });
  }

  // Read version from manifest.json to include in filename
  const manifestPath = `${target}/manifest.json`;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const version = manifest.version;

  const betaSuffix = process.env.ENVIRONMENT_TYPE == "BETA" ? "-beta" : "";
  const defaultZipName = `target/${browserType}/${browserType}-release-build-v${version}${betaSuffix}.zip`;

  // The stores want manifest.json at the root of the zip, so the zip holds the package folder's contents.
  zipdir(target, {saveTo: process.env.ZIP_FILE_NAME || defaultZipName}, err => {
    if (err) {
      process.exitCode = 1;
      console.error(err);
    }
    console.log(`Completed ${browserType} release build v${version}`);
  });
})();
