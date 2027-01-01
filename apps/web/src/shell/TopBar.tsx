import { useRouteStore, type RouteName } from './routeStore.js';
import ScopeSwitch, { useScopeChoices } from './ScopeSwitch.js';
import { Icon, Logo, compactCount } from './icons.js';
import SearchBar from '../features/ask/SearchBar.js';
import { useMemoryStore } from '../store/memoryStore.js';
import { projectLabel } from '../lib/projects.js';

/** The screens that show one project when asked to. The others count every project, or pick their own. */
const SCOPED: readonly RouteName[] = ['map', 'recall', 'review', 'timeline'];

interface Props {
  phone: boolean;
  /** The phone's tree is open. */
  menuOpen: boolean;
  onMenu: () => void;
  /** What waits for the reader, said on the phone's tree button, since the tree is closed there. */
  waiting: number;
  onStore: () => void;
}

/** The bar over the window: the mark, the project, the one field, and what can be done from anywhere. */
export default function TopBar({ phone, menuOpen, onMenu, waiting, onStore }: Props) {
  const route = useRouteStore((s) => s.route.name);
  return (
    <header className="fr-top">
      <div className="fr-brand">
        <a href="#/" aria-label="Engram, the map">
          <Logo size={22} />
          <span>Engram</span>
        </a>
        {phone ? <TreeButton open={menuOpen} onClick={onMenu} waiting={waiting} /> : SCOPED.includes(route) && <ScopeSwitch />}
      </div>
      {/* Where the switch stands on a wide screen; it is its own element, since a phone has it at the bottom. */}
      <span className="fr-switch-room" />
      <SearchBar />
      <div className="fr-do">
        <button type="button" className="fr-btn fr-store" onClick={onStore} aria-label="Store a memory" title="Store a memory">
          <Icon name="plus" size={18} />
          <span>Store a memory</span>
        </button>
        <a href="#/settings" className="fr-icon" aria-label="Settings" title="Settings" aria-current={route === 'settings' || route === 'welcome' ? 'page' : undefined}>
          <Icon name="settings" size={18} />
        </a>
      </div>
    </header>
  );
}

/** A phone has no side columns: the project's name opens the tree, which holds everything else. */
function TreeButton({ open, onClick, waiting }: { open: boolean; onClick: () => void; waiting: number }) {
  const choices = useScopeChoices();
  const filter = useMemoryStore((s) => s.projectFilter);
  const label = choices.find((c) => c.value === filter)?.label ?? projectLabel(filter, []);
  return (
    <button type="button" className="at-scope" aria-expanded={open} aria-controls="tree" onClick={onClick}>
      <span className="at-scope-label">{label}</span>
      {waiting > 0 && (
        <span className="at-badge">
          <span aria-hidden="true">{compactCount(waiting)}</span>
          <span className="at-sr">, {waiting.toLocaleString('en-US')} waiting in Review</span>
        </span>
      )}
      <Icon name="chev" size={16} />
    </button>
  );
}
