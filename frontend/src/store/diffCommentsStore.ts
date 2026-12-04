import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { SelectedLineRange } from '@pierre/diffs';

const STORAGE_KEY = 'diff-comments-storage';

export interface DiffComment extends SelectedLineRange {
  id: string;
  // Diff-relative file name; the workspace path is resolved at send time.
  path: string;
  // The file's review key at submit; a mismatch later means the lines moved.
  contentKey: string;
  snippet: string;
  body: string;
}

interface DiffCommentsState {
  // scopeKey → pending review comments not yet sent to the agent.
  commentsByScope: Record<string, DiffComment[]>;
  // Comment whose inline card is swapped for the editor; session-only.
  editingCommentId: string | null;
  setEditingCommentId: (id: string | null) => void;
  addComment: (scopeKey: string, comment: Omit<DiffComment, 'id'>) => void;
  updateComment: (scopeKey: string, id: string, body: string) => void;
  removeComment: (scopeKey: string, id: string) => void;
  clearScope: (scopeKey: string) => void;
  forgetSandbox: (sandboxId: string) => void;
}

function withScope(
  commentsByScope: Record<string, DiffComment[]>,
  scopeKey: string,
  comments: DiffComment[],
): { commentsByScope: Record<string, DiffComment[]> } {
  const next = { ...commentsByScope };
  if (comments.length === 0) delete next[scopeKey];
  else next[scopeKey] = comments;
  return { commentsByScope: next };
}

export const useDiffCommentsStore = create<DiffCommentsState>()(
  persist(
    (set) => ({
      commentsByScope: {},
      editingCommentId: null,
      setEditingCommentId: (editingCommentId) => set({ editingCommentId }),
      addComment: (scopeKey, comment) =>
        set((state) =>
          withScope(state.commentsByScope, scopeKey, [
            ...(state.commentsByScope[scopeKey] ?? []),
            { ...comment, id: crypto.randomUUID() },
          ]),
        ),
      updateComment: (scopeKey, id, body) =>
        set((state) => ({
          ...withScope(
            state.commentsByScope,
            scopeKey,
            (state.commentsByScope[scopeKey] ?? []).map((c) => (c.id === id ? { ...c, body } : c)),
          ),
          editingCommentId: null,
        })),
      removeComment: (scopeKey, id) =>
        set((state) => ({
          ...withScope(
            state.commentsByScope,
            scopeKey,
            (state.commentsByScope[scopeKey] ?? []).filter((c) => c.id !== id),
          ),
          editingCommentId: state.editingCommentId === id ? null : state.editingCommentId,
        })),
      clearScope: (scopeKey) =>
        set((state) => ({
          ...withScope(state.commentsByScope, scopeKey, []),
          editingCommentId: null,
        })),
      forgetSandbox: (sandboxId) =>
        set((state) => {
          const scopes = Object.entries(state.commentsByScope);
          const isDropped = (scopeKey: string) => scopeKey.startsWith(`${sandboxId}\0`);
          const editingDropped = scopes.some(
            ([scopeKey, comments]) =>
              isDropped(scopeKey) && comments.some((c) => c.id === state.editingCommentId),
          );
          return {
            commentsByScope: Object.fromEntries(
              scopes.filter(([scopeKey]) => !isDropped(scopeKey)),
            ),
            editingCommentId: editingDropped ? null : state.editingCommentId,
          };
        }),
    }),
    {
      name: STORAGE_KEY,
      partialize: (state) => ({ commentsByScope: state.commentsByScope }),
    },
  ),
);

// Persist writes the whole map, so a tab must pick up other tabs' writes before its next one.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY) void useDiffCommentsStore.persist.rehydrate();
  });
}
