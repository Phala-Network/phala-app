// The text of a page from the web, as a model read it. A stranger wrote it: it is shown
// as plain text, with no links, pictures or marks of its own.
import { Scroll, Text, View } from "nsh";
import { t } from "../i18n";
import type { PreviewItem } from "./find";

interface Piece {
  text: string;
  passage: boolean;
}

/** The text in order, with the passages that the reply rests on apart from the rest. */
export function piecesOf(text: string, passages: readonly string[] = []): Piece[] {
  const places = passages.flatMap((passage) => {
    const from = passage ? text.indexOf(passage) : -1;
    return from < 0 ? [] : [{ from, to: from + passage.length }];
  }).sort((a, b) => a.from - b.from);
  const pieces: Piece[] = [];
  let at = 0;
  const add = (to: number, passage: boolean) => {
    const piece = text.slice(at, to).trim();
    if (piece) pieces.push({ text: piece, passage });
    at = Math.max(at, to);
  };
  for (const { from, to } of places) {
    if (from > at) add(from, false);
    if (to > at) add(to, true);
  }
  add(text.length, false);
  return pieces;
}

export function Reading(props: { item: PreviewItem }) {
  return (
    <Scroll focusable role="group" accessibilityLabel={props.item.title} class="min-h-0 flex-1" contentClass="gap-3 px-4 py-4">
      <Each of={piecesOf(props.item.source, props.item.passages)}>
        {(piece) => (
          <If when={piece().passage} else={<Text class="select-text text-sm leading-6 text-foreground">{piece().text}</Text>}>
            <View role="group" accessibilityLabel={t("links.passage")} class="rounded-(--radius-control) border-l-2 border-success bg-muted px-3 py-2">
              <Text class="select-text text-sm leading-6 text-foreground">{piece().text}</Text>
            </View>
          </If>
        )}
      </Each>
    </Scroll>
  );
}
