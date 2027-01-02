// Keep the release, archive and signed updater on the same explicit file list.
// Never publish a whole build directory, which can include local experiments.
export const executables = ["workbench-browser", "gateway", "blood-browser", "helper", "usage-scan", "local-server"];
export const modules = ["bridge.js", "transfers.js", "report-transfers.js", "README.md"];
export const browserFiles = [...executables, ...modules, "icon.png", "LICENSE", "NOTICES.txt"];
