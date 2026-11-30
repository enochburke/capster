export const browserApi = globalThis.browser ?? globalThis.chrome;

export function bufferBrowserEvents(events) {
  let finish;
  const ready = new Promise((resolve) => { finish = resolve; });
  const listeners = events.map((event) => {
    let handler;
    event.addListener((...args) => ready.then(() => handler?.(...args)));
    return (callback) => { handler = callback; };
  });
  return { listeners, finish };
}

export function guardedCallback(callback, handleError) {
  return (...args) => {
    try {
      return callback(...args);
    } catch (error) {
      return handleError(error);
    }
  };
}

export function readAdoptedSheets(document) {
  try {
    const sheets = document.adoptedStyleSheets;
    if (typeof sheets?.push === "function" && typeof sheets.includes === "function") return sheets;
  } catch {
    return undefined;
  }
}

export function findRuleCandidates(root, matchesElement, marker, pending) {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let element = root; element; element = walker.nextNode()) {
    if (element.hasAttribute(marker) || matchesElement(element)) pending.add(element);
  }
}

export const makeWorkSet = () => new Set();
export const getWorkItems = (set) => Array.from(set);
export const emitError = (message) => console.error(message);
