function isBrokenPipe(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "EPIPE"
  );
}

/** Write a complete JSON document before a command can exit, including on a pipe. */
export function writeJson(value: unknown, space?: number): Promise<void> {
  return writeJsonText(`${JSON.stringify(value, null, space)}\n`);
}

/** Also used for documents whose serialization is defined elsewhere (re-pull plan files). */
export async function writeJsonText(text: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const onStreamError = (error: Error) => {
      process.stdout.off("error", onStreamError);
      if (settled) {
        if (!isBrokenPipe(error)) throw error;
        return;
      }
      settled = true;
      if (isBrokenPipe(error)) resolve();
      else reject(error);
    };
    process.stdout.on("error", onStreamError);
    process.stdout.write(text, (error) => {
      if (!error) {
        process.stdout.off("error", onStreamError);
        if (!settled) {
          settled = true;
          resolve();
        }
        return;
      }
      if (!settled) {
        settled = true;
        if (isBrokenPipe(error)) resolve();
        else {
          process.stdout.off("error", onStreamError);
          reject(error);
        }
      }
    });
  });
}
