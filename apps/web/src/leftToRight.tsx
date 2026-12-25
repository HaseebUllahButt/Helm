const RIGHT_TO_LEFT = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/;
/** Whether this text holds Arabic, Hebrew, Urdu or the like. */
export const readsFromRight = (text: string) => RIGHT_TO_LEFT.test(text);

/**
 * The text in turns: words, then an address, a path or a command option. Inside Arabic
 * text the "~/" of a path and the "--" of an option jump to the wrong end,
 * so each one is drawn as a box of its own that reads from the left.
 */
export const splitPaths = (text: string) =>
  text.split(/(https?:\/\/[^\s<>"]*[\w/]|(?=[\w.~@+\-/]*[A-Za-z])[\w.~@+-]*\/(?:[\w.~@+\-/]*[\w~+\-/])?|(?<![\w-])--?[A-Za-z][\w-]*)/);

/** A message as typed. Text without Arabic letters is drawn exactly as it is. */
export const MessageText = ({ text }: { text: string }) => readsFromRight(text)
  ? <>{splitPaths(text).map((part, i) => i % 2 ? <bdi key={i} dir="ltr">{part}</bdi> : part)}</>
  : <>{text}</>;
