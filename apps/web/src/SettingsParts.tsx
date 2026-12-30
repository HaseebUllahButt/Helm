import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { BackIcon, Icon } from './Icon';
import { takeAim } from './settingsIndex';

/**
 * The parts that every Settings, Usage and Dashboard screen is made of, so
 * each one has the same page, group and row. The look is in settings.css,
 * all of it under `.set`.
 */

/** A page beside the settings list on a computer: the list is its way back. */
export const BesideList = createContext(false);

export function Page({ title, sub, onBack, action, wide, className = '', foot, children }: {
  title: string; sub?: string; onBack: () => void; action?: ReactNode;
  /** Usage and Dashboard: wider than a column of rows. */
  wide?: boolean; className?: string;
  /** Stays at the bottom, below the part that scrolls. */
  foot?: ReactNode; children: ReactNode;
}) {
  const beside = useContext(BesideList);
  const scroll = useRef<HTMLDivElement>(null);
  // A search result opens the page and names the row to show.
  useEffect(() => {
    const id = takeAim();
    const box = scroll.current;
    if (!id || !box) return;
    const show = () => {
      const row = box.querySelector(`[data-set="${CSS.escape(id)}"]`);
      if (!row) return false;
      row.scrollIntoView({ block: 'center' });
      row.classList.add('set-aimed');
      setTimeout(() => row.classList.remove('set-aimed'), 1600);
      return true;
    };
    if (show()) return;
    // The row can wait for an answer from a machine.
    const watch = new MutationObserver(() => { if (show()) stop(); });
    const stop = () => { watch.disconnect(); clearTimeout(late); };
    const late = setTimeout(stop, 8_000);
    watch.observe(box, { childList: true, subtree: true });
    return stop;
  }, []);
  return <>
    <div className="bar set-bar">
      {!beside && <button className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>}
      <div className="titles"><h1>{title}</h1>{sub && <span className="sub">{sub}</span>}</div>
      {action}
    </div>
    <div className="scroll" ref={scroll}><div className={`pad set${wide ? ' set-wide' : ''}${className ? ` ${className}` : ''}`}>
      {children}
    </div></div>
    {foot}
  </>;
}

