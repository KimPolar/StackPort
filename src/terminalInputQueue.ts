import type { BroadcastPort } from "./terminalBroadcast";

type Write = (text: string, binary: boolean, rejected?: () => void) => Promise<void>;

// One queue per terminal. A broadcast may start only on an idle queue. Once
// accepted, typed input must wait behind that write, just like a normal paste.
export function createTerminalInputQueue(write: Write, unavailable: () => string | null, error: (reason: unknown) => void) {
  let tail = Promise.resolve();
  let pending = 0;
  let awaitingOutput = false;

  function check() {
    if (pending) return "이전 입력을 전송 중입니다.";
    if (awaitingOutput) return "이전 입력에 대한 화면 응답을 기다리고 있습니다. 터미널에서 빈 프롬프트를 확인하세요.";
    return unavailable();
  }

  function enqueue(value: string, binary: boolean, rejected?: () => void) {
    pending++;
    tail = tail.then(async () => {
      // A successful native write may just mean the SSH client queued bytes.
      // Focus reports and mouse bytes do not normally elicit a shell echo.
      const wait = !binary && !!value && value !== "\x1b[I" && value !== "\x1b[O";
      const previous = awaitingOutput;
      if (wait) awaitingOutput = true;
      try { await write(value, binary, rejected); }
      catch (reason) {
        if (!previous && wait) awaitingOutput = false;
        error(reason);
      } finally { pending--; }
    });
  }

  const port: BroadcastPort = {
    check,
    send(value) {
      const reason = check();
      if (reason) return Promise.reject(new Error(reason));
      // No prior input is pending. Start now so an intervening callback cannot
      // change the selected terminal between its last prompt check and write.
      pending++;
      awaitingOutput = true;
      const sent = write(value, false).finally(() => { pending--; });
      tail = sent.catch(() => { awaitingOutput = false; });
      return sent;
    },
  };
  return { enqueue, port, rendered() { awaitingOutput = false; } };
}
