import { createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js";
import { onHostMessage, request } from "./bridge";
import { useI18n } from "../../frontend/src/i18n";

export function AllTickets() {
  const [boards, { refetch }] = createResource(() => request("loadAll"));
  const [search, setSearch] = createSignal("");
  const [error, setError] = createSignal("");
  const { t } = useI18n();
  onCleanup(onHostMessage("refresh", () => refetch()));

  const lanes = createMemo(() => {
    const grouped = new Map();
    const term = search().trim().toLowerCase();
    for (const board of boards() ?? []) {
      const order = Object.keys(board.sort ?? {});
      const resources = new Map((board.resources ?? []).map(lane => [lane.name, lane.files]));
      for (const lane of [...new Set([...order, ...resources.keys()])]) {
        const files = resources.get(lane);
        if (!files) continue;
        if (!grouped.has(lane)) grouped.set(lane, []);
        const sorted = new Map(files.map(card => [card.name, card]));
        for (const name of [...new Set([...(board.sort?.[lane] ?? []), ...sorted.keys()])]) {
          const card = sorted.get(name);
          if (card && `${card.name} ${board.name} ${card.content}`.toLowerCase().includes(term)) {
            grouped.get(lane).push({ ...card, lane, board });
          }
        }
      }
    }
    return [...grouped].filter(([, cards]) => cards.length);
  });

  async function open(card) {
    setError("");
    try {
      await request("openTicket", card.board.id, { name: card.name, lane: card.lane });
    } catch (cause) {
      setError(cause.message);
    }
  }

  return (
    <div class="board-view">
      <header class="app-header">
        <h1 class="board-heading">All Tickets</h1>
        <input
          class="search-input"
          aria-label={t()("header.searchPlaceholder")}
          placeholder={t()("header.searchPlaceholder")}
          value={search()}
          onInput={event => setSearch(event.currentTarget.value)}
        />
      </header>
      <Show when={error()}><p class="board-error" role="alert">{error()}</p></Show>
      <For each={boards()?.filter(board => board.error)}>
        {board => <p class="board-error" role="alert">{board.name} · {board.error}</p>}
      </For>
      <Show when={lanes().length} fallback={
        <p class="board-message" role="status">
          {boards.loading ? "Loading tickets…" : search() ? "No matching tickets." : "No tickets yet."}
        </p>
      }>
        <div class="lanes all-tickets">
          <For each={lanes()}>
            {([lane, cards]) => (
              <section class="lane">
                <header class="lane__header"><h2>{lane} <span>{cards.length}</span></h2></header>
                <div class="lane__content">
                  <For each={cards}>
                    {card => <button class="card all-tickets__card" type="button" onClick={() => open(card)}>
                      <span>{card.name}</span>
                      <small>{card.board.name}</small>
                    </button>}
                  </For>
                </div>
              </section>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
