import { useMutation, useQuery } from '@tanstack/react-query';
import type { QueryClient, UseMutationOptions, UseQueryOptions } from '@tanstack/react-query';
import { authService } from '@/services/authService';
import type { AuthResponse, User } from '@/types/user.types';
import { clearAllStreamState } from '@/hooks/stream/streamRegistry';
import { persistOptions } from '@/lib/queryClient';
import { useChannelStore } from '@/store/channelStore';
import { useChatStore } from '@/store/chatStore';
import { useDraftStore } from '@/store/draftStore';
import { useElicitationStore } from '@/store/elicitationStore';
import { useNewThreadStore } from '@/store/newThreadStore';
import { usePermissionStore } from '@/store/permissionStore';
import { useStreamStore } from '@/store/streamStore';
import { useUIStore } from '@/store/uiStore';
import { PENDING_NEW_CHAT_KEY } from '@/types/ui.types';
import { discardVideoUpload } from '@/utils/videoUpload';
import { createMutation } from './createMutation';
import { queryKeys } from './queryKeys';

export const useCurrentUserQuery = (options?: Partial<UseQueryOptions<User>>) => {
  return useQuery({
    queryKey: [queryKeys.auth.user],
    queryFn: () => authService.getCurrentUser(),
    retry: false,
    ...options,
  });
};

// Disabled observer: reads the auth query AppContent owns without triggering fetches.
export function useServerReachability(): { isUnreachable: boolean; isFetching: boolean } {
  const { dataUpdatedAt, errorUpdatedAt, isFetching } = useCurrentUserQuery({ enabled: false });
  return { isUnreachable: errorUpdatedAt > dataUpdatedAt, isFetching };
}

interface LoginData {
  username: string;
  password: string;
}

export const useLoginMutation = createMutation<AuthResponse, Error, LoginData>(
  (data) => authService.login(data),
  async (queryClient) => {
    await queryClient.cancelQueries();
    queryClient.clear();
    useChannelStore.setState({ activity: {}, completedChannelIds: new Set() });
  },
);

interface SignupData {
  email: string;
  username: string;
  password: string;
}

export const useSignupMutation = createMutation<User, Error, SignupData>(
  (data) => authService.signup(data),
  async (queryClient, response) => {
    const needsVerification = response.email_verification_required && !response.is_verified;
    if (!needsVerification && authService.isAuthenticated()) {
      await queryClient.cancelQueries();
      queryClient.clear();
    }
  },
);

interface VerifyEmailData {
  token: string;
}

interface ResendVerificationData {
  email: string;
}

interface ForgotPasswordData {
  email: string;
}

interface ResetPasswordData {
  token: string;
  password: string;
}

export const useVerifyEmailMutation = (
  options?: UseMutationOptions<User, Error, VerifyEmailData>,
) => {
  return useMutation({
    mutationFn: (data: VerifyEmailData) => authService.verifyEmail(data),
    ...options,
  });
};

export const useResendVerificationMutation = (
  options?: UseMutationOptions<void, Error, ResendVerificationData>,
) => {
  return useMutation({
    mutationFn: (data: ResendVerificationData) => authService.resendVerification(data),
    ...options,
  });
};

export const useForgotPasswordMutation = (
  options?: UseMutationOptions<void, Error, ForgotPasswordData>,
) => {
  return useMutation({
    mutationFn: (data: ForgotPasswordData) => authService.forgotPassword(data),
    ...options,
  });
};

export const useResetPasswordMutation = (
  options?: UseMutationOptions<void, Error, ResetPasswordData>,
) => {
  return useMutation({
    mutationFn: (data: ResetPasswordData) => authService.resetPassword(data),
    ...options,
  });
};

// SPA logout doesn't reload — the next session must not inherit streams, drafts
// or the last thread.
function clearLocalState(queryClient: QueryClient): void {
  void queryClient.cancelQueries();
  queryClient.clear();
  // The persister writes the emptied cache up to a second later; a redirect can unload the page first.
  void persistOptions.persister.removeClient();
  useStreamStore.getState().removeAllStreams();
  clearAllStreamState();
  usePermissionStore.setState({ pendingRequests: new Map() });
  useElicitationStore.setState({ pendingRequests: new Map() });
  useChannelStore.setState({ activity: {}, completedChannelIds: new Set() });
  useNewThreadStore.getState().close();
  useNewThreadStore.getState().clearDraft();
  const { attachedFilesByChat, setAttachedFilesForChat } = useChatStore.getState();
  attachedFilesByChat[PENDING_NEW_CHAT_KEY]?.forEach(discardVideoUpload);
  setAttachedFilesForChat(PENDING_NEW_CHAT_KEY, []);
  useDraftStore.getState().cleanupChats(() => true);
  useUIStore.setState({ lastThread: null, composerSelectionsByChat: {} });
}

export const useLogoutMutation = (options?: UseMutationOptions<void, Error, void>) => {
  return useMutation({
    mutationFn: (_, { client }) => authService.logout(() => clearLocalState(client)),
    ...options,
  });
};
