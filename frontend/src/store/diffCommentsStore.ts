import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import type { SelectedLineRange } from '@pierre/diffs';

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
        set((state) => ({
          commentsByScope: Object.fromEntries(
            Object.entries(state.commentsByScope).filter(
              ([scopeKey]) => !scopeKey.startsWith(`${sandboxId}\0`),
            ),
          ),
          editingCommentId: null,
        })),
    }),
    {
      name: 'diff-comments-storage',
      partialize: (state) => ({ commentsByScope: state.commentsByScope }),
    },
  ),
);
