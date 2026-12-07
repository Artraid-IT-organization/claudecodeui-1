import { useEffect, useState } from 'react';

import { SELECT_PROVIDER_EVENT } from './providerSelection';
import { reportProviderProbe } from './providerProbe';
import { readSelectedProviderRaw } from '../utils/selectedProvider';

export {
  CONTINUE_IN_PROVIDER_EVENT,
  SELECT_PROVIDER_EVENT,
  selectChatProvider,
  switchChatProvider,
  type ChatProviderChoice,
} from './providerSelection';

/** Какой помощник выбран сейчас и его смена — для отметки в меню аккаунтов. */
export function useSelectedChatProvider(): string {
  const [provider, setProvider] = useState(() => readSelectedProviderRaw() || 'claude');
  useEffect(() => {
    const onSelect = (event: Event) => setProvider(String((event as CustomEvent).detail || 'claude'));
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'selected-provider') reportProviderProbe('prov-storage', { to: String(event.newValue), was: String(event.oldValue) });
      setProvider(readSelectedProviderRaw() || 'claude');
    };
    window.addEventListener(SELECT_PROVIDER_EVENT, onSelect);
    window.addEventListener('storage', onStorage);
    return () => {
      window.removeEventListener(SELECT_PROVIDER_EVENT, onSelect);
      window.removeEventListener('storage', onStorage);
    };
  }, []);
  return provider;
}

