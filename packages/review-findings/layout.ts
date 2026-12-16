/** Pure layout decisions: where the list and the detail go for a given terminal width. */

export interface Layout {
  kind: "split" | "stacked";
  listWidth: number;
  detailWidth: number;
}

const SPLIT_MIN_WIDTH = 100;
const LIST_MIN = 26;
const LIST_MAX = 40;
const LIST_SHARE = 0.3;
const SEPARATOR_WIDTH = 1;

export function chooseLayout(width: number): Layout {
  const total = Math.max(1, Math.floor(width));
  if (total < SPLIT_MIN_WIDTH) {
    return { kind: "stacked", listWidth: total, detailWidth: total };
  }
  const listWidth = Math.max(LIST_MIN, Math.min(LIST_MAX, Math.round(total * LIST_SHARE)));
  const detailWidth = total - listWidth - SEPARATOR_WIDTH;
  return { kind: "split", listWidth, detailWidth };
}
