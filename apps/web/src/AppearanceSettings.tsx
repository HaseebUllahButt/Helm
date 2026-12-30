import { useState } from 'react';
import { applyAppearance, loadAppearance, saveAppearance, type Appearance } from './appearance';
import { reloadApp } from './reload';
import { Card, Choice, Page, Row } from './SettingsParts';

/** How Helm looks on this device. */
function useAppearance() {
  const [a, setA] = useState<Appearance>(loadAppearance);
  const set = <K extends keyof Appearance>(k: K, v: Appearance[K]) => {
    const next = { ...a, [k]: v };
    setA(next);
    saveAppearance(next);
    applyAppearance(next);
  };
  return [a, set] as const;
}

export function ThemeRow() {
  const [a, set] = useAppearance();
  return <Row id="theme" name="Theme" below control={<Choice label="Theme" value={a.theme} onChange={v => set('theme', v)}
    options={[['system', 'Auto'], ['dark', 'Dark'], ['light', 'Light'], ['tokyo', 'Tokyo Night']]} />} />;
}

export function AppearanceView({ onBack, onHeader, headerLabel }: { onBack: () => void; onHeader: () => void; headerLabel: string }) {
  const [a, set] = useAppearance();
  return <Page title="Appearance" onBack={onBack}>
    <Card>
      <ThemeRow />
      <Row id="diff" name="Diff colours" below control={<Choice label="Diff colours" value={a.diff} onChange={v => set('diff', v)}
        options={[['green', 'Green and red'], ['blue', 'Blue and orange']]} />} />
      <Row id="density" name="Lists" control={<Choice label="Lists" value={a.density} onChange={v => set('density', v)}
        options={[['comfortable', 'Roomy'], ['compact', 'Compact']]} />} />
      <div className="wide-only"><Row id="width" name="Chat width" control={<Choice label="Chat width" value={a.width} onChange={v => set('width', v)}
        options={[['comfortable', 'Normal'], ['wide', 'Wide']]} />} /></div>
      <Row id="sidebar" name="Sidebar picture" value={headerLabel} onClick={onHeader} />
    </Card>
    <Card>
      <Row id="icon" name="Reload the Helm icon" plain onClick={reloadApp} help={<p>Use this when the icon on your home screen is old.</p>}
        icon={<img width={28} height={28} style={{ borderRadius: 7 }} alt="" src={document.querySelector<HTMLLinkElement>('link[rel="apple-touch-icon"]')?.href || '/icon.svg'} />} />
    </Card>
  </Page>;
}
