import { Component, lazy, Suspense, createElement, useRef, type ComponentPropsWithRef, type ComponentType, type ReactNode } from 'react';
import { reloadApp, reloadOnce } from './reload';

function ScreenFrame({ title, onBack, children }: { title: string; onBack?: () => void; children: ReactNode }) {
  return <>
    <div className="bar">
      {onBack && <button className="iconbtn back" onClick={onBack}>Back</button>}
      <b>{title}</b>
    </div>
    <div className="scroll"><div className="pad">{children}</div></div>
  </>;
}

class ScreenError extends Component<{
  title?: string; onBack?: () => void; children: ReactNode;
}, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(error: Error) { console.warn('Helm screen failed:', error); reloadOnce(); }
  render() {
    if (!this.state.failed) return this.props.children;
    const retry = <>
      <p role="alert">Helm cannot open this screen. Reload Helm to try again.</p>
      <button onClick={reloadApp}>Reload Helm</button>
    </>;
    return this.props.onBack
      ? <ScreenFrame title={this.props.title ?? ''} onBack={this.props.onBack}>{retry}</ScreenFrame>
      : retry;
  }
}

/** Keep optional screens out of startup, with recovery inside the current pane. */
export function deferredScreen<T extends ComponentType<any>>(
  title: string, load: () => Promise<{ default: T }>,
) {
  const Lazy = lazy(load);
  let ready: T | undefined;
  function DeferredScreen(props: ComponentPropsWithRef<T> & { onBack?: () => void }) {
    const Screen = useRef(ready ?? Lazy).current;
    return <ScreenError title={title} onBack={props.onBack}>
      <Suspense fallback={<ScreenFrame title={title} onBack={props.onBack}><div className="empty quiet" role="status">Helm is loading.</div></ScreenFrame>}>
        {createElement(Screen, props)}
      </Suspense>
    </ScreenError>;
  }
  // A preloaded screen opens synchronously, without a loading frame on
  // the first tap. Leave a failed preload for the normal error screen.
  DeferredScreen.preload = () => load().then(m => { ready = m.default; }, () => {});
  return DeferredScreen;
}

/** Keep a failed download inside the waiting panel, so the chat stays usable. */
export function deferredPanel<T extends ComponentType<any>>(load: () => Promise<{ default: T }>) {
  const Lazy = lazy(load);
  let ready: T | undefined;
  function DeferredPanel(props: ComponentPropsWithRef<T>) {
    const Panel = useRef(ready ?? Lazy).current;
    return <ScreenError>
      <Suspense fallback={<span role="status">Helm is loading.</span>}>
        {createElement(Panel, props)}
      </Suspense>
    </ScreenError>;
  }
  DeferredPanel.preload = () => load().then(m => { ready = m.default; }, () => {});
  return DeferredPanel;
}
