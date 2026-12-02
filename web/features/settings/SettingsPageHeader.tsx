import type { ReactNode } from 'react';
import '../../ui/settings-layout.css';

export function SettingsPageHeader({
  title,
  description,
  actions,
  className = '',
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <header className={`settings-page-header${className ? ` ${className}` : ''}`}>
      <div className="settings-page-header-copy">
        <h2 className="settings-page-title">{title}</h2>
        {description && <p className="settings-page-description">{description}</p>}
      </div>
      {actions && <div className="settings-page-header-actions">{actions}</div>}
    </header>
  );
}
