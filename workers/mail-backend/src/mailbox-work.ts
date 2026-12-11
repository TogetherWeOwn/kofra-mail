export class MailboxWork {
  private tail: Promise<void> = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const work = this.tail.then(operation);
    this.tail = work.then(() => {}, () => {});
    return work;
  }
}
