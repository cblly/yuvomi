/**
 * Part of the pantry page; the entry and the order of the layers: pantry/index.ts.
 */

import { html, nothing } from 'lit-html';
import { t } from '/i18n.js';
import { draw, elementsOf } from '/utils/lit-draw.ts';
import { wireScrollFade } from '/utils/scroll-fade.ts';
import { attachSegmentIndicator } from '/utils/segment-indicator.ts';
import { locationLabel } from '/utils/pantry-locations.ts';
import { iconOrFallback } from '/utils/lucide-icons.ts';
import { PANTRY_FILTERS, pantryFilterCounts } from '/utils/pantry-status.ts';
import { pantryMod, state } from '../state.ts';
import { presentItems, viewItems, viewProducts, activeView, hasViews } from '../products.ts';
import type { PantryItem } from '../types.ts';

/**
 * Filter-Chips. Ein Zustand ohne Treffer bekommt keine Chip: eine Chip, die
 * garantiert auf eine leere Liste führt, ist eine Sackgasse. Bleibt nur „Alle"
 * übrig, entfällt die Zeile ganz - eine einzelne Chip filtert nichts.
 */
/**
 * @returns {{ wasReset: boolean }} `wasReset` ist true, wenn der aktive Filter
 * seinen letzten Treffer verloren hat und automatisch auf „Alle" zurückfiel -
 * dann muss der Aufrufer auch die Liste neu zeichnen, sonst zeigen die Chips
 * „Alle" und die Liste weiter die alte gefilterte Teilmenge.
 */
export function renderFilters(): { wasReset: boolean } {
  const bar = pantryMod._container?.querySelector<HTMLElement>('#pantry-filters');
  if (!bar) return { wasReset: false };

  // Kanten-Anriss der Chip-Leiste. Sie scrollt horizontal (gemessen 135px
  // Überhang bei 393px, 208px bei 320px), blendet ihre Scrollbar per CSS aus
  // und hatte damit NULL Affordanz: der vierte Filter „Fast leer" begann bei
  // x=394 in einem 393px-Viewport und existierte für Mobilnutzer nicht
  // (Critique 2026-07-30). wireScrollFade setzt die geteilten has-fade-*-
  // Klassen aus filter-chip.css - dasselbe Werkzeug, das das Wochenboard und
  // die Kontakte-Filter schon nutzen. Einmal binden; der MutationObserver
  // deckt die replaceChildren-Rerenders darunter ab.
  if (!bar.dataset.fadeWired) {
    bar.dataset.fadeWired = 'true';
    wireScrollFade(bar);
  }

  drawViewControl(bar);

  const shown = viewItems();
  const counts = filterCounts();
  const active = PANTRY_FILTERS.filter((key: string) => counts[key] > 0);
  const places = placeChips(shown);
  const ids = [...active, ...places.map((chip) => chip.id)];

  // Der aktive Filter hat gerade seinen letzten Treffer verloren → zurück auf Alle.
  const previousFilter = state.filter;
  if (state.filter !== 'all' && !ids.includes(state.filter)) state.filter = 'all';
  const wasReset = state.filter !== previousFilter;

  // replaceChildren zerstört den fokussierten Chip; ohne Rettung landet der
  // Tastatur-Fokus auf <body> und der Tab-Weg beginnt wieder ganz oben.
  const hadFocus = bar.contains(document.activeElement);

  bar.replaceChildren();
  if (!ids.length || (!shown.length && !state.products.length)) {
    bar.hidden = true;
    return { wasReset };
  }
  bar.hidden = false;

  const labels: Record<string, { key: string; icon: string }> = {
    expired: { key: 'pantry.filterExpired', icon: 'circle-alert' },
    soon: { key: 'pantry.filterSoon', icon: 'clock' },
    low: { key: 'pantry.filterLow', icon: 'package-open' },
  };

  const chips: Array<{ id: string; label: string; icon: string; count: number | null }> = [{ id: 'all', label: t('pantry.filterAll'), icon: 'boxes', count: null }];
  for (const key of active) {
    chips.push({ id: key, label: t(labels[key].key), icon: labels[key].icon, count: counts[key] });
  }
  chips.push(...places);

  draw(bar, html`${chips.map((chip) => html`
    <button type="button" class="filter-chip filter-chip--sm${chip.id === state.filter ? ' filter-chip--active' : ''}"
            data-filter="${chip.id}" aria-pressed="${chip.id === state.filter ? 'true' : 'false'}">
      <i data-lucide="${chip.icon}" class="icon-md" aria-hidden="true"></i>
      <span>${chip.label}</span>
      ${chip.count != null ? html`<span class="filter-chip__count">${chip.count}</span>` : nothing}
    </button>`)}`);

  const activeChip = bar.querySelector<HTMLElement>('.filter-chip--active');
  if (hadFocus) activeChip?.focus({ preventScroll: true });

  // Die Chip-Leiste scrollt horizontal; ein aktiver Chip außerhalb des
  // Sichtfelds nimmt der Liste ihre wichtigste Erklärung ("warum sehe ich nur
  // drei Artikel?"). Aber NUR beim echten Wechsel - sonst kämpft jeder ±-Tap
  // gegen die Scrollposition, die der Nutzer gerade selbst gesetzt hat.
  if (pantryMod._scrolledFilter !== state.filter) {
    activeChip?.scrollIntoView({ inline: 'center', block: 'nearest' });
    pantryMod._scrolledFilter = state.filter;
  }

  return { wasReset };
}

