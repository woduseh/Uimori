import { useEffect, useState } from 'react';
import { SegmentedButtons } from '../../ui/SegmentedControl.js';
import { ActivityIcon, UsageIcon } from '../../ui/ui-icons.js';
import { SystemDiagnosticsSection } from '../providers/SystemDiagnosticsSection.js';
import { UsagePanel } from '../providers/UsagePanel.js';

export type MonitoringSection = 'usage' | 'diagnostics';

export function MonitoringSettings({
  connections = [],
  active = true,
  sectionRequest,
  onSectionRequestHandled,
}: {
  connections?: { id: string; title: string }[];
  active?: boolean;
  sectionRequest?: MonitoringSection | null;
  onSectionRequestHandled?: () => void;
}) {
  const [section, setSection] = useState<MonitoringSection>(() => sectionRequest ?? 'usage');

  useEffect(() => {
    if (!sectionRequest) return;
    setSection(sectionRequest);
    onSectionRequestHandled?.();
  }, [sectionRequest, onSectionRequestHandled]);

  return (
    <section className="monitoring-settings" aria-label={'사용량과 진단'}>
      <div className="provider-workspace-heading">
        <SegmentedButtons
          label={'사용량과 진단 화면'}
          value={section}
          options={[
            { value: 'usage', label: '사용량', icon: UsageIcon },
            { value: 'diagnostics', label: '서버 진단', icon: ActivityIcon },
          ]}
          onChange={setSection}
        />
      </div>
      <div hidden={section !== 'usage'}>
        <UsagePanel connections={connections} active={active && section === 'usage'} />
      </div>
      <div hidden={section !== 'diagnostics'}>
        <SystemDiagnosticsSection active={active && section === 'diagnostics'} />
      </div>
    </section>
  );
}
