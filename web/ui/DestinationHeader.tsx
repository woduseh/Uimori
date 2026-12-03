import type { ReactNode } from 'react';
import './destination-page.css';

export function DestinationHeader({
  title,
  leading,
  actions,
  trailing,
  collapseActionsBelow = 'narrow',
  hidden,
}: {
  title: string;
  leading?: ReactNode;
  actions?: ReactNode;
  trailing?: ReactNode;
  collapseActionsBelow?: 'narrow' | 'medium';
  hidden?: boolean;
}) {
  return (
    <header className="destination-header" hidden={hidden}>
      {leading}
      <h1>{title}</h1>
      {actions && (
        <div className="destination-header-actions" data-collapse={collapseActionsBelow}>
          {actions}
        </div>
      )}
      {trailing}
    </header>
  );
}