/**
 * One chip per storage location that holds a batch (#1448): grouped by
 * category, the page no longer answers "what is in the freezer?" at a glance,
 * so the place gets a direct way in. Same chips as expired, soon and low, in
 * the same single-select bar: a tap on a place replaces a status filter, the
 * search narrows either. In the order of the locations (`sort_order`, as the
 * server sends them), with the number of batches there. Every place that holds
 * a batch gets its chip, also when it is the only one (as asked on #2085); no
 * chip for a place without a batch (a dead end), and batches without a place
 * get none either.
 */
export function placeChips(items: PantryItem[]): Array<{ id: string; label: string; icon: string; count: number }> {
  const counts = new Map<number, number>();
  for (const item of items) {
    if (item.location_id != null) counts.set(item.location_id, (counts.get(item.location_id) ?? 0) + 1);
  }
  return state.locations
    .filter((loc) => counts.has(loc.id))
    .map((loc) => ({ id: `place:${loc.id}`, label: locationLabel(loc.name), icon: iconOrFallback(loc.icon, 'map-pin'), count: counts.get(loc.id)! }));
}

/**
 * The counts of the chips, as the rows show them: expired and soon per batch,
 * "Running low" per product, a product without batches included when it has a
 * minimum (#1448, step 3; #2118). A product in its undo window is left out like
 * its row: its batches no longer count, so it would pass for empty (#3815).
 */
export function filterCounts(): Record<string, number> {
  return pantryFilterCounts(viewItems(), state.todayKey, viewProducts());
}

export const VIEW_LABEL_KEYS = { all: 'pantry.filterAll', food: 'pantry.viewFood', household: 'pantry.viewHousehold' } as const;

/**
 * All / Food / Household, above the status chips (#1756). It is there only
 * while a category is classified; without one the page is the page without it.
 */
function drawViewControl(chips: HTMLElement) {
  const list = chips.parentElement;
  if (!list) return;
  let row = list.querySelector<HTMLElement>(':scope > #pantry-view');
  // Nothing to choose between without a mark, or without anything in stock.
  if (!hasViews() || (!presentItems().length && !state.products.length)) {
    row?.remove();
    return;
  }
  if (!row) {
    [row] = elementsOf(html`<div class="pantry-view" id="pantry-view"><div class="segmented" role="group" aria-label="${t('pantry.viewLabel')}"></div></div>`, list.ownerDocument) as HTMLElement[];
    list.insertBefore(row, chips);
  }
  const current = activeView();
  draw(row.querySelector<HTMLElement>('.segmented')!, html`${(['all', 'food', 'household'] as const).map((view) => html`
    <button type="button" class="segmented__item${view === current ? ' is-active' : ''}"
            data-stock-view="${view}" aria-pressed="${view === current ? 'true' : 'false'}">${t(VIEW_LABEL_KEYS[view])}</button>`)}`);
  // Once per control: it hands back the indicator it already has.
  attachSegmentIndicator(row.querySelector<HTMLElement>('.segmented')!, { itemSelector: '.segmented__item' });
}
