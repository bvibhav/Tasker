import { createContext, useContext } from "solid-js";

export const HostContext = createContext({
  request: (url, options) => fetch(url, options),
  confirm: (message) => window.confirm(message),
  prepare() {
    const url = new URL(window.location.href);
    if (!url.pathname.endsWith("/")) {
      url.pathname += "/";
      window.location.replace(url.href);
    }
  },
});

export const useHost = () => useContext(HostContext);
