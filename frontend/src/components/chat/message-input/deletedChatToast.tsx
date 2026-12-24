import toast from 'react-hot-toast';
import { Button } from '@/components/ui/primitives/Button/Button';

const DURATION_MS = 15_000;

async function copyMessage(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success('Message copied');
  } catch {
    toast.error('Failed to copy message');
  }
}

export function toastDeletedChat(text: string): void {
  toast.error(
    <span>
      Message not sent. This chat was deleted.
      {text && (
        <Button type="button" variant="link" size="sm" onClick={() => void copyMessage(text)}>
          Copy
        </Button>
      )}
    </span>,
    { duration: DURATION_MS },
  );
}
