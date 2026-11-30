var marker = "data-capster-ad";
var active = "data-capster-enabled";
var matchesElement = createSelectorMatcher(elementFragments, marker, active);
var enabledRoot = ":root[" + active + "]";
var hideRule = enabledRoot + "[" + marker + "], " + enabledRoot + " [" + marker + "] { display: none !important; }";
var constructedSheet;
var styleElement;
var observation = {
  subtree: true,
  childList: true,
  attributes: true
};
var receivedSetting = false;
var storageChanged = false;
var currentSetting;
var observer = new NativeMutationObserver(guardedCallback(inspectContent, reportFailure));
var parser;

function ensureStyles(root) {
  if (styleElement) {
    if (!styleElement.isConnected) root.append(styleElement);
    return;
  }
  var sheets = readAdoptedSheets(pageDocument);
  if (sheets && sheets.push && sheets.includes) {
    if (!constructedSheet) {
      constructedSheet = new NativeStyleSheet();
      constructedSheet.replaceSync(hideRule);
    }
    if (!sheets.includes(constructedSheet)) sheets.push(constructedSheet);
    return;
  }
  styleElement = pageDocument.createElement("style");
  styleElement.textContent = hideRule;
  root.append(styleElement);
}

function markElements(pending) {
  var elements = getWorkItems(pending);
  for (var i = 0; i < elements.length; i = i + 1) {
    var element = elements[i];
    element.toggleAttribute(marker, matchesElement(element));
  }
}

function inspectRecord(record, pending) {
  if (record.type === "attributes") {
    if (record.attributeName !== marker && record.attributeName !== active && record.target.isConnected) {
      pending.add(record.target);
    }
    return;
  }
  for (var i = 0; i < record.addedNodes.length; i = i + 1) {
    var added = record.addedNodes[i];
    if (added.nodeType === 1 && added.isConnected) findRuleCandidates(added, matchesElement, marker, pending);
  }
}

function inspectContent(records) {
  var root = pageDocument.documentElement;
  if (!root) return;
  ensureStyles(root);
  var pending = makeWorkSet();
  for (var i = 0; i < records.length; i = i + 1) inspectRecord(records[i], pending);
  markElements(pending);
}

function syncContent() {
  var root = pageDocument.documentElement;
  if (!root || !receivedSetting) return;
  observer.disconnect();
  if (currentSetting === false) {
    root.toggleAttribute(active, false);
    return;
  }
  ensureStyles(root);
  var pending = makeWorkSet();
  findRuleCandidates(root, matchesElement, marker, pending);
  markElements(pending);
  root.toggleAttribute(active, true);
  observer.observe(root, observation);
}

function onStorageChanged(changes, area) {
  if (area !== "local" || !changes.enabled) return;
  storageChanged = true;
  receivedSetting = true;
  currentSetting = changes.enabled.newValue;
  syncContent();
}

function onStoredSetting(stored) {
  if (storageChanged) return;
  receivedSetting = true;
  currentSetting = stored.enabled;
  syncContent();
}

function onDocumentRoot() {
  if (pageDocument.documentElement) {
    parser.disconnect();
    syncContent();
  }
}

function reportFailure() {
  emitError("Uh oh! This capybara found itself in some deep shit!");
}

browserApi.storage.onChanged.addListener(guardedCallback(onStorageChanged, reportFailure));
browserApi.storage.local.get("enabled").then(onStoredSetting).catch(reportFailure);
if (!pageDocument.documentElement) {
  parser = new NativeMutationObserver(guardedCallback(onDocumentRoot, reportFailure));
  parser.observe(pageDocument, { childList: true });
}
