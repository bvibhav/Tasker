import { createResource, createSignal, onCleanup, Show } from "solid-js";
import { render } from "solid-js/web";
import { createMemoryHistory, MemoryRouter } from "@solidjs/router";
import App from "../../frontend/src/App";
import { HostContext } from "../../frontend/src/host";
import { I18nProvider } from "../../frontend/src/i18n";
import { AllTickets } from "./all-tickets";
import { onHostMessage, request } from "./bridge";
import { createBoardHost } from "./host";
import "./vscode.css";

function Board({ configuration }) {
  const [error, setError] = createSignal("");
  const history = createMemoryHistory();
  const host = createBoardHost(configuration, setError);
  const openTicket = ({ name, lane }) => history.set({
    value: `/${encodeURIComponent(name)}.md?lane=${encodeURIComponent(lane)}`,
    scroll: false,
    replace: false,
  });

  if (configuration.ticket) openTicket(configuration.ticket);
  onCleanup(host.dispose);
  onCleanup(onHostMessage("openTicket", ({ ticket }) => openTicket(ticket)));

  return (
    <>
      <Show when={error()}>
        <p class="board-error board-notification" role="alert">
          {error()}
          <button type="button" aria-label="Dismiss error" onClick={() => setError("")}>×</button>
        </p>
      </Show>
      <HostContext.Provider value={host}>
        <MemoryRouter root={App} history={history} />
      </HostContext.Provider>
    </>
  );
}

function Tasker() {
  const [view] = createResource(() => request("ready"));
  return (
    <Show when={view()} fallback={<p class="board-message" role="status">Loading Tasker…</p>}>
      {configuration => configuration().all
        ? <AllTickets />
        : <Board configuration={configuration()} />}
    </Show>
  );
}

render(() => <I18nProvider><Tasker /></I18nProvider>, document.getElementById("root"));
