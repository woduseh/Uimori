import '../../ui/settings-layout.css';

export function SettingsPageHeader({ title }: { title: string }) {
  return (
    <header className="settings-page-header">
      <h2 className="settings-page-title">{title}</h2>
    </header>
  );
}
