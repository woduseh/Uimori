import { Dialog } from '../../ui/Dialog.js';
import { LastSceneLore } from '../reader/LastSceneLore.js';

export function ChatContextDialog({
  mode,
  chatId,
  headRevision,
  onClose,
}: {
  mode: 'lore' | null;
  chatId: string;
  headRevision: string | null;
  onClose: () => void;
}) {
  return (
    <Dialog open={mode === 'lore'} title={'마지막 장면의 로어'} onClose={onClose}>
      <LastSceneLore chatId={chatId} headRevision={headRevision} />
    </Dialog>
  );
}
