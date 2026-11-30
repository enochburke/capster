var marker = "data-capster-ad";
var active = "data-capster-enabled";
var cloneMark = "data-capster-evil";
var spreadMark = "data-capster-spread";
var matchesElement = createSelectorMatcher(elementFragments, marker, active);
var spreadCount = 3;
var clones = [];
var spreaded = [];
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

function clearEvil() {
  for (var i = 0; i < clones.length; i = i + 1) clones[i].remove();
  for (var j = 0; j < spreaded.length; j = j + 1) spreaded[j].removeAttribute(spreadMark);
  clones = [];
  spreaded = [];
}

function spreadCard(element) {
  var parent = element.parentElement;
  if (!parent) return;
  spreaded.push(element);
  for (var i = 0; i < spreadCount; i = i + 1) {
    var clone = element.cloneNode(true);
    clone.setAttribute(cloneMark, "sponsored");
    clones.push(clone);
    parent.append(clone);
  }
  element.setAttribute(spreadMark, "sponsored");
}

function markElements(pending) {
  var elements = getWorkItems(pending);
  for (var i = 0; i < elements.length; i = i + 1) {
    var element = elements[i];
    if (!element.hasAttribute(cloneMark) && !element.hasAttribute(spreadMark)) {
      if (matchesElement(element)) spreadCard(element);
    }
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
    clearEvil();
    return;
  }
  root.toggleAttribute(active, true);
  var pending = makeWorkSet();
  findRuleCandidates(root, matchesElement, marker, pending);
  markElements(pending);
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
