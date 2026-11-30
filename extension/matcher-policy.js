var fingerprint = createFingerprint(elementFragments.key);
var groups = elementFragments.groups;
var attributesOf = NativeObject.getOwnPropertyDescriptor(NativeElement.prototype, "attributes").get;

function containsFragment(text) {
  var value = text.toLowerCase();
  for (var i = 0; i < groups.length; i = i + 1) {
    var prefix = groups[i][0];
    var lengths = groups[i][1];
    for (var offset = value.indexOf(prefix); !(offset < 0) && offset < value.length; offset = value.indexOf(prefix, offset + 1)) {
      for (var j = 0; j < lengths.length; j = j + 1) {
        var end = offset + lengths[j][0];
        var hashes = lengths[j][1];
        if (!(value.length < end) && hashes.includes(fingerprint(value.slice(offset, end)))) return true;
      }
    }
  }
  return false;
}

function matchesElement(element) {
  var attributes = attributesOf.call(element);
  for (var i = 0; i < attributes.length; i = i + 1) {
    var attribute = attributes[i];
    if (attribute.name !== marker && attribute.name !== active) {
      if (containsFragment(attribute.name) || containsFragment(attribute.value)) return true;
    }
  }
  return false;
}

function findRuleCandidates(root, pending) {
  var walker = root.ownerDocument.createTreeWalker(root, NativeNodeFilter.SHOW_ELEMENT);
  for (var element = root; element; element = walker.nextNode()) {
    if (element.hasAttribute(marker) || matchesElement(element)) pending.add(element);
  }
}
