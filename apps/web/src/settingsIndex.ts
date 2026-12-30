/** The row that the next settings page shows first; see `Page`. */
let aim: string | undefined;
export const aimAt = (id?: string) => { aim = id; };
export const takeAim = () => { const id = aim; aim = undefined; return id; };
