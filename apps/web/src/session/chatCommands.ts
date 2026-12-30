import { useEffect, useRef } from 'react';

/** One thing the owner can do with the open chat. The ⋯ menu and Ctrl/Cmd+K show the same list. */
export interface ChatCommand {
  id: string;
  title: string;
  /** Words that find it in the search box without being shown. */
  keywords?: string;
  /** The keys that do the same, as the key list writes them. */
  keys?: string;
  /** The menu leaves it out: a button on the screen does it. */
  button?: boolean;
  danger?: boolean;
  off?: boolean;
  run: () => void;
}

let open: { chat: string; commands: () => ChatCommand[] } | null = null;
/** What the chat on screen can do now. Empty when the screen shows no chat. */
export const chatCommands = (chat: string) => open?.chat === chat ? open.commands() : [];

export function useChatCommands(chat: string, commands: ChatCommand[]) {
  const latest = useRef(commands);
  latest.current = commands;
  useEffect(() => {
    const mine = open = { chat, commands: () => latest.current };
    return () => { if (open === mine) open = null; };
  }, [chat]);
}
