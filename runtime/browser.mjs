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

export const emitError = (message) => console.error(message);
