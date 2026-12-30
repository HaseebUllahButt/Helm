import type { ComponentProps } from 'react';
import { Icon } from '../Icon';
import { Sheet } from '../Modal';

export interface MoveJob { id: string; label: string; hint: string; icon: ComponentProps<typeof Icon>['name']; off?: boolean; run: () => void }

/** Where a chat, its work or its folder can go. */
export function MoveMenu({ title, jobs, onClose }: { title: string; jobs: MoveJob[]; onClose: () => void }) {
  return <Sheet onClose={onClose} label="Move">
    <div className="modal-head">
      <div className="modal-title">Move</div>
      <button className="iconbtn" onClick={onClose} aria-label="Close" title="Close"><Icon name="close" size={16} /></button>
    </div>
    <p className="modal-body">{title}</p>
    {jobs.map(job => (
      <button key={job.id} className="palette-row move-job" disabled={job.off} onClick={() => { onClose(); job.run(); }}>
        <span className="pglyph"><Icon name={job.icon} size={15} /></span>
        <span className="grow"><span className="palette-title">{job.label}</span><span className="palette-sub">{job.hint}</span></span>
      </button>
    ))}
  </Sheet>;
}
