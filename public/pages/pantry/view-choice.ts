/**
 * Part of the pantry page; the entry and the order of the layers: pantry/index.ts.
 *
 * The person's food / household view (#1756), kept in their preferences.
 */

import { api } from '/api.js';
import { t } from '/i18n.js';
import { showToast } from '/utils/toast-show.ts';
import { pantryMod, state } from './state.ts';
import type { PantryView } from './types.ts';

/** The stored view as the page reads it; anything else is 'all'. */
export function asView(value: unknown): PantryView {
  return value === 'food' || value === 'household' ? value : 'all';
}

/** Applies the view at once and saves it. The writes go out one after the other: the last choice stays. */
export function chooseView(view: PantryView): void {
  state.view = view;
  pantryMod._unsavedView = view;
  const seq = ++pantryMod._viewSaveSeq;
  pantryMod._viewSave = pantryMod._viewSave
    .then(() => api.put('/preferences', { pantry_view: view }))
    .catch((err: unknown) => {
      console.error('[Pantry] view not saved:', err);
      showToast(t('common.errorGeneric'), 'danger');
    })
    .then(() => {
      if (seq === pantryMod._viewSaveSeq) pantryMod._unsavedView = null;
    });
}
