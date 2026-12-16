import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ViewAccount } from '../context/ViewAccount';
import { clearChatPreview } from '../../../stores/chatPreview';

import { IS_PLATFORM } from '../../../shared/utils';
import { AUTH_ERROR_MESSAGES } from '../constants';
import { useAuth } from '../context/AuthContext';
import Onboarding from '../../onboarding/view/Onboarding';

import AuthLoadingScreen from './AuthLoadingScreen';
import InvalidInviteScreen from './InvalidInviteScreen';
import InviteRegisterForm from './InviteRegisterForm';
import LoginForm from './LoginForm';
import LoginLinkRevealScreen from './LoginLinkRevealScreen';
import NoInvitationScreen from './NoInvitationScreen';
import SetupForm from './SetupForm';

type ProtectedRouteProps = {
  children: ReactNode;
};

export default function ProtectedRoute({ children }: ProtectedRouteProps) {
  const auth = useAuth();
  const previous = useRef<string | null>(null);
  const waiting = auth.isLoading || (!auth.user && auth.statusCheckFailedAt !== null);
  const screen = gatedScreen(auth);
  const account = auth.user?.id != null ? String(auth.user.id) : auth.user?.username ?? null;
  const restoring = waiting && previous.current !== null && (!auth.user || account === previous.current);
  const key = restoring ? previous.current : account;

  useLayoutEffect(() => {
    if (waiting) return;
    const next = screen === null ? account : null;
    if (!next || (previous.current !== next && previous.current !== null)) clearChatPreview();
    previous.current = next;
  }, [account, screen, waiting]);

  if (!restoring && screen !== null) return screen;
  return (
    <ViewAccount.Provider key={key} value={key}>
      {children}
      {restoring && <RestoringSession />}
    </ViewAccount.Provider>
  );
}

// Нативный модальный диалог блокирует и клавиатуру, и клики по уже
// нарисованному чату. Новый токен и права по-прежнему выдаёт только сервер.
function RestoringSession() {
  const ref = useRef<HTMLDialogElement>(null);
  const [slow, setSlow] = useState(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    const timer = window.setTimeout(() => setSlow(true), 15000);
    return () => {
      window.clearTimeout(timer);
      dialog.close();
    };
  }, []);
  return (
    <dialog ref={ref} aria-label="Восстанавливаю вход" onCancel={event => event.preventDefault()}
      className={`fixed inset-x-0 bottom-auto top-[12%] mx-auto rounded-xl border border-border bg-background px-4 py-3 text-sm text-foreground shadow-lg ${slow ? 'backdrop:bg-background' : 'backdrop:bg-black/10'}`}>
      <p role="status">Восстанавливаю вход…</p>
      {slow && <p className="mt-2">Сервер не отвечает. Повторю попытку автоматически.</p>}
    </dialog>
  );
}

function gatedScreen(auth: ReturnType<typeof useAuth>) {
  const {
    user,
    isLoading,
    needsSetup,
    hasCompletedOnboarding,
    refreshOnboardingStatus,
    openRegistration,
    pendingLoginLink,
    inviteToken,
    inviteStatus,
    error,
    statusCheckFailedAt,
  } = auth;

  if (isLoading) {
    return <AuthLoadingScreen />;
  }

  // Проверка входа упала по связи и идёт повтор (см. AuthContext): какой экран
  // нужен — ещё неизвестно, а форма логина при недоступном сервере всё равно
  // не сработает. Держим честный экран «проверяю / сервер не отвечает» вместо
  // парольной формы (11.10.26: на общем сервере с входом по ссылке при сбое
  // проверки всплывало старое окно «Добро пожаловать»).
  if (!user && statusCheckFailedAt !== null) {
    return <AuthLoadingScreen />;
  }

  if (IS_PLATFORM) {
    if (!hasCompletedOnboarding) {
      return <Onboarding onComplete={refreshOnboardingStatus} />;
    }

    return null;
  }

  // Shown exactly once, right after a successful registerOpen() - before the
  // normal app is reachable at all, so nobody can skip past it by navigating.
  if (pendingLoginLink) {
    return <LoginLinkRevealScreen />;
  }

  if (openRegistration) {
    // No "already set up" gate here: any number of independent accounts can
    // register on a shared instance, so needsSetup (the single-account gate)
    // does not apply. But unlike before, an anonymous visitor no longer gets
    // a self-service form by default - only a `/invite/<token>` link (see
    // AuthContext) unlocks it, and only while that exact token is still
    // unused. Everything else (bare root, unknown token, already-used token)
    // renders a message, never the registration form.
    if (!user) {
      // Brand-new install: nobody exists yet, so the owner creates the first
      // account with the ordinary setup form (the server refuses it later).
      if (needsSetup) {
        return <SetupForm />;
      }
      if (inviteToken) {
        if (inviteStatus === 'checking') {
          return <AuthLoadingScreen />;
        }
        if (inviteStatus === 'valid') {
          return <InviteRegisterForm inviteToken={inviteToken} />;
        }
        return <InvalidInviteScreen />;
      }

      return <NoInvitationScreen loginLinkRejected={error === AUTH_ERROR_MESSAGES.loginLinkInvalid} />;
    }

    // Skip the Git Configuration / Connect Agents onboarding flow entirely
    // here: it exists to set up a coding workstation, not to gate access to
    // a chat. A multi-tenant visitor is in the app immediately after
    // registering; both are still reachable any time from Settings for
    // whoever actually wants them.
    return null;
  } else {
    if (needsSetup) {
      return <SetupForm />;
    }

    if (!user) {
      return <LoginForm />;
    }
  }

  if (!hasCompletedOnboarding) {
    return <Onboarding onComplete={refreshOnboardingStatus} />;
  }

  return null;
}
