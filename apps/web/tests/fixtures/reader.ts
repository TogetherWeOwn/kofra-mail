import type { Message } from '@riaklo/mail-contract';
import { mount } from 'svelte';
import MessageContent from '../../src/lib/MessageContent.svelte';

const { messages, origin }: { messages: Message[]; origin: string } = await (await fetch(`/messages${location.search}`)).json();
for (const message of messages) {
  const article = document.createElement('article');
  article.id = message.id;
  article.append(Object.assign(document.createElement('h2'), { textContent: message.subject }));
  document.querySelector('main')!.append(article);
  const loaded = new Promise((resolve) => article.addEventListener('load', resolve, { capture: true, once: true }));
  mount(MessageContent, { target: article, props: { message, origin, api: {
    getBodyUrl: async (id: string, { remoteImages }: { remoteImages: boolean }) => (await fetch(`/body-url?id=${id}&images=${remoteImages}`)).json(),
  } as never } });
  // One at a time, as a reader opens them: the Worker answers 503 to a request that waits over two seconds for its turn.
  if (message.hasHtml) await loaded;
}
