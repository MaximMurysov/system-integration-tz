import { waitForCommittedExecution } from '../../apps/emulator/src/drop-response-wait';

it('expires even if the confirmation never resolves', async () => {
  const result = await waitForCommittedExecution(
    () => new Promise<boolean>(() => {}),
    new AbortController().signal,
    25,
  );
  expect(result).toBe('expired');
});

it('does not treat a confirmation after the deadline as a successful drop', async () => {
  let confirm!: (value: boolean) => void;
  const check = new Promise<boolean>((resolve) => {
    confirm = resolve;
  });
  const result = await waitForCommittedExecution(
    () => check,
    new AbortController().signal,
    25,
  );
  confirm(true);
  expect(result).toBe('expired');
});

it('stops promptly when the client disconnects and accepts an early confirmation', async () => {
  const abort = new AbortController();
  const pending = waitForCommittedExecution(
    () => new Promise<boolean>(() => {}),
    abort.signal,
    1000,
  );
  abort.abort();
  expect(await pending).toBe('disconnected');
  expect(
    await waitForCommittedExecution(
      async () => true,
      new AbortController().signal,
      1000,
    ),
  ).toBe('committed');
});
