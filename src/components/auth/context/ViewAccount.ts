import { createContext } from 'react';

// Только ключ уже показанного интерфейса. Не используется для доступа к API.
export const ViewAccount = createContext<string | null>(null);
