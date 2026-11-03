'use client';

import * as Dialog from '@radix-ui/react-dialog';
import { useState } from 'react';

export function AddListingDialog({
  onAdd,
}: {
  onAdd: (url: string) => Promise<{ added: boolean }>;
}) {
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  return (
    <Dialog.Root
      onOpenChange={(open) => {
        if (open) setMessage('');
      }}
    >
      <Dialog.Trigger className="button">Add URL</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="add-dialog__overlay" />
        <Dialog.Content className="add-dialog" aria-describedby={undefined}>
          <form
            onSubmit={async (event) => {
              event.preventDefault();
              if (busy) return;
              setBusy(true);
              setMessage('');
              try {
                const result = await onAdd(url);
                setMessage(
                  result.added
                    ? 'Listing added and queued.'
                    : 'This listing already exists.',
                );
                if (result.added) setUrl('');
              } catch (error) {
                setMessage(
                  error instanceof Error
                    ? error.message
                    : 'Could not add listing.',
                );
              } finally {
                setBusy(false);
              }
            }}
          >
            <Dialog.Title asChild>
              <h2>Add a listing</h2>
            </Dialog.Title>
            <label htmlFor="listing-url">Job listing URL</label>
            <input
              id="listing-url"
              type="url"
              required
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder="https://example.com/jobs/123"
            />
            {message && <p role="status">{message}</p>}
            <div className="add-dialog__actions">
              <Dialog.Close className="button">Close</Dialog.Close>
              <button
                type="submit"
                className="button button--primary"
                disabled={busy}
              >
                {busy ? 'Adding…' : 'Add listing'}
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
