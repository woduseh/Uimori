import { useHistoryLayer } from '../../ui/useHistoryLayer.js';

export { useHistoryLayer };

export function useSettingsHistory(onBack: (samePage: boolean) => boolean, onClose: () => void) {
  return useHistoryLayer({ stateKey: 'uimoriSettings', onBack, onClose });
}
