var pending = NativePromise.resolve();
var iconSizes = [16, 32, 48, 128];

function reportFailure() {
  emitError("Uh oh! This capybara found itself in some deep shit!");
}

function setRequestBlocking(enabled) {
  var rulesets = ["requests"];
  if (enabled) return browserApi.declarativeNetRequest.updateEnabledRulesets({ enableRulesetIds: rulesets });
  return browserApi.declarativeNetRequest.updateEnabledRulesets({ disableRulesetIds: rulesets });
}

async function updateToolbar(toggle) {
  var stored = await browserApi.storage.local.get("enabled");
  var enabled = stored.enabled !== false;
  if (toggle) enabled = !enabled;
  await setRequestBlocking(enabled);
  if (toggle) await browserApi.storage.local.set({ enabled: enabled });
  var state = "off";
  var title = "Capster is off — click to hide ads";
  if (enabled) {
    state = "on";
    title = "Capster is on — click to show ads";
  }
  var path = {};
  for (var i = 0; i < iconSizes.length; i = i + 1) {
    var size = iconSizes[i];
    path[size] = "icons/" + state + "-" + size + ".png";
  }
  await NativePromise.all([
    browserApi.action.setIcon({ path: path }),
    browserApi.action.setTitle({ title: title })
  ]);
}

function toggleToolbar() {
  return updateToolbar(true);
}

function restoreToolbar() {
  return updateToolbar(false);
}

function restoreAfterFailure() {
  return restoreToolbar().then(reportFailure, reportFailure);
}

function queueToggle() {
  pending = pending.then(toggleToolbar).catch(restoreAfterFailure);
  return pending;
}

function queueRestore() {
  pending = pending.then(restoreToolbar).catch(reportFailure);
  return pending;
}

listenForClick(queueToggle);
listenForStartup(queueRestore);
listenForInstall(queueRestore);
queueRestore();
