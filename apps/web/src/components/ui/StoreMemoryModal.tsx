import { useRef, useState } from 'react';
import { asMemoryRecord } from '../../hooks/useWebSocket.js';
import { api } from '../../lib/api.js';
import { projectLabel } from '../../lib/projects.js';
import { useServerStats } from '../../lib/serverStats.js';
import { useMemoryStore, type MemoryRecord } from '../../store/memoryStore.js';
import ModalShell from './ModalShell.js';
import './ui.css';

interface Props {
  onClose: () => void;
  onStored: (record: MemoryRecord) => void;
}

/** M9: the slider read "Importance: 0.7" while every other surface in the app
 *  shows importance as a percentage. 5% steps rather than 10% — 0.1 was too
 *  coarse to express the 0.65/0.75 values the API itself returns. */
const IMPORTANCE_STEP = 0.05;

export default function StoreMemoryModal({ onClose, onStored }: Props) {
  const [content, setContent] = useState('');
  const [type, setType] = useState<'episodic' | 'semantic' | 'procedural'>('semantic');
  const [importance, setImportance] = useState(0.7);
  const [concept, setConcept] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [asking, setAsking] = useState(false);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const scope = useMemoryStore((s) => s.projectFilter);
  const stats = useServerStats();
  // With no project picked, the server decides: its own project, or global.
  const target = scope === undefined ? (stats?.namespace ?? null) : scope;

  // Typed text is never dropped by one stray click or Escape: they ask first.
  const typed = Boolean(content.trim() || concept.trim() || tagsInput.trim());
  const requestClose = () => {
    if (asking) keepWriting();
    else if (typed) setAsking(true);
    else onClose();
  };
  const keepWriting = () => {
    setAsking(false);
    textRef.current?.focus();
  };

  async function handleSave() {
    if (!content.trim()) return;
    setSaving(true);
    setError('');
    try {
      const tags = tagsInput.split(',').map((tag) => tag.trim()).filter(Boolean);
      const res = await api.storeMemory({
        content: content.trim(),
        type,
        importance,
        concept: concept.trim() || undefined,
        tags: tags.length > 0 ? tags : undefined,
        source: 'dashboard',
        namespace: scope,
      });
      const record = asMemoryRecord(res.memory);
      if (res.discarded || res.memory?.archivedAt) {
        setError('This memory was archived while it was being stored.');
      } else if (record) {
        onStored(record);
      } else {
        setError('Engram returned an invalid memory.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to store memory');
    } finally {
      setSaving(false);
    }
  }

  return (
    <ModalShell
      title="Store Memory"
      onClose={requestClose}
      footer={asking ? (
        <>
          <p className="ui-footer-note" role="alert">This memory is not stored yet.</p>
          <button className="ec-hover-tint ui-secondary" onClick={onClose}>
            Discard
          </button>
          <button className="ec-primary ui-primary" onClick={keepWriting} autoFocus>
            Keep writing
          </button>
        </>
      ) : (
        <>
          <button
            className="ec-hover-tint ui-secondary"
            onClick={requestClose}
          >
            Cancel
          </button>
          <button
            className="ec-primary ui-primary"
            onClick={handleSave}
            disabled={saving || !content.trim()}
          >
            {saving ? 'Storing…' : 'Store Memory'}
          </button>
        </>
      )}
    >
      <textarea
        ref={textRef}
        aria-label="What do you want to remember?"
        className="ui-input ui-textarea"
        value={content}
        onChange={(e) => setContent(e.target.value)}
        // Cmd/Ctrl+Enter stores, as in most compose boxes; a plain Enter
        // still writes a newline.
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && !saving) {
            e.preventDefault();
            void handleSave();
          }
        }}
        placeholder="What do you want to remember?"
        rows={4}
        autoFocus
      />

      <div className="ui-form-row">
        <div className="ui-field">
          <label htmlFor="store-memory-type" className="ui-label">Type</label>
          <select
            id="store-memory-type"
            className="ec-select ui-input"
            value={type}
            onChange={(e) => setType(e.target.value as typeof type)}
          >
            <option value="episodic">Episodic</option>
            <option value="semantic">Semantic</option>
            <option value="procedural">Procedural</option>
          </select>
        </div>
        <div className="ui-field">
          <label htmlFor="store-memory-importance" className="ui-label">
            Importance <span className="ec-tabular ui-importance">{Math.round(importance * 100)}%</span>
          </label>
          <input
            id="store-memory-importance"
            type="range" min="0" max="1" step={IMPORTANCE_STEP}
            value={importance}
            onChange={(e) => setImportance(parseFloat(e.target.value))}
            className="ui-range"
          />
        </div>
      </div>

      <div className="ui-field">
        <label htmlFor="store-memory-concept" className="ui-label">Concept (optional)</label>
        <input id="store-memory-concept" className="ui-input" value={concept} onChange={(e) => setConcept(e.target.value)} placeholder="e.g. TypeScript, User Preference" />
      </div>

      <div className="ui-field">
        <label htmlFor="store-memory-tags" className="ui-label">Tags (comma-separated)</label>
        <input id="store-memory-tags" className="ui-input" value={tagsInput} onChange={(e) => setTagsInput(e.target.value)} placeholder="e.g. important, project:alpha" />
      </div>

      <p className="ui-hint">
        {target === null ? (
          'Global: an AI in any project can recall it.'
        ) : (
          <>Only AIs working in <b title={target}>{projectLabel(target, stats?.byNamespace.map((b) => b.namespace) ?? [])}</b> can recall it.</>
        )}
      </p>

      {error && <div className="ui-form-error">{error}</div>}
    </ModalShell>
  );
}
