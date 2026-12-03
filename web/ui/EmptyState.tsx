import type { LucideIcon } from 'lucide-react';
import type { ComponentPropsWithoutRef, ReactNode } from 'react';
import './empty-state.css';

export function EmptyState({
  icon: Icon,
  title,
  actions,
  size = 'panel',
  align = 'center',
  card = false,
  headingLevel,
  className = '',
  children,
  ...props
}: Omit<ComponentPropsWithoutRef<'div'>, 'title'> & {
  icon?: LucideIcon;
  title: ReactNode;
  actions?: ReactNode;
  size?: 'panel' | 'page';
  align?: 'center' | 'start';
  card?: boolean;
  headingLevel?: 2 | 3 | 4;
}) {
  const level = headingLevel ?? (size === 'page' ? 2 : undefined);
  const Title = level ? (`h${level}` as const) : 'p';
  const classes = [
    'ui-empty',
    size === 'page' && 'is-page',
    align === 'start' && 'is-start',
    card && 'is-card',
    className,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <div {...props} className={classes}>
      {Icon && <Icon size={size === 'page' ? 32 : 24} aria-hidden="true" />}
      <Title className="ui-empty-title">{title}</Title>
      {children && <p className="ui-empty-text">{children}</p>}
      {actions && <div className="ui-empty-actions">{actions}</div>}
    </div>
  );
}