/** A named group of rows. `bare`: the children bring their own card. */
export function Group({ id, title, hidden, action, help, bare, className = '', children }: {
  id?: string; title: ReactNode;
  /** The title is for screen readers only. */
  hidden?: boolean;
  action?: ReactNode; help?: ReactNode; bare?: boolean; className?: string; children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const name = useId();
  return <section className={`set-group ${className}`} data-set={id} aria-labelledby={name}>
    <div className={`set-head${hidden ? ' set-hidden' : ''}`}>
      <h2 id={name}>{title}</h2>
      {help && <HelpButton open={open} onClick={() => setOpen(!open)} about={typeof title === 'string' ? title : 'this part'} />}
      {action && <span className="set-head-action">{action}</span>}
    </div>
    {help && open && <div className="set-help">{help}</div>}
    {bare ? children : <Card>{children}</Card>}
  </section>;
}

export function Card({ className = '', children }: { className?: string; children?: ReactNode }) {
  return <div className={`set-card ${className}`}>{children}</div>;
}

function HelpButton({ open, onClick, about }: { open: boolean; onClick: () => void; about: string }) {
  return <button type="button" className="set-ask" aria-expanded={open} aria-label={`About ${about}`} title={`About ${about}`} onClick={onClick}>
    <Icon name="ask" size={17} /></button>;
}

/**
 * One line of a card: the name on the left, its value or its control on the
 * right. With `onClick` the whole line is the button. `children` open under
 * the line, in the same card.
 */
export function Row({ id, icon, name, value, second, help, control, below, onClick, open, danger, quiet, plain, disabled, title, label, children }: {
  id?: string; icon?: ReactNode; name: ReactNode; value?: ReactNode;
  /** One fact under the name. */
  second?: ReactNode;
  help?: ReactNode; control?: ReactNode;
  /** A narrow screen gives the control a line of its own. */
  below?: boolean;
  onClick?: () => void;
  /** This row opens its children: true or false. Without it, a click goes to another page. */
  open?: boolean;
  /** It does its work here: no arrow. */
  plain?: boolean;
  danger?: boolean; quiet?: boolean; disabled?: boolean; title?: string;
  /** What a screen reader says for the button, when the name is not enough. */
  label?: string; children?: ReactNode;
}) {
  const [helping, setHelping] = useState(false);
  const words = <>
    {icon}
    <span className="set-main"><span className="set-name">{name}</span>{second && <span className="set-second">{second}</span>}</span>
    {value !== undefined && value !== '' && <span className="set-value">{value}</span>}
  </>;
  return <div className={`set-row${danger ? ' set-danger' : ''}${quiet ? ' set-quiet' : ''}`} data-set={id} title={title}>
    <div className={`set-line${below ? ' set-below' : ''}`}>
      {onClick ? <button type="button" className="set-hit" disabled={disabled} aria-expanded={open} aria-label={label} onClick={onClick}>
        {words}{!danger && !quiet && !plain && <Icon name={open === undefined ? 'forward' : 'down'} size={15} className={`set-chev${open ? ' open' : ''}`} />}
      </button> : <div className="set-hit">{words}</div>}
      {help && <HelpButton open={helping} onClick={() => setHelping(!helping)} about={typeof name === 'string' ? name : 'this row'} />}
      {control}
    </div>
    {help && helping && <div className="set-help">{help}</div>}
    {children && <div className="set-under">{children}</div>}
  </div>;
}

export function Switch({ on, onChange, label, disabled }: { on: boolean; onChange: () => void; label: string; disabled?: boolean }) {
  return <button type="button" className={`switch${on ? ' on' : ''}`} role="switch" aria-checked={on} aria-label={label}
    disabled={disabled} onClick={onChange}><i /></button>;
}

/** One choice of a few, the chosen one lit. */
export function Choice<T extends string>({ value, options, onChange, label, disabled }: {
  value: T | undefined; options: readonly (readonly [T, string])[]; onChange: (value: T) => void; label: string; disabled?: boolean;
}) {
  return <span className="segmented set-choice" role="group" aria-label={label}>
    {options.map(([id, text]) => <button key={id} type="button" className={value === id ? 'on' : ''} aria-pressed={value === id}
      disabled={disabled} onClick={() => onChange(id)}>{text}</button>)}
  </span>;
}

/** One choice of many, as a list that opens. */
export function Pick<T extends string>({ value, options, onChange, label, disabled, className = '' }: {
  value: T; options: readonly (readonly [T, string])[]; onChange: (value: T) => void; label: string; disabled?: boolean; className?: string;
}) {
  return <select className={`set-pick ${className}`} aria-label={label} value={value} disabled={disabled} onChange={e => onChange(e.target.value as T)}>
    {options.map(([id, text]) => <option key={id} value={id}>{text}</option>)}
  </select>;
}

/** A row that opens what is under it, closed at first. */
export function Fold({ id, icon, name, value, startOpen = false, children }: {
  id?: string; icon?: ReactNode; name: ReactNode; value?: ReactNode; startOpen?: boolean; children: ReactNode;
}) {
  const [open, setOpen] = useState(startOpen);
  return <Row id={id} icon={icon} name={name} value={value} open={open} onClick={() => setOpen(!open)}>{open && children}</Row>;
}

/** A fact with its name, inside an opened row. */
export function Fact({ name, children }: { name: ReactNode; children: ReactNode }) {
  return <div className="set-fact"><span>{name}</span><span>{children}</span></div>;
}

/** One line in a card that has no rows. */
export function Empty({ children }: { children: ReactNode }) {
  return <p className="set-empty">{children}</p>;
}
