import { useMemo, type ReactNode } from 'react';
import { Icon } from '../Icon';

const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/** Every file of the project, one folder at a time. A folder with changes in it carries a dot, so the agent's work can be found from the top. */
export function FolderList({ root, files, changed, dir, onDir, row }: {
  root: string; files: string[]; changed: Set<string>;
  dir: string; onDir: (dir: string) => void;
  row: (path: string) => ReactNode;
}) {
  const changedDirs = useMemo(() => {
    const out = new Set<string>();
    for (const p of changed) { let at = p.lastIndexOf('/'); while (at > 0) { out.add(p.slice(0, at)); at = p.lastIndexOf('/', at - 1); } }
    return out;
  }, [changed]);
  const listing = useMemo(() => {
    const prefix = dir ? `${dir}/` : '', dirs = new Map<string, number>(), here: string[] = [];
    for (const p of files) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length), slash = rest.indexOf('/');
      if (slash < 0) here.push(p);
      else { const name = rest.slice(0, slash); dirs.set(name, (dirs.get(name) ?? 0) + 1); }
    }
    return { dirs: [...dirs], here };
  }, [files, dir]);
  const crumbs = dir ? dir.split('/') : [];
  return <>
    <nav className="files-crumbs" aria-label="Folder">
      <button onClick={() => onDir('')}>{base(root) || root}</button>
      {crumbs.map((c, i) => <span key={i}><i>/</i><button onClick={() => onDir(crumbs.slice(0, i + 1).join('/'))} aria-current={i === crumbs.length - 1 ? 'location' : undefined}>{c}</button></span>)}
    </nav>
    <div className="files-list">
      {dir && <button className="files-row up" aria-label="Up one folder" onClick={() => onDir(dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '')}>
        <span className="files-ic"><Icon name="back" size={15} /></span><span className="files-name">..</span>
      </button>}
      {listing.dirs.map(([name, count]) => {
        const path = dir ? `${dir}/${name}` : name;
        return <button key={name} className="files-row dir" onClick={() => onDir(path)}>
          <span className="files-ic"><Icon name="folder" size={15} /></span>
          <span className="files-name">{name}</span>
          {changedDirs.has(path) && <span className="files-dot" aria-label="has changes" />}
          <span className="files-meta">{count}</span>
        </button>;
      })}
      {listing.here.map(row)}
      {!listing.dirs.length && !listing.here.length && <div className="git-state">This folder is empty.</div>}
    </div>
  </>;
}
