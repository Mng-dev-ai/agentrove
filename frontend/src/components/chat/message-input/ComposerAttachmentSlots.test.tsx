// @vitest-environment jsdom
import { useState, type Dispatch, type SetStateAction } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatProvider } from '@/contexts/ChatContext';
import { Input } from './Input';

vi.mock('./InputControls', () => ({ ComposerFooter: () => null, ModelControls: () => null }));

const image = (name: string) => new File([name], name, { type: 'image/png' });
const imageSources: string[] = [];
let setFiles: Dispatch<SetStateAction<File[]>>;

function Composer() {
  const [files, setAttachedFiles] = useState([image('original.png')]);
  setFiles = setAttachedFiles;
  return (
    <ChatProvider chatId={undefined}>
      <Input
        message=""
        setMessage={vi.fn()}
        onSubmit={vi.fn()}
        isLoading={false}
        selectedModelId="claude-x"
        onModelChange={vi.fn()}
        attachedFiles={files}
        onAttach={setAttachedFiles}
      />
    </ChatProvider>
  );
}

beforeEach(() => {
  imageSources.length = 0;
  let urls = 0;
  vi.stubGlobal('matchMedia', () => ({ matches: false }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'URL',
    class extends URL {
      static createObjectURL = () => `blob:${++urls}`;
      static revokeObjectURL = () => {};
    },
  );
  vi.stubGlobal('fetch', async () => ({ blob: async () => image('fetched.png') }));
  vi.stubGlobal(
    'Image',
    class {
      set src(value: string) {
        if (value) imageSources.push(value);
      }
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    {} as CanvasRenderingContext2D,
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ['in front of', (files: File[]) => [image('added.png'), ...files]],
  ['behind', (files: File[]) => [...files, image('added.png')]],
])('keeps the open drawing when a file is added %s its image', async (_, addFile) => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <Composer />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Edit original.png' }));
  const canvas = screen.getByLabelText('Drawing canvas');
  await waitFor(() => expect(imageSources).toHaveLength(1));

  act(() => setFiles(addFile));
  await act(() => new Promise((resolve) => setTimeout(resolve, 50)));

  expect(screen.getByRole('button', { name: 'Remove added.png' })).toBeTruthy();
  expect(screen.getByLabelText('Drawing canvas')).toBe(canvas);
  expect(imageSources).toHaveLength(1);
});
