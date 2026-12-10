import { Icon, type IconName } from "./icon";

const plannedItems: { label: string; icon: IconName }[] = [
  { label: "Inbox", icon: "inbox" },
];

type SidebarProps = {
  collapsed: boolean;
  dark: boolean;
  mobileOpen: boolean;
  onCollapse: () => void;
  onThemeChange: () => void;
  onNavigate: () => void;
};

export function Sidebar({
  collapsed,
  dark,
  mobileOpen,
  onCollapse,
  onThemeChange,
  onNavigate,
}: SidebarProps) {
  return (
    <aside
      id="dashboard-navigation"
      className="sidebar"
      data-collapsed={collapsed}
      data-mobile-open={mobileOpen}
      aria-label="Sidebar"
    >
      <a className="brand" href="/" aria-label="Software Factory home">
        <span className="brand-mark" aria-hidden="true">S</span>
        <span className="rail-label">Software Factory</span>
      </a>
      <nav className="navigation" aria-label="Main navigation">
        <p className="nav-caption rail-label">WORKSPACE</p>
        <a
          href="#main-content"
          className="nav-item nav-item-active"
          aria-current="page"
          aria-label={collapsed ? "Jobs" : undefined}
          onClick={onNavigate}
        >
          <Icon name="board" />
          <span className="rail-label">Jobs</span>
        </a>
        <a
          href="#repositories-heading"
          className="nav-item"
          aria-label={collapsed ? "Repositories" : undefined}
          onClick={onNavigate}
        >
          <Icon name="repository" />
          <span className="rail-label">Repositories</span>
        </a>
        <a
          href="#workers"
          className="nav-item"
          aria-label={collapsed ? "Workers" : undefined}
          onClick={onNavigate}
        >
          <Icon name="worker" />
          <span className="rail-label">Workers</span>
        </a>
        <a
          href="#execution-settings"
          className="nav-item"
          aria-label={collapsed ? "Settings" : undefined}
          onClick={onNavigate}
        >
          <Icon name="settings" />
          <span className="rail-label">Settings</span>
        </a>
        {plannedItems.map(({ label, icon }) => (
          <button
            type="button"
            className="nav-item"
            key={label}
            disabled
            title={`${label} is not connected yet`}
            aria-label={`${label} — not connected`}
          >
            <Icon name={icon} />
            <span className="rail-label">{label}</span>
            <span className="nav-planned rail-label">Planned</span>
          </button>
        ))}
      </nav>

      <div className="sidebar-bottom">
        <div className="workspace-status">
          <Icon name="shield" />
          <div className="rail-label">
            <p>Control plane</p>
            <span>Job monitoring</span>
          </div>
        </div>
        <div className="sidebar-controls">
          <button
            className="icon-button collapse-button"
            type="button"
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
            aria-controls="dashboard-navigation"
            onClick={onCollapse}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            <Icon name="panel" />
          </button>
          <button
            className="icon-button"
            type="button"
            onClick={onThemeChange}
            aria-label={dark ? "Use light theme" : "Use dark theme"}
            title={dark ? "Use light theme" : "Use dark theme"}
          >
            <Icon name={dark ? "sun" : "moon"} />
          </button>
          <span className="rail-label theme-caption">{dark ? "Dark" : "Light"} appearance</span>
        </div>
      </div>
    </aside>
  );
}
