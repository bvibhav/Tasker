const vscode = acquireVsCodeApi();
const pending = new Map();
let nextId = 0;

window.addEventListener("message", ({ data }) => {
  const callbacks = pending.get(data?.id);
  if (!callbacks) return;
  pending.delete(data.id);
  if (data.error) {
    callbacks.reject(new Error(data.error));
  } else {
    callbacks.resolve(data.value);
  }
});

export function request(method, ...args) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    vscode.postMessage({ id, method, args });
  });
}

export function onHostMessage(type, callback) {
  const listener = ({ data }) => {
    if (data?.type === type) callback(data);
  };
  window.addEventListener("message", listener);
  return () => window.removeEventListener("message", listener);
}
