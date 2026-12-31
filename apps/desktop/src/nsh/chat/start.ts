// What Chat knows for the space under the box of a new chat, without a look: StartCards.tsx draws it.
import type { Account } from "./account-store";
import { groupConversations } from "./engine/history";
import { t } from "./i18n";
import type { ChatStore } from "./store";

const SHOWN = 3;

export interface Start {
  /** The chats to go on with, only where the list is not in sight. */
  chats: () => readonly { id: string; title: string }[];
  /** Beginnings for a message. */
  ideas: () => readonly string[];
  /** What is left to spend, where the account says so. */
  plan: () => { title: string; fact: string; note?: string } | undefined;
  openChat: (id: string) => void;
  /** Puts an idea into the message box, and sends nothing. */
  useIdea: (idea: string) => void;
  openBilling: () => void;
}

export function createStart(props: { store: ChatStore; account: () => Account; /** Whether the list of chats is in sight. */ listed: () => boolean; ideas: () => readonly string[] } & Pick<Start, "openChat" | "useIdea" | "openBilling">): Start {
  return {
    chats: () => props.listed() ? [] : groupConversations(props.store.conversations()).recent.slice(0, SHOWN),
    ideas: () => props.ideas().slice(0, SHOWN),
    plan() {
      const { plan, balanceUsd } = props.account();
      if (plan) return { title: t("start.plan"), fact: t("start.left", { percent: 100 - plan.usedPercent }), note: `${plan.name} · ${t("start.resets", { date: plan.resets })}` };
      return balanceUsd === undefined ? undefined : { title: t("start.balance"), fact: `$${balanceUsd.toFixed(2)}` };
    },
    openChat: props.openChat, useIdea: props.useIdea, openBilling: props.openBilling,
  };
}
