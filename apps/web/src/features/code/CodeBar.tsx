import { useEffect, useRef, useState } from 'react';
import { useMemoryStore } from '../../store/memoryStore.js';
import { Icon } from '../../shell/icons.js';
import { useCodeProject, useCodeStore } from './codeStore.js';
import { fmt } from './parts.js';

/**
 * The bar over Code: which project's code is shown, and its size. Picking a
 * project sets the Atlas scope too, so memories and code stay on one project.
 */
export default function CodeBar() {
  const projects = useCodeStore((s) => s.projects) ?? [];
  const project = useCodeProject();
  const setFilter = useMemoryStore((s) => s.setProjectFilter);
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  if (!project) return null;

  return (
    <>
      <div ref={wrapRef} className="at-scope-wrap">
        {projects.length > 1 ? (
          <button
            ref={buttonRef}
            type="button"
            className="at-scope"
            aria-haspopup="true"
            aria-expanded={open}
            aria-label={`Code of ${project.name}`}
            title={project.ns}
            onClick={() => setOpen((v) => !v)}
          >
            <Icon name="layers" size={14} />
            <span className="at-scope-label">{project.name}</span>
            <Icon name="chev" size={14} />
          </button>
        ) : (
          <span className="at-scope cd-scope-fixed" title={project.ns}>
            <Icon name="layers" size={14} />
            <span className="at-scope-label">{project.name}</span>
          </span>
        )}
        {open && (
          <ul
            className="at-pop at-scope-pop"
            aria-label="Show code from"
            onKeyDown={(event) => {
              if (event.key !== 'Escape') return;
              event.preventDefault();
              setOpen(false);
              buttonRef.current?.focus();
            }}
          >
            {projects.map((p) => (
              <li key={p.ns}>
                <button
                  type="button"
                  className="at-opt"
                  aria-current={p.ns === project.ns ? 'true' : undefined}
                  title={p.ns}
                  onClick={() => {
                    setFilter(p.ns);
                    setOpen(false);
                  }}
                >
                  <span className="at-opt-main">
                    {p.name}
                    <em>{p.ns}</em>
                  </span>
                  <small>{fmt(p.files)} files</small>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <p className="cd-barmeta">
        <b>{fmt(project.files)}</b> files <b>{fmt(project.symbols)}</b> symbols <b>{fmt(project.memories)}</b> memories linked
      </p>
    </>
  );
}
