// Adds extension traffic to the existing test-only terminal host.
(() => {
  const original = window.chrome.webview.postMessage;
  let enabled = true, count = 0, updateFound = false, staged = false, version = "1.0.0", generation = 0;
  let active = true, appliedRestartEnabled = true;
  const catalog = () => [
    { id: "test.hello", name: "Hello <img>", version, enabled, active,
      valid: true, restartRequired: enabled !== appliedRestartEnabled,
      updateVersion: updateFound ? "1.1.0" : null, stagedVersion: staged ? "1.1.0" : null,
      uiUrl: active ? new URL("/tests/extensions-module.js" + (generation ? `?gen=${generation}` : ""), document.baseURI).href : null },
    { id: "test.invalid", name: "Invalid", enabled: false, active: false, valid: false, error: "Invalid manifest" }
  ];
  window.extensionsTestCatalog = catalog;
  window.extensionsTestUpdate = (found, isStaged) => { updateFound = found; staged = isStaged; };
  window.chrome.webview.postMessage = message => {
    original(message);
    if (!message.type.startsWith("extensions:")) return;
    queueMicrotask(() => {
      let result;
      if (message.type === "extensions:list") result = catalog();
      if (message.type === "extensions:set-enabled") { enabled = message.enabled; result = catalog(); }
      if (message.type === "extensions:check-updates") { updateFound = true; result = catalog(); }
      if (message.type === "extensions:update") { staged = true; result = catalog(); }
      if (message.type === "extensions:restart") {
        generation++;
        if (staged) { version = "1.1.0"; staged = false; updateFound = false; }
        appliedRestartEnabled = enabled;
        active = enabled;
        result = catalog();
      }
      if (message.type === "extensions:invoke") {
        if (message.method === "increment") {
          count++;
          window.sendHost({ type: "extensions:event", extensionId: message.extensionId,
            event: "changed", data: { count } });
        }
        result = { count };
      }
      window.sendHost({ type: "extensions:result", requestId: message.requestId,
        extensionId: message.extensionId, result });
    });
  };
})();
