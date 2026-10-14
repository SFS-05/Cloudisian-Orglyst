// The help page names the version that is installed.
const version = chrome.runtime.getManifest().version_name || chrome.runtime.getManifest().version;
document.getElementById("version").textContent = "v" + version;
document.getElementById("version-heading").textContent = version;
